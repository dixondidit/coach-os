import type { D1Database } from '@cloudflare/workers-types';
import { requireSameOrigin } from './sameOrigin';
import { activeClientCondition, requireActiveClient } from './activeClient';
import { logEvent } from './logEvent';
import { isLibraryServiceIdentity, type AccessIdentity } from './libraryServiceAuth';
import {
  sessionPublicationPayloadSchema,
  type PublishedSessionRecap,
  type SessionPublicationPayload,
  type SessionPublicationReceipt,
} from './sessionPublication';

type PublicationRow = {
  publication_id: string;
  session_id: string;
  client_email: string;
  revision: number;
  payload: string;
  published_at: number;
};

type OwnerRow = { session_id: string; client_email: string };

export class SessionPublicationError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, {
  ...init,
  headers: { ...init.headers, 'Cache-Control': 'private, no-store' },
});

export async function readBoundedJson(request: Request, maxBytes = 512 * 1024): Promise<unknown> {
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new SessionPublicationError('Request body too large', 413);
  if (!request.body) throw new SessionPublicationError('Invalid JSON request body');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel();
        throw new SessionPublicationError('Request body too large', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new SessionPublicationError('Invalid JSON request body'); }
}

async function requireClient(db: D1Database, email: string) {
  if (!await db.prepare('SELECT 1 AS found FROM client_plans WHERE email = ?').bind(email).first()) {
    throw new SessionPublicationError('Client not found', 404);
  }
}

const receipt = (row: PublicationRow): SessionPublicationReceipt => ({
  publicationId: row.publication_id,
  sessionId: row.session_id,
  clientEmail: row.client_email,
  revision: row.revision,
  publishedAt: row.published_at,
});

const canonicalPayload = (payload: SessionPublicationPayload) => JSON.stringify(payload);

async function publicationById(db: D1Database, publicationId: string) {
  return db.prepare(`SELECT publication_id, session_id, client_email, revision, payload, published_at
    FROM session_recap_publications WHERE publication_id = ?`)
    .bind(publicationId).first<PublicationRow>();
}

async function publicationAtRevision(db: D1Database, sessionId: string, revision: number) {
  return db.prepare(`SELECT publication_id, session_id, client_email, revision, payload, published_at
    FROM session_recap_publications WHERE session_id = ? AND revision = ?`)
    .bind(sessionId, revision).first<PublicationRow>();
}

async function publicationOwner(db: D1Database, sessionId: string) {
  return db.prepare('SELECT session_id, client_email FROM session_recap_sessions WHERE session_id = ?')
    .bind(sessionId).first<OwnerRow>();
}

async function highestRevision(db: D1Database, sessionId: string) {
  const row = await db.prepare('SELECT MAX(revision) AS revision FROM session_recap_publications WHERE session_id = ?')
    .bind(sessionId).first<{ revision: number | null }>();
  return row?.revision ?? null;
}

function classifyExisting(payload: SessionPublicationPayload, encoded: string, existing: PublicationRow | null) {
  if (!existing) return null;
  if (existing.session_id !== payload.sessionId || existing.client_email !== payload.clientEmail) {
    throw new SessionPublicationError('Publication identity belongs to another client or session', 409);
  }
  if (existing.payload !== encoded) throw new SessionPublicationError('Publication revision already has different content', 409);
  return receipt(existing);
}

export async function publishSessionRecap(
  db: D1Database,
  input: unknown,
  now = Date.now(),
): Promise<SessionPublicationReceipt> {
  return (await storeSessionRecap(db, input, now)).receipt;
}

