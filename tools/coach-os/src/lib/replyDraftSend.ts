import { createHash } from 'node:crypto';
import { isClientVideoMessageId } from './clientVideoArchive';
import { TriageError } from './followUpTriage';
import { callWorker } from './messageLater';
import { ReplyDraftConflict, type ReplyAttempt } from './replyDraftStore';
import { SessionConflictError } from './sessionReview';
import { getSessionStore, sessionResponse } from './sessionRoute';
import type { StoredReplyDraft } from '../../../../src/lib/replyDrafts';

const IDENTITY_USED = 'Message identity already used for different content';
const EARLIER = 'An earlier version of this reply was already sent. Check the conversation. What you have here is kept, and sending it now adds a second reply.';

/** What a send says. A still's size is left out (`stills`): another browser may encode the same one differently. */
const hashOf = (request: object, stills: boolean) => createHash('sha256').update(JSON.stringify(request, (key, value) => stills && key === 'images' && Array.isArray(value) ? value.map(({ sizeBytes: _, ...image }) => image) : value)).digest('hex');

function parsed(body: string | undefined): { messageId?: unknown; conversationId?: unknown } | null {
  try { return body ? JSON.parse(body) as { messageId?: unknown } | null : null; } catch { return null; }
}

/** Whether the Worker stored a reply it, or Coach OS, may never have confirmed. */
async function stored(email: string, messageId: string, { conversationId }: ReplyAttempt): Promise<boolean> {
  try {
    const { messages } = await callWorker<{ messages: { id: string }[] }>({ apiUrl: process.env.COACH_OS_LIBRARY_API_URL || null }, '/api/admin/communication', { email, conversationId: conversationId ?? `message:${messageId}` });
    return messages.some(message => message.id === messageId);
  } catch (error) {
    if (error instanceof TriageError && error.status === 404) return false;
    throw error;
  }
}

/**
 * Gives a draft the identity its attachment was first tried under. A draft
 * whose own reply went unheard is let go first, so its words are not sent again.
 */
export async function identifyDraft(email: string, input: Record<string, unknown>): Promise<StoredReplyDraft> {
  const drafts = getSessionStore().replyDrafts;
  const id = typeof input.messageId === 'string' ? input.messageId.toLowerCase() : '';
  const tried = drafts.tried(email, id);
  if (tried && drafts.has(email, id) && await stored(email, id, tried)) {
    drafts.sent(email, id, null);
    throw new SessionConflictError(EARLIER);
  }
  if (typeof input.as === 'string' && drafts.outcomes(email)[input.as.toLowerCase()]?.outcome === 'sent') throw new SessionConflictError(EARLIER);
  return drafts.identify(email, input);
}

/**
 * Forwards a reply to the Worker and, once it is stored, deletes the draft it
 * was written in (issue #79). A send names its draft in `?draft=&draftRevision=`.
 * One from a stale tab is refused before anything is sent. With `draftKeep`
 * the draft stays until the browser posts `sent`, once it holds the uploads.
 *
 * The Worker answers a repeated image or video reply with the one it has, even
 * when this one says something else. So every request is remembered by its
 * message's identity, which outlives a draft that was emptied or never had
 * text, and before a different one goes the Worker is asked about it.
 */
export async function sendFromDraft(url: URL, email: string | null, body: string | undefined, send: () => Promise<Response>): Promise<Response> {
  const request = parsed(body);
  const messageId = typeof request?.messageId === 'string' && isClientVideoMessageId(request.messageId) ? request.messageId.toLowerCase() : null;
  if (!email || !request || !messageId) return send();
  const draft = url.searchParams.get('draft')?.toLowerCase() ?? null;
  if (draft && draft !== messageId) return sessionResponse({ error: 'A reply goes under its draft\'s identity' }, 400);
  const revision = Number(url.searchParams.get('draftRevision'));
  const keep = url.searchParams.has('draftKeep');
  const drafts = getSessionStore().replyDrafts;
  const attempt: ReplyAttempt = { conversationId: typeof request.conversationId === 'string' ? request.conversationId : null, hash: hashOf(request, keep) };
  let earlier = false;
  try {
    if (draft) earlier = drafts.assertCurrent(email, draft, revision);
    const tried = drafts.tried(email, messageId);
    earlier ||= tried !== null && tried.hash !== attempt.hash && await stored(email, messageId, tried);
  } catch (error) {
    if (error instanceof ReplyDraftConflict) return sessionResponse({ error: 'This draft changed in another tab or browser, so nothing was sent. Check it, then send.' }, 409);
    if (error instanceof TriageError) return sessionResponse({ error: `Your last try got no answer, and it could not be checked, so nothing was sent now. ${error.message}` }, 502);
    throw error;
  }
  let response: Response | null = null;
  if (!earlier) {
    drafts.attempt(email, messageId, attempt);
    response = await send();
    earlier = response.status === 409 && (await response.clone().json().catch(() => null) as { error?: string } | null)?.error === IDENTITY_USED;
  }
  // Its images or video never arrived in time, and the Worker takes no more under this identity.
  const expired = response?.status === 410;
  // What the Worker has is stored, whatever happens to the draft here. When that is an earlier version, or can no longer be finished, what the draft says now is another reply.
  try {
    if (draft && (!response || earlier || expired)) drafts.sent(email, draft, null);
    else if (draft && response?.ok) keep ? drafts.kept(email, draft, revision) : drafts.sent(email, draft, revision);
    // No such client or conversation, so nothing went.
    if (response?.status === 404) drafts.attempt(email, messageId, null);
  } catch (error) { console.error(`reply draft not updated: ${error instanceof Error ? error.message : String(error)}`); }
  if (draft && expired) return sessionResponse({ error: 'An earlier try ran out of time before its upload finished. Your draft is kept. Send it again.' }, 409);
  return !response || earlier ? sessionResponse({ error: EARLIER }, 409) : response;
}
