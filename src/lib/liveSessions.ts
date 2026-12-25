import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import { activeClientCondition, requireActiveClient } from './activeClient';
import { occurrence, releaseReservation, reserveAppointment, reservedAppointment, waitForAppointment } from './appointmentCalls';
import { DEFAULT_COACH_BRANDING, type CoachBranding } from './coachBranding';
import { isLibraryServiceIdentity, type AccessIdentity } from './libraryServiceAuth';
import { logEvent } from './logEvent';
import type { RealtimeKit } from './realtimeKit';
import { RealtimeKitError } from './realtimeKit';
import type {
  LiveSessionActiveResponse,
  LiveSessionJoinResponse,
  LiveSessionStartResponse,
  LiveSessionSummary,
  LiveSessionTranscriptItem,
  LiveSessionTranscriptListResponse,
  LiveSessionTranscriptStatus,
} from './realtimeProtocol';
import { parseRealtimeWebhookEvent, verifyRealtimeWebhookSignature } from './realtimeWebhook';
import { requireSameOrigin } from './sameOrigin';

/**
 * Live sessions (#580): D1 rows plus the four route handlers.
 *
 * Coach OS, as the library service identity, starts and ends sessions
 * (`/api/admin/live-sessions`). The signed-in client reads their own active
 * session and mints a participant token for it
 * (`/api/communication/live-sessions`). Every client query is scoped to the
 * Access email, and a session that is not theirs answers 404 exactly like one
 * that does not exist. `kit` is null while the RealtimeKit secrets are unset:
 * writes answer 503 and the active lookup answers "not configured", so the
 * dashboard shows nothing.
 */

/** An active row older than this is treated as ended, so a forgotten session never prompts the client. */
export const LIVE_SESSION_MAX_AGE_SECONDS = 4 * 60 * 60;

type LiveSessionRow = {
  id: string;
  client_email: string;
  meeting_id: string;
  status: string;
  transcribe_on_end: number;
  started_at: number;
  ended_at: number | null;
  realtime_session_id?: string | null;
  transcript_status?: string | null;
  transcript_consumed_at?: number | null;
};

type Clock = { now?: () => number };

const nowSeconds = () => Math.floor(Date.now() / 1000);
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
const COLUMNS = 'id, client_email, meeting_id, status, transcribe_on_end, started_at, ended_at';
const TRANSCRIPT_COLUMNS = `${COLUMNS}, realtime_session_id, transcript_status, transcript_consumed_at`;
const MAX_WEBHOOK_BYTES = 256 * 1024;

const json = (body: unknown, init: ResponseInit = {}) =>
  Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

const notConfigured = () => json({ error: 'Live sessions are not configured', configured: false }, { status: 503 });
const notFound = () => json({ error: 'No active live session' }, { status: 404 });

const isMissingTable = (error: unknown) =>
  /no such table:\s*live_sessions\b/i.test(error instanceof Error ? error.message : String(error));

function toSummary(row: LiveSessionRow): LiveSessionSummary {
  return {
    id: row.id,
    clientEmail: row.client_email,
    status: row.status === 'active' ? 'active' : 'ended',
    transcribeOnEnd: row.transcribe_on_end === 1,
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
  };
}

function realtimeFailure(event: string, route: string, error: unknown): Response {
  logEvent(event, { route, status: 502 }, error);
  const message = error instanceof RealtimeKitError ? error.message : 'RealtimeKit request failed';
  return json({ error: message }, { status: 502 });
}

