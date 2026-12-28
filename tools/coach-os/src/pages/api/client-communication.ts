export const prerender = false;

import type { APIRoute } from 'astro';
import { communicationProxyEmail } from '../../lib/communicationProxy';
import { TriageError } from '../../lib/followUpTriage';
import { libraryApiErrorResponse, libraryServiceHeaders } from '../../lib/libraryApi';
import { closeConversation, decorate, laterDeps, replySent, saveLater, sessionsChanged, undoLater } from '../../lib/messageLater';
import { sendFromDraft } from '../../lib/replyDraftSend';
import { withVideoMarks } from '../../lib/reviewVideos';
import { SessionConflictError, SessionValidationError } from '../../lib/sessionReview';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

type Conversation = Parameters<ReturnType<typeof decorate>>[0];
type Payload = { conversation?: Conversation; conversations?: Conversation[]; nextCursor?: string | null; message?: Parameters<typeof replySent>[2] };

function body(text: string | undefined): Record<string, unknown> | null {
  try { return text ? JSON.parse(text) as Record<string, unknown> | null : null; } catch { return null; }
}

async function proxy(request: Request) {
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Communication service is not configured' }, { status: 503, headers: privateHeaders });
  const incoming = new URL(request.url);
  // Tailscale terminates HTTPS before forwarding to the loopback HTTP server.
  // Pin the browser-facing origin in production; never trust caller-supplied
  // forwarded headers to authorize a write. Local development uses request.url.
  const expectedOrigin = process.env.COACH_OS_PUBLIC_ORIGIN || incoming.origin;
  if (request.method !== 'GET' && request.headers.get('Origin') !== expectedOrigin) {
    return Response.json({ error: 'Forbidden: Origin mismatch' }, { status: 403, headers: privateHeaders });
  }
  const email = communicationProxyEmail(incoming);
  const text = request.method === 'GET' ? undefined : await request.text();
  const input = body(text);
  // Later lives on this machine, in the follow-ups and the session agendas (issue #82).
  if (email && (input?.action === 'later' || input?.action === 'undo-later')) {
    try {
      const conversation = await (input.action === 'later' ? saveLater : undoLater)(laterDeps(), email, input);
      return Response.json({ conversation }, { headers: privateHeaders });
    } catch (error) {
      const known = error instanceof TriageError || error instanceof SessionConflictError || error instanceof SessionValidationError;
      if (!known) console.error(`Later failed: ${error instanceof Error ? error.message : String(error)}`);
      return Response.json({ error: known ? error.message : 'Could not save this. Try again.' }, { status: known ? error.status : 500, headers: privateHeaders });
    }
  }
  // Construct from a fixed path and configured origin; no caller-controlled target is forwarded.
  const target = new URL('/api/admin/communication', configured);
  for (const key of ['email', 'conversationId', 'cursor', 'filter', 'view']) {
    const value = incoming.searchParams.get(key);
    if (value) target.searchParams.set(key, value);
  }
  // workoutDate by itself has a different meaning on the conversation route.
  if (request.method === 'GET' && target.searchParams.get('view') === 'workout-exercises') {
    target.searchParams.set('workoutDate', incoming.searchParams.get('workoutDate') ?? '');
  }
  const send = () => fetch(target, {
    method: request.method,
    headers: { ...libraryServiceHeaders(), ...(text === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: text,
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  try {
    // The list also catches up with sessions that moved or were cancelled since.
    const lists = email && request.method === 'GET' && !target.searchParams.has('conversationId') && ['', 'inbox'].includes(target.searchParams.get('view') ?? '');
    const [response] = await Promise.all([input?.action === 'send' ? sendFromDraft(incoming, email, text, send) : send(), lists ? sessionsChanged(laterDeps(), email) : undefined]);
    if (email && response.ok && response.headers.get('Content-Type')?.includes('application/json')) {
      let payload = await response.json() as Payload;
      const deps = laterDeps();
      if (input?.action === 'send' && payload.message) await replySent(deps, email, payload.message);
      if (input?.action === 'addressed' && payload.conversation) {
        // The Worker keeps a conversation open when the client has written more than the coach had on screen.
        if (!payload.conversation.addressed_at) return Response.json({ error: 'The client has written since. Refresh to read it first.' }, { status: 409, headers: privateHeaders });
        closeConversation(deps, email, payload.conversation.id);
      }
      const withLater = decorate(deps, email);
      if (payload.conversation) payload.conversation = withLater(payload.conversation);
      if (payload.conversations) {
        const review = target.searchParams.get('filter') === 'review';
        const listed = (page: Payload) => page.conversations!.map(withLater).filter((conversation) => !review || !('later' in conversation));
        payload.conversations = listed(payload);
        // A page of nothing but waiting conversations is not the end of the list.
        while (review && !payload.conversations.length && payload.nextCursor) {
          target.searchParams.set('cursor', payload.nextCursor);
          const next = await send();
          if (!next.ok) throw new Error('Communication service request failed');
          payload = await next.json() as Payload;
          payload.conversations = listed(payload);
        }
      }
      // A conversation's client videos carry the coach's private movement marks (issue #78), which only this machine holds.
      const answer = request.method === 'GET' && target.searchParams.has('conversationId') ? withVideoMarks(payload as Parameters<typeof withVideoMarks>[0], email) : payload;
      return Response.json(answer, { status: response.status, headers: privateHeaders });
    }
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': response.headers.get('Content-Type') || 'application/json', ...privateHeaders } });
  } catch (error) {
    const response = libraryApiErrorResponse(error, 'Communication service request failed');
    response.headers.set('Cache-Control', privateHeaders['Cache-Control']);
    return response;
  }
}

export const GET: APIRoute = ({ request }) => proxy(request);
export const POST: APIRoute = ({ request }) => proxy(request);
