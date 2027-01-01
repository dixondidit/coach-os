import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import { activeClientCondition, requireActiveClient } from './activeClient';
import { appointmentClock, type Appointment, type AppointmentWindow } from './appointmentTime';
import { isTimeZone } from './clientTime';
import { isLibraryServiceIdentity, type AccessIdentity } from './libraryServiceAuth';
import { logEvent } from './logEvent';
import { addDays, isDateKey } from './planWeeks';

const windowColumns = `id, client_email AS clientEmail, starts_at AS startsAt, ends_at AS endsAt, status, revision`;
const columns = `${windowColumns}, time_zone AS timeZone, series_id AS seriesId, series_index AS seriesIndex,
  series_length AS seriesLength, exception`;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
const notFound = () => json({ error: 'Appointment not found.' }, 404);
const stale = () => json({ error: 'The schedule changed. Reload the week and try again.' }, 409);
const nowSeconds = () => Math.floor(Date.now() / 1000);
type Context = { db: D1Database; identity?: AccessIdentity; now?: number };
type AdminContext = Context & { serviceSub?: string };

function unavailable(error: unknown) {
  logEvent('appointments.failed', { status: 503 }, error);
  return json({ error: 'Schedule unavailable. Try again in a moment.' }, 503);
}

export function clientAppointment(db: D1Database, email: string, id: string) {
  return db.prepare(`SELECT ${windowColumns} FROM session_appointments
    WHERE client_email = ? AND id = ?`).bind(email, id).first<AppointmentWindow>();
}

export async function clientAppointments({ db, identity, url, now = nowSeconds(), configured = false }:
  Context & { url: URL; configured?: boolean }) {
  const email = typeof identity?.email === 'string' ? identity.email.trim().toLowerCase() : '';
  if (!email) return json({ error: 'Unauthorized' }, 401);
  const inactive = await requireActiveClient(db, email);
  if (inactive) return inactive;
  try {
    const id = url.searchParams.get('id');
    if (id !== null) {
      const appointment = await clientAppointment(db, email, id);
      return appointment ? json({ appointment }) : notFound();
    }
    const { results } = await db.prepare(`SELECT ${windowColumns} FROM session_appointments
      WHERE client_email = ? AND status = 'scheduled' AND ends_at > ? ORDER BY starts_at LIMIT 8`)
      .bind(email, now).all<AppointmentWindow>();
    return json({ appointments: results, now, configured });
  } catch (error) { return unavailable(error); }
}

export async function adminAppointments({ db, identity, serviceSub, url, timeZone, now = nowSeconds() }:
  AdminContext & { url: URL; timeZone: string }) {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, 401);
  try {
    const id = url.searchParams.get('id');
    if (id !== null) {
      const appointment = await db.prepare(`SELECT ${columns} FROM session_appointments WHERE id = ?`).bind(id).first<Appointment>();
      return appointment ? json({ appointment }) : notFound();
    }
    const week = url.searchParams.get('week');
    if (week !== null) {
      if (!isDateKey(week)) return json({ error: 'Invalid week.' }, 400);
      // Pad by a day at either end, then use calendar dates in the coach's zone.
      // This also covers weeks when local midnight itself is skipped.
      const start = Date.parse(`${week}T00:00:00Z`) / 1000;
      const { results } = await db.prepare(`SELECT ${columns} FROM session_appointments
        WHERE starts_at >= ? AND starts_at < ? ORDER BY starts_at`).bind(start - 86400, start + 8 * 86400).all<Appointment>();
      const clock = appointmentClock(timeZone);
      const end = addDays(week, 7);
      return json({ appointments: results.filter(row => {
        const { date } = clock.local(row.startsAt);
        return date >= week && date < end;
      }) });
    }
    const email = url.searchParams.get('email')?.trim().toLowerCase() ?? null;
    const { results } = await db.prepare(`SELECT a.*, coalesce(c.wait_until > ?1, 0) AS waiting, s.id AS liveSessionId
      FROM (SELECT ${columns} FROM session_appointments
        WHERE status = 'scheduled' AND ends_at > ?1 AND (?2 IS NULL OR client_email = ?2) ORDER BY starts_at LIMIT 5) a
      LEFT JOIN session_appointment_calls c ON c.appointment_id = a.id AND c.revision = a.revision AND c.client_email = a.clientEmail
      LEFT JOIN live_sessions s ON s.id = c.session_id AND s.status = 'active'
      ORDER BY a.startsAt`).bind(now, email).all<Appointment>();
    // Look one slot past the usual four so a manual discussion date cannot
    // mistake the first of two same-day sessions for a unique match.
    if (results.length === 5) {
      const clock = appointmentClock(timeZone);
      if (!email || clock.local(results[3]!.startsAt).date !== clock.local(results[4]!.startsAt).date) results.pop();
    }
    return json({ appointments: results, now });
  } catch (error) { return unavailable(error); }
}