/** The newest active, fresh on-demand session for `email`, or null. */
export async function findActiveSession(db: D1Database, email: string, now = nowSeconds()): Promise<LiveSessionRow | null> {
  try {
    return await db.prepare(`
      SELECT ${COLUMNS} FROM live_sessions
      WHERE client_email = ? AND status = 'active' AND started_at > ?
        AND NOT EXISTS (SELECT 1 FROM session_appointment_calls c WHERE c.session_id = live_sessions.id
          AND NOT (c.ready = 1 AND EXISTS (
            SELECT 1 FROM session_appointments a WHERE a.id = c.appointment_id AND a.revision = c.revision
              AND a.client_email = live_sessions.client_email AND a.status = 'scheduled' AND a.ends_at <= ?
          )))
      ORDER BY started_at DESC LIMIT 1
    `).bind(email.trim().toLowerCase(), now - LIVE_SESSION_MAX_AGE_SECONDS, now).first<LiveSessionRow>();
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}

/**
 * Session `id` by itself for the coach's own routes: `missing` for an unknown
 * or malformed id, `ended` for one ended or past the freshness window.
 */
export async function liveSessionState(db: D1Database, id: string | undefined, now = nowSeconds()): Promise<'missing' | 'ended' | 'active'> {
  if (!id || !SESSION_ID.test(id)) return 'missing';
  const row = await db.prepare(`SELECT ${COLUMNS} FROM live_sessions WHERE id = ?`).bind(id).first<LiveSessionRow>()
    .catch((error) => { if (isMissingTable(error)) return null; throw error; });
  if (!row) return 'missing';
  return row.status === 'active' && row.started_at > now - LIVE_SESSION_MAX_AGE_SECONDS ? 'active' : 'ended';
}

async function clientFirstName(db: D1Database, email: string): Promise<string> {
  const row = await db.prepare('SELECT name FROM clients WHERE lower(email) = ?').bind(email).first<{ name: string }>();
  return row?.name?.trim().split(/\s+/)[0] || 'Client';
}

const startSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  transcribeOnEnd: z.boolean().default(false),
  appointment: occurrence.optional(),
});

type AdminOptions = { db: D1Database; kit: RealtimeKit | null; identity?: AccessIdentity; serviceSub?: string } & Clock;

/** `POST /api/admin/live-sessions`: creates the meeting, ends the client's older sessions, and returns the coach token. */
export async function startLiveSession({
  db,
  kit,
  identity,
  serviceSub,
  request,
  branding,
  now = nowSeconds,
  newId = () => crypto.randomUUID(),
}: AdminOptions & {
  request: Request;
  branding?: Pick<CoachBranding, 'appName' | 'coachName'>;
  newId?: () => string;
}): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const parsed = startSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return json({ error: 'Invalid client or appointment' }, { status: 400 });
  if (!kit) return notConfigured();
  const { email, transcribeOnEnd, appointment } = parsed.data;
  const active = await db.prepare(`SELECT ${activeClientCondition('?1')} AS active`).bind(email).first<{ active: number }>();
  if (!active?.active) return json({ error: 'Not an active client' }, { status: 404 });

  const startedAt = now();
  const id = newId();
  const conflict = () => json({ error: 'This appointment has changed, is outside its join window or already has a call.' }, { status: 409 });
  if (appointment && !await reserveAppointment(db, email, appointment, id, startedAt)) return conflict();
  const resolvedAppName = branding?.appName?.trim() || DEFAULT_COACH_BRANDING.appName;
  const resolvedCoachName = branding?.coachName?.trim() || DEFAULT_COACH_BRANDING.coachName;
  let meetingId: string | undefined;
  try {
    meetingId = await kit.createMeeting(`${resolvedAppName} session`, transcribeOnEnd);
    const token = await kit.addCoach(meetingId, resolvedCoachName, startedAt + LIVE_SESSION_MAX_AGE_SECONDS);
    const row: LiveSessionRow = {
      id, client_email: email, meeting_id: meetingId, status: 'active',
      transcribe_on_end: transcribeOnEnd ? 1 : 0, started_at: now(), ended_at: null,
    };
    // Only a successful reservation can replace the previous call. Collect
    // exactly the rooms this transaction ended, including concurrent starts.
    const [insert, stale] = await db.batch<{ meeting_id: string }>([
      db.prepare(`
        INSERT INTO live_sessions (id, client_email, meeting_id, status, transcribe_on_end, started_at, transcript_status)
        SELECT ?2, ?3, ?4, 'active', ?5, ?1, ?6 ${appointment ? `WHERE ${reservedAppointment}` : ''}
        RETURNING meeting_id
      `).bind(row.started_at, id, email, meetingId, row.transcribe_on_end, transcribeOnEnd ? 'pending' : null),
      db.prepare(`UPDATE live_sessions SET status = 'ended', ended_at = ?1
        WHERE client_email = ?2 AND status = 'active' AND id != ?3
          AND EXISTS (SELECT 1 FROM live_sessions WHERE id = ?3) RETURNING meeting_id`).bind(startedAt, email, id),
      ...(appointment ? [releaseReservation(db, id)] : []),
    ]);
    if (!insert.results.length) {
      await kit.deactivateMeeting(meetingId);
      return conflict();
    }
    await Promise.allSettled(stale.results.map(old => kit.deactivateMeeting(old.meeting_id)));
    const body: LiveSessionStartResponse = { session: toSummary(row), token };
    return json(body, { status: 201 });
  } catch (error) {
    if (meetingId) await kit.deactivateMeeting(meetingId).catch(() => {});
    if (appointment) await releaseReservation(db, id).run().catch(() => {});
    return realtimeFailure('live-session.start-failed', '/api/admin/live-sessions', error);
  }
}

