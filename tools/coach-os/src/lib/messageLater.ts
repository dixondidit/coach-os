/**
 * Later on a client message (issue #82): Reply later is a follow-up, Discuss
 * next session is a Session Agenda bullet. Each keeps the message it came from,
 * and every state shown in Messages is worked out from those two records, so a
 * bullet that is dropped, moved or cancelled anywhere puts its conversation
 * back in To review by itself.
 *
 * The Worker keeps one fact, `addressed_at`: the conversation is dealt with.
 * It is written with the newest message the coach had handled, so a client
 * message that arrives meanwhile is never hidden.
 */
import { appointmentClock, type Appointment } from '../../../../src/lib/appointmentTime';
import type { MessageLater } from '../../../../src/lib/messageLater';
import { resolveFollowUpsDir } from './clientFilesPaths';
import { applyCoachDefaults } from './coachDefaults';
import { libraryServiceHeaders } from './libraryApi';
import { sessionClientDisplayName } from './sessionClientRegistry';
import { getSessionStore } from './sessionRoute';
import { coachDay, coachTimeZone, isDateKey } from './dateKeys';
import { close, parseTriageInput, queueItem, readQueue, settle, writeQueue, TriageError, type TriageItem, type TriageQueue } from './followUpTriage';
import type { AgendaMessage, SessionAgenda, SessionAgendaItem, SessionAgendaStore } from './sessionAgendaStore';

export type LaterDeps = {
  triageDir: string;
  agendas: () => SessionAgendaStore;
  /** The Worker origin (`COACH_OS_LIBRARY_API_URL`). */
  apiUrl: string | null;
  publicOrigin?: string | null;
  clientName?: (email: string) => string | null;
  now?: () => Date;
  fetch?: typeof fetch;
};

export function laterDeps(): LaterDeps {
  applyCoachDefaults();
  return {
    triageDir: resolveFollowUpsDir(process.env, process.cwd()),
    agendas: () => getSessionStore().agendas,
    apiUrl: process.env.COACH_OS_LIBRARY_API_URL || null,
    publicOrigin: process.env.COACH_OS_PUBLIC_ORIGIN || null,
    clientName: sessionClientDisplayName,
  };
}

type Conversation = { id: string; updated_at: number; last_client_at?: number | null } & Record<string, unknown>;
type Entry = MessageLater & { conversationId: string; messageId: string; through: number; savedAt: number; endedAt?: number | null };

const itemId = (messageId: string) => `msg-${messageId.replaceAll(':', '_')}`;
const followUpKey = (messageId: string) => `thread:${messageId}#1`;
const openBullet = (item: SessionAgendaItem) => Boolean(item.message) && !item.checked;