const base = {
  requestId: z.uuid(),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
};
const slot = {
  date: z.string().refine(isDateKey),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().trim().refine(isTimeZone),
  minutes: z.number().int().min(1).max(1440),
};
const edit = {
  ...base, id: z.uuid(), revision: z.number().int().positive(), scope: z.enum(['single', 'future']),
};
const commandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), ...base, ...slot, count: z.number().int().min(1).max(52) }).strict(),
  z.object({ action: z.literal('move'), ...edit, ...slot }).strict(),
  z.object({ action: z.literal('cancel'), ...edit }).strict(),
]);
type Command = z.infer<typeof commandSchema>;

async function changes(db: D1Database, command: Command, now: number): Promise<Appointment[] | Response> {
  let rows: Appointment[];
  if (command.action === 'create') {
    const seriesId = command.count > 1 ? crypto.randomUUID() : null;
    rows = Array.from({ length: command.count }, (_, seriesIndex) => ({
      id: crypto.randomUUID(), clientEmail: command.email, status: 'scheduled',
      seriesId, seriesIndex, seriesLength: command.count, exception: 0, revision: 0,
      startsAt: 0, endsAt: 0, timeZone: command.timeZone,
    }));
  } else {
    const selected = await db.prepare(`SELECT ${columns} FROM session_appointments WHERE id = ? AND client_email = ?`)
      .bind(command.id, command.email).first<Appointment>();
    if (!selected) return notFound();
    if (selected.revision !== command.revision || selected.status !== 'scheduled') return stale();
    if (selected.startsAt <= now) return json({ error: 'This appointment has already started.' }, 409);
    rows = [selected];
    if (command.scope === 'future') {
      if (!selected.seriesId) return json({ error: 'This is a one-off appointment.' }, 400);
      const later = await db.prepare(`SELECT ${columns} FROM session_appointments
        WHERE series_id = ? AND series_index > ? AND exception = 0 AND status = 'scheduled' AND starts_at > ?
        ORDER BY series_index`).bind(selected.seriesId, selected.seriesIndex, now).all<Appointment>();
      rows.push(...later.results);
    } else if (selected.seriesId) {
      selected.exception = 1;
    }
  }

  if (command.action === 'cancel') return rows.map(row => ({ ...row, status: 'cancelled' }));
  const clock = appointmentClock(command.timeZone);
  const first = rows[0]!.seriesIndex;
  for (const row of rows) {
    // Count skipped exceptions as weeks, even if an exception moved to another day.
    const date = addDays(command.date, (row.seriesIndex - first) * 7);
    const start = clock.instant(date, command.time);
    if (start === null) return json({ error: `${date} at ${command.time} is skipped or repeated in ${command.timeZone}. Choose another time.` }, 400);
    if (start <= now) return json({ error: 'Choose a future start time.' }, 400);
    row.startsAt = start;
    row.endsAt = start + command.minutes * 60;
    row.timeZone = command.timeZone;
  }
  return rows;
}

