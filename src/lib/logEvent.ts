// Structured Worker logs (#417). Workers Logs indexes the keys of an object
// passed to console.*, so a line logged here can be filtered and grouped by
// `event`, `route` or `status` in the dashboard, where a free-text message
// cannot. Name events `<area>.<what-happened>`, give API routes their route
// pattern (`/api/media/delivery/[stableId]`, never the full URL, whose query
// can carry `?email=` or `?impersonate=`), and never put a client's email,
// name or request body in a field: use `clientRef` for "which client".

export type LogLevel = 'error' | 'warn' | 'info';

/** Indexable fields. `level` picks the console method and defaults to `error`. */
export type LogFields = { level?: LogLevel } & Record<string, string | number | boolean | null | undefined>;

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const redact = (value: string) => value.replace(EMAIL, '[email]');

/**
 * Writes one JSON-safe object for `event`: `{ event, level, ...fields }`, plus
 * `errorName`, `errorMessage` and `errorStack` when `error` is given. Every
 * string, the error's text included, has email addresses replaced with
 * `[email]`, as a backstop for messages from code that interpolates one.
 *
 *   logEvent('feedback.failed', { route: '/api/feedback', status: 500 }, error);
 *   logEvent('reminders.run', { level: 'info', clients: 3, sent: 1 });
 */
export function logEvent(event: string, fields: LogFields = {}, error?: unknown) {
  const level = fields.level ?? 'error';
  const entry: Record<string, string | number | boolean | null> = { event, level };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && !(key in entry)) entry[key] = typeof value === 'string' ? redact(value) : value;
  }
  if (error !== undefined) {
    entry.errorName = error instanceof Error ? error.name : typeof error;
    entry.errorMessage = redact(error instanceof Error ? error.message : String(error));
    if (error instanceof Error && error.stack) entry.errorStack = redact(error.stack);
  }
  (level === 'info' ? console.log : console[level])(entry);
}

/**
 * A short, stable, pseudonymous id for a client in log fields: the first 12
 * hex digits of the SHA-256 of the trimmed, lowercased email. It keeps the
 * address out of the logs and lets repeated failures for one client be
 * grouped; it is not a secret, since anyone holding the email can recompute it.
 */
export async function clientRef(email: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase()));
  return [...new Uint8Array(digest)].slice(0, 6).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