export async function callWorker<T = Record<string, unknown>>(deps: Pick<LaterDeps, 'apiUrl' | 'fetch'>, path: string, query: Record<string, string>, body?: Record<string, unknown>): Promise<T> {
  if (!deps.apiUrl) throw new TriageError('Messages are not configured (COACH_OS_LIBRARY_API_URL)', 503);
  const url = new URL(path, deps.apiUrl);
  url.search = new URLSearchParams(query).toString();
  const response = await (deps.fetch ?? fetch)(url, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8_000),
    headers: { ...libraryServiceHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch(() => { throw new TriageError('Could not reach production. Try again.', 502); });
  const payload = await response.json().catch(() => null) as T & { error?: unknown } | null;
  if (!response.ok || !payload) throw new TriageError(typeof payload?.error === 'string' ? payload.error : `Production answered HTTP ${response.status}`, response.ok ? 502 : response.status);
  return payload;
}

const setState = async (deps: LaterDeps, email: string, body: Record<string, unknown>) =>
  (await callWorker<{ conversation: Conversation }>(deps, '/api/admin/communication', { email }, body)).conversation;

const today = (deps: LaterDeps) => coachDay(deps.now?.());
const timestamp = (deps: LaterDeps) => (deps.now?.() ?? new Date()).getTime();
const loadQueue = (deps: LaterDeps) => settle(readQueue(deps.triageDir), today(deps)).queue;

/** Each message's newest Later, so choosing again after a missed day replaces what it said before. */
export function laterEntries(queue: TriageQueue, agendas: SessionAgenda[], email: string, day: string): Entry[] {
  const entries: Entry[] = queue.items.flatMap((item) => item.email === email && item.message && item.state !== 'closed' ? [{
    kind: 'reply' as const, state: item.message.due >= day ? 'waiting' as const : 'missed' as const, date: item.message.due,
    conversationId: item.message.conversationId, messageId: item.message.messageId, through: item.message.through, savedAt: item.message.savedAt,
  }] : []);
  for (const agenda of agendas) for (const { checked, message } of agenda.items) {
    if (!message) continue;
    const cancelled = message.cancelledAt !== undefined || agenda.status === 'cancelled';
    entries.push({
      kind: 'discuss', date: agenda.scheduledDate, ...(cancelled ? { cancelled } : {}),
      state: checked ? 'done' : !cancelled && agenda.status === 'active' && agenda.scheduledDate >= day ? 'waiting' : 'missed',
      conversationId: message.conversationId, messageId: message.messageId, through: message.through, savedAt: message.savedAt,
      endedAt: message.cancelledAt ?? agenda.closedAt,
    });
  }
  const newest = new Map<string, Entry>();
  for (const entry of entries.sort((a, b) => a.savedAt - b.savedAt)) newest.set(entry.messageId, entry);
  return [...newest.values()];
}

/**
 * What keeps a conversation out of To review, or undefined when nothing does:
 * the soonest thing it waits for, unless the client has written since with no
 * reply, or another Later in it was missed after the newest one was chosen.
 * `updated_at` is the last message's time, so later than the client's last one
 * means the coach has replied.
 */
export function conversationLater(entries: Entry[], conversation: Pick<Conversation, 'id' | 'updated_at' | 'last_client_at'>): MessageLater | undefined {
  const own = entries.filter((entry) => entry.conversationId === conversation.id);
  const waiting = own.filter((entry) => entry.state === 'waiting');
  if (!waiting.length || typeof conversation.last_client_at !== 'number') return undefined;
  const chosen = Math.max(...waiting.map((entry) => entry.savedAt));
  const replied = conversation.updated_at > conversation.last_client_at;
  if (!replied && conversation.last_client_at > Math.max(...waiting.map((entry) => entry.through))) return undefined;
  if (own.some((entry) => entry.state === 'missed' && (entry.endedAt ? entry.endedAt > chosen : entry.date >= coachDay(new Date(chosen))))) return undefined;
  return view(waiting.sort((a, b) => a.date.localeCompare(b.date))[0]!);
}

const view = ({ kind, state, date, cancelled }: Entry): MessageLater => ({ kind, state, date, ...(cancelled ? { cancelled } : {}) });

function entriesOf(deps: LaterDeps, email: string) {
  return laterEntries(loadQueue(deps), deps.agendas().list(email), email, today(deps));
}

/** For reading Messages: with the local records unreadable nothing waits, so every message stays in view. */
function readableEntries(deps: LaterDeps, email: string): Entry[] {
  try { return entriesOf(deps, email); } catch (error) { logged(error); return []; }
}

/** Adds each conversation's `later`, and `laters` by message, to what the Worker answered. */
export function decorate(deps: LaterDeps, email: string) {
  const entries = readableEntries(deps, email);
  return <T extends Conversation>(conversation: T) => {
    const later = conversationLater(entries, conversation);
    const laters = Object.fromEntries(entries.filter((entry) => entry.conversationId === conversation.id).map((entry) => [entry.messageId, view(entry)]));
    return { ...conversation, ...(later ? { later } : {}), laters };
  };
}

/** Today's inbox rows: a waiting conversation has no video to review, and only unread messages keep it listed. */
export function inboxWithoutLater<T extends { id: string; updated_at: number; unread: number; video: string | null; last_client_at?: number }>(deps: LaterDeps, email: string, threads: T[]): T[] {
  const entries = readableEntries(deps, email);
  return threads.map((thread) => conversationLater(entries, thread) ? { ...thread, video: null } : thread).filter((thread) => thread.unread > 0 || thread.video);
}

/** Drops a message's open bullets from every active agenda but `keep`. A bullet on a closed or cancelled agenda is that session's record. */
function dropBullets(store: SessionAgendaStore, email: string, match: (message: AgendaMessage) => boolean, keep?: string): AgendaMessage[] {
  const dropped: AgendaMessage[] = [];
  for (const agenda of store.list(email)) {
    if (agenda.status !== 'active' || agenda.agendaId === keep) continue;
    const gone = agenda.items.filter((item) => openBullet(item) && match(item.message!));
    if (!gone.length) continue;
    const items = agenda.items.filter((item) => !gone.includes(item));
    dropped.push(...gone.map((item) => item.message!));
    const empty = !items.length && !agenda.exercises.length && !agenda.liveNote && !agenda.linkedSessionId;
    store.update(email, agenda.agendaId, agenda.revision, { items, ...(empty && gone.some((item) => item.message!.startedAgenda) ? { status: 'cancelled' } : {}) });
  }
  return dropped;
}

/** Puts a bullet on the client's active agenda for a date, starting one when there is none. Returns that agenda's id. */
function putBullet(store: SessionAgendaStore, email: string, date: string, item: SessionAgendaItem & { message: AgendaMessage }): string {
  const current = store.activeOn(email, date);
  const { startedAgenda: _elsewhere, ...message } = item.message;
  if (!current) return store.create(email, { agendaId: crypto.randomUUID(), scheduledDate: date, items: [{ ...item, message: { ...message, startedAgenda: true } }] }).agenda.agendaId;
  const old = current.items.find((entry) => entry.id === item.id);
  const next = { ...item, message: { ...message, ...(old?.message?.startedAgenda ? { startedAgenda: true } : {}) } };
  store.update(email, current.agendaId, current.revision, { items: old ? current.items.map((entry) => (entry === old ? next : entry)) : [...current.items, next] });
  return current.agendaId;
}

const text = (value: unknown, name: string, max: number) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TriageError(`${name} is required, up to ${max} characters`);
  return value.trim();
};

