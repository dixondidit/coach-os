export const prerender = false;

import type { APIRoute } from 'astro';
import { validateClientEmail, validateDate, SessionValidationError } from '../../lib/sessionReview';
import {
  assertSessionWriteOrigin,
  deleteSessionDraft,
  deleteSessionRecording,
  getSessionStore,
  isSessionDeletable,
  listSessionSummaries,
  parseSessionIdentity,
  readSessionJson,
  requireDraft,
  sessionAndPreview,
  sessionErrorResponse,
  sessionResponse,
} from '../../lib/sessionRoute';

export const GET: APIRoute = ({ request }) => {
  try {
    const url = new URL(request.url);
    const email = validateClientEmail(url.searchParams.get('email'));
    const id = url.searchParams.get('id');
    if (!id) return sessionResponse({ sessions: listSessionSummaries(email) });
    return sessionResponse(sessionAndPreview(getSessionStore(), email, id));
  } catch (error) { return sessionErrorResponse(error); }
};

export const POST: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const body = await readSessionJson(request);
    if (body.action === 'approve') {
      const { email, id, revision } = parseSessionIdentity(body);
      if (body.kind !== 'recap' && body.kind !== 'transcript') throw new SessionValidationError('Approval kind is invalid');
      getSessionStore().approve(email, id, revision, body.kind);
      return sessionResponse(sessionAndPreview(getSessionStore(), email, id));
    }
    if (body.action === 'delete-recording') {
      const { email, id, revision } = parseSessionIdentity(body);
      deleteSessionRecording(email, id, revision);
      return sessionResponse(sessionAndPreview(getSessionStore(), email, id));
    }
    const email = validateClientEmail(body.email);
    const date = validateDate(body.date);
    if (typeof body.title !== 'string') throw new SessionValidationError('title must be a string');
    const session = getSessionStore().create(email, { date, title: body.title });
    return sessionResponse({ session, deletable: isSessionDeletable(email, session.id) }, 201);
  } catch (error) { return sessionErrorResponse(error); }
};

export const PUT: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const body = await readSessionJson(request);
    const { email, id, revision } = parseSessionIdentity(body);
    getSessionStore().save(email, id, revision, requireDraft(body.draft));
    return sessionResponse(sessionAndPreview(getSessionStore(), email, id));
  } catch (error) { return sessionErrorResponse(error); }
};

/** Delete an unpublished draft. Takes the expected revision so a stale tab cannot delete newer edits. */
export const DELETE: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const { email, id, revision } = parseSessionIdentity(await readSessionJson(request));
    deleteSessionDraft(email, id, revision);
    return sessionResponse({ deleted: { id } });
  } catch (error) { return sessionErrorResponse(error); }
};
