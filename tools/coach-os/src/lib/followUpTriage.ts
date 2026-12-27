/**
 * Follow-up triage (issue #431): the queue behind Coach OS's /follow-ups page.
 *
 * The nightly client follow-ups job (on the coach's workstation) queues each thing the coach
 * owes a client here, with the next step already prepared, instead of filing a
 * Todoist task per item. The coach decides each one with a tap; an item he leaves
 * alone gets its default on silence when the queue is next read, so nothing
 * piles up on its own:
 *
 * - proposed and quiet items drop the day after their deadline;
 * - an owed item comes back once with a fresh deadline, then moves to the
 *   weekly list, where it waits without counting against the cap.
 *
 * At most `OPEN_CAP` items are open or snoozed at once; past that the job's
 * `queue` answers `held` and the item waits for a later night. Items the coach
 * adds by hand (`byHand`) do not count.
 *
 * The item shape is deliberately generic: a title, prepared work, the options
 * that work allows, a default and a deadline.
 *
 * The queue is a private JSON file beside the follow-ups ledger, on the VM
 * where Coach OS runs. Only node builtins here: CI imports this without the
 * Coach OS dependencies.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addDaysToKey, isDateKey } from './dateKeys';

export const TRIAGE_KINDS = ['owed', 'proposed', 'quiet'] as const;
export type TriageKind = (typeof TRIAGE_KINDS)[number];

/** The coach's cap (2026-11-16): about seven items open at once, snoozed ones included. */
export const OPEN_CAP = 7;
/** Days an item stays open when the job gives no deadline, and after a snooze or an owed item's one return. */
export const DEADLINE_DAYS: Record<TriageKind, number> = { owed: 2, proposed: 3, quiet: 4 };
/** Closed items are kept this long for the page's "Done lately" and the job's reads, then pruned. */
const KEEP_CLOSED_DAYS = 30;
/** The Worker's limit on one message body. */
export const MAX_PREPARED_LENGTH = 4000;

/**
 * The next step, done ahead of time.
 * - message: a draft for the client's message thread; Send posts it.
 * - note: a line for the client file; Queue note hands it to the next job run, which adds it.
 * - link: work that has its own page, such as a session recap to review and publish.
 * - none: nothing to prepare; Done, Snooze or Drop.
 */
export type PreparedWork =
  | { type: 'message'; text: string; conversationId?: string }
  | { type: 'note'; text: string; section: string }
  | { type: 'link'; text: string; href: string }
  | { type: 'none' };

export type TriageState = 'open' | 'snoozed' | 'weekly' | 'closed';
export type TriageOutcome = 'sent' | 'noted' | 'done' | 'dropped' | 'lapsed';

export type TriageItem = {
  /** The follow-ups ledger key (`session:<id>#1`), so the Mac ledger and the queue name the same thing. */
  key: string;
  email: string;
  /** First name, as the page shows it. */
  client: string;
  kind: TriageKind;
  /** What to do, short: "Send the hinge drill video". */
  title: string;
  /** Where it came from, one line: "You said it in session Wed 12 Nov". */
  source: string;
  /** The source in Coach OS, when there is one. */
  link?: string;
  prepared: PreparedWork;
  /** The last day this item waits for a decision. */
  deadline: string;
  /** The client's next booked session, when the job knows it: offered as a snooze length. */
  nextSession?: string;
  addedOn: string;
  state: TriageState;
  /** An owed item that already came back once; next silence sends it to the weekly list. */
  returned: boolean;
  snoozedUntil?: string;
  outcome?: TriageOutcome;
  closedOn?: string;
  /** The job's "looks done" evidence, shown on the card. */
  hint?: string;
  /** The message Send posted, or is posting: its id is reused on a retry of the same text, so the client never gets two. */
  sending?: { messageId: string; text: string };
  /** A noted item: the text the coach approved, and the day the job wrote it into the client file. `coveredBy`: a duplicate of that line from a linked closeout, never written itself. */
  note?: { text: string; section: string; appliedOn?: string; coveredBy?: string };
  /** The coach added it from Messages, so it is outside the cap that paces the nightly job. */
  byHand?: true;
  /** The client message a Reply later is for (issue #82). `due` is the day it waits until; the item's own deadline moves on after that. */
  message?: { conversationId: string; messageId: string; through: number; savedAt: number; due: string; addressed?: boolean };
};

