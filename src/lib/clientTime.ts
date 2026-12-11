// A client's local calendar, for work the server does on their behalf (the
// reminder cron, #406). The dashboard picks "today" by the browser's own date
// (#351), so the server has to read the clock in the zone that browser
// reported.

/** Generic default zone when neither tenant config nor client browser supplies one. */
export const DEFAULT_CLIENT_TIME_ZONE = 'UTC';

/** True for a zone name this runtime's Intl knows, such as `Europe/London`. */
export function isTimeZone(zone: string) {
  if (!zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Resolve configured default time zone (`COACH_DEFAULT_TIME_ZONE`), falling back to `UTC`. */
export function resolveDefaultTimeZone(env?: { COACH_DEFAULT_TIME_ZONE?: string }): string {
  const configured = env?.COACH_DEFAULT_TIME_ZONE?.trim()
    || (typeof process !== 'undefined' ? process.env?.COACH_DEFAULT_TIME_ZONE?.trim() : undefined);
  return configured && isTimeZone(configured) ? configured : DEFAULT_CLIENT_TIME_ZONE;
}

/** The stored zone when it is usable, otherwise the configured default zone (`UTC` in OSS). */
export function clientTimeZone(
  stored: string | null | undefined,
  defaultZone: string = resolveDefaultTimeZone(),
) {
  const fallback = isTimeZone(defaultZone) ? defaultZone : DEFAULT_CLIENT_TIME_ZONE;
  return stored && isTimeZone(stored) ? stored : fallback;
}

/**
 * The wall clock in `zone` at `now`: the `YYYY-MM-DD` date the dashboard would
 * call today, the hour (0–23), and how many seconds are left until local
 * midnight. Daylight-saving days are 23 or 25 hours long, so on those two
 * nights the seconds left can be an hour off; a reminder's TTL tolerates that.
 */
export function localClock(now: Date, zone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  const hour = Number(parts.hour);
  const elapsed = hour * 3600 + Number(parts.minute) * 60 + Number(parts.second);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour, secondsToMidnight: 86_400 - elapsed };
}
