export const prerender = false;

import type { APIRoute } from 'astro';
import { libraryServiceHeaders } from '../../../../lib/libraryApi';
import { requireActiveSessionClient } from '../../../../lib/sessionClientRegistry';
import { SessionConflictError, SessionValidationError, validateClientEmail } from '../../../../lib/sessionReview';
import {
  assertSessionWriteOrigin,
  getSessionProcessingStore,
  getSessionStore,
  readSessionJson,
  sessionErrorResponse,
  sessionResponse,
} from '../../../../lib/sessionRoute';

/**
 * Mid-call recording consent revocation (#581):
 * 1. Marks the live session revoked in Coach OS `live_session_consents` so even a
 *    later Off→On consent toggle can never ingest audio or transcripts from it.
 * 2. Calls the Worker's `POST /api/admin/live-sessions/[id]/transcript` with
 *    `{ outcome: 'revoked' }` unconditionally (even if the local preference
 *    revision moved concurrently) so D1 clears `transcribe_on_end` and RealtimeKit
 *    disables `transcribe_on_end` on the active meeting before the call ends.
 * 3. Unless discarding just this session, turns `session_recording_preferences` Off for the client (honoring
 *    `expectedRevision` unless already Off; returns 409 on revision conflict
 *    while still reporting `remoteRevoked`).
 */
export const POST: APIRoute = async ({ request, params }) => {
  const id = params.id ?? '';
  let email: string;
  let expectedRevision: number;
  let sessionOnly: boolean;
  try {
    assertSessionWriteOrigin(request);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new SessionValidationError('Invalid live session id');
    const body = await readSessionJson(request);
    email = validateClientEmail(body.email);
    if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 0) {
      throw new SessionValidationError('expectedRevision must be a nonnegative integer');
    }
    expectedRevision = body.expectedRevision as number;
    if (body.sessionOnly !== undefined && typeof body.sessionOnly !== 'boolean') {
      throw new SessionValidationError('sessionOnly must be a boolean');
    }
    sessionOnly = body.sessionOnly === true;
    requireActiveSessionClient(email);
  } catch (error) { return sessionErrorResponse(error); }

  // Record revocation AND attempt the local preference update synchronously BEFORE
  // awaiting Cloudflare, so no in-flight upload can pass consent checks while the
  // remote call is pending. Never skip the Cloudflare revoke if local preference
  // persistence fails or conflicts.
  getSessionProcessingStore().markLiveSessionRevoked(id, email);

  let prefError: unknown = null;
  let recording = null;
  try {
    const current = getSessionStore().getRecordingPreference(email);
    recording = !sessionOnly && current.enabled
      ? getSessionStore().setRecordingPreference(email, false, expectedRevision, 'live')
      : current;
  } catch (error) {
    prefError = error;
    try { recording = getSessionStore().getRecordingPreference(email); } catch { recording = null; }
  }

  // Always revoke Cloudflare transcription independently of any local preference error or conflict.
  let remoteRevoked = false;
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (configured) {
    try {
      const response = await fetch(new URL(`/api/admin/live-sessions/${encodeURIComponent(id)}/transcript`, configured), {
        method: 'POST',
        headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ outcome: 'revoked' }),
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      });
      const workerPayload = await response.json().catch(() => null) as { meetingUpdated?: boolean } | null;
      remoteRevoked = response.ok && workerPayload?.meetingUpdated === true;
    } catch {
      remoteRevoked = false;
    }
  }

  if (prefError !== null) {
    const status = prefError instanceof SessionConflictError ? 409 : 500;
    const message = prefError instanceof Error ? prefError.message : 'Failed to update recording preference';
    return sessionResponse({ ok: false, error: message, recording, remoteRevoked }, status);
  }
  return sessionResponse({ ok: true, id, recording, remoteRevoked });
};
