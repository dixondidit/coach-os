export const prerender = false;

import type { APIRoute } from 'astro';
import { requireActiveSessionClient } from '../../lib/sessionClientRegistry';
import { SessionValidationError, validateClientEmail } from '../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, readSessionJson, sessionErrorResponse, sessionResponse } from '../../lib/sessionRoute';

export const GET: APIRoute = async ({ request }) => {
  try {
    const email = validateClientEmail(new URL(request.url).searchParams.get('email'));
    requireActiveSessionClient(email);
    return sessionResponse({ recording: getSessionStore().getRecordingPreference(email), history: getSessionStore().recordingHistory(email) });
  } catch (error) { return sessionErrorResponse(error); }
};

export const PUT: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const body = await readSessionJson(request);
    if (Object.keys(body).some((key) => key !== 'email' && key !== 'enabled' && key !== 'expectedRevision')) {
      throw new SessionValidationError('Only email, enabled, and expectedRevision are accepted');
    }
    const email = validateClientEmail(body.email);
    if (typeof body.enabled !== 'boolean') throw new SessionValidationError('enabled must be a boolean');
    if (!Number.isSafeInteger(body.expectedRevision) || (body.expectedRevision as number) < 0) {
      throw new SessionValidationError('expectedRevision must be a nonnegative integer');
    }
    requireActiveSessionClient(email);
    return sessionResponse({ recording: getSessionStore().setRecordingPreference(email, body.enabled, body.expectedRevision as number), history: getSessionStore().recordingHistory(email) });
  } catch (error) { return sessionErrorResponse(error); }
};
