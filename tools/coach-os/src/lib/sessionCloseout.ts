/**
 * The post-session closeout (issue #465), on the Coach OS VM: what
 * `/api/session-closeout` and `/api/follow-ups` share.
 *
 * `readCloseout` finds the promises in a closeout's text (the recording's
 * private notes and recap, the reviewed dictation, the agenda's live note) and
 * reconciles them with the stored records. `queuePromise` puts one on the
 * follow-ups triage page under its durable key, `promise:<id>#1`, whether
 * Closeout or the nightly job asks, and records that on the promise.
 *
 * Everything stays on this machine: the session store and the triage queue are
 * local files, and nothing here calls production.
 */
import { shortHash } from './clientFilesPaths';
import { CLIENT_FILE_SECTIONS } from './clientFilesSchema';
import { coachDay } from './dateKeys';
import {
  TriageError, parseTriageInput, queueItem, readQueue, settle, summarize, writeQueue, type TriageItem,
  type PreparedWork, type QueueResult, type TriageInput, type TriageOutcome, type TriageQueue, type TriageState, type TriageSummary,
} from './followUpTriage';
import type { SessionAgenda } from './sessionAgendaStore';
import { promiseIdOfKey, type CloseoutAnchors, type SessionPromise } from './sessionPromiseStore';
import { detectPromises, nameWords, supportingSegment } from './sessionPromises';
import type { SessionStore } from './sessionStore';

export type CloseoutDeps = {
  sessions: SessionStore;
  /** The follow-ups directory holding `triage.json`. */
  triageDir: string;
  /** The client's name as the registry holds it; its first word is what the triage page shows. */
  clientName: (email: string) => string | null;
  now?: () => Date;
};

/** The transcript segment a promise most likely came from, found on each read. */
export type SupportingPassage = { segmentId: string; start: number; speaker: string; text: string };

export type Closeout = {
  anchors: CloseoutAnchors;
  /** The session's date, else the agenda's. */
  date: string | null;
  agenda: Pick<SessionAgenda, 'agendaId' | 'scheduledDate' | 'status' | 'items' | 'liveNote' | 'revision'> | null;
  session: { id: string; title: string; revision: number; recapApproved: boolean } | null;
  promises: SessionPromise[];
  /** By promise id: the transcript passage behind a promise found in the recording's notes. */
  passages: Record<string, SupportingPassage>;
  /** Client-file lines queued from this closeout: `appliedOn` is set once the nightly job has written the line into the file. */
  fileNotes: Array<{ key: string; text: string; section: string; addedOn: string; appliedOn?: string }>;
  /** What the job queued for this recording before promises had ids, for the coach to see beside them. */
  legacyItems: Array<{ key: string; title: string; state: TriageState; outcome?: TriageOutcome }>;
  triage: TriageSummary;
};

function settledQueue(dir: string, today: string) {
  const { queue, changed } = settle(readQueue(dir), today);
  if (changed) writeQueue(dir, queue);
  return queue;
}

/**
 * Items the nightly job queued for this recording before promises had ids
 * (`session:<id>#<n>`). They are shown beside the promises, not matched to
 * them: The coach and the job judge whether one is already covered.
 */
function legacyItems(queue: TriageQueue, email: string, sessionId: string | null) {
  return sessionId ? queue.items.filter((item) => item.key.startsWith(`session:${sessionId}#`) && item.kind === 'owed' && item.email === email) : [];
}

/**
 * After an agenda is linked to a recording: finishes any interrupted queue,
 * keeps a promise both sides found once (`mergeLinked`), and keeps a
 * client-file line queued on both sides once (`coalesceFileNotes`).
 */
export function mergeLinkedCloseout(deps: CloseoutDeps, email: string, anchors: CloseoutAnchors) {
  const queue = settledQueue(deps.triageDir, coachDay(deps.now?.()));
  markAlreadyQueued(deps, email, deps.sessions.promises.list(email, anchors), queue);
  coalesceFileNotes(deps, email, anchors, queue);
  return deps.sessions.promises.mergeLinked(email, anchors, nameWords(deps.clientName(email)));
}

/**
 * The same client-file line queued on the agenda and on the recording before
 * they were linked is one line: the copy already written into the file, else
 * the first queued, stands, and the other unwritten copies are marked written
 * and `coveredBy` it (not removed), so the nightly job never writes the line
 * twice and can still acknowledge a copy it had already picked up. Returns
 * the queue as written.
 */
