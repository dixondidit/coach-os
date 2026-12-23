export const prerender = false;

import type { APIRoute } from 'astro';
import { libraryApiErrorResponse, libraryServiceHeaders } from '../../lib/libraryApi';
import { liveTranscriptionEngine } from '../../lib/liveSessionEngine';
import { requireActiveSessionClient } from '../../lib/sessionClientRegistry';
import { validateClientEmail } from '../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionProcessingStore, getSessionStore, readSessionJson, sessionErrorResponse } from '../../lib/sessionRoute';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

/**
 * Start a live video session (#580, #581): `POST { email }` asks the Worker's
 * service-authenticated `/api/admin/live-sessions` for a session and the
 * coach's participant token. Both `transcribeOnEnd` and local dual-channel
 * capture follow the client's stored recording preference here, never the browser.
 * Writes must carry Coach OS's pinned Origin.
 */
export const POST: APIRoute = async ({ request }) => {
  let email: string;
  let appointment: unknown;
  let recordingEnabled: boolean;
  let recordingRevision: number;
  const engine = liveTranscriptionEngine();
  try {
    assertSessionWriteOrigin(request);
    const body = await readSessionJson(request);
    email = validateClientEmail(body.email);
    appointment = body.appointment;
    requireActiveSessionClient(email);
    const preference = getSessionStore().getRecordingPreference(email);
    recordingEnabled = preference.enabled;
    recordingRevision = preference.revision;
  } catch (error) { return sessionErrorResponse(error); }

  const transcribeOnEnd = recordingEnabled && engine === 'workers-ai';

  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) {
    return Response.json({ error: 'Live sessions service is not configured' }, { status: 503, headers: privateHeaders });
  }
  try {
    const response = await fetch(new URL('/api/admin/live-sessions', configured), {
      method: 'POST',
      headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, transcribeOnEnd, appointment }),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
    const text = await response.text();
    if (response.ok) {
      let parsed: ({ session?: { id?: string } } & Record<string, unknown>) | null = null;
      try {
        parsed = JSON.parse(text) as { session?: { id?: string } } & Record<string, unknown>;
      } catch {
        parsed = null;
      }
      if (parsed) {
        if (recordingEnabled) {
          if (typeof parsed.session?.id !== 'string') {
            return Response.json({ error: 'Live sessions service returned an invalid session id' }, { status: 502, headers: privateHeaders });
          }
          // Pin the starting consent revision before handing the call token to the browser.
          // If local consent storage fails, end the meeting synchronously so it cannot remain open unpinned.
          try {
            getSessionProcessingStore().recordLiveSessionConsent(parsed.session.id, email, recordingRevision);
          } catch {
            try {
              const cleanup = await fetch(new URL(`/api/admin/live-sessions/${encodeURIComponent(parsed.session.id)}/end`, configured), {
                method: 'POST',
                headers: libraryServiceHeaders(),
                signal: AbortSignal.timeout(10_000),
                redirect: 'error',
              });
              if (!cleanup.ok) {
                console.error(`[live-sessions] failed to end unpinned session ${parsed.session.id}: HTTP ${cleanup.status}`);
              }
            } catch (cleanupErr) {
              console.error(`[live-sessions] failed to end unpinned session ${parsed.session.id}:`, cleanupErr instanceof Error ? cleanupErr.message : cleanupErr);
            }
            return Response.json({ error: 'Could not record live session consent state' }, { status: 500, headers: privateHeaders });
          }
        }
        return Response.json(
          {
            ...parsed,
            recording: {
              enabled: recordingEnabled,
              revision: recordingRevision,
              engine,
            },
          },
          { status: response.status, headers: privateHeaders },
        );
      }
    }
    return new Response(text, {
      status: response.status,
      headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders },
    });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Live sessions request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
};

// Confirm the scheduled room only after the coach browser has joined it.
export const PATCH: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const { sessionId } = await readSessionJson(request);
    const configured = process.env.COACH_OS_LIBRARY_API_URL;
    if (!configured) return Response.json({ error: 'Live sessions service is not configured' }, { status: 503, headers: privateHeaders });
    const response = await fetch(new URL('/api/admin/live-sessions', configured), {
      method: 'PATCH',
      headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    return Response.json(await response.json(), { status: response.status, headers: privateHeaders });
  } catch (error) { return sessionErrorResponse(error); }
};
