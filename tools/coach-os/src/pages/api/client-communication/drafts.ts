export const prerender = false;

import type { APIRoute } from 'astro';
import { communicationProxyEmail } from '../../../lib/communicationProxy';
import { NEW_MESSAGE_DRAFT } from '../../../../../../src/lib/replyDrafts';
import { TriageError } from '../../../lib/followUpTriage';
import { LibraryApiError } from '../../../lib/libraryApi';
import { callWorker } from '../../../lib/messageLater';
import { identifyDraft } from '../../../lib/replyDraftSend';
import { parseDraftSave, ReplyDraftConflict } from '../../../lib/replyDraftStore';
import { reviewVideos } from '../../../lib/reviewVideos';
import { SessionNotFoundError, SessionValidationError } from '../../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, readSessionFormData, readSessionJson, SESSION_PRIVATE_HEADERS, sessionErrorResponse, sessionResponse } from '../../../lib/sessionRoute';

const MAX_PICTURE_BYTES = 64 * 1024 * 1024;
const MAX_FORM_BYTES = 256 * 1024 * 1024;

/**
 * One client's unsent replies (issue #79). They stay on this machine, and no
 * action here can send one.
 *
 *   GET ?email=                 { drafts, closed }, `closed` being how recent ones ended
 *   GET ?email=&key=            { draft }, null when there is none
 *   GET ?email=&key=&picture=   a still's picture
 *
 *   POST { action: 'save', key, messageId, revision, saveId, conversationId, title, content }
 *     `revision` is the one it was made on, 0 for a new draft. As a form, it is
 *     the `draft` field, and each new picture is a file named by its id.
 *   POST { action: 'discard', key, messageId, revision }
 *   POST { action: 'sent', messageId, revision }   its reply is stored. A null revision keeps the draft, as another reply.
 *     409 with `draft` (what is there now) or `closed` (how it ended) when the draft has moved on.
 *
 * `client:drafts` adds `writtenBy: 'agent'`, and `dryRun` to change nothing. The
 * Worker is asked about the client and conversation before a draft starts, so a
 * page left open cannot bring back an erased client's words.
 */
export const GET: APIRoute = ({ url }) => {
  try {
    const email = communicationProxyEmail(url);
    if (!email) throw new SessionValidationError('Invalid draft request');
    const { replyDrafts } = getSessionStore();
    const key = url.searchParams.get('key');
    const picture = url.searchParams.get('picture');
    if (key === null) return sessionResponse({ drafts: replyDrafts.list(email), closed: replyDrafts.outcomes(email) });
    if (picture === null) return sessionResponse({ draft: replyDrafts.get(email, key) });
    const stored = replyDrafts.picture(email, key, picture);
    if (!stored) throw new SessionNotFoundError('Picture not found');
    return new Response(new Uint8Array(stored.bytes), { headers: { ...SESSION_PRIVATE_HEADERS, 'Content-Type': stored.contentType, 'X-Content-Type-Options': 'nosniff' } });
  } catch (error) { return sessionErrorResponse(error); }
};

async function readRequest(request: Request) {
  const pictures = new Map<string, { contentType: string; bytes: Uint8Array }>();
  if (!request.headers.get('Content-Type')?.startsWith('multipart/form-data')) return { body: await readSessionJson(request), pictures };
  let body: unknown;
  for (const [name, value] of await readSessionFormData(request, MAX_FORM_BYTES)) {
    if (typeof value === 'string') {
      if (name !== 'draft') throw new SessionValidationError('A still must be a file');
      try { body = JSON.parse(value); } catch { throw new SessionValidationError('draft must be JSON'); }
    } else {
      if (value.size > MAX_PICTURE_BYTES || !['image/png', 'image/jpeg'].includes(value.type)) throw new SessionValidationError('A still must be a PNG or JPEG of up to 64 MB');
      pictures.set(name.toLowerCase(), { contentType: value.type, bytes: new Uint8Array(await value.arrayBuffer()) });
    }
  }
  if (!body || typeof body !== 'object') throw new SessionValidationError('draft is required');
  return { body: body as Record<string, unknown>, pictures };
}

/** Whose a new draft is and what it answers, from the Worker. */
async function confirmTarget(email: string, key: string, conversationId: string | null): Promise<{ conversationId: string | null; title?: string }> {
  const worker = { apiUrl: process.env.COACH_OS_LIBRARY_API_URL || null };
  if (key.startsWith('video:') && !conversationId) {
    const [video] = (await reviewVideos({ email, messageId: key.slice('video:'.length) })).videos;
    if (!video) throw new SessionNotFoundError('This client has no such video ready to play');
    return { conversationId: video.conversationId, title: video.exerciseName || video.conversationTitle };
  }
  const id = key.startsWith('conversation:') ? key.slice('conversation:'.length) : conversationId;
  if (!id) { await callWorker(worker, '/api/admin/communication', { email, view: 'settings' }); return { conversationId: null }; }
  const { conversation } = await callWorker<{ conversation: { exercise_name?: string | null; title: string } }>(worker, '/api/admin/communication', { email, conversationId: id });
  return { conversationId: id, title: conversation.exercise_name || conversation.title };
}

export const POST: APIRoute = async ({ request, url }) => {
  try {
    assertSessionWriteOrigin(request);
    const email = communicationProxyEmail(url);
    if (!email) throw new SessionValidationError('Invalid draft request');
    const { body, pictures } = await readRequest(request);
    const { replyDrafts } = getSessionStore();
    const options = { writtenBy: body.writtenBy === 'agent' ? 'agent' as const : 'coach' as const, dryRun: body.dryRun === true };
    // A discard of a draft that is not here is remembered against a save still on its way, but never for an erased client.
    if (body.action === 'discard' && !replyDrafts.has(email, body.messageId)) {
      try { await confirmTarget(email, NEW_MESSAGE_DRAFT, null); } catch (error) {
        if (error instanceof TriageError && error.status === 404) return sessionResponse({ draft: null });
        throw error;
      }
    }
    if (body.action === 'discard') {
      replyDrafts.discard(email, body as Parameters<typeof replyDrafts.discard>[1], options);
      return sessionResponse({ draft: null });
    }
    if (body.action === 'sent') {
      replyDrafts.sent(email, body.messageId, body.revision);
      return sessionResponse({ draft: null });
    }
    if (body.action === 'identify') return sessionResponse({ draft: await identifyDraft(email, body) });
    if (body.action !== 'save') throw new SessionValidationError('Unknown draft action');
    let save = parseDraftSave(body);
    if (save.revision === 0 && !replyDrafts.get(email, save.key)) {
      const target = await confirmTarget(email, save.key, save.conversationId);
      save = { ...save, conversationId: target.conversationId, title: save.title || target.title || '' };
    }
    return sessionResponse({ draft: replyDrafts.save(email, save, { ...options, pictures }) });
  } catch (error) {
    if (error instanceof ReplyDraftConflict) return sessionResponse({ error: error.message, draft: error.draft, closed: error.closed }, 409);
    if (error instanceof LibraryApiError || error instanceof TriageError) return sessionResponse({ error: error.message }, error.status);
    return sessionErrorResponse(error);
  }
};