function coalesceFileNotes(deps: CloseoutDeps, email: string, anchors: CloseoutAnchors, queue: TriageQueue): TriageQueue {
  if (!anchors.agendaId || !anchors.sessionId) return queue;
  const address = email.trim().toLowerCase();
  const prefixes = notePrefixes(anchors);
  const lines = queue.items.filter((item) => item.email === address && item.outcome === 'noted' && !item.note?.coveredBy && prefixes.some((prefix) => item.key.startsWith(prefix)));
  // Duplicate key -> the key of the copy that stands for it.
  const covered = new Map<string, string>();
  for (const hash of new Set(lines.map((item) => noteHash(item.key)))) {
    const copies = lines.filter((item) => noteHash(item.key) === hash);
    if (copies.length < 2) continue;
    const keep = copies.find((item) => item.note?.appliedOn) ?? [...copies].sort((a, b) => a.addedOn.localeCompare(b.addedOn))[0];
    for (const item of copies) if (item !== keep && !item.note?.appliedOn) covered.set(item.key, keep.key);
  }
  if (!covered.size) return queue;
  const today = coachDay(deps.now?.());
  const next = { ...queue, items: queue.items.map((item) => (covered.has(item.key) && item.note ? { ...item, note: { ...item.note, appliedOn: today, coveredBy: covered.get(item.key) } } : item)) };
  writeQueue(deps.triageDir, next);
  return next;
}

/** The line's hash in a `note:<kind>:<id>:<hash>#1` key. */
function noteHash(key: string) {
  return key.slice(key.lastIndexOf(':') + 1);
}

/**
 * Proposed promises whose own key is already in the triage queue: a queue
 * interrupted after the item was written and before the promise was marked.
 * They are marked queued, so neither caller files them again.
 */
export function markAlreadyQueued(deps: CloseoutDeps, email: string, promises: SessionPromise[], queue: TriageQueue): SessionPromise[] {
  return promises.map((promise) => (promise.status === 'proposed' && queue.items.some((item) => item.key === promise.key)
    ? deps.sessions.promises.markQueued(email, promise.promiseId) : promise));
}

/**
 * One closeout with its promises. With `detect`, the closeout's text is read
 * for promises first and new ones are stored as proposed; stored ones keep
 * their ids and decisions. A proposed promise whose key the triage queue
 * already holds (see `markAlreadyQueued`) is recorded as queued first.
 */
export function readCloseout(deps: CloseoutDeps, email: string, ids: { agendaId?: unknown; sessionId?: unknown }, detect: boolean): Closeout {
  const { sessions } = deps;
  const anchors = sessions.promises.anchors(email, ids);
  const agenda = anchors.agendaId ? sessions.agendas.get(email, anchors.agendaId) : null;
  const session = anchors.sessionId ? sessions.get(email, anchors.sessionId) : null;
  const ignore = nameWords(deps.clientName(email));
  const today = coachDay(deps.now?.());
  let queue = settledQueue(deps.triageDir, today);
  // An interrupted queue is finished first, so the merge inside reconcile sees it as queued.
  markAlreadyQueued(deps, email, sessions.promises.list(email, anchors), queue);
  queue = coalesceFileNotes(deps, email, anchors, queue);
  if (detect) {
    const dictation = session && ['attached', 'reviewed'].includes(session.dictation.status) ? session.dictation.note : '';
    const candidates = detectPromises({ plan: session?.notes.plan, nextSteps: session?.recap.nextSteps, dictation, liveNote: agenda?.liveNote });
    sessions.promises.reconcile(email, anchors, candidates, ignore);
  }
  const promises = sessions.promises.list(email, anchors);
  const passages: Record<string, SupportingPassage> = {};
  if (session?.segments.length) {
    for (const promise of promises) {
      if (promise.source === 'live_note' || promise.source === 'manual') continue;
      const segment = supportingSegment(promise.detectedText || promise.text, session.segments, ignore);
      if (segment) passages[promise.promiseId] = { segmentId: segment.id, start: segment.start, speaker: segment.speaker, text: segment.text };
    }
  }
  return {
    anchors,
    date: session?.date ?? agenda?.scheduledDate ?? null,
    agenda: agenda && { agendaId: agenda.agendaId, scheduledDate: agenda.scheduledDate, status: agenda.status, items: agenda.items, liveNote: agenda.liveNote, revision: agenda.revision },
    session: session && { id: session.id, title: session.title, revision: session.revision, recapApproved: session.approvals.recap === session.revision },
    promises,
    passages,
    // One row per line, though a line queued on both sides of a link has two records.
    fileNotes: queue.items.filter((item) => item.email === email.trim().toLowerCase() && item.outcome === 'noted' && item.note
      && notePrefixes(anchors).some((prefix) => item.key.startsWith(prefix)))
      .filter((item) => !item.note!.coveredBy)
      .map((item) => ({ key: item.key, text: item.note!.text, section: item.note!.section, addedOn: item.addedOn, ...(item.note!.appliedOn ? { appliedOn: item.note!.appliedOn } : {}) })),
    legacyItems: legacyItems(queue, email.trim().toLowerCase(), anchors.sessionId).map((item) => ({ key: item.key, title: item.title, state: item.state, ...(item.outcome ? { outcome: item.outcome } : {}) })),
    triage: summarize(queue),
  };
}