/** `POST /api/admin/live-sessions/{id}/end`: marks the row ended and closes the meeting. Ending twice is fine. */
export async function endLiveSession({ db, kit, identity, serviceSub, id, now = nowSeconds }: AdminOptions & { id: string | undefined }): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  if (!id || !SESSION_ID.test(id)) return notFound();
  const row = await db.prepare(`SELECT ${COLUMNS} FROM live_sessions WHERE id = ?`).bind(id).first<LiveSessionRow>()
    .catch((error) => { if (isMissingTable(error)) return null; throw error; });
  if (!row) return notFound();
  if (row.status === 'active') {
    row.status = 'ended';
    row.ended_at = now();
    await db.prepare("UPDATE live_sessions SET status = 'ended', ended_at = ? WHERE id = ? AND status = 'active'").bind(row.ended_at, id).run();
  }
  // Closing again is harmless, so a retried End also retries a close that failed. The row stays
  // ended either way, so no new tokens are minted while Coach OS retries.
  if (kit) {
    try {
      await kit.deactivateMeeting(row.meeting_id);
    } catch (error) {
      logEvent('live-session.deactivate-failed', { route: '/api/admin/live-sessions/[id]/end', status: 502 }, error);
      return json({ error: 'The session is ended, but the call could not be closed. Try again.', session: toSummary(row) }, { status: 502 });
    }
  }
  return json({ session: toSummary(row) });
}

type ClientOptions = { db: D1Database; kit: RealtimeKit | null; user?: { email?: string; impersonating?: boolean } } & Clock;

/** `GET /api/communication/live-sessions/active`: the signed-in client's own active session, if any. */
export async function activeLiveSession({ db, kit, user, now = nowSeconds }: ClientOptions): Promise<Response> {
  const email = user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  if (!kit) return json({ session: null, configured: false } satisfies LiveSessionActiveResponse);
  const row = await findActiveSession(db, email, now());
  const body: LiveSessionActiveResponse = { session: row ? { id: row.id, startedAt: Number(row.started_at) } : null, configured: true };
  return json(body);
}

