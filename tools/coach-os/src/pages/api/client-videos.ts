export const prerender = false;

import type { APIRoute } from 'astro';
import { clientVideoEmail } from '../../lib/clientVideoArchive';
import { libraryApiErrorResponse, libraryServiceHeaders } from '../../lib/libraryApi';
import { reviewVideos } from '../../lib/reviewVideos';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

/**
 * Client message videos Stream deletes within 14 days that have no archive
 * copy yet (issue #278). Today lists them; the archive job's own work list is
 * read by src/scripts/archive-client-videos.ts, not through here.
 *
 * `?filter=review[&email=]` is instead what `client:videos list` shows: videos
 * waiting for the coach, in the order to answer them, with their movement
 * marks (issue #78) and review briefs (issue #85). Today orders its own by it.
 */
export const GET: APIRoute = async ({ url }) => {
  if (url.searchParams.get('filter') === 'review') {
    const given = url.searchParams.get('email');
    const email = given === null ? null : clientVideoEmail(given);
    if (given !== null && !email) return Response.json({ error: 'email is invalid' }, { status: 400, headers: privateHeaders });
    try { return Response.json(await reviewVideos({ email }), { headers: privateHeaders }); }
    catch (error) {
      const response = libraryApiErrorResponse(error, 'Communication service request failed');
      response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
      return response;
    }
  }
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Communication service is not configured' }, { status: 503, headers: privateHeaders });
  const target = new URL('/api/admin/communication/videos', configured);
  target.searchParams.set('filter', 'at-risk');
  try {
    const response = await fetch(target, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders } });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Communication service request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
};
