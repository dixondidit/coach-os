/**
 * The client dashboard loads its plan a few weeks at a time (issue #503).
 * `/dashboard` renders the week it opens on and the weeks either side; the
 * island fetches further weeks from `GET /api/feedback/plan-days` as the client
 * reaches them (`usePlanWeeks`), always keeping the week shown and both neighbours loaded, so
 * the rest-day bridge's six-day look back and its "next workout" read whole
 * weeks. A window also carries the first workout after it, so "next workout"
 * is right at its edge without loading the gap.
 *
 * Weeks run Sunday to Saturday, as the week strip draws them (`getWeekKeys`).
 * Date keys are `YYYY-MM-DD`; the arithmetic is on calendar days, never clocks.
 * Pure, so the island imports it; the loading itself is `dashboardPlanWindow.ts`.
 */

/** A `from`..`to` range of date keys, both ends included. */
export type PlanWindow = { from: string; to: string };

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
/** The widest range one fetch may ask for: a little over the three weeks a step needs, with room to spare. */
export const MAX_WINDOW_DAYS = 63;

/** A real calendar date in `YYYY-MM-DD` form, 1900 to 9998 (so week arithmetic stays four-digit). */
export function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_KEY.test(value) || value < '1900-01-01' || value > '9998-12-31') return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function addDays(dateKey: string, days: number): string {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** The Sunday that starts `dateKey`'s week. */
export function weekStart(dateKey: string): string {
  return addDays(dateKey, -new Date(`${dateKey}T00:00:00Z`).getUTCDay());
}

/** The week holding `dateKey` and one week either side: what the dashboard keeps loaded around the week shown. */
export function weekWindow(dateKey: string): PlanWindow {
  const start = weekStart(dateKey);
  return { from: addDays(start, -7), to: addDays(start, 13) };
}

/** The Sunday of every week that `from`..`to` touches. */
export function weekStarts(from: string, to: string): string[] {
  const starts: string[] = [];
  for (let start = weekStart(from); start <= to; start = addDays(start, 7)) starts.push(start);
  return starts;
}