export type TriageQueue = { version: 1; items: TriageItem[] };

export class TriageError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function emptyQueue(): TriageQueue {
  return { version: 1, items: [] };
}

export function readQueue(dir: string): TriageQueue {
  const path = join(dir, 'triage.json');
  if (!existsSync(path)) return emptyQueue();
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<TriageQueue>;
  if (value.version !== 1 || !Array.isArray(value.items)) throw new TriageError(`${path} is not a version 1 triage queue`, 500);
  return value as TriageQueue;
}

export function writeQueue(dir: string, queue: TriageQueue) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'triage.json');
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(queue, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

/**
 * Applies every default on silence that is due by `today`, and returns snoozed
 * items whose day has come. Pure; `changed` says whether to write it back.
 */
export function settle(queue: TriageQueue, today: string): { queue: TriageQueue; changed: boolean } {
  let changed = false;
  const items = queue.items.flatMap((item): TriageItem[] => {
    if (item.state === 'closed') {
      const keep = item.outcome === 'noted' && !item.note?.appliedOn;
      // A noted line is kept while it waits for the file, then for the usual time after it went in.
      const since = item.note?.appliedOn ?? item.closedOn;
      if (!keep && since && since < addDaysToKey(today, -KEEP_CLOSED_DAYS)) { changed = true; return []; }
      return [item];
    }
    let next = item;
    if (next.state === 'snoozed' && next.snoozedUntil && next.snoozedUntil <= today) {
      const { snoozedUntil: _until, ...rest } = next;
      next = { ...rest, state: 'open', deadline: addDaysToKey(today, DEADLINE_DAYS[next.kind]) };
    }
    if (next.state === 'open' && next.deadline < today) {
      if (next.kind !== 'owed') next = { ...next, state: 'closed', outcome: 'lapsed', closedOn: today };
      else if (!next.returned) next = { ...next, returned: true, deadline: addDaysToKey(today, DEADLINE_DAYS.owed) };
      else next = { ...next, state: 'weekly' };
    }
    if (next !== item) changed = true;
    return [next];
  });
  return { queue: { ...queue, items }, changed };
}

/** `open` and `snoozed` count against the cap; `byHand` is how many open or snoozed ones do not. */
export type TriageSummary = { open: number; snoozed: number; weekly: number; byHand: number; cap: number; room: number };

export function summarize(queue: TriageQueue): TriageSummary {
  const count = (state: TriageState, byHand = false) => queue.items.filter((item) => item.state === state && Boolean(item.byHand) === byHand).length;
  const open = count('open');
  const snoozed = count('snoozed');
  return { open, snoozed, weekly: count('weekly') + count('weekly', true), byHand: count('open', true) + count('snoozed', true), cap: OPEN_CAP, room: Math.max(0, OPEN_CAP - open - snoozed) };
}

/** What happens if the coach does nothing, in the page's words. */
export function silenceText(item: TriageItem): string {
  if (item.state === 'weekly') return 'Waits on the weekly list';
  if (item.state === 'snoozed') return 'Back on the list then';
  if (item.kind !== 'owed') return 'Drops';
  return item.returned ? 'Moves to the weekly list' : `Back once with ${DEADLINE_DAYS.owed} more days, then the weekly list`;
}

export type SnoozeChoice = { label: string; until: string };

/** The fixed snooze lengths: tomorrow, the next session when one is booked, and a week. The page adds a date field. */
export function snoozeChoices(item: Pick<TriageItem, 'nextSession'>, today: string): SnoozeChoice[] {
  const choices = [{ label: 'Tomorrow', until: addDaysToKey(today, 1) }];
  if (item.nextSession && item.nextSession > addDaysToKey(today, 1)) choices.push({ label: 'Next session', until: item.nextSession });
  choices.push({ label: '1 week', until: addDaysToKey(today, 7) });
  return choices;
}

const KEY = /^(session|promise|agenda|note|thread|check|capture|quiet|prep):[A-Za-z0-9._-]+(:[A-Za-z0-9._-]+)*#[0-9]{1,3}$/;
/** A closeout promise's one key (issue #465): any other `promise:` key is refused, so none slips past its decline check. */
const PROMISE_KEY = /^promise:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}#1$/;
const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]+$/;
const RELATIVE_COACH_OS_LINK = /^\/(?!\/)[^\s\\]*$/;

