import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import { daySlots, isOwnerMismatch, markKey, MARK_SIDES, OWNER_MISMATCH } from './completionMarks';
import { logEvent } from './logEvent';
import { resolveClientDashboardTarget } from './clientDashboardData';
import { requireSameOrigin } from './sameOrigin';
import { isEmptyValues, LAST_TIME_LOOKBACK_DAYS, LIMITS, prescriptionAt, type LoggedSetRecord } from './loggedSets';

/**
 * Saving and reading Logged Sets (issue #330, ADR 0046) in D1's `logged_sets`.
 * What a Logged Set is lives in `loggedSets.ts`; this module checks a client's
 * entries against the plan they were looking at, stores the latest state of
 * each, and ticks the matching Completion Mark in the same batch.
 */

export const loggedSetsRequestSchema = z.object({
  owner: z.string().max(320).optional(),
  date: z.iso.date(),
  sets: z.array(z.object({
    occurrence: z.string().min(1).max(200),
    round: z.number().int().min(1).max(50),
    side: z.enum(MARK_SIDES),
    weightLb: z.number().min(0).max(LIMITS.weightLb).nullable(),
    reps: z.number().int().min(0).max(LIMITS.reps).nullable(),
    holdSeconds: z.number().int().min(0).max(LIMITS.holdSeconds).nullable(),
    // Optional so a dashboard bundle cached before levels/RPM existed still saves.
    level: z.number().int().min(0).max(LIMITS.level).nullable().optional().transform((level) => level ?? null),
    rpm: z.number().int().min(0).max(LIMITS.rpm).nullable().optional().transform((rpm) => rpm ?? null),
    changedAt: z.iso.datetime({ offset: true }),
  })).min(1).max(300),
});

export type LoggedSetsRequest = z.infer<typeof loggedSetsRequestSchema>;

export type SaveLoggedSetsResult =
  | { status: 'saved'; saved: number }
  | { status: 'not-found' }
  | { status: 'plan-changed'; unknown: string[] };

/**
 * Upserts every Logged Set in one batch, or none. The day and slot rules are
 * the Completion Marks' (`saveCompletionMarks`): the day comes from the plan
 * the dashboard shows, and a set the day cannot hold means the plan was
 * republished under the client, so nothing is written.
 *
 * A set with any number also upserts its Completion Mark as ticked, in the
 * same batch and with the same time, so logging "did it" and "how much" cannot
 * disagree. An empty (cleared) set touches no mark: clearing numbers neither
 * unticks nor ticks, and a set already ticked keeps the time it was ticked,
 * which Coach OS reads to tell sets ticked as they went from ones ticked
 * together afterwards. Both writes land only when `changedAt` is at least the
 * stored one, and `changedAt` is stored as UTC and never past the server's
 * clock, as for marks.
 */
export async function saveLoggedSets(
  db: D1Database,
  email: string,
  request: LoggedSetsRequest,
  options: { now?: Date } = {},
): Promise<SaveLoggedSetsResult> {
  const clientEmail = email.trim().toLowerCase();
  const target = await resolveClientDashboardTarget(db, clientEmail);
  const day = target.archived ? undefined : target.clientData?.trainingPlan?.find((session) => session.date === request.date);
  if (!day) return { status: 'not-found' };

  const slots = new Map(daySlots(day).map((slot) => [markKey(slot), slot]));
  const unknown = request.sets.map(markKey).filter((key) => !slots.has(key));
  if (unknown.length) return { status: 'plan-changed', unknown };

  const now = (options.now ?? new Date()).getTime();
  const upsertSet = db.prepare(`
    INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, level, rpm, exercise_stable_id, exercise_name, changed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (client_email, workout_date, occurrence_key, round, side) DO UPDATE SET
      weight_lb = excluded.weight_lb, reps = excluded.reps, hold_seconds = excluded.hold_seconds, level = excluded.level, rpm = excluded.rpm,
      exercise_stable_id = excluded.exercise_stable_id, exercise_name = excluded.exercise_name, changed_at = excluded.changed_at
    WHERE excluded.changed_at >= logged_sets.changed_at
  `);
  const upsertMark = db.prepare(`
    INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT (client_email, workout_date, occurrence_key, round, side) DO UPDATE SET
      checked = 1, changed_at = excluded.changed_at, exercise_name = excluded.exercise_name
    WHERE excluded.changed_at >= workout_checks.changed_at AND workout_checks.checked = 0
  `);
  const statements = [];
  for (const set of request.sets) {
    const slot = slots.get(markKey(set))!;
    const changedAt = new Date(Math.min(Date.parse(set.changedAt), now)).toISOString();
    const stableId = prescriptionAt(day, slot.path)?.exerciseStableId || null;
    const weightLb = set.weightLb === null ? null : Math.round(set.weightLb * 10) / 10;
    statements.push(upsertSet.bind(
      clientEmail, request.date, set.occurrence, set.round, set.side,
      weightLb, set.reps, set.holdSeconds, set.level, set.rpm, stableId, slot.name, changedAt,
    ));
    if (!isEmptyValues(set)) {
      statements.push(upsertMark.bind(clientEmail, request.date, set.occurrence, set.round, set.side, slot.name, changedAt));
    }
  }
  await db.batch(statements);
  return { status: 'saved', saved: request.sets.length };
}

