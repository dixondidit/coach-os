export const prerender = false;

import type { APIRoute } from 'astro';
import { libraryApiErrorResponse, libraryServiceHeaders } from '../../lib/libraryApi';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

/**
 * Workout-day reminders on the client page (#406): forwards to the Worker's
 * service-authenticated `/api/admin/reminders`, where the switch, send hour
 * and delivery log live. Only the client's email leaves here, and a write
 * must carry Coach OS's own Origin (see client-communication.ts).
 */
async function proxy(request: Request) {
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Reminder service is not configured' }, { status: 503, headers: privateHeaders });
  const incoming = new URL(request.url);
  const expectedOrigin = process.env.COACH_OS_PUBLIC_ORIGIN || incoming.origin;
  if (request.method !== 'GET' && request.headers.get('Origin') !== expectedOrigin) {
    return Response.json({ error: 'Forbidden: Origin mismatch' }, { status: 403, headers: privateHeaders });
  }
  const target = new URL('/api/admin/reminders', configured);
  const email = incoming.searchParams.get('email');
  if (email) target.searchParams.set('email', email);
  try {
    const response = await fetch(target, {
      method: request.method,
      headers: { ...libraryServiceHeaders(), ...(request.method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
      ...(request.method === 'GET' ? {} : { body: await request.text() }),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders } });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Reminder service request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
}

export const GET: APIRoute = ({ request }) => proxy(request);
export const POST: APIRoute = ({ request }) => proxy(request);
