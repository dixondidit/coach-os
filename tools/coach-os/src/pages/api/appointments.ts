export const prerender = false;

import type { APIRoute } from 'astro';
import { libraryServiceHeaders } from '../../lib/libraryApi';
import { laterDeps, sessionsChanged } from '../../lib/messageLater';
import { assertSessionWriteOrigin, readSessionJson, sessionErrorResponse, sessionResponse, SESSION_PRIVATE_HEADERS } from '../../lib/sessionRoute';

export const GET: APIRoute = async ({ url }) => {
  const params = new URLSearchParams();
  for (const key of ['week', 'email', 'id']) {
    const value = url.searchParams.get(key);
    if (value !== null) params.set(key, value);
  }
  return appointments(params);
};

export const POST: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const body = await readSessionJson(request);
    const response = await appointments(new URLSearchParams(), body);
    // The session has moved either way, so trouble here is logged, not reported as a failed booking.
    if (response.ok && body.action !== 'create' && typeof body.email === 'string') {
      await sessionsChanged(laterDeps(), body.email.trim().toLowerCase()).catch((error: unknown) => {
        console.error(`Agenda messages did not follow the session: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return response;
  } catch (error) { return sessionErrorResponse(error); }
};

async function appointments(params: URLSearchParams, body?: Record<string, unknown>) {
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return sessionResponse({ error: 'Schedule service is not configured.' }, 503);
  const target = new URL('/api/admin/appointments', configured);
  target.search = params.toString();
  try {
    const response = await fetch(target, {
      method: body ? 'POST' : 'GET',
      headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    if (response.headers.get('Content-Type')?.includes('application/json')) {
      return new Response(response.body, { status: response.status, headers: { ...SESSION_PRIVATE_HEADERS, 'Content-Type': 'application/json' } });
    }
  } catch { /* Report service failures without exposing the target or credentials. */ }
  return sessionResponse({ error: 'Schedule unavailable. Try again in a moment.' }, 502);
}