/** `POST /api/communication/live-sessions/{id}/join`: a fresh participant token for the client's own active session. */
export async function joinLiveSession({ db, kit, user, id, request, url, now = nowSeconds }: ClientOptions & { id: string | undefined; request: Request; url: URL }): Promise<Response> {
  const originError = requireSameOrigin(request, url);
  if (originError) return originError;
  const email = user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  if (user?.impersonating) return json({ error: 'impersonating' }, { status: 403 });
  const inactive = await requireActiveClient(db, email);
  if (inactive) return inactive;
  if (!kit) return notConfigured();
  if (!id || !SESSION_ID.test(id)) return notFound();
  const row = await findActiveSession(db, email, now());
  if (!row || row.id !== id) return notFound();
  const token = await clientToken(db, kit, email, row);
  return token instanceof Response ? token : json({ token } satisfies LiveSessionJoinResponse);
}

export function waitForLiveSession({ db, kit, user, request, url, now = nowSeconds }: ClientOptions & { request: Request; url: URL }) {
  return waitForAppointment({
    db, user, request, url, now,
    issueToken: kit && (async (email, sessionId) => {
      const row = await db.prepare(`SELECT ${COLUMNS} FROM live_sessions
        WHERE id = ? AND client_email = ? AND status = 'active' AND started_at > ?`)
        .bind(sessionId, email, now() - LIVE_SESSION_MAX_AGE_SECONDS).first<LiveSessionRow>();
      return row ? clientToken(db, kit, email, row) : null;
    }),
  });
}

async function clientToken(db: D1Database, kit: RealtimeKit, email: string, row: LiveSessionRow) {
  try {
    const expiresAt = Number(row.started_at) + LIVE_SESSION_MAX_AGE_SECONDS;
    return await kit.addClient(row.meeting_id, await clientFirstName(db, email), `client-${row.id}`, expiresAt);
  } catch (error) {
    return realtimeFailure('live-session.join-failed', '/api/communication/live-sessions/[id]/join', error);
  }
}

const VALID_TRANSCRIPT_STATUSES = new Set<LiveSessionTranscriptStatus>(['pending', 'ready', 'unavailable']);

function toTranscriptItem(row: LiveSessionRow): LiveSessionTranscriptItem {
  const status = row.transcript_status;
  const transcriptStatus: LiveSessionTranscriptStatus | null =
    status === 'pending' || status === 'ready' || status === 'unavailable' ? status : null;
  return {
    ...toSummary(row),
    meetingId: row.meeting_id,
    realtimeSessionId: row.realtime_session_id ?? null,
    transcriptStatus,
  };
}