/** Saves Reply later or Discuss next session for one message, replacing whatever it had open. */
export async function saveLater(deps: LaterDeps, email: string, input: Record<string, unknown>): Promise<Conversation> {
  const { kind, date } = input;
  if (kind !== 'reply' && kind !== 'discuss') throw new TriageError('kind must be reply or discuss');
  const day = today(deps);
  if (!isDateKey(date) || date < day) throw new TriageError('Choose today or a later date');
  if (!Number.isSafeInteger(input.through) || Number(input.through) < 0) throw new TriageError('through is required');
  const conversationId = text(input.conversationId, 'conversationId', 100);
  const messageId = text(input.messageId, 'messageId', 100);
  const title = text(input.text, 'text', 120);
  const before = loadQueue(deps).items.find((item) => item.key === followUpKey(messageId) && item.state !== 'closed')?.message
    ?? deps.agendas().list(email).filter((agenda) => agenda.status === 'active').flatMap((agenda) => agenda.items).find((item) => openBullet(item) && item.message!.messageId === messageId)?.message;
  const message = {
    conversationId, messageId, through: Number(input.through), savedAt: timestamp(deps),
    ...(input.addressed === true || before?.addressed ? { addressed: true } : {}),
  };
  const href = `/builder/${encodeURIComponent(email)}?${new URLSearchParams({ view: 'messages', conversation: conversationId, message: messageId })}`;
  const followUp = kind === 'reply' ? parseTriageInput({
    key: followUpKey(messageId), email, client: (deps.clientName?.(email) ?? email).slice(0, 40), title, kind: 'owed',
    deadline: date, source: 'Client messages', link: href, prepared: { type: 'link', href, text: 'Open message' },
  }, day, deps.publicOrigin) : null;

  // First, because it also proves the conversation is this client's. If a write below fails, the conversation is simply back in To review.
  const conversation = await setState(deps, email, { action: 'reopen', conversationId });
  const store = deps.agendas();
  const others = withoutFollowUp(loadQueue(deps), messageId);
  if (followUp) {
    writeQueue(deps.triageDir, queueItem(others, followUp, day, { ...message, due: date }).queue);
    dropBullets(store, email, (entry) => entry.messageId === messageId);
  } else {
    const kept = putBullet(store, email, date, { id: itemId(messageId), text: title, tag: '', checked: false, message: {
      ...message, ...(input.video === true ? { video: true } : {}), ...(typeof input.appointmentId === 'string' ? { session: { id: input.appointmentId, date } } : {}),
    } });
    dropBullets(store, email, (entry) => entry.messageId === messageId, kept);
    writeQueue(deps.triageDir, others);
  }
  return decorate(deps, email)(conversation);
}

const withoutFollowUp = (queue: TriageQueue, messageId: string): TriageQueue => ({ ...queue, items: queue.items.filter((item) => item.key !== followUpKey(messageId)) });

/** Takes a message's open Later back, as if it had not been chosen. */
export async function undoLater(deps: LaterDeps, email: string, input: Record<string, unknown>): Promise<Conversation> {
  const conversationId = text(input.conversationId, 'conversationId', 100);
  const messageId = text(input.messageId, 'messageId', 100);
  const mine = (message?: { conversationId: string; messageId: string }) => message?.messageId === messageId && message.conversationId === conversationId;
  const queue = loadQueue(deps);
  const followUp = queue.items.find((item) => item.email === email && item.state !== 'closed' && mine(item.message));
  if (followUp) writeQueue(deps.triageDir, withoutFollowUp(queue, messageId));
  const undone = [followUp?.message, ...dropBullets(deps.agendas(), email, mine)].find((message) => message?.addressed);
  const conversation = undone && !stillWaiting(deps, email, conversationId)
    ? await setState(deps, email, { action: 'addressed', conversationId, through: undone.through })
    : await setState(deps, email, { action: 'reopen', conversationId });
  return decorate(deps, email)(conversation);
}

const stillWaiting = (deps: LaterDeps, email: string, conversationId: string) =>
  entriesOf(deps, email).some((entry) => entry.conversationId === conversationId && entry.state === 'waiting');

