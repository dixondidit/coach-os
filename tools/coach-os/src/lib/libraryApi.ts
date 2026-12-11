import { parseLibraryBaselineSnapshot, type LibraryBaselineSnapshot } from './libraryBaseline';

/**
 * Every Coach OS surface that talks to the main app authenticates with the same
 * Cloudflare Access service token, so the headers are built in exactly one place.
 */
export function libraryServiceHeaders() {
  return {
    'CF-Access-Client-Id': process.env.COACH_OS_SERVICE_ID || '',
    'CF-Access-Client-Secret': process.env.COACH_OS_SERVICE_SECRET || '',
  };
}

export class LibraryApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * The one place that fetches the Exercise Library snapshot. Parsing normalizes
 * each Exercise's media — including the legacy fallback that synthesizes a media
 * snapshot from a Primary Demo — so callers receive a snapshot, never a Response.
 */
export async function fetchLibrarySnapshot(
  libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL,
  fetchImpl: typeof fetch = fetch,
): Promise<LibraryBaselineSnapshot> {
  if (!libraryApiUrl) throw new LibraryApiError(503, 'Library API is not configured');

  let response: Response;
  try {
    response = await fetchImpl(new URL('/api/admin/library/snapshot', libraryApiUrl), {
      headers: libraryServiceHeaders(),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
  } catch {
    throw new LibraryApiError(502, 'Library API request failed');
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string };
    throw new LibraryApiError(response.status, payload.error || response.statusText || 'Library API request failed');
  }

  try {
    return parseLibraryBaselineSnapshot(await response.json());
  } catch (error) {
    throw new LibraryApiError(502, error instanceof Error ? error.message : 'Library API returned an invalid snapshot');
  }
}

export function libraryApiErrorResponse(error: unknown, fallback: string) {
  if (error instanceof LibraryApiError) return Response.json({ error: error.message }, { status: error.status });
  return Response.json({ error: error instanceof Error ? error.message : fallback }, { status: 502 });
}