/** A promise without its private evidence: what the nightly job on the Mac is given. */
export function withoutEvidence(promise: SessionPromise) {
  const { evidence: _evidence, detectedText: _detected, ...rest } = promise;
  return rest;
}

function shortDate(date: string) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** Where a queued promise came from, in the triage page's one line. */
export function promiseSourceLine(promise: SessionPromise, date: string | null): string {
  const when = date ? ` ${shortDate(date)}` : '';
  if (promise.source === 'live_note') return `Your live note${when}`;
  if (promise.source === 'manual') return `You added it at closeout${when}`;
  return `You said it in session${when}`;
}

export type QueuePromiseOptions = {
  title?: string;
  prepared?: PreparedWork;
  deadline?: string;
  nextSession?: string;
  link?: string;
  source?: string;
};

export type QueuePromiseResult = { result: QueueResult; promise: SessionPromise };

/**
 * Queues one promise on the triage page as an `owed` item under its durable
 * key, linked to the recording when there is one. See `queuePromiseInput`.
 */
export function queuePromise(deps: CloseoutDeps, email: string, promiseId: string, options: QueuePromiseOptions = {}): QueuePromiseResult {
  const { sessions } = deps;
  const promise = sessions.promises.get(email, promiseId);
  if (!promise) throw new TriageError('Promise not found', 404);
  const client = deps.clientName(email);
  if (!client) throw new TriageError('Client is not in the Coach OS registry', 409);
  const today = coachDay(deps.now?.());
  const agenda = promise.agendaId ? sessions.agendas.get(email, promise.agendaId) : null;
  const sessionId = promise.sessionId ?? agenda?.linkedSessionId ?? null;
  const date = sessionId ? sessions.get(email, sessionId)?.date ?? null : agenda?.scheduledDate ?? null;
  const link = options.link ?? (sessionId
    ? `/builder/${encodeURIComponent(email)}?view=sessions&session=${encodeURIComponent(sessionId)}`
    : `/builder/${encodeURIComponent(email)}`);
  const input = parseTriageInput({
    key: promise.key,
    email,
    client: client.split(/\s+/)[0].slice(0, 40),
    kind: 'owed',
    title: (options.title ?? promise.text).slice(0, 120),
    source: options.source ?? promiseSourceLine(promise, date),
    link,
    prepared: options.prepared ?? { type: 'none' },
    ...(options.deadline ? { deadline: options.deadline } : {}),
    ...(options.nextSession ? { nextSession: options.nextSession } : {}),
  }, today);
  return queuePromiseInput(deps, input, today);
}

/**
 * Queues a `promise:` key, for Closeout and the nightly job alike:
 *
 * - declined: answers `declined`, queues nothing;
 * - already queued: answers `exists`, and is never queued again, even after
 *   its item has aged out of the triage history;
 * - a full queue: answers `held`, and the promise stays proposed;
 * - otherwise the item is written first and the promise marked second. A
 *   crash in between leaves an item whose promise is still proposed: the next
 *   read or queue marks it, and a decline is refused while the item exists.
 */
export function queuePromiseInput(deps: CloseoutDeps, input: TriageInput, today: string = coachDay(deps.now?.())): QueuePromiseResult {
  const promiseId = promiseIdOfKey(input.key);
  if (!promiseId) throw new TriageError(`${input.key} is not a promise key`);
  const promises = deps.sessions.promises;
  const stored = promises.get(input.email, promiseId);
  if (!stored) throw new TriageError(`no promise ${input.key} for this client`, 404);
  if (stored.status === 'declined') return { result: { action: 'declined', key: input.key }, promise: stored };
  const current = settledQueue(deps.triageDir, today);
  if (stored.status === 'queued') {
    const item = current.items.find((entry) => entry.key === input.key);
    return { result: { action: 'exists', key: input.key, state: item?.state ?? 'closed', ...(item?.outcome ? { outcome: item.outcome } : {}) }, promise: stored };
  }
  const { queue, result } = queueItem(current, input, today);
  if (result.action === 'held') return { result, promise: stored };
  if (result.action === 'queued') writeQueue(deps.triageDir, queue);
  return { result, promise: promises.markQueued(input.email, promiseId) };
}

