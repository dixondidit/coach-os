import { isTimeZone } from '../../../../src/lib/clientTime';

/**
 * Calendar dates as `YYYY-MM-DD` keys. All arithmetic runs on UTC midnights, so
 * neither the hour of day nor a daylight-saving change can move a key. Only
 * `localDateKey` and `coachDay` read a clock's time zone, to name today's date:
 * `localDateKey` in the browser (#351), `coachDay` on a server whose own zone
 * may differ from the coach's (#374).
 */

const DATE_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

export const DEFAULT_COACH_TIME_ZONE = 'UTC';

/**
 * Active IANA time zone used for server-side and client-island "today" keys.
 * Reads `COACH_DEFAULT_TIME_ZONE` on Node, falls back to `data-coach-timezone`
 * on `document.documentElement` in the browser, and defaults to `'UTC'`.
 */
export function coachTimeZone(explicitZone?: string): string {
  if (explicitZone && isTimeZone(explicitZone)) return explicitZone;
  if (typeof process !== 'undefined') {
    const raw = process.env?.COACH_DEFAULT_TIME_ZONE?.trim();
    if (raw && isTimeZone(raw)) return raw;
  }
  if (typeof document !== 'undefined') {
    const raw = document.documentElement?.dataset?.coachTimezone?.trim();
    if (raw && isTimeZone(raw)) return raw;
  }
  return DEFAULT_COACH_TIME_ZONE;
}

/** True for a real calendar date written YYYY-MM-DD. */
export function isDateKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE_KEY.exec(value);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === value;
}

function utcMs(key: string): number {
  const [year, month, day] = key.split('-').map(Number);
  return Date.UTC(year!, month! - 1, day!);
}

/** The key as a Date at UTC midnight. Format it with `timeZone: 'UTC'`. */
export function dateFromKey(key: string): Date {
  return new Date(utcMs(key));
}

export function addDaysToKey(key: string, days: number): string {
  return new Date(utcMs(key) + days * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Sunday .. 6 = Saturday. */
export function weekdayOf(key: string): number {
  return new Date(utcMs(key)).getUTCDay();
}

/** 0 = Monday .. 6 = Sunday: the day's column in a Monday-to-Sunday week. */
export function weekIndexOf(key: string): number {
  return (weekdayOf(key) + 6) % 7;
}

/** The Monday on or before a calendar date: the start of Build's Monday-to-Sunday week. */
export function weekStartOf(key: string): string {
  return addDaysToKey(key, -weekIndexOf(key));
}

/** True for a real calendar date that is a Monday, the only valid `weekStart`. */
export function isWeekStartKey(value: unknown): value is string {
  return isDateKey(value) && weekdayOf(value) === 1;
}

/** The calendar date `date` falls on in the runtime's local time zone. */
export function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Calendar date (`YYYY-MM-DD`) in the coach's configured time zone, whatever zone the host runs in. */
export function coachDay(now: Date = new Date(), timeZone?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: coachTimeZone(timeZone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * The Monday Build opens a saved `weekStart` on. Before #351 Build could save a
 * shifted week: a Tuesday from the evening bug, a Sunday from the March
 * daylight-saving change, and one more day earlier each time such a draft was
 * reopened and moved across March again. The nearest Monday holds most of its
 * days; Build stages the rest. A Monday is its own week start.
 */
export function savedWeekStart(key: string): string {
  const index = weekIndexOf(key);
  return addDaysToKey(key, index <= 3 ? -index : 7 - index);
}

