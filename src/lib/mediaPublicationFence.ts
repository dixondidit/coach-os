export const MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE = 'Media Asset is unavailable for publication';

/** D1 may wrap SQLite's trigger error in a provider error with a cause. */
export function isMediaPublicationFenceError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error && current.message.includes(MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE)) return true;
    if (typeof current === 'string' && current.includes(MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE)) return true;
    current = typeof current === 'object' && 'cause' in current ? current.cause : null;
  }
  return false;
}