/**
 * Declines a proposed promise, unless the triage queue already holds it: then
 * it is recorded as queued instead and the decline is refused, so the two
 * never disagree.
 */
export function declinePromise(deps: CloseoutDeps, email: string, promiseId: string, revision: number): SessionPromise {
  const stored = deps.sessions.promises.get(email, promiseId);
  if (stored?.status === 'proposed') {
    const queue = settledQueue(deps.triageDir, coachDay(deps.now?.()));
    if (queue.items.some((item) => item.key === stored.key)) {
      deps.sessions.promises.markQueued(email, promiseId);
      throw new TriageError('This promise is already on the follow-ups page; decide it there', 409);
    }
  }
  return deps.sessions.promises.decline(email, promiseId, revision);
}

/** The key prefixes of a closeout's client-file lines, by anchor kind, so a session id and an agenda id never alias. */
function notePrefixes(anchors: CloseoutAnchors) {
  return [anchors.sessionId && `note:session:${anchors.sessionId}:`, anchors.agendaId && `note:agenda:${anchors.agendaId}:`].filter((prefix): prefix is string => Boolean(prefix));
}

/**
 * A line for the client's file, approved in Closeout: queued as an item
 * already decided (`outcome: "noted"`), which the nightly job on the Mac
 * writes into the file and marks applied. Coach OS never writes the file
 * itself, and nothing here leaves this machine. The key is the closeout's anchor
 * (`note:session:<id>:` or `note:agenda:<id>:`) and the line, so queueing the
 * same line twice, on either side of a linked closeout, answers `exists`. The
 * section must be one of the client file's headings.
 */
export function queueFileNote(deps: CloseoutDeps, email: string, ids: { agendaId?: unknown; sessionId?: unknown }, input: { text: unknown; section: unknown }) {
  const text = typeof input.text === 'string' ? input.text.replace(/\s+/g, ' ').trim() : '';
  const section = typeof input.section === 'string' ? input.section.replace(/\s+/g, ' ').trim() : '';
  if (!text || text.length > 600) throw new TriageError('The line must be 1 to 600 characters');
  // The client file's own headings, which the nightly job writes under and the Cockpit reads by name.
  if (!(CLIENT_FILE_SECTIONS as readonly string[]).includes(section)) throw new TriageError(`The section must be one of the client file's: ${CLIENT_FILE_SECTIONS.join(', ')}`);
  const anchors = deps.sessions.promises.anchors(email, ids);
  const client = deps.clientName(email);
  if (!client) throw new TriageError('Client is not in the Coach OS registry', 409);
  const address = email.trim().toLowerCase();
  const today = coachDay(deps.now?.());
  const hash = shortHash(`${section}\n${text}`);
  const key = anchors.sessionId ? `note:session:${anchors.sessionId}:${hash}#1` : `note:agenda:${anchors.agendaId}:${hash}#1`;
  const queue = settledQueue(deps.triageDir, today);
  // The same line queued on either side of a linked closeout is the same line.
  const existing = queue.items.find((item) => item.email === address && notePrefixes(anchors).some((prefix) => item.key === `${prefix}${hash}#1`));
  if (existing) return { action: 'exists' as const, key: existing.key };
  const date = anchors.sessionId ? deps.sessions.get(address, anchors.sessionId)?.date : deps.sessions.agendas.get(address, anchors.agendaId!)?.scheduledDate;
  const item: TriageItem = {
    key, email: address, client: client.split(/\s+/)[0].slice(0, 40), kind: 'proposed',
    title: `Client file: ${section}`.slice(0, 120),
    source: `Added at closeout${date ? ` ${shortDate(date)}` : ''}`,
    link: anchors.sessionId ? `/builder/${encodeURIComponent(address)}?view=sessions&session=${encodeURIComponent(anchors.sessionId)}` : `/builder/${encodeURIComponent(address)}`,
    prepared: { type: 'note', text, section },
    deadline: today, addedOn: today, state: 'closed', returned: false, outcome: 'noted', closedOn: today,
    note: { text, section },
  };
  writeQueue(deps.triageDir, { ...queue, items: [...queue.items, item] });
  return { action: 'noted' as const, key };
}
