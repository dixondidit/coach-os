import { TriageError } from './followUpTriage';
import { callWorker } from './messageLater';
import { ReplyDraftConflict } from './replyDraftStore';
import { getSessionStore, sessionResponse } from './sessionRoute';

const IDENTITY_USED = 'Message identity already used for different content';
const EARLIER = 'An earlier version of this reply was already sent. Check the conversation. Your draft is kept, and sending it now adds a second reply.';

/** Whether the Worker stored a reply it never confirmed. */
async function stored(email: string, attempt: string): Promise<boolean> {
  const { messageId, conversationId = `message:${messageId}` } = JSON.parse(attempt) as { messageId: string; conversationId?: string };
  try {
    const { messages } = await callWorker<{ messages: { id: string }[] }>({ apiUrl: process.env.COACH_OS_LIBRARY_API_URL || null }, '/api/admin/communication', { email, conversationId });
    return messages.some(message => message.id === messageId);
  } catch (error) {
    if (error instanceof TriageError && error.status === 404) return false;
    throw error;
  }
}

/**
 * Forwards a reply to the Worker and, once it is stored, deletes the draft it
 * was written in (issue #79). A send names its draft in `?draft=&draftRevision=`.
 * One from a stale tab is refused before anything is sent. With `draftKeep`
 * the draft stays until the browser posts `sent`, once it holds the uploads.
 *
 * The Worker answers a repeated image or video reply with the one it has, even
 * when this one says something else. So a request that got no answer is
 * remembered, and before a different one goes the Worker is asked about it.
 */
export async function sendFromDraft(url: URL, email: string | null, body: string | undefined, send: () => Promise<Response>): Promise<Response> {
  const messageId = url.searchParams.get('draft')?.toLowerCase();
  const revision = Number(url.searchParams.get('draftRevision'));
  if (!email || !messageId || !body) return send();
  const drafts = getSessionStore().replyDrafts;
  let earlier: boolean;
  try {
    const current = drafts.assertCurrent(email, messageId, revision);
    earlier = current.earlier || (current.attempt !== null && current.attempt !== body && await stored(email, current.attempt));
  } catch (error) {
    if (error instanceof ReplyDraftConflict) return sessionResponse({ error: 'This draft changed in another tab or browser, so nothing was sent. Check it, then send.' }, 409);
    if (error instanceof TriageError) return sessionResponse({ error: `Your last try got no answer, and it could not be checked, so nothing was sent now. ${error.message}` }, 502);
    throw error;
  }
  let response: Response | null = null;
  if (!earlier) {
    drafts.attempt(email, messageId, body);
    response = await send();
    earlier = response.status === 409 && (await response.clone().json().catch(() => null) as { error?: string } | null)?.error === IDENTITY_USED;
  }
  // Its images or video never arrived in time, and the Worker takes no more under this identity.
  const expired = response?.status === 410;
  // What the Worker has is stored, whatever happens to the draft here. When that is an earlier version, or can no longer be finished, what the draft says now is another reply.
  try {
    if (!response || earlier || expired) drafts.sent(email, messageId, null);
    else if (response.ok && !url.searchParams.has('draftKeep')) drafts.sent(email, messageId, revision);
    else if (response.ok) drafts.kept(email, messageId, revision);
    if (response && response.status < 500) drafts.attempt(email, messageId, null);
  } catch (error) { console.error(`reply draft not updated: ${error instanceof Error ? error.message : String(error)}`); }
  if (expired) return sessionResponse({ error: 'An earlier try ran out of time before its upload finished. Your draft is kept. Send it again.' }, 409);
  return !response || earlier ? sessionResponse({ error: EARLIER }, 409) : response;
}
