import { libraryApiErrorResponse, libraryServiceHeaders } from './libraryApi';
import { SessionValidationError } from './sessionReview';

const privateHeaders = { 'Cache-Control': 'private, no-store' };
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
const IMAGE_ID = /^[A-Za-z0-9-]{1,100}$/;

/** Throws a 400 unless `id` (and `imageId`, when given) look like what the Worker issues. */
export function assertLiveImagePath(id: string | undefined, imageId?: string) {
  if (!id || !SESSION_ID.test(id)) throw new SessionValidationError('Invalid live session id');
  if (imageId !== undefined && !IMAGE_ID.test(imageId)) throw new SessionValidationError('Invalid image id');
}

/**
 * Forwards an image request for a live call (#601) to the Worker's
 * service-authenticated `/api/admin/live-sessions/{id}/images` routes and
 * passes its answer back unchanged and uncached.
 */
export async function proxyLiveSessionImages(method: 'GET' | 'POST', path: string) {
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Live sessions service is not configured' }, { status: 503, headers: privateHeaders });
  const target = new URL(path, configured);
  try {
    const response = await fetch(target, {
      method,
      // A bodyless POST needs an Origin for the Worker's CSRF check.
      headers: { ...libraryServiceHeaders(), Origin: target.origin },
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    return new Response(await response.text(), {
      status: response.status,
      headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders },
    });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Live sessions request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
}
