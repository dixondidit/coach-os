/**
 * The HTTP side of follow-up triage (issue #431), shared by
 * `/api/follow-ups` and its tests. Two callers:
 *
 * - the /follow-ups page: `done`, `drop`, `snooze`, `note` and `send`;
 * - the nightly job on the coach's workstation, over the private admin connection: `queue`, `hint` and
 *   `applied`, plus GET for the summary and the items it reports on. A
 *   `promise:<id>#1` key is a closeout promise (issue #465): `queue` answers
 *   `declined` when the coach declined it, and otherwise records it as queued.
 *
 * Every write needs the Coach OS origin in `Origin` (the job sends it
 * explicitly), and every read settles the queue first, so a default on
 * silence lands whether or not the job ran that night.
 */
import { libraryServiceHeaders } from './libraryApi';
import { replySent, resolveConversation, type LaterDeps } from './messageLater';
import { queuePromiseInput } from './sessionCloseout';
import { SessionConflictError, SessionNotFoundError, SessionValidationError } from './sessionReview';
import type { SessionStore } from './sessionStore';
import { applyCoachDefaults } from './coachDefaults';
import { coachDay } from './dateKeys';
import {
  TriageError, addHint, beginSend, decide, finishSend, markApplied, parseTriageInput, queueItem, readQueue, settle, silenceText, snoozeChoices, summarize, writeQueue,
  type SnoozeChoice, type TriageItem, type TriageQueue,
} from './followUpTriage';

export type TriageDeps = {
  dir: string;
  /** The Worker origin for sending messages (`COACH_OS_LIBRARY_API_URL`). */
  apiUrl: string | null;
  /** The browser-facing Coach OS origin writes must come from (`COACH_OS_PUBLIC_ORIGIN`). */
  publicOrigin: string | null;
  /** The session store holding closeout promises: a `promise:` key is queued against its record (issue #465). */
  sessions?: () => SessionStore;
  now?: () => Date;
  fetch?: typeof fetch;
};

const HEADERS = { 'Cache-Control': 'private, no-store' };
const MAX_BODY = 64_000;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });

function errorResponse(error: unknown) {
  if (error instanceof TriageError) return json({ error: error.message }, error.status);
  // A closeout promise's store refusals (issue #465) keep their status.
  if (error instanceof SessionValidationError || error instanceof SessionNotFoundError || error instanceof SessionConflictError) return json({ error: error.message }, error.status);
  return json({ error: 'Follow-up request failed' }, 500);
}

/** Reads and settles the queue, writing it back when a default on silence changed something. */
export function loadSettledQueue(dir: string, today: string): TriageQueue {
  const { queue, changed } = settle(readQueue(dir), today);
  if (changed) writeQueue(dir, queue);
  return queue;
}

/** An item as the page draws it: with what silence does and the snooze lengths on offer. */
export type TriageViewItem = TriageItem & { silence: string; snooze: SnoozeChoice[] };

export function viewItem(item: TriageItem, today: string): TriageViewItem {
  return { ...item, silence: silenceText(item), snooze: snoozeChoices(item, today) };
}

/** What the page and the job read: open items by deadline, then snoozed, weekly and closed ones. */
export function triageView(queue: TriageQueue, today: string, email?: string) {
  const items = queue.items.filter((item) => !email || item.email === email);
  const order = { open: 0, snoozed: 1, weekly: 2, closed: 3 } as const;
  const sorted = [...items].sort((a, b) => order[a.state] - order[b.state] || a.deadline.localeCompare(b.deadline) || a.addedOn.localeCompare(b.addedOn));
  return { today, summary: summarize(queue), items: sorted.map((item) => viewItem(item, today)) };
}

export type TriageView = ReturnType<typeof triageView>;