// `created` is false when the publication was already stored (a retry) or lost a race to an identical one.
async function storeSessionRecap(db: D1Database, input: unknown, now: number): Promise<{ receipt: SessionPublicationReceipt; created: boolean }> {
  const parsed = sessionPublicationPayloadSchema.safeParse(input);
  if (!parsed.success) throw new SessionPublicationError('Invalid session publication payload');
  const payload = parsed.data;
  const encoded = canonicalPayload(payload);

  const duplicate = classifyExisting(payload, encoded, await publicationById(db, payload.publicationId));
  if (duplicate) return { receipt: duplicate, created: false };

  const owner = await publicationOwner(db, payload.sessionId);
  if (owner && owner.client_email !== payload.clientEmail) {
    throw new SessionPublicationError('Session belongs to another client', 409);
  }
  if (await publicationAtRevision(db, payload.sessionId, payload.revision)) {
    throw new SessionPublicationError('Session revision already has a different publication identity', 409);
  }
  const currentRevision = await highestRevision(db, payload.sessionId);
  if (currentRevision !== null && payload.revision < currentRevision) {
    throw new SessionPublicationError('Publication revision is stale', 409);
  }

  const results = await db.batch([
    db.prepare(`INSERT INTO session_recap_sessions (session_id, client_email)
      VALUES (?, ?) ON CONFLICT DO NOTHING`).bind(payload.sessionId, payload.clientEmail),
    db.prepare(`INSERT INTO session_recap_publications
      (publication_id, revision, session_id, client_email, payload, published_at)
      SELECT ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM session_recap_sessions
        WHERE session_id = ? AND client_email = ?
      ) AND NOT EXISTS (
        SELECT 1 FROM session_recap_publications
        WHERE publication_id = ? OR (session_id = ? AND revision >= ?)
      )`).bind(
        payload.publicationId, payload.revision, payload.sessionId, payload.clientEmail, encoded, now,
        payload.sessionId, payload.clientEmail,
        payload.publicationId, payload.sessionId, payload.revision,
      ),
  ]);

  if ((results[1]?.meta.changes ?? 0) > 0) {
    return { receipt: { publicationId: payload.publicationId, sessionId: payload.sessionId, clientEmail: payload.clientEmail, revision: payload.revision, publishedAt: now }, created: true };
  }

  // A concurrent request may have won between validation and the batch. Re-read
  // durable state so retries converge and conflicts retain their exact meaning.
  const concurrentDuplicate = classifyExisting(payload, encoded, await publicationById(db, payload.publicationId));
  if (concurrentDuplicate) return { receipt: concurrentDuplicate, created: false };
  const durableOwner = await publicationOwner(db, payload.sessionId);
  if (durableOwner && durableOwner.client_email !== payload.clientEmail) {
    throw new SessionPublicationError('Session belongs to another client', 409);
  }
  if (await publicationAtRevision(db, payload.sessionId, payload.revision)) {
    throw new SessionPublicationError('Session revision already has a different publication identity', 409);
  }
  throw new SessionPublicationError('Publication revision is stale', 409);
}

export async function getSessionPublicationReceipt(db: D1Database, email: string, publicationId: string) {
  const row = await db.prepare(`SELECT publication_id, session_id, client_email, revision, payload, published_at
    FROM session_recap_publications WHERE client_email = ? AND publication_id = ?
    LIMIT 1`).bind(email, publicationId).first<PublicationRow>();
  return row ? receipt(row) : null;
}

// Preserve the old list-wide cutoff. New reads apply only to the revision on screen.
const currentPublication = `FROM session_recap_publications p
  WHERE p.client_email = ?1 AND (${activeClientCondition('?1')})
    AND p.revision = (SELECT MAX(latest.revision) FROM session_recap_publications latest WHERE latest.session_id = p.session_id)`;
const unreadPublication = `p.published_at > COALESCE((SELECT MAX(session_recaps_read_at) FROM clients WHERE lower(email) = ?1), 0)
  AND NOT EXISTS (SELECT 1 FROM session_recap_reads r WHERE r.publication_id = p.publication_id)`;

export async function getPublishedSessionRecaps(db: D1Database, email: string, latestOnly = false): Promise<PublishedSessionRecap[]> {
  const result = await db.prepare(`SELECT p.publication_id, p.session_id, p.client_email, p.revision, p.payload, p.published_at,
    (${unreadPublication}) AS unread
    ${currentPublication}
    ORDER BY json_extract(p.payload, '$.date') DESC, p.published_at DESC, p.session_id ASC${latestOnly ? ' LIMIT 1' : ''}`).bind(email).all<PublicationRow & { unread: number }>();
  return result.results.map((row) => {
    const payload = sessionPublicationPayloadSchema.parse(JSON.parse(row.payload));
    const { clientEmail: _privateScope, ...visible } = payload;
    return { ...visible, publishedAt: row.published_at, unread: Boolean(row.unread) };
  });
}

/** Only the first client-facing next step from the newest recap belongs on the workout page. */
export async function latestCoachNote(db: D1Database, email: string) {
  const [latest] = await getPublishedSessionRecaps(db, email.trim().toLowerCase(), true);
  const step = latest?.recap.nextSteps.split('\n', 1)[0].replace(/^[-*] /, '').replace(/\*\*([^*]+)\*\*|\*([^*]+)\*/g, '$1$2').trim();
  if (!step) return null;
  return { sessionId: latest.sessionId, date: latest.date, text: step.length > 240 ? step.slice(0, 239).trimEnd() + '…' : step };
}

