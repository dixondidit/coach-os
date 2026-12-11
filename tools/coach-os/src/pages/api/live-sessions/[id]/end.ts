export const prerender = false;

import type { APIRoute } from 'astro';
import { libraryApiErrorResponse, libraryServiceHeaders } from '../../../../lib/libraryApi';
import { SessionValidationError } from '../../../../lib/sessionReview';
import { assertSessionWriteOrigin, sessionErrorResponse } from '../../../../lib/sessionRoute';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

/** End a live video session (#580): forwards to the Worker's service-authenticated end route. Pinned Origin required. */
export const POST: APIRoute = async ({ request, params }) => {
  const id = params.id ?? '';
  try {
    assertSessionWriteOrigin(request);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new SessionValidationError('Invalid live session id');
  } catch (error) { return sessionErrorResponse(error); }

  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) {
    return Response.json({ error: 'Live sessions service is not configured' }, { status: 503, headers: privateHeaders });
  }
  try {
    const response = await fetch(new URL(`/api/admin/live-sessions/${id}/end`, configured), {
      method: 'POST',
      headers: libraryServiceHeaders(),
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
};