// Half-open intervals allow back-to-back appointments. Exclude the entire set
// being moved, including when a series shifts into its own former time slots.
const proposed = `WITH proposed AS (
  SELECT value ->> 'id' AS id, value ->> 'revision' AS revision, value ->> 'status' AS status,
    value ->> 'startsAt' AS start, value ->> 'endsAt' AS end FROM json_each(?1)
)`;
const conflict = `SELECT a.starts_at AS startsAt, a.client_email AS clientEmail
  FROM proposed p JOIN session_appointments a ON a.starts_at < p.end AND a.ends_at > p.start
  WHERE p.status = 'scheduled' AND a.status = 'scheduled' AND a.id NOT IN (SELECT id FROM proposed)`;

async function save(db: D1Database, command: Command, now: number) {
  const payload = JSON.stringify(command);
  const receipt = async () => {
    const prior = await db.prepare('SELECT payload, appointment_id AS id FROM session_appointment_requests WHERE request_id = ?')
      .bind(command.requestId).first<{ payload: string; id: string }>();
    if (!prior) return null;
    return prior.payload === payload ? json({ id: prior.id }) : json({ error: 'Request ID already used.' }, 409);
  };
  const previous = await receipt();
  if (previous) return previous;
  // An archived client's existing slots still need to be releasable.
  const cancelling = command.action === 'cancel';
  if (!cancelling) {
    const inactive = await requireActiveClient(db, command.email);
    if (inactive) return inactive;
  }
  const rows = await changes(db, command, now);
  if (rows instanceof Response) return await receipt() ?? rows;

  const snapshot = JSON.stringify(rows);
  const attempt = crypto.randomUUID();
  const id = rows[0]!.id;
  // D1 executes the batch as one transaction. Only the attempt that records a
  // receipt with every revision still current and every slot free can write.
  const [result] = await db.batch([
    db.prepare(`${proposed}
      INSERT INTO session_appointment_requests (client_email, request_id, attempt_id, payload, appointment_id)
      SELECT ?2, ?3, ?4, ?5, ?6
      WHERE ${cancelling ? '1' : activeClientCondition('?2')}
        AND NOT EXISTS (
          SELECT 1 FROM proposed p LEFT JOIN session_appointments a ON a.id = p.id
          WHERE p.revision != coalesce(a.revision, 0)
        )
        AND NOT EXISTS (${conflict})
      ON CONFLICT(request_id) DO NOTHING RETURNING request_id`)
      .bind(snapshot, command.email, command.requestId, attempt, payload, id),
    db.prepare(`INSERT INTO session_appointments
      (id, client_email, starts_at, ends_at, time_zone, status, series_id, series_index, series_length, exception, revision)
      SELECT value ->> 'id', value ->> 'clientEmail', value ->> 'startsAt', value ->> 'endsAt', value ->> 'timeZone',
        value ->> 'status', value ->> 'seriesId', value ->> 'seriesIndex', value ->> 'seriesLength',
        value ->> 'exception', (value ->> 'revision') + 1
      FROM json_each(?) WHERE EXISTS (
        SELECT 1 FROM session_appointment_requests WHERE request_id = ? AND attempt_id = ?
      )
      ON CONFLICT(id) DO UPDATE SET starts_at = excluded.starts_at, ends_at = excluded.ends_at,
        time_zone = excluded.time_zone, status = excluded.status, exception = excluded.exception, revision = excluded.revision`)
      .bind(snapshot, command.requestId, attempt),
  ]);
  if (result.results.length) return json({ id });
  const replay = await receipt();
  if (replay) return replay;
  const overlap = await db.prepare(`${proposed} ${conflict} ORDER BY a.starts_at LIMIT 1`).bind(snapshot).first();
  return overlap ? json({ error: 'Overlaps another appointment.', conflict: overlap }, 409) : stale();
}

export async function writeAppointments({ db, identity, serviceSub, request, now = nowSeconds() }: AdminContext & { request: Request }) {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, 401);
  const parsed = commandSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: 'Check the client, date, time, time zone and duration.' }, 400);
  try { return await save(db, parsed.data, now); }
  catch (error) { return unavailable(error); }
}