export function handleTriageGet(request: Request, deps: TriageDeps): Response {
  try {
    applyCoachDefaults();
    const today = coachDay(deps.now?.());
    const email = new URL(request.url).searchParams.get('email')?.trim().toLowerCase() || undefined;
    return json(triageView(loadSettledQueue(deps.dir, today), today, email));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function handleTriagePost(request: Request, deps: TriageDeps): Promise<Response> {
  try {
    applyCoachDefaults();
    const expected = deps.publicOrigin || new URL(request.url).origin;
    if (request.headers.get('Origin') !== expected) return json({ error: 'Forbidden: Origin mismatch' }, 403);
    const raw = await request.text();
    if (raw.length > MAX_BODY) return json({ error: 'Request body is too large' }, 413);
    let body: Record<string, unknown>;
    try { body = JSON.parse(raw) as Record<string, unknown>; } catch { return json({ error: 'Request body must be JSON' }, 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Request body must be an object' }, 400);

    const today = coachDay(deps.now?.());
    const key = typeof body.key === 'string' ? body.key : '';
    const save = (queue: TriageQueue) => { writeQueue(deps.dir, queue); return queue; };
    const itemOf = (queue: TriageQueue) => queue.items.find((item) => item.key === key) ?? null;

    switch (body.action) {
      case 'queue': {
        const input = parseTriageInput(body.item, today, deps.publicOrigin);
        if (input.key.startsWith('promise:')) {
          // The same promise record Closeout decides on: a declined one is never queued, a queued one is marked.
          if (!deps.sessions) return json({ error: 'Closeout promises are not available here' }, 503);
          const { result } = queuePromiseInput({ sessions: deps.sessions(), triageDir: deps.dir, clientName: () => input.client, now: deps.now }, input, today);
          return json(result);
        }
        const { queue, result } = queueItem(loadSettledQueue(deps.dir, today), input, today);
        if (result.action === 'queued') save(queue);
        return json(result);
      }
      case 'done':
      case 'drop':
      case 'snooze':
      case 'note': {
        const decision = body.action === 'snooze' ? { action: 'snooze' as const, until: String(body.until ?? '') }
          : body.action === 'note' ? { action: 'note' as const, text: String(body.text ?? '') }
          : { action: body.action };
        const queue = save(decide(loadSettledQueue(deps.dir, today), key, decision, today));
        const decided = itemOf(queue)!;
        // Done or Drop on a Reply later settles its message too (issue #82).
        const later = decided.state === 'closed' && decided.message && laterFrom(deps);
        if (later) await resolveConversation(later, decided.email, decided.message!.conversationId, decided.message!.through);
        return json({ item: viewItem(itemOf(queue)!, today), summary: summarize(queue) });
      }
      case 'send':
        return await send(key, String(body.text ?? ''), deps, today);
      case 'hint': {
        const { queue, added } = addHint(loadSettledQueue(deps.dir, today), key, String(body.text ?? ''));
        if (added) save(queue);
        return json({ action: added ? 'hinted' : 'exists', key });
      }
      case 'applied': {
        const queue = save(markApplied(loadSettledQueue(deps.dir, today), key, today));
        return json({ action: 'applied', item: itemOf(queue) });
      }
      default:
        return json({ error: 'Unknown follow-up action' }, 400);
    }
  } catch (error) {
    return errorResponse(error);
  }
}

function laterFrom({ sessions, ...deps }: TriageDeps): LaterDeps | null {
  return sessions ? { ...deps, triageDir: deps.dir, agendas: () => sessions().agendas } : null;
}

/**
 * Posts the item's message to the client's thread, under the client's Always
 * notify by email setting, then closes the item as sent. The message id is
 * written before the call, so a retry after a timeout replays rather than
 * sending twice.
 */
async function send(key: string, text: string, deps: TriageDeps, today: string): Promise<Response> {
  if (!deps.apiUrl) return json({ error: 'Messages are not configured (COACH_OS_LIBRARY_API_URL)' }, 503);
  const started = beginSend(loadSettledQueue(deps.dir, today), key, text);
  writeQueue(deps.dir, started.queue);
  const item = started.item as TriageItem & { prepared: { type: 'message' } };
  const doFetch = deps.fetch ?? fetch;
  const target = new URL('/api/admin/communication', deps.apiUrl);
  target.searchParams.set('email', item.email);
  const call = async (url: URL, init?: RequestInit) => {
    const response = await doFetch(url, { ...init, headers: { ...libraryServiceHeaders(), ...(init?.body ? { 'Content-Type': 'application/json' } : {}) }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
    const payload = (response.headers.get('Content-Type') ?? '').includes('application/json') ? await response.json().catch(() => null) as Record<string, unknown> | null : null;
    if (!response.ok || !payload) throw new TriageError(`Production refused the message: ${typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`}`, 502);
    return payload;
  };
  let message: Parameters<typeof replySent>[2] | undefined;
  try {
    const settings = new URL(target);
    settings.searchParams.set('view', 'settings');
    const notify = (await call(settings)).emailRepliesByDefault === true;
    const conversationId = item.prepared.conversationId;
    const sent = await call(target, { method: 'POST', body: JSON.stringify({ action: 'send', messageId: started.messageId, body: started.item.sending!.text, notify, ...(conversationId ? { conversationId } : {}) }) });
    message = sent.message as typeof message;
  } catch (error) {
    if (error instanceof TriageError) throw error;
    throw new TriageError('Could not reach production to send the message; try again', 502);
  }
  const queue = finishSend(readQueue(deps.dir), key, started.messageId, today);
  writeQueue(deps.dir, queue);
  const later = message && laterFrom(deps);
  if (later) await replySent(later, item.email, message!);
  return json({ item: viewItem(queue.items.find((entry) => entry.key === key)!, today), summary: summarize(queue) });
}
