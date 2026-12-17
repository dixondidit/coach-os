export const prerender = false;

import { coachDay } from '../../lib/dateKeys';
import { resolveFollowUpsDir } from '../../lib/clientFilesPaths';
import { readQueue, settle } from '../../lib/followUpTriage';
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
    if (url.searchParams.get('brief') === '1') {
      const today = coachDay();
      const store = getSessionStore();
      const latest = store.listSummaries(email).find(entry => entry.date <= today);
      const session = latest && store.get(email, latest.id);
      const tasks = settle(readQueue(resolveFollowUpsDir(process.env, process.cwd())), today).queue.items
        .filter(item => item.email.toLowerCase() === email && item.state === 'open')
        .map(({ key, title, deadline }) => ({ key, title, deadline }));
      return sessionResponse({
        latest: session ? { date: session.date, text: session.recap.overview || session.notes.plan || session.title } : null,
        tasks,
      });
    }
    const query = url.searchParams.get('search')?.trim();
    if (query) return sessionResponse({ matches: getSessionStore().searchHistory(email, query) });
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
