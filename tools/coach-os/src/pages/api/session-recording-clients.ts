export const prerender = false;

import type { APIRoute } from 'astro';
import { listActiveSessionClients } from '../../lib/sessionClientRegistry';
import { SessionValidationError } from '../../lib/sessionReview';
import { getSessionStore, hasSessionIngestBearer, sessionErrorResponse, sessionResponse } from '../../lib/sessionRoute';

/**
 * Clients Meeting Notes may record: active in the registry and with Session
 * recording & recaps On. Like the other GETs this is open on the tailnet; a
 * request that sends an Authorization header must send the ingest token, so a
 * misconfigured native client learns before it records instead of at upload.
 */
export const GET: APIRoute = async ({ request }) => {
  try {
    if (request.headers.has('authorization') && !hasSessionIngestBearer(request)) {
      const error = new SessionValidationError('Unauthorized'); error.status = 401; throw error;
    }
    const enabled = getSessionStore().recordingEnabledEmails();
    const clients = listActiveSessionClients()
      .filter((client) => enabled.has(client.email))
      .map(({ email, name }) => ({ email, name }));
    return sessionResponse({ clients });
  } catch (error) { return sessionErrorResponse(error); }
};