/**
 * Marks a conversation dealt with up to `through`, unless something in it still
 * waits. It backs up work already stored, so a failure is logged and leaves
 * the conversation in To review instead of failing that work.
 */
export async function resolveConversation(deps: LaterDeps, email: string, conversationId: string, through: number) {
  try {
    if (!stillWaiting(deps, email, conversationId)) await setState(deps, email, { action: 'addressed', conversationId, through });
  } catch (error) { logged(error); }
}

const logged = (error: unknown) => { console.error(`Later: ${error instanceof Error ? error.message : String(error)}`); };

function closeFollowUps(deps: LaterDeps, match: (item: TriageItem) => boolean, outcome: 'sent' | 'dropped') {
  const queue = loadQueue(deps);
  if (queue.items.some((item) => item.state !== 'closed' && match(item))) {
    writeQueue(deps.triageDir, { ...queue, items: queue.items.map((item) => (item.state !== 'closed' && match(item) ? close(item, outcome, today(deps)) : item)) });
  }
}

/** After the coach's reply reached the client, which nothing here may undo: closes the replies that conversation owed. One chosen after the reply was written stays. */
export async function replySent(deps: LaterDeps, email: string, reply: { conversation_id: string; created_at: number }) {
  try {
    closeFollowUps(deps, (item) => item.email === email && item.message?.conversationId === reply.conversation_id && item.message.through < reply.created_at, 'sent');
  } catch (error) { logged(error); }
  await resolveConversation(deps, email, reply.conversation_id, reply.created_at);
}

/** Nothing needed: closes everything still open for the conversation, the nightly job's drafts for it included. */
export function closeConversation(deps: LaterDeps, email: string, conversationId: string) {
  closeFollowUps(deps, (item) => item.email === email && (item.message?.conversationId === conversationId
    || (item.key.startsWith('thread:') && item.prepared.type === 'message' && item.prepared.conversationId === conversationId)), 'dropped');
  dropBullets(deps.agendas(), email, (message) => message.conversationId === conversationId);
}

/** After an agenda write: a bullet just ticked resolves its message, and one just unticked opens it again. */
export async function bulletsTicked(deps: LaterDeps, email: string, before: SessionAgenda | null, after: SessionAgenda) {
  for (const { id, checked, message } of after.items) {
    const was = before?.items.find((item) => item.id === id);
    if (!message || !was || was.checked === checked) continue;
    if (checked) await resolveConversation(deps, email, message.conversationId, message.through);
    else await setState(deps, email, { action: 'reopen', conversationId: message.conversationId }).catch(logged);
  }
}

/**
 * After a session was moved or cancelled: a bullet waiting for it goes to the
 * new day, or returns its message to To review. The whole agenda moves when the
 * new day has none, since it was prepared for that session. An agenda the coach
 * already rescheduled by hand stays where they put it.
 */
export async function sessionsChanged(deps: LaterDeps, email: string) {
  const store = deps.agendas();
  const clock = appointmentClock(coachTimeZone());
  const waitsFor = (item: SessionAgendaItem, date: string) => openBullet(item) && !item.message!.cancelledAt && item.message!.session?.date === date ? item.message!.session.id : null;
  const waiting = () => store.list(email).filter((agenda) => agenda.status === 'active')
    .flatMap((agenda) => agenda.items.map((item) => ({ agenda, item, id: waitsFor(item, agenda.scheduledDate) })).filter((entry) => entry.id !== null));
  for (const id of new Set(waiting().map((entry) => entry.id!))) {
    const { appointment } = await callWorker<{ appointment: Appointment }>(deps, '/api/admin/appointments', { id });
    const next = clock.local(appointment.startsAt).date;
    // Read again after the wait, so nothing below writes over an edit made meanwhile.
    for (const { agenda, item } of waiting().filter((entry) => entry.id === id)) {
      const message = item.message!;
      if (appointment.status === 'cancelled') {
        putBullet(store, email, agenda.scheduledDate, { ...item, message: { ...message, cancelledAt: timestamp(deps) } });
      } else if (next !== agenda.scheduledDate) {
        const moved = { ...item, message: { ...message, session: { id, date: next } } };
        if (store.activeOn(email, next)) {
          const kept = putBullet(store, email, next, moved);
          dropBullets(store, email, (entry) => entry.messageId === message.messageId, kept);
        } else {
          const current = store.get(email, agenda.agendaId)!;
          store.update(email, current.agendaId, current.revision, { scheduledDate: next, items: current.items.map((entry) =>
            waitsFor(entry, agenda.scheduledDate) === id ? { ...entry, message: { ...entry.message!, session: { id, date: next } } } : entry) });
          break;
        }
      }
    }
  }
}
