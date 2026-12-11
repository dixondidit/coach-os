import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import { daySlots, isOwnerMismatch, markKey, MARK_SIDES, OWNER_MISMATCH, type MarkSide } from './completionMarks';
import { logEvent } from './logEvent';
import { resolveClientDashboardTarget } from './clientDashboardData';
import { requireSameOrigin } from './sameOrigin';

/**
 * Saving and reading Completion Marks (issue #312, ADR 0045) in D1's
 * `workout_checks`. The shape of a mark, and which marks a day can hold, live
 * in `completionMarks.ts`; this module only checks a client's taps against the
 * plan they were looking at and stores the latest state of each.
 */

export const workoutChecksRequestSchema = z.object({
  owner: z.string().max(320).optional(),
  date: z.iso.date(),
  marks: z.array(z.object({
    occurrence: z.string().min(1).max(200),
    round: z.number().int().min(1).max(50),
    side: z.enum(MARK_SIDES),
    checked: z.boolean(),
    changedAt: z.iso.datetime({ offset: true }),
  })).min(1).max(300),
});

export type WorkoutChecksRequest = z.infer<typeof workoutChecksRequestSchema>;

export type SaveCompletionMarksResult =
  | { status: 'saved'; saved: number }
  | { status: 'not-found' }
  | { status: 'plan-changed'; unknown: string[] };

/**
 * Upserts every mark in one batch, or none. The day comes from the plan the
 * dashboard shows the client — D1 first, then the content collection — so a
 * mark is accepted only if that day can hold it; anything else means the plan
 * was republished under the client and nothing is written.
 *
 * A write lands only when its `changedAt` is at least the stored one, so a
 * delayed retry never undoes a newer tap. `changedAt` is stored as UTC ISO
 * (so string order is time order) and never later than the server's clock, so
 * a phone whose clock runs fast cannot pin a mark against later taps.
 */
export async function saveCompletionMarks(
  db: D1Database,
  email: string,
  request: WorkoutChecksRequest,
  options: { now?: Date } = {},
): Promise<SaveCompletionMarksResult> {
  const clientEmail = email.trim().toLowerCase();
  const target = await resolveClientDashboardTarget(db, clientEmail);
  const day = target.archived ? undefined : target.clientData?.trainingPlan?.find((session) => session.date === request.date);
  if (!day) return { status: 'not-found' };

  const slots = new Map(daySlots(day).map((slot) => [markKey(slot), slot]));
  const unknown = request.marks.map(markKey).filter((key) => !slots.has(key));
  if (unknown.length) return { status: 'plan-changed', unknown };

  const now = (options.now ?? new Date()).getTime();
  const statement = db.prepare(`
    INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (client_email, workout_date, occurrence_key, round, side) DO UPDATE SET
      checked = excluded.checked, changed_at = excluded.changed_at, exercise_name = excluded.exercise_name
    WHERE excluded.changed_at >= workout_checks.changed_at
  `);
  await db.batch(request.marks.map((mark) => statement.bind(
    clientEmail, request.date, mark.occurrence, mark.round, mark.side, mark.checked ? 1 : 0,
    slots.get(markKey(mark))!.name,
    new Date(Math.min(Date.parse(mark.changedAt), now)).toISOString(),
  )));
  return { status: 'saved', saved: request.marks.length };
}

const isMissingTable = (error: unknown) => error instanceof Error && /no such table/i.test(error.message);

/**
 * The client's ticked marks between two dates (inclusive), as date → markKeys.
 * Unticked rows are left out. A database without the table yet reads as no
 * marks; any other failure is the caller's to swallow.
 */
export async function loadCompletionMarks(db: D1Database, email: string, fromDate: string, toDate: string): Promise<Record<string, string[]>> {
  let rows: Array<{ workout_date: string; occurrence_key: string; round: number; side: string }>;
  try {
    const result = await db.prepare(`
      SELECT workout_date, occurrence_key, round, side FROM workout_checks
      WHERE client_email = ? AND workout_date BETWEEN ? AND ? AND checked = 1
      ORDER BY workout_date, occurrence_key, round, side
    `).bind(email.trim().toLowerCase(), fromDate, toDate).all<{ workout_date: string; occurrence_key: string; round: number; side: string }>();
    rows = result.results ?? [];
  } catch (error) {
    if (isMissingTable(error)) return {};
    throw error;
  }
  const checks: Record<string, string[]> = {};
  for (const row of rows) {
    (checks[row.workout_date] ??= []).push(markKey({ occurrence: row.occurrence_key, round: Number(row.round), side: row.side as MarkSide }));
  }
  return checks;
}

/**
 * The marks for exactly the days the dashboard is about to show: its window is
 * the earliest and latest of `plan`'s dates, so no edge-of-window day loses
 * its ticks to a timezone or month-length difference.
 */
export async function loadCompletionMarksForPlan(db: D1Database, email: string, plan: Array<{ date: string }>): Promise<Record<string, string[]>> {
  const dates = plan.map((day) => day.date).filter((date) => typeof date === 'string' && date).sort();
  if (!dates.length) return {};
  return loadCompletionMarks(db, email, dates[0], dates[dates.length - 1]);
}

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

/**
 * POST /api/feedback/workout-checks. It sits under `/api/feedback` because that
 * prefix already has a Cloudflare Access application at the edge. A signed-in,
 * same-origin client only: a dev `?impersonate=` session reads another
 * client's workout and must never write their marks.
 */
export async function workoutChecksPost(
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
  const parsed = workoutChecksRequestSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return json({ error: 'Invalid workout checks' }, { status: 400 });
  if (isOwnerMismatch(parsed.data.owner, email)) return json({ error: OWNER_MISMATCH }, { status: 401 });
  try {
    const result = await saveCompletionMarks(db, email, parsed.data);
    if (result.status === 'not-found') return json({ error: 'workout-not-found' }, { status: 404 });
    if (result.status === 'plan-changed') return json({ error: 'plan-changed' }, { status: 409 });
    return json({ saved: result.saved });
  } catch (error) {
    logEvent('workout-checks.save-failed', { route: '/api/feedback/workout-checks', status: 500 }, error);
    return json({ error: 'Workout checks could not be saved' }, { status: 500 });
  }
}
