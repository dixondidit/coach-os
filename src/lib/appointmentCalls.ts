import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import { activeClientCondition, requireActiveClient } from './activeClient';
import { clientAppointment } from './appointments';
import { JOIN_EARLY_SECONDS, joinWindowOpen, WAIT_SECONDS } from './appointmentTime';
import { isLibraryServiceIdentity, type AccessIdentity } from './libraryServiceAuth';
import { requireSameOrigin } from './sameOrigin';

export const occurrence = z.object({ id: z.uuid(), revision: z.number().int().positive() }).strict();
type Occurrence = z.infer<typeof occurrence>;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const expired = () => json({ error: 'This waiting room has closed. Check your schedule and join again.' }, 409);

// The same guard runs in the write itself. A move can race a heartbeat,
// meeting creation or the final handoff after the browser has joined silently.
const current = `EXISTS (
  SELECT 1 FROM session_appointments a
  WHERE a.id = session_appointment_calls.appointment_id AND a.revision = session_appointment_calls.revision
    AND a.client_email = session_appointment_calls.client_email AND a.status = 'scheduled'
    AND a.starts_at <= ?1 + ${JOIN_EARLY_SECONDS} AND a.ends_at > ?1
)`;

// Reserve before making either provider request. The reservation times out if
// the Worker disappears. Once published, only ending the call frees the slot.
export async function reserveAppointment(db: D1Database, email: string, slot: Occurrence, sessionId: string, now: number) {
  return db.prepare(`INSERT INTO session_appointment_calls (appointment_id, revision, client_email, session_id, starting_until)
    SELECT id, revision, client_email, ?5, ?1 + 45 FROM session_appointments
    WHERE client_email = ?2 AND id = ?3 AND revision = ?4 AND status = 'scheduled'
      AND starts_at <= ?1 + ${JOIN_EARLY_SECONDS} AND ends_at > ?1
    ON CONFLICT(appointment_id, revision) DO UPDATE SET
      session_id = excluded.session_id, starting_until = excluded.starting_until, ready = 0
    WHERE starting_until <= ?1 AND NOT EXISTS (
      SELECT 1 FROM live_sessions s WHERE s.id = session_appointment_calls.session_id AND s.status = 'active'
    ) RETURNING session_id`).bind(now, email, slot.id, slot.revision, sessionId).first();
}

export function releaseReservation(db: D1Database, sessionId: string) {
  return db.prepare('UPDATE session_appointment_calls SET starting_until = 0 WHERE session_id = ?').bind(sessionId);
}

export const reservedAppointment = `EXISTS (
  SELECT 1 FROM session_appointment_calls WHERE session_id = ?2 AND starting_until > ?1 AND ${current}
)`;

// The coach has actually joined and Coach OS has pinned recording consent.
// Creating a provider room alone must never turn on a waiting client's media.
export async function readyAppointment({ db, identity, serviceSub, request, now = Math.floor(Date.now() / 1000) }: {
  db: D1Database; identity?: AccessIdentity; serviceSub?: string; request: Request; now?: number;
}) {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, 401);
  const parsed = z.object({ sessionId: z.uuid() }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: 'Invalid session' }, 400);
  const row = await db.prepare(`UPDATE session_appointment_calls SET ready = 1
    WHERE session_id = ?2 AND ${current} AND EXISTS (
      SELECT 1 FROM live_sessions WHERE id = ?2 AND status = 'active'
    ) RETURNING session_id`).bind(now, parsed.data.sessionId).first();
  return row ? json({ ok: true }) : expired();
}

const waitSchema = occurrence.extend({
  waitId: z.uuid(),
  action: z.enum(['enter', 'refresh', 'leave', 'connect']),
  sessionId: z.uuid().optional(),
});

type WaitOptions = {
  db: D1Database;
  user?: { email?: string; impersonating?: boolean };
  request: Request;
  url: URL;
  now?: () => number;
  issueToken: ((email: string, sessionId: string) => Promise<string | Response | null>) | null;
};

export async function waitForAppointment({ db, user, request, url, now = () => Math.floor(Date.now() / 1000), issueToken }: WaitOptions) {
  const originError = requireSameOrigin(request, url);
  if (originError) return originError;
  const email = user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, 401);
  if (user?.impersonating) return json({ error: 'Forbidden' }, 403);
  const parsed = waitSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: 'Invalid appointment' }, 400);
  const { action, id, revision, waitId, sessionId } = parsed.data;
  const owner = 'client_email = ?2 AND appointment_id = ?3 AND revision = ?4 AND wait_id = ?5';
  if (action === 'leave') {
    await db.prepare(`UPDATE session_appointment_calls SET wait_until = ?1, wait_id = NULL WHERE ${owner}`)
      .bind(0, email, id, revision, waitId).run();
    return json({ ok: true });
  }
  if (!issueToken) return json({ error: 'Live sessions are unavailable.' }, 503);
  const inactive = await requireActiveClient(db, email);
  if (inactive) return inactive;
  const slot = await clientAppointment(db, email, id);
  if (!slot) return json({ error: 'Appointment not found.' }, 404);
  const time = now();
  if (slot.revision !== revision || !joinWindowOpen(slot, time)) return expired();

  const matching = `${owner} AND wait_until > ?1 AND ready = 1 AND session_id = ?6 AND ${current}
    AND ${activeClientCondition('?2')} AND EXISTS (
      SELECT 1 FROM live_sessions s WHERE s.id = ?6 AND s.status = 'active' AND s.client_email = ?2
    )`;
  if (action === 'connect') {
    if (!sessionId) return expired();
    const connected = await db.prepare(`UPDATE session_appointment_calls SET wait_until = 0, wait_id = NULL
      WHERE ${matching} RETURNING session_id`).bind(time, email, id, revision, waitId, sessionId).first();
    return connected ? json({ ok: true }) : expired();
  }

  // Only a new Join tap may replace a tab. A suspended tab's refresh cannot
  // revive an expired wait or take over from the new tab.
  const until = Math.min(time + WAIT_SECONDS, slot.endsAt);
  const write = action === 'enter'
    ? `INSERT INTO session_appointment_calls (client_email, appointment_id, revision, wait_id, wait_until)
       SELECT client_email, id, revision, ?5, ?6 FROM session_appointments
       WHERE client_email = ?2 AND id = ?3 AND revision = ?4 AND status = 'scheduled' AND ends_at > ?1
       ON CONFLICT(appointment_id, revision) DO UPDATE SET wait_id = excluded.wait_id, wait_until = excluded.wait_until`
    : `UPDATE session_appointment_calls SET wait_until = ?6 WHERE ${owner} AND wait_until > ?1 AND ${current}`;
  const row = await db.prepare(`${write} RETURNING session_id, ready`)
    .bind(time, email, id, revision, waitId, until).first<{ session_id: string | null; ready: number }>();
  if (!row) return expired();
  const expiresIn = until - time;
  if (!row.ready || !row.session_id) return json({ expiresIn });
  const token = await issueToken(email, row.session_id);
  // An earlier room for this slot was closed. Wait for its replacement,
  // never the client's newest room from another start.
  if (token === null) return json({ expiresIn });
  if (token instanceof Response) return token;
  // Do not hand out even a silent connection if the wait ended while the
  // provider was minting the token. 'connect' repeats this after SDK setup.
  const valid = await db.prepare(`SELECT 1 FROM session_appointment_calls WHERE ${matching}`)
    .bind(now(), email, id, revision, waitId, row.session_id).first();
  return valid ? json({ expiresIn, sessionId: row.session_id, token }) : expired();
}
