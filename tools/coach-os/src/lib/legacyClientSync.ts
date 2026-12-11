
/**
 * Request parsing for the legacy client resources and assigned-exercise routes.
 *
 * Request data is validated into typed values once (the `parse*` helpers),
 * and those same values feed both the local Drizzle write and the remote
 * statement. Remote statements always travel as a fixed SQL template plus a
 * parameter list through `productionD1.execute`, which binds them over REST or
 * renders them into a private temp file for Wrangler. No shell ever parses
 * request-controlled text, and none reaches a command line.
 */

export const RESOURCE_TYPES = ['link', 'video', 'article', 'equipment'] as const;

/** A positive integer, given as a JSON number or a canonical decimal string. Never `parseInt`-style prefixes. */
export function parsePositiveId(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

export const parseNonEmptyText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

export function parseOneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}
