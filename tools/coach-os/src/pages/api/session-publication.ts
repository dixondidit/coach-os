export const prerender = false;
import type { APIRoute } from 'astro';
import { validateClientEmail, validateSessionId, SessionValidationError } from '../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, parseSessionIdentity, readSessionJson, sessionErrorResponse, sessionResponse } from '../../lib/sessionRoute';
import { deliverSessionPublication, publicationTransport } from '../../lib/sessionPublicationDelivery';

export const GET: APIRoute = ({ request }) => {
  try {
    const url = new URL(request.url);
    return sessionResponse({ publication: getSessionStore().publicationStatus(validateClientEmail(url.searchParams.get('email')), validateSessionId(url.searchParams.get('id'))) });
  } catch (error) { return sessionErrorResponse(error); }
};
export const POST: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const body = await readSessionJson(request);
    const { email, id, revision } = parseSessionIdentity(body);
    if (body.action !== 'publish' && body.action !== 'reconcile') throw new SessionValidationError('Publication action is invalid');
    // Check configuration before reserving an attempt; missing setup is not an unknown remote result.
    const transport = publicationTransport();
    const publication = await deliverSessionPublication(getSessionStore(), email, id, revision, body.action, transport);
    return sessionResponse({ publication });
  } catch (error) { return sessionErrorResponse(error); }
};
