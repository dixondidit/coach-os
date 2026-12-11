export const prerender = false;

import type { APIRoute } from 'astro';
import { generateSessionRecapMetadata, SessionRecapMetadataError, type SessionRecapMetadata } from '../../../../../../lib/sessionRecapMetadata';
import { validateClientEmail, validateRevision, validateSessionId, SessionValidationError } from '../../../../../../lib/sessionReview';
import { SessionConflictError, SessionNotFoundError, type SessionStore } from '../../../../../../lib/sessionStore';
import { assertSessionWriteOrigin, getSessionStore, readSessionJson, sessionErrorResponse, sessionResponse } from '../../../../../../lib/sessionRoute';

type GenerateMetadata = (source: { takeaways: string; feedback: string; nextSteps: string }) => Promise<SessionRecapMetadata>;

export async function handleSessionRecapMetadataPost(options: {
  request: Request;
  email: unknown;
  sessionId: unknown;
  store: SessionStore;
  generate?: GenerateMetadata;
}) {
  try {
    assertSessionWriteOrigin(options.request);
    const body = await readSessionJson(options.request);
    if (Object.keys(body).some((key) => key !== 'expectedRevision')) throw new SessionValidationError('Only expectedRevision is accepted');
    const expectedRevision = validateRevision(body.expectedRevision);
    let email: string;
    try {
      // Astro path parameters retain URL encoding; decode once before validation.
      email = validateClientEmail(typeof options.email === 'string' ? decodeURIComponent(options.email) : options.email);
    } catch {
      throw new SessionValidationError('The client email in this session link is invalid. Reopen the client and try again.');
    }
    const sessionId = validateSessionId(options.sessionId);
    const session = options.store.get(email, sessionId);
    if (!session) throw new SessionNotFoundError('Session not found');
    if (session.revision !== expectedRevision) throw new SessionConflictError('Session changed; reload before generating recap metadata');
    const recording = options.store.assertRecordingEnabled(email);
    const source = {
      takeaways: session.recap.takeaways,
      feedback: session.recap.feedback,
      nextSteps: session.recap.nextSteps,
    };
    if (!source.takeaways.trim() && !source.feedback.trim() && !source.nextSteps.trim()) {
      throw new SessionValidationError('Add client recap content before generating an overview');
    }
    const metadata = await (options.generate ?? generateSessionRecapMetadata)(source);
    options.store.assertRecordingEnabled(email, recording.revision);
    const current = options.store.get(email, sessionId);
    if (!current) throw new SessionNotFoundError('Session not found');
    if (current.revision !== expectedRevision) throw new SessionConflictError('Session changed while generating metadata; reload and try again');
    return sessionResponse({ sessionId, revision: expectedRevision, metadata });
  } catch (error) {
    if (error instanceof SessionRecapMetadataError) return sessionResponse({ error: error.publicMessage }, error.status);
    return sessionErrorResponse(error);
  }
}

export const POST: APIRoute = ({ request, params }) => handleSessionRecapMetadataPost({
  request,
  email: params.email,
  sessionId: params.sessionId,
  store: getSessionStore(),
});