export async function unreadSessionRecapCount(db: D1Database, email: string): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS unread ${currentPublication} AND ${unreadPublication}`)
    .bind(email.trim().toLowerCase()).first<{ unread: number }>();
  return Number(row?.unread ?? 0);
}

export async function sessionPublicationRead({ db, request, url, user }: {
  db: D1Database;
  request: Request;
  url: URL;
  user?: { email?: string; impersonating?: boolean };
}) {
  const email = user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  const forbidden = requireSameOrigin(request, url);
  if (forbidden) return forbidden;
  if (user?.impersonating) return json({ error: 'Read only' }, { status: 403 });
  const inactive = await requireActiveClient(db, email);
  if (inactive) return inactive;
  try {
    const parsed = sessionPublicationPayloadSchema.pick({ publicationId: true }).safeParse(await readBoundedJson(request, 1024));
    if (!parsed.success) throw new SessionPublicationError('Invalid publication id');
    await db.prepare(`INSERT OR IGNORE INTO session_recap_reads (publication_id, read_at)
      SELECT publication_id, ? FROM session_recap_publications
      WHERE publication_id = ? AND client_email = ?`).bind(Date.now(), parsed.data.publicationId, email).run();
    return json({ unread: await unreadSessionRecapCount(db, email) });
  } catch (error) { return sessionPublicationErrorResponse(error); }
}

export async function sessionPublicationAdminGet(options: {
  db: D1Database;
  identity?: AccessIdentity;
  serviceSub?: string;
  url: URL;
}) {
  if (!isLibraryServiceIdentity(options.identity, options.serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = options.url.searchParams.get('email')?.trim().toLowerCase();
  const publicationId = options.url.searchParams.get('id')?.trim();
  if (!email) return json({ error: 'Missing email' }, { status: 400 });
  if (!publicationId) return json({ error: 'Missing publication id' }, { status: 400 });
  try {
    await requireClient(options.db, email);
    return json({ receipt: await getSessionPublicationReceipt(options.db, email, publicationId) });
  } catch (error) { return sessionPublicationErrorResponse(error); }
}

export async function sessionPublicationAdminPost(options: {
  db: D1Database;
  identity?: AccessIdentity;
  serviceSub?: string;
  request: Request;
  // Called once with the client's email when a new publication is stored, not on retries.
  onPublished?: (clientEmail: string) => void;
}) {
  if (!isLibraryServiceIdentity(options.identity, options.serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const body = await readBoundedJson(options.request);
    const parsed = sessionPublicationPayloadSchema.safeParse(body);
    if (!parsed.success) throw new SessionPublicationError('Invalid session publication payload');
    await requireClient(options.db, parsed.data.clientEmail);
    const { receipt, created } = await storeSessionRecap(options.db, parsed.data, Date.now());
    if (created) options.onPublished?.(receipt.clientEmail);
    return json({ receipt });
  } catch (error) { return sessionPublicationErrorResponse(error); }
}

export async function sessionPublicationClientGet(options: { db: D1Database; identity?: AccessIdentity }) {
  const email = typeof options.identity?.email === 'string' ? options.identity.email.trim().toLowerCase() : '';
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  try {
    const sessions = await getPublishedSessionRecaps(options.db, email);
    if (!sessions.length) return json({ sessions });
    const days = await options.db.prepare(`SELECT json_extract(day.value, '$.date') AS date
      FROM client_plans plan, json_each(CASE WHEN json_valid(plan.data) THEN plan.data END, '$.trainingPlan') day
      WHERE plan.email = ? AND day.type = 'object'`).bind(email).all<{ date: string }>();
    const dates = new Set(days.results.map(day => day.date));
    return json({ sessions: sessions.map(session => ({ ...session, hasWorkout: dates.has(session.date) })) });
  }
  catch (error) { return sessionPublicationErrorResponse(error); }
}

export function sessionPublicationErrorResponse(error: unknown) {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (error instanceof SessionPublicationError) return Response.json({ error: error.message }, { status: error.status, headers });
  // Never send or log the request body or the error's message: it is
  // client-authored health context. The error's class is enough to triage.
  logEvent('session-publication.failed', { status: 500, errorName: error instanceof Error ? error.name : typeof error });
  return Response.json({ error: 'Session publication request failed' }, { status: 500, headers });
}
