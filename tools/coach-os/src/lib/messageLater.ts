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
/** `settled`: dealt with some other way than a tick, so the message says nothing about it any more. */
type Entry = MessageLater & { conversationId: string; messageId: string; through: number; savedAt: number; settled?: boolean };

const itemId = (messageId: string) => `msg-${messageId.replaceAll(':', '_')}`;
const followUpKey = (messageId: string) => `thread:${messageId}#1`;
const openBullet = (item: SessionAgendaItem) => Boolean(item.message) && !item.checked;

export async function callWorker<T = Record<string, unknown>>(deps: Pick<LaterDeps, 'apiUrl' | 'fetch'>, path: string, query: Record<string, string>, body?: Record<string, unknown>, timeout = 8_000): Promise<T> {
  if (!deps.apiUrl) throw new TriageError('Messages are not configured (COACH_OS_LIBRARY_API_URL)', 503);
  const url = new URL(path, deps.apiUrl);
  url.search = new URLSearchParams(query).toString();
  const response = await (deps.fetch ?? fetch)(url, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { ...libraryServiceHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch(() => { throw new TriageError('Could not reach production. Try again.', 502); });
  const payload = await response.json().catch(() => null) as T & { error?: unknown } | null;
  if (!response.ok || !payload) throw new TriageError(typeof payload?.error === 'string' ? payload.error : `Production answered HTTP ${response.status}`, response.ok ? 502 : response.status);
  return payload;
}

const setState = async (deps: LaterDeps, email: string, body: Record<string, unknown>, timeout?: number) =>
  (await callWorker<{ conversation: Conversation }>(deps, '/api/admin/communication', { email }, body, timeout)).conversation;
/** An agenda write waits for the Worker, and the Cockpit gives up on it after 10 seconds. */
const AGENDA_TIMEOUT_MS = 4_000;

const today = (deps: LaterDeps) => coachDay(deps.now?.());
const timestamp = (deps: LaterDeps) => (deps.now?.() ?? new Date()).getTime();
const loadQueue = (deps: LaterDeps) => settle(readQueue(deps.triageDir), today(deps)).queue;

/** Each message's newest Later, so choosing again after a missed day replaces what it said before. */
export function laterEntries(queue: TriageQueue, agendas: SessionAgenda[], email: string, day: string): Entry[] {
  const entries: Entry[] = queue.items.flatMap(({ email: owner, message, state }) => owner === email && message ? [{
    kind: 'reply' as const, date: message.due, ...(state === 'closed' ? { state: 'done' as const, settled: true } : { state: message.due >= day ? 'waiting' as const : 'missed' as const }),
    conversationId: message.conversationId, messageId: message.messageId, through: message.through, savedAt: message.savedAt,
  }] : []);
  for (const agenda of agendas) for (const { checked, message } of agenda.items) {
    if (!message) continue;
    const settled = !checked && message.settled;
    const cancelled = !checked && (message.cancelledAt !== undefined || agenda.status === 'cancelled');
    entries.push({
      kind: 'discuss', date: agenda.scheduledDate, ...(cancelled ? { cancelled } : {}), ...(settled ? { settled } : {}),
      state: checked || settled ? 'done' : !cancelled && agenda.status === 'active' && agenda.scheduledDate >= day ? 'waiting' : 'missed',
      conversationId: message.conversationId, messageId: message.messageId, through: message.through, savedAt: message.savedAt,
    });
  }
  const newest = new Map<string, Entry>();
  for (const entry of entries.sort((a, b) => a.savedAt - b.savedAt)) newest.set(entry.messageId, entry);
  return [...newest.values()];
}

/**
 * What keeps a conversation out of To review, or undefined when nothing does:
 * the soonest thing it waits for, unless something else in it was missed or the
 * client has written since the coach last chose, with no reply. `updated_at` is
 * the last message's time, so later than the client's last one means the coach
 * has replied.
 */
export function conversationLater(entries: Entry[], conversation: Pick<Conversation, 'id' | 'updated_at' | 'last_client_at'>): MessageLater | undefined {
  const own = entries.filter((entry) => entry.conversationId === conversation.id);
  const waiting = own.filter((entry) => entry.state === 'waiting');
  if (!waiting.length || own.some((entry) => entry.state === 'missed') || typeof conversation.last_client_at !== 'number') return undefined;
  const seen = Math.max(conversation.updated_at > conversation.last_client_at ? conversation.updated_at : 0, ...own.map((entry) => entry.through));
  return conversation.last_client_at <= seen ? view(waiting.sort((a, b) => a.date.localeCompare(b.date))[0]!) : undefined;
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
    const laters = Object.fromEntries(entries.filter((entry) => entry.conversationId === conversation.id && !entry.settled).map((entry) => [entry.messageId, view(entry)]));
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
    // Another message left on it takes over an agenda started for the first, so the last one out still takes it away.
    const heir = gone.some((item) => item.message!.startedAgenda) ? items.findIndex((item) => item.message) : -1;
    if (heir >= 0) items[heir] = { ...items[heir]!, message: { ...items[heir]!.message!, startedAgenda: true } };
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
  const before = loadQueue(deps).items.find((item) => item.key === followUpKey(messageId) && item.email === email && item.state !== 'closed')?.message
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
  if (followUp) {
    const { queue, result } = queueItem(withoutFollowUp(loadQueue(deps), email, messageId), followUp, day, { ...message, due: date });
    if (result.action !== 'queued') throw new TriageError('This message already has a follow-up', 409);
    writeQueue(deps.triageDir, queue);
    dropBullets(store, email, (entry) => entry.messageId === messageId);
  } else {
    const kept = putBullet(store, email, date, { id: itemId(messageId), text: title, tag: '', checked: false, message: {
      ...message, ...(input.video === true ? { video: true } : {}), ...(typeof input.appointmentId === 'string' ? { session: { id: input.appointmentId, date } } : {}),
    } });
    dropBullets(store, email, (entry) => entry.messageId === messageId, kept);
    const queue = loadQueue(deps);
    if (queue.items.some((item) => item.key === followUpKey(messageId) && item.email === email && item.state !== 'closed')) writeQueue(deps.triageDir, withoutFollowUp(queue, email, messageId));
    // The session may have moved or been cancelled while the dialog was open.
    await sessionsChanged(deps, email);
  }
  return decorate(deps, email)(conversation);
}

const withoutFollowUp = (queue: TriageQueue, email: string, messageId: string): TriageQueue => ({ ...queue, items: queue.items.filter((item) => item.key !== followUpKey(messageId) || item.email !== email) });

/** Takes a message's open Later back, as if it had not been chosen. The Worker goes first, so a failure leaves the choice to undo again. */
export async function undoLater(deps: LaterDeps, email: string, input: Record<string, unknown>): Promise<Conversation> {
  const conversationId = text(input.conversationId, 'conversationId', 100);
  const messageId = text(input.messageId, 'messageId', 100);
  const mine = (message?: { conversationId: string; messageId: string }) => message?.messageId === messageId && message.conversationId === conversationId;
  const undone = [
    ...loadQueue(deps).items.filter((item) => item.email === email && item.state !== 'closed' && mine(item.message)).map((item) => item.message!),
    ...deps.agendas().list(email).filter((agenda) => agenda.status === 'active').flatMap((agenda) => agenda.items).filter((item) => openBullet(item) && mine(item.message)).map((item) => item.message!),
  ];
  // Already ticked, answered or undone elsewhere: say where it stands and change nothing.
  if (!undone.length) return decorate(deps, email)((await callWorker<{ conversation: Conversation }>(deps, '/api/admin/communication', { email, conversationId })).conversation);
  const before = undone.find((message) => message.addressed);
  const conversation = await setState(deps, email, before && !unresolved(deps, email, conversationId, messageId) ? { action: 'addressed', conversationId, through: before.through } : { action: 'reopen', conversationId });
  const queue = loadQueue(deps);
  if (queue.items.some((item) => item.email === email && item.state !== 'closed' && mine(item.message))) writeQueue(deps.triageDir, withoutFollowUp(queue, email, messageId));
  dropBullets(deps.agendas(), email, mine);
  return decorate(deps, email)(conversation);
}

/** Whether anything in the conversation is still waiting or was missed, `except` one message. */
const unresolved = (deps: LaterDeps, email: string, conversationId: string, except?: string) =>
  entriesOf(deps, email).some((entry) => entry.conversationId === conversationId && entry.state !== 'done' && entry.messageId !== except);

/**
 * Marks a conversation dealt with, up to `through` or the newest message any
 * finished Later in it covered, unless something in it is still open. It backs
 * up work already stored, so a failure is logged and leaves the conversation
 * in To review instead of failing that work.
 */
export async function resolveConversation(deps: LaterDeps, email: string, conversationId: string, through: number, timeout?: number) {
  try {
    if (unresolved(deps, email, conversationId)) return;
    const covered = entriesOf(deps, email).filter((entry) => entry.conversationId === conversationId).map((entry) => entry.through);
    await setState(deps, email, { action: 'addressed', conversationId, through: Math.max(through, ...covered) }, timeout);
  } catch (error) { logged(error); }
}

const logged = (error: unknown) => { console.error(`Later: ${error instanceof Error ? error.message : String(error)}`); };

function closeFollowUps(deps: LaterDeps, match: (item: TriageItem) => boolean, outcome: 'sent' | 'dropped') {
  const queue = loadQueue(deps);
  if (queue.items.some((item) => item.state !== 'closed' && match(item))) {
    writeQueue(deps.triageDir, { ...queue, items: queue.items.map((item) => (item.state !== 'closed' && match(item) ? close(item, outcome, today(deps)) : item)) });
  }
}

/** Marks a conversation's missed bullets dealt with, on whatever agenda they were left. */
function settleMissed(deps: LaterDeps, email: string, conversationId: string, through: number) {
  const store = deps.agendas();
  const missed = new Set(entriesOf(deps, email).filter((entry) => entry.kind === 'discuss' && entry.state === 'missed' && entry.conversationId === conversationId && entry.through <= through).map((entry) => entry.messageId));
  const settles = (item: SessionAgendaItem) => openBullet(item) && !item.message!.settled && missed.has(item.message!.messageId);
  for (const agenda of missed.size ? store.list(email) : []) {
    if (agenda.items.some(settles)) store.update(email, agenda.agendaId, agenda.revision, { items: agenda.items.map((item) => (settles(item) ? { ...item, message: { ...item.message!, settled: true } } : item)) });
  }
}

/** After the coach's reply reached the client, which nothing here may undo: closes the replies that conversation owed and what was missed in it. One chosen after the reply was written stays. */
export async function replySent(deps: LaterDeps, email: string, reply: { conversation_id: string; created_at: number }) {
  try {
    closeFollowUps(deps, (item) => item.email === email && item.message?.conversationId === reply.conversation_id && item.message.through < reply.created_at, 'sent');
    settleMissed(deps, email, reply.conversation_id, reply.created_at);
  } catch (error) { logged(error); }
  await resolveConversation(deps, email, reply.conversation_id, reply.created_at);
}

/** Nothing needed: closes everything still open for the conversation, the nightly job's drafts for it included. */
export function closeConversation(deps: LaterDeps, email: string, conversationId: string) {
  closeFollowUps(deps, (item) => item.email === email && (item.message?.conversationId === conversationId
    || (item.key.startsWith('thread:') && item.prepared.type === 'message' && item.prepared.conversationId === conversationId)), 'dropped');
  dropBullets(deps.agendas(), email, (message) => message.conversationId === conversationId);
  settleMissed(deps, email, conversationId, Infinity);
}

/** Before an agenda write that unticks a bullet: its conversation opens again first, so an outage is retried with the write and never hides the message. One the Worker no longer has holds nothing up. */
export async function reopenUnticked(deps: LaterDeps, email: string, before: SessionAgenda | null, items: unknown) {
  const unticked = before?.items.filter((item) => item.message && item.checked && Array.isArray(items) && items.some((entry) => entry?.id === item.id && entry.checked === false)) ?? [];
  await Promise.all([...new Set(unticked.map((item) => item.message!.conversationId))].map((conversationId) =>
    setState(deps, email, { action: 'reopen', conversationId }, AGENDA_TIMEOUT_MS).catch((error: unknown) => { if (!(error instanceof TriageError) || error.status !== 404) throw error; })));
}

/** After an agenda write: a bullet just ticked resolves its message. */
export async function resolveTicked(deps: LaterDeps, email: string, before: SessionAgenda | null, after: SessionAgenda) {
  const ticked = after.items.filter((item) => item.message && item.checked && before?.items.some((was) => was.id === item.id && !was.checked));
  await Promise.all([...new Map(ticked.map((item) => [item.message!.conversationId, item.message!.through]))].map(([conversationId, through]) => resolveConversation(deps, email, conversationId, through, AGENDA_TIMEOUT_MS)));
}

/**
 * Follows the booked sessions bullets wait for: one that moved takes its bullet
 * to the new day, one that was cancelled returns its message to To review. The
 * whole agenda moves when the new day has none and nothing on it belongs to
 * another session, since it was prepared for that one. An agenda the coach
 * already rescheduled by hand stays where they put it. Runs after a session
 * changes and again whenever Messages is read, so a lookup that failed, or a
 * change made elsewhere, is caught up with then.
 */
export async function sessionsChanged(deps: LaterDeps, email: string) {
  const store = deps.agendas();
  const clock = appointmentClock(coachTimeZone());
  const waitsFor = (item: SessionAgendaItem, date: string) => openBullet(item) && !item.message!.cancelledAt && !item.message!.settled && item.message!.session?.date === date ? item.message!.session.id : null;
  const waiting = () => store.list(email).filter((agenda) => agenda.status === 'active')
    .flatMap((agenda) => agenda.items.map((item) => ({ agenda, item, id: waitsFor(item, agenda.scheduledDate) })).filter((entry) => entry.id !== null));
  await Promise.all([...new Set(waiting().map((entry) => entry.id!))].map(async (id) => {
    try {
      const { appointment } = await callWorker<{ appointment: Appointment }>(deps, '/api/admin/appointments', { id });
      const next = clock.local(appointment.startsAt).date;
      // Read again after the wait, so nothing below writes over an edit made meanwhile. Each pass handles one bullet.
      for (let entry; (entry = waiting().find((each) => each.id === id && (appointment.status === 'cancelled' || next !== each.agenda.scheduledDate)));) {
        const { agenda, item } = entry;
        const message = item.message!;
        const moved = { ...message, session: { id, date: next } };
        const others = agenda.items.filter((each) => each !== item);
        if (appointment.status === 'cancelled') {
          // An agenda Later started, with nothing left on it but cancelled bullets, goes with its session.
          const only = agenda.items.some((each) => each.message?.startedAgenda) && others.every((each) => each.message?.cancelledAt) && !agenda.exercises.length && !agenda.liveNote && !agenda.linkedSessionId;
          store.update(email, agenda.agendaId, agenda.revision, { items: agenda.items.map((each) => (each === item ? { ...item, message: { ...message, cancelledAt: timestamp(deps) } } : each)), ...(only ? { status: 'cancelled' } : {}) });
        } else if (store.activeOn(email, next) || others.some((each) => each.message?.session && each.message.session.id !== id)) {
          const kept = putBullet(store, email, next, { ...item, message: moved });
          dropBullets(store, email, (each) => each.messageId === message.messageId, kept);
        } else {
          // Ticked bullets of this session too, so one unticked later still follows it.
          store.update(email, agenda.agendaId, agenda.revision, { scheduledDate: next, items: agenda.items.map((each) =>
            each.message?.session?.id === id && each.message.session.date === agenda.scheduledDate ? { ...each, message: { ...each.message!, session: { id, date: next } } } : each) });
        }
      }
    } catch (error) { logged(error); }
  }));
}
