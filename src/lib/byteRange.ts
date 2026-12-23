export type ByteRange = { start: number; end: number };

/**
 * One `Range: bytes=` request against a file of `size` bytes. `null` means
 * serve the whole file (no header, or a form this route does not split, such
 * as several ranges); `'unsatisfiable'` means answer 416.
 */
export function parseByteRange(header: string | null, size: number): ByteRange | null | 'unsatisfiable' {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, first, last] = match;
  if (!first && !last) return null;
  if (size === 0) return 'unsatisfiable';
  if (!first) {
    const suffix = Number(last);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size) return 'unsatisfiable';
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  if (end < start) return 'unsatisfiable';
  return { start, end };
}