const isMissingTable = (error: unknown) => error instanceof Error && /no such table/i.test(error.message);

type Row = {
  workout_date: string; occurrence_key: string; round: number; side: string;
  weight_lb: number | null; reps: number | null; hold_seconds: number | null; level: number | null; rpm?: number | null;
  exercise_stable_id: string | null; exercise_name: string;
};

/**
 * The client's Logged Sets between two dates (inclusive). Cleared rows are left
 * out. A database without the table yet reads as none; any other failure is
 * the caller's to swallow.
 */
export async function loadLoggedSets(db: D1Database, email: string, fromDate: string, toDate: string): Promise<LoggedSetRecord[]> {
  let rows: Row[];
  try {
    const result = await db.prepare(`
      SELECT workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, level, rpm, exercise_stable_id, exercise_name
      FROM logged_sets
      WHERE client_email = ? AND workout_date BETWEEN ? AND ?
        AND (weight_lb IS NOT NULL OR reps IS NOT NULL OR hold_seconds IS NOT NULL OR level IS NOT NULL OR rpm IS NOT NULL)
      ORDER BY workout_date, occurrence_key, round, side
    `).bind(email.trim().toLowerCase(), fromDate, toDate).all<Row>();
    rows = result.results ?? [];
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
  return rows.map((row) => ({
    date: row.workout_date,
    occurrence: row.occurrence_key,
    round: Number(row.round),
    side: row.side as LoggedSetRecord['side'],
    weightLb: row.weight_lb === null ? null : Number(row.weight_lb),
    reps: row.reps === null ? null : Number(row.reps),
    holdSeconds: row.hold_seconds === null ? null : Number(row.hold_seconds),
    level: row.level === null ? null : Number(row.level),
    rpm: row.rpm === null || row.rpm === undefined ? null : Number(row.rpm),
    exerciseStableId: row.exercise_stable_id,
    exerciseName: row.exercise_name,
  }));
}


/**
 * The Logged Sets for the days the dashboard shows, plus the year before them
 * so each exercise can say what the client did last time.
 */
export async function loadLoggedSetsForPlan(db: D1Database, email: string, plan: Array<{ date: string }>): Promise<LoggedSetRecord[]> {
  const dates = plan.map((day) => day.date).filter((date) => typeof date === 'string' && date).sort();
  if (!dates.length) return [];
  const start = new Date(`${dates[0]}T00:00:00Z`);
  if (Number.isNaN(start.getTime())) return [];
  start.setUTCDate(start.getUTCDate() - LAST_TIME_LOOKBACK_DAYS);
  return loadLoggedSets(db, email, start.toISOString().slice(0, 10), dates[dates.length - 1]);
}

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

/**
 * POST /api/feedback/logged-sets. Same gate as `workoutChecksPost`: a
 * signed-in, same-origin client only, and never while impersonating.
 */
export async function loggedSetsPost(
  { db, locals, request, url }: {
    db: D1Database;
    locals: { user?: { email?: string; impersonating?: boolean } };
    request: Request;
    url: URL;
  },
): Promise<Response> {
  const email = locals.user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  const forbidden = requireSameOrigin(request, url);
  if (forbidden) return forbidden;
  if (locals.user?.impersonating) return json({ error: 'impersonating' }, { status: 403 });
  const parsed = loggedSetsRequestSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return json({ error: 'Invalid logged sets' }, { status: 400 });
  if (isOwnerMismatch(parsed.data.owner, email)) return json({ error: OWNER_MISMATCH }, { status: 401 });
  try {
    const result = await saveLoggedSets(db, email, parsed.data);
    if (result.status === 'not-found') return json({ error: 'workout-not-found' }, { status: 404 });
    if (result.status === 'plan-changed') return json({ error: 'plan-changed' }, { status: 409 });
    return json({ saved: result.saved });
  } catch (error) {
    logEvent('logged-sets.save-failed', { route: '/api/feedback/logged-sets', status: 500 }, error);
    return json({ error: 'Logged sets could not be saved' }, { status: 500 });
  }
}