function hasControlOrBackslash(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

function isCoachOsLink(link: string, publicOrigin?: string | null): boolean {
  if (!link || hasControlOrBackslash(link)) return false;
  if (RELATIVE_COACH_OS_LINK.test(link)) {
    try {
      const base = new URL('https://coach-os.invalid');
      const resolved = new URL(link, base);
      return resolved.origin === base.origin && resolved.protocol === base.protocol && !resolved.username && !resolved.password;
    } catch {
      return false;
    }
  }
  const configuredOrigin = (publicOrigin ?? (typeof process !== 'undefined' ? process.env?.COACH_OS_PUBLIC_ORIGIN : undefined))?.trim();
  if (!configuredOrigin) return false;
  try {
    const target = new URL(link);
    const configured = new URL(configuredOrigin);
    return (target.protocol === 'https:' || target.protocol === 'http:')
      && target.origin === configured.origin
      && !target.username
      && !target.password;
  } catch {
    return false;
  }
}

/** What the job sends for one item; `queueItem` checks it and fills the rest. */
export type TriageInput = {
  key: string;
  email: string;
  client: string;
  kind: TriageKind;
  title: string;
  source: string;
  link?: string;
  prepared: PreparedWork;
  deadline?: string;
  nextSession?: string;
};

function text(value: unknown, name: string, max: number, problems: string[]): string {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result) problems.push(`${name} is required`);
  else if (result.length > max) problems.push(`${name} is ${result.length} characters; keep it under ${max}`);
  return result;
}

/** Checks one item from the job. Throws a TriageError naming every problem. */
export function parseTriageInput(value: unknown, today: string, publicOrigin?: string | null): TriageInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TriageError('item must be an object');
  const input = value as Record<string, unknown>;
  const problems: string[] = [];
  const key = typeof input.key === 'string' ? input.key : '';
  if (!KEY.test(key)) problems.push(`key "${key}" is not a follow-ups key like session:<id>#1`);
  else if (key.startsWith('promise:') && !PROMISE_KEY.test(key)) problems.push(`key "${key}" is not a promise key: promise:<promiseId>#1`);
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (!EMAIL.test(email)) problems.push('email is not an address');
  const kind = input.kind as TriageKind;
  if (!TRIAGE_KINDS.includes(kind)) problems.push(`kind must be one of ${TRIAGE_KINDS.join(', ')}`);
  const client = text(input.client, 'client', 40, problems);
  const title = text(input.title, 'title', 120, problems);
  const source = text(input.source, 'source', 160, problems);
  const link = typeof input.link === 'string' && input.link.trim() ? input.link.trim() : undefined;
  if (link && !isCoachOsLink(link, publicOrigin)) problems.push('link must be a Coach OS URL or path');
  const deadline = input.deadline === undefined ? undefined : input.deadline;
  if (deadline !== undefined && (!isDateKey(deadline) || deadline < today || deadline > addDaysToKey(today, 30))) problems.push('deadline must be a date from today to 30 days out');
  const nextSession = input.nextSession === undefined ? undefined : input.nextSession;
  if (nextSession !== undefined && (!isDateKey(nextSession) || nextSession <= today)) problems.push('nextSession must be a date after today');
  const prepared = parsePrepared(input.prepared, problems, publicOrigin);
  if (problems.length) throw new TriageError(problems.join('; '));
  return { key, email, client, kind, title, source, link, prepared, deadline: deadline as string | undefined, nextSession: nextSession as string | undefined };
}