async function readBoundedRequestBytes(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > maxBytes) return null;
  if (!request.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * `POST /api/realtime/webhook`: Access-exempt Cloudflare RealtimeKit webhook (#581).
 * Verifies the RSA-SHA256 `rtk-signature` over the exact raw request bytes, and on
 * `meeting.transcript` marks the matching opted-in `live_sessions` row ready
 * with its `realtime_session_id`. Opted-out rows (`transcribe_on_end = 0`) are
 * never marked ready.
 */
export async function handleRealtimeWebhook(options: {
  db: D1Database;
  request: Request;
  publicKeyPem?: string;
  publicKeyUrl?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
}): Promise<Response> {
  const rawBytes = await readBoundedRequestBytes(options.request, MAX_WEBHOOK_BYTES);
  if (!rawBytes) {
    return json({ error: 'Webhook payload is too large' }, { status: 413 });
  }
  let authentic: boolean;
  try {
    authentic = await verifyRealtimeWebhookSignature({
      rawBody: rawBytes,
      signatureHeader: options.request.headers.get('rtk-signature'),
      publicKeyPem: options.publicKeyPem,
      publicKeyUrl: options.publicKeyUrl,
      fetchFn: options.fetchFn,
      now: options.now ? () => options.now!() * 1000 : undefined,
    });
  } catch (error) {
    logEvent('live-session.webhook-key-failed', { route: '/api/realtime/webhook', status: 503 }, error);
    return json({ error: 'RealtimeKit webhook verification is temporarily unavailable' }, { status: 503 });
  }
  if (!authentic) {
    return json({ error: 'Invalid RealtimeKit webhook signature' }, { status: 401 });
  }

  let parsed;
  try {
    parsed = parseRealtimeWebhookEvent(new TextDecoder().decode(rawBytes));
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Invalid webhook payload' }, { status: 400 });
  }
  if (parsed.kind === 'ignored') {
    return json({ ignored: true, event: parsed.event });
  }

  const row = await options.db
    .prepare(`SELECT ${TRANSCRIPT_COLUMNS} FROM live_sessions WHERE meeting_id = ? ORDER BY started_at DESC LIMIT 1`)
    .bind(parsed.meetingId)
    .first<LiveSessionRow>()
    .catch((error) => { if (isMissingTable(error)) return null; throw error; });

  if (!row) return json({ ignored: true, reason: 'unknown_meeting' });
  if (row.transcribe_on_end !== 1) return json({ ignored: true, reason: 'transcription_disabled' });
  if (row.transcript_consumed_at != null || row.transcript_status === 'unavailable') {
    return json({ updated: false, reason: 'already_resolved', liveSessionId: row.id });
  }

  await options.db
    .prepare(`
      UPDATE live_sessions
      SET realtime_session_id = ?, transcript_status = 'ready'
      WHERE id = ? AND transcribe_on_end = 1 AND transcript_consumed_at IS NULL AND (transcript_status IS NULL OR transcript_status != 'unavailable')
    `)
    .bind(parsed.realtimeSessionId, row.id)
    .run();

  return json({ updated: true, liveSessionId: row.id, realtimeSessionId: parsed.realtimeSessionId });
}

/**
 * `GET /api/admin/live-sessions?transcriptStatus=ready`: lists unconsumed live
 * sessions matching `transcriptStatus` for `coach-os-session-worker` (#581).
 */
export async function listLiveSessions({
  db,
  identity,
  serviceSub,
  url,
}: Omit<AdminOptions, 'kit'> & { url: URL }): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const statusParam = url.searchParams.get('transcriptStatus')?.trim();
  if (!statusParam || !VALID_TRANSCRIPT_STATUSES.has(statusParam as LiveSessionTranscriptStatus)) {
    return json({ error: 'transcriptStatus must be pending, ready, or unavailable' }, { status: 400 });
  }
  const rows = await db
    .prepare(`
      SELECT ${TRANSCRIPT_COLUMNS} FROM live_sessions
      WHERE transcribe_on_end = 1 AND transcript_status = ? AND transcript_consumed_at IS NULL
      ORDER BY started_at ASC LIMIT 50
    `)
    .bind(statusParam)
    .all<LiveSessionRow>()
    .catch((error) => { if (isMissingTable(error)) return { results: [] as LiveSessionRow[] }; throw error; });

  const body: LiveSessionTranscriptListResponse = {
    sessions: (rows.results ?? []).map(toTranscriptItem),
  };
  return json(body);
}

/**
 * `GET /api/admin/live-sessions/{id}/transcript`: proxies RealtimeKit's
 * `transcript.csv` for Coach OS without exposing RealtimeKit credentials (#581).
 * Surfaces R2's transient `404 NoSuchKey` as `{ code: 'NoSuchKey', retryable: true }`.
 */
export async function fetchLiveSessionTranscript({
  db,
  kit,
  identity,
  serviceSub,
  id,
}: AdminOptions & { id: string | undefined }): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  if (!kit) return notConfigured();
  if (!id || !SESSION_ID.test(id)) return json({ error: 'Live session not found' }, { status: 404 });

  const row = await db
    .prepare(`SELECT ${TRANSCRIPT_COLUMNS} FROM live_sessions WHERE id = ?`)
    .bind(id)
    .first<LiveSessionRow>()
    .catch((error) => { if (isMissingTable(error)) return null; throw error; });

  if (!row) return json({ error: 'Live session not found' }, { status: 404 });
  if (row.transcribe_on_end !== 1) return json({ error: 'Transcription was not enabled for this session' }, { status: 403 });
  if (!row.realtime_session_id || row.transcript_status !== 'ready') {
    return json({ error: 'Transcript is not ready', code: 'NotReady', retryable: true }, { status: 409 });
  }

  try {
    const fetched = await kit.fetchTranscriptCsv(row.realtime_session_id);
    if (fetched.status === 'no_such_key') {
      return json({ error: 'Transcript file is not in storage yet', code: 'NoSuchKey', retryable: true }, { status: 404 });
    }
    if (fetched.status === 'not_found') {
      return json({ error: 'Transcript file is not available', code: 'NotFound', retryable: false }, { status: 404 });
    }
    return new Response(fetched.csv, {
      status: 200,
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    return realtimeFailure('live-session.transcript-fetch-failed', '/api/admin/live-sessions/[id]/transcript', error);
  }
}

const ackTranscriptSchema = z.object({
  outcome: z.enum(['consumed', 'unavailable', 'revoked']),
});

/**
 * `POST /api/admin/live-sessions/{id}/transcript`: marks a ready transcript as
 * consumed (or unavailable/revoked) so the Coach OS poller does not re-ingest it.
 * On `revoked`, also disables `transcribe_on_end` in D1 and on the live
 * RealtimeKit meeting so Cloudflare never transcribes a mid-call revoked session.
 */
export async function acknowledgeLiveSessionTranscript({
  db,
  kit,
  identity,
  serviceSub,
  id,
  request,
  now = nowSeconds,
}: Omit<AdminOptions, 'kit'> & { kit?: RealtimeKit | null; id: string | undefined; request: Request }): Promise<Response> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  if (!id || !SESSION_ID.test(id)) return json({ error: 'Live session not found' }, { status: 404 });
  const parsed = ackTranscriptSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return json({ error: 'outcome must be consumed, unavailable, or revoked' }, { status: 400 });

  const row = await db
    .prepare(`SELECT ${TRANSCRIPT_COLUMNS} FROM live_sessions WHERE id = ?`)
    .bind(id)
    .first<LiveSessionRow>()
    .catch((error) => { if (isMissingTable(error)) return null; throw error; });
  if (!row) return json({ error: 'Live session not found' }, { status: 404 });

  const timestamp = now();
  if (parsed.data.outcome === 'consumed') {
    await db
      .prepare('UPDATE live_sessions SET transcript_consumed_at = COALESCE(transcript_consumed_at, ?) WHERE id = ?')
      .bind(timestamp, id)
      .run();
    return json({ ok: true, id, outcome: parsed.data.outcome });
  }
  if (parsed.data.outcome === 'revoked') {
    await db
      .prepare("UPDATE live_sessions SET transcribe_on_end = 0, transcript_status = 'unavailable', transcript_consumed_at = COALESCE(transcript_consumed_at, ?) WHERE id = ?")
      .bind(timestamp, id)
      .run();
    // Always patch RealtimeKit regardless of D1 `status` or `transcribe_on_end`:
    // an earlier End may have marked D1 ended while deactivation failed, or a prior
    // revoke may have cleared D1 while the RealtimeKit PATCH failed.
    let meetingUpdated = false;
    if (kit) {
      try {
        await kit.disableTranscription(row.meeting_id);
        meetingUpdated = true;
      } catch (error) {
        if (error instanceof RealtimeKitError && error.status === 404) {
          meetingUpdated = true;
        } else {
          logEvent('live-session.disable-transcription-failed', { route: '/api/admin/live-sessions/[id]/transcript', status: 502 }, error);
        }
      }
    }
    return json({ ok: true, id, outcome: parsed.data.outcome, meetingUpdated });
  }
  await db
    .prepare("UPDATE live_sessions SET transcript_status = 'unavailable', transcript_consumed_at = COALESCE(transcript_consumed_at, ?) WHERE id = ?")
    .bind(timestamp, id)
    .run();
  return json({ ok: true, id, outcome: parsed.data.outcome });
}
