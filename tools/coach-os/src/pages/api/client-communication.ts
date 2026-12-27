export const prerender = false;

import type { APIRoute } from 'astro';
import { libraryApiErrorResponse, libraryServiceHeaders } from '../../lib/libraryApi';
import { withVideoMarks } from '../../lib/reviewVideos';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

async function proxy(request: Request) {
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Communication service is not configured' }, { status: 503, headers: privateHeaders });
  const incoming = new URL(request.url);
  // Tailscale terminates HTTPS before forwarding to the loopback HTTP server.
  // Pin the browser-facing origin in production; never trust caller-supplied
  // forwarded headers to authorize a write. Local development uses request.url.
  const expectedOrigin = process.env.COACH_OS_PUBLIC_ORIGIN || incoming.origin;
  if (request.method !== 'GET' && request.headers.get('Origin') !== expectedOrigin) {
    return Response.json({ error: 'Forbidden: Origin mismatch' }, { status: 403, headers: privateHeaders });
  }
  // Construct from a fixed path and configured origin; no caller-controlled target is forwarded.
  const target = new URL('/api/admin/communication', configured);
  for (const key of ['email', 'conversationId', 'cursor', 'filter', 'view']) {
    const value = incoming.searchParams.get(key);
    if (value) target.searchParams.set(key, value);
  }
  // workoutDate by itself has a different meaning on the conversation route.
  if (request.method === 'GET' && target.searchParams.get('view') === 'workout-exercises') {
    target.searchParams.set('workoutDate', incoming.searchParams.get('workoutDate') ?? '');
  }
  try {
    const response = await fetch(target, {
      method: request.method,
      headers: { ...libraryServiceHeaders(), ...(request.method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
      ...(request.method === 'GET' ? {} : { body: await request.text() }),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    // A conversation's client videos carry the coach's private movement marks (issue #78), which only this machine holds.
    const email = target.searchParams.get('email');
    if (request.method === 'GET' && response.ok && email && target.searchParams.has('conversationId')) {
      return Response.json(withVideoMarks(await response.json(), email), { headers: privateHeaders });
    }
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders } });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Communication service request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
}

export const GET: APIRoute = ({ request }) => proxy(request);
export const POST: APIRoute = ({ request }) => proxy(request);