function parsePrepared(value: unknown, problems: string[], publicOrigin?: string | null): PreparedWork {
  const prepared = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  switch (prepared.type) {
    case 'message': {
      const conversationId = typeof prepared.conversationId === 'string' && prepared.conversationId ? prepared.conversationId : undefined;
      if (conversationId && conversationId.length > 100) problems.push('prepared.conversationId is too long');
      return { type: 'message', text: text(prepared.text, 'prepared.text', MAX_PREPARED_LENGTH, problems), ...(conversationId ? { conversationId } : {}) };
    }
    case 'note':
      return { type: 'note', text: text(prepared.text, 'prepared.text', 600, problems), section: text(prepared.section, 'prepared.section', 60, problems) };
    case 'link': {
      const href = typeof prepared.href === 'string' ? prepared.href.trim() : '';
      if (!isCoachOsLink(href, publicOrigin)) problems.push('prepared.href must be a Coach OS URL or path');
      return { type: 'link', text: text(prepared.text, 'prepared.text', 120, problems), href };
    }
    case 'none':
      return { type: 'none' };
    default:
      problems.push('prepared.type must be message, note, link or none');
      return { type: 'none' };
  }
}

export type QueueResult =
  | { action: 'queued'; key: string; item: TriageItem; summary: TriageSummary }
  | { action: 'exists'; key: string; state: TriageState; outcome?: TriageOutcome }
  | { action: 'held'; key: string; summary: TriageSummary }
  /** A closeout promise the coach declined: never queued (issue #465). */
  | { action: 'declined'; key: string };

/** Adds one item unless its key is already queued or the open cap is reached. Settle first. With `message`, the coach adds it by hand and the cap does not apply. */
export function queueItem(queue: TriageQueue, input: TriageInput, today: string, message?: TriageItem['message']): { queue: TriageQueue; result: QueueResult } {
  const existing = queue.items.find((item) => item.key === input.key);
  if (existing) return { queue, result: { action: 'exists', key: input.key, state: existing.state, ...(existing.outcome ? { outcome: existing.outcome } : {}) } };
  const summary = summarize(queue);
  if (!message && summary.room === 0) return { queue, result: { action: 'held', key: input.key, summary } };
  const item: TriageItem = {
    ...input,
    deadline: input.deadline ?? addDaysToKey(today, DEADLINE_DAYS[input.kind]),
    addedOn: today,
    state: 'open',
    returned: false,
    ...(message ? { byHand: true, message } : {}),
  };
  for (const name of ['link', 'nextSession'] as const) if (item[name] === undefined) delete item[name];
  const next = { ...queue, items: [...queue.items, item] };
  return { queue: next, result: { action: 'queued', key: input.key, item, summary: summarize(next) } };
}

export type TriageDecision =
  | { action: 'done' }
  | { action: 'drop' }
  | { action: 'snooze'; until: string }
  | { action: 'note'; text: string };

/** Records one of the coach's taps. Send goes through `beginSend` and `finishSend`, because it calls production in between. */
export function decide(queue: TriageQueue, key: string, decision: TriageDecision, today: string): TriageQueue {
  const item = waiting(queue, key);
  let next: TriageItem;
  switch (decision.action) {
    case 'done': next = close(item, 'done', today); break;
    case 'drop': next = close(item, 'dropped', today); break;
    case 'snooze':
      if (!isDateKey(decision.until) || decision.until <= today || decision.until > addDaysToKey(today, 90)) throw new TriageError('snooze to a date from tomorrow to 90 days out');
      // A weekly item doesn't count against the cap; a snoozed one does.
      if (item.state === 'weekly' && !item.byHand && summarize(queue).room === 0) throw new TriageError(`${OPEN_CAP} follow-ups are already open or snoozed; decide one first`, 409);
      next = { ...item, state: 'snoozed', snoozedUntil: decision.until, ...(item.message ? { message: { ...item.message, due: decision.until } } : {}) };
      break;
    case 'note': {
      if (item.prepared.type !== 'note') throw new TriageError('this item has no client file note');
      const noteText = decision.text.trim();
      if (!noteText || noteText.length > 600) throw new TriageError('the note must be 1 to 600 characters');
      next = { ...close(item, 'noted', today), note: { text: noteText, section: item.prepared.section } };
      break;
    }
  }
  return replace(queue, next);
}

/** Before posting a message: the id to post it under. The same text keeps its id, so a retry is a replay, not a second message. */
export function beginSend(queue: TriageQueue, key: string, body: string, newId: () => string = randomUUID): { queue: TriageQueue; item: TriageItem; messageId: string } {
  const item = waiting(queue, key);
  if (item.prepared.type !== 'message') throw new TriageError('this item has no message to send');
  const textToSend = body.trim();
  if (!textToSend || textToSend.length > MAX_PREPARED_LENGTH) throw new TriageError(`the message must be 1 to ${MAX_PREPARED_LENGTH} characters`);
  const messageId = item.sending?.text === textToSend ? item.sending.messageId : newId();
  const next = { ...item, sending: { messageId, text: textToSend } };
  return { queue: replace(queue, next), item: next, messageId };
}

/** After production stored the message. A replayed send of an item already closed as sent is fine. */
export function finishSend(queue: TriageQueue, key: string, messageId: string, today: string): TriageQueue {
  const item = find(queue, key);
  if (item.state === 'closed') return queue;
  if (item.sending?.messageId !== messageId) throw new TriageError('a different message is being sent for this item', 409);
  return replace(queue, close(item, 'sent', today));
}

/** The job's "looks done" evidence: once per item. */
export function addHint(queue: TriageQueue, key: string, hint: string): { queue: TriageQueue; added: boolean } {
  const item = find(queue, key);
  if (item.hint) return { queue, added: false };
  const value = hint.trim();
  if (!value || value.length > 200) throw new TriageError('the hint must be 1 to 200 characters');
  return { queue: replace(queue, { ...item, hint: value }), added: true };
}

/** The job wrote a noted item into the client file. */
export function markApplied(queue: TriageQueue, key: string, today: string): TriageQueue {
  const item = find(queue, key);
  if (item.outcome !== 'noted' || !item.note) throw new TriageError('only a noted item can be applied', 409);
  if (item.note.appliedOn) return queue;
  return replace(queue, { ...item, note: { ...item.note, appliedOn: today } });
}

function find(queue: TriageQueue, key: string): TriageItem {
  const item = queue.items.find((entry) => entry.key === key);
  if (!item) throw new TriageError(`no follow-up ${key}`, 404);
  return item;
}

function waiting(queue: TriageQueue, key: string): TriageItem {
  const item = find(queue, key);
  if (item.state === 'closed') throw new TriageError(`${key} is already ${item.outcome}`, 409);
  return item;
}

export function close(item: TriageItem, outcome: TriageOutcome, today: string): TriageItem {
  const { snoozedUntil: _until, ...rest } = item;
  return { ...rest, state: 'closed', outcome, closedOn: today };
}

function replace(queue: TriageQueue, next: TriageItem): TriageQueue {
  return { ...queue, items: queue.items.map((item) => (item.key === next.key ? next : item)) };
}
