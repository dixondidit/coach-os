import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { validateAgendaId } from './sessionAgendaStore';
import {
  MAX_PROMISE_EVIDENCE, MAX_PROMISE_TEXT, PROMISE_SOURCES, edited, holdsPassage, matchPromise, promiseFingerprint, promiseScore,
  type PromiseCandidate, type PromiseSource,
} from './sessionPromises';
import {
  SessionConflictError,
  SessionNotFoundError,
  SessionValidationError,
  validateClientEmail,
  validateRevision,
  validateSessionId,
} from './sessionReview';

/** proposed: waiting on the coach. queued: on the follow-ups triage page. declined: not a follow-up, and never proposed again. */
export type SessionPromiseStatus = 'proposed' | 'queued' | 'declined';

export type SessionPromise = {
  promiseId: string;
  /** The follow-ups key the triage queue and the Mac ledger file it under: `promise:<promiseId>#1`. */
  key: string;
  clientEmail: string;
  /** The one thing it is anchored to: an agenda (no recording needed) or a recording session. */
  agendaId: string | null;
  sessionId: string | null;
  source: PromiseSource;
  /** What the coach promised, as he last edited it. */
  text: string;
  /** The wording first found, which a regenerated recap is matched against. */
  detectedText: string;
  fingerprint: string;
  /**
   * The passage it came from. Private: it never leaves this machine for production. Cleared by
   * retention, and by deleting the recording (`clearRecordingEvidence`) or the draft (`clearDraftEvidence`).
   */
  evidence: string;
  status: SessionPromiseStatus;
  revision: number;
  createdAt: number;
  updatedAt: number;
  decidedAt: number | null;
};

/** One closeout: an agenda, a recording session, or both once linked. */
export type CloseoutAnchors = { agendaId: string | null; sessionId: string | null };

type PromiseRow = {
  promise_id: string;
  client_email: string;
  agenda_id: string | null;
  session_id: string | null;
  source: PromiseSource;
  text: string;
  detected_text: string;
  fingerprint: string;
  evidence: string;
  status: SessionPromiseStatus;
  revision: number;
  created_at: number;
  updated_at: number;
  decided_at: number | null;
};

const KEY_RE = /^promise:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})#1$/;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS session_promises (
    promise_id TEXT PRIMARY KEY,
    client_email TEXT NOT NULL,
    agenda_id TEXT REFERENCES session_agendas(agenda_id) ON DELETE CASCADE,
    session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK(source IN (${PROMISE_SOURCES.map((source) => `'${source}'`).join(', ')})),
    text TEXT NOT NULL,
    detected_text TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    evidence TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('proposed', 'queued', 'declined')),
    revision INTEGER NOT NULL CHECK(revision > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    decided_at INTEGER,
    CHECK((agenda_id IS NULL) != (session_id IS NULL))
  );
  CREATE INDEX IF NOT EXISTS session_promises_agenda ON session_promises(agenda_id) WHERE agenda_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS session_promises_session ON session_promises(session_id) WHERE session_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS session_promises_client ON session_promises(client_email, created_at);
`;

/** The triage key for a promise. */
export function promiseKey(promiseId: string): string {
  return `promise:${promiseId}#1`;
}

/** The promise id in a `promise:<id>#1` key, or null for any other key. */
export function promiseIdOfKey(key: string): string | null {
  return KEY_RE.exec(key)?.[1] ?? null;
}

function view(row: PromiseRow): SessionPromise {
  return {
    promiseId: row.promise_id,
    key: promiseKey(row.promise_id),
    clientEmail: row.client_email,
    agendaId: row.agenda_id,
    sessionId: row.session_id,
    source: row.source,
    text: row.text,
    detectedText: row.detected_text,
    fingerprint: row.fingerprint,
    evidence: row.evidence,
    status: row.status,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    decidedAt: row.decided_at,
  };
}

function validateText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new SessionValidationError('Promise text is required');
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length > MAX_PROMISE_TEXT) throw new SessionValidationError(`Promise text is at most ${MAX_PROMISE_TEXT} characters`);
  return text;
}

function validateCandidate(value: PromiseCandidate): PromiseCandidate {
  if (!PROMISE_SOURCES.includes(value.source)) throw new SessionValidationError(`source must be one of ${PROMISE_SOURCES.join(', ')}`);
  const evidence = typeof value.evidence === 'string' ? value.evidence.trim() : '';
  if (evidence.length > MAX_PROMISE_EVIDENCE) throw new SessionValidationError(`evidence is at most ${MAX_PROMISE_EVIDENCE} characters`);
  return { text: validateText(value.text), evidence, source: value.source };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validatePromiseId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_RE.test(value.toLowerCase())) throw new SessionValidationError('promiseId must be a UUID');
  return value.toLowerCase();
}

/**
 * Durable promise records for the post-session closeout (issue #465), in
 * `session_promises` inside the private `sessions.sqlite`. Reached as
 * `SessionStore.promises`, on that store's connection.
 *
 * Each promise has a UUID that never changes and one anchor: the agenda it was
 * found under (which needs no recording) or the recording session. A closeout
 * reads both anchors once an agenda is linked to a session, so linking a
 * recording later keeps every id and decision, and unlinking a wrong match
 * takes the other anchor's promises away again. Deleting the anchor deletes its
 * promises.
 *
 * Stored records are the source of truth. `reconcile` maps what a regenerated
 * recap says onto the records already there, so a declined promise is never
 * proposed again and a new one never renumbers the rest. The follow-ups key is
 * `promise:<promiseId>#1`, the same for Closeout and the nightly job.
 *
 * No method writes to `sessions` or `session_agendas`, so nothing here clears
 * a recap approval or reopens publication.
 */
export class SessionPromiseStore {
  /** Creates the table and its indexes in one transaction. `db` must already hold `sessions` and `session_agendas`. */
  constructor(private db: Database.Database) {
    this.db.transaction(() => this.db.exec(SCHEMA)).immediate();
  }

  private row(email: string, promiseId: string): PromiseRow | undefined {
    return this.db.prepare('SELECT * FROM session_promises WHERE client_email = ? AND promise_id = ?').get(email, promiseId) as PromiseRow | undefined;
  }

  private current(email: string, promiseId: string, revision: number): PromiseRow {
    const row = this.row(email, promiseId);
    if (!row) throw new SessionNotFoundError('Promise not found');
    if (row.revision !== revision) throw new SessionConflictError('Promise was changed; reload and try again');
    return row;
  }

  /**
   * Both anchors of one closeout, checked against the client: the agenda and
   * the session it is linked to, whichever side the caller names.
   */
  anchors(clientEmail: string, input: { agendaId?: unknown; sessionId?: unknown }): CloseoutAnchors {
    const email = validateClientEmail(clientEmail);
    const agendaId = input.agendaId === undefined || input.agendaId === null || input.agendaId === '' ? null : validateAgendaId(input.agendaId);
    const sessionId = input.sessionId === undefined || input.sessionId === null || input.sessionId === '' ? null : validateSessionId(input.sessionId);
    if (!agendaId && !sessionId) throw new SessionValidationError('Give an agendaId or a sessionId');
    if (agendaId && sessionId) throw new SessionValidationError('Give an agendaId or a sessionId, not both');
    if (agendaId) {
      const agenda = this.db.prepare('SELECT linked_session_id FROM session_agendas WHERE client_email = ? AND agenda_id = ?').get(email, agendaId) as { linked_session_id: string | null } | undefined;
      if (!agenda) throw new SessionNotFoundError('Agenda not found');
      return { agendaId, sessionId: agenda.linked_session_id };
    }
    if (!this.db.prepare('SELECT 1 FROM sessions WHERE client_email = ? AND id = ?').get(email, sessionId)) throw new SessionNotFoundError('Session not found');
    const agenda = this.db.prepare('SELECT agenda_id FROM session_agendas WHERE client_email = ? AND linked_session_id = ?').get(email, sessionId) as { agenda_id: string } | undefined;
    return { agendaId: agenda?.agenda_id ?? null, sessionId };
  }

  private rows(email: string, anchors: CloseoutAnchors): PromiseRow[] {
    return this.db.prepare('SELECT * FROM session_promises WHERE client_email = ? AND (agenda_id = ? OR session_id = ?) ORDER BY created_at, rowid')
      .all(email, anchors.agendaId, anchors.sessionId) as PromiseRow[];
  }

  /** Every promise of one closeout, oldest first. Order never changes as promises are added. */
  list(clientEmail: string, anchors: CloseoutAnchors): SessionPromise[] {
    return this.rows(validateClientEmail(clientEmail), anchors).map(view);
  }

  /** Every promise of the client's, oldest first. */
  listForClient(clientEmail: string): SessionPromise[] {
    const rows = this.db.prepare('SELECT * FROM session_promises WHERE client_email = ? ORDER BY created_at, rowid').all(validateClientEmail(clientEmail)) as PromiseRow[];
    return rows.map(view);
  }

  get(clientEmail: string, promiseId: string): SessionPromise | null {
    const row = this.row(validateClientEmail(clientEmail), validatePromiseId(promiseId));
    return row ? view(row) : null;
  }

  /**
   * Maps candidates found in the closeout's text onto stored promises and adds
   * the new ones as proposed, anchored to the session when there is one (the
   * text is the recording's) unless the candidate came from the live note.
   * Stored records are never changed, renumbered or removed here, whatever
   * their status, so a declined promise stays declined after a recap is
   * regenerated. Matches are assigned strongest first across the whole text,
   * one candidate to one record, so a near wording never takes a record from
   * an exact one. A candidate left over that is the same promise said again
   * in another source than the one that claimed a record adds nothing;
   * anything less alike is a new promise. `ignore` holds the client's name.
   * Returns every promise of the closeout, and which were new.
   */
  reconcile(clientEmail: string, anchors: CloseoutAnchors, candidates: PromiseCandidate[], ignore: ReadonlySet<string> = new Set()): { promises: SessionPromise[]; added: string[] } {
    const email = validateClientEmail(clientEmail);
    const checked = candidates.map(validateCandidate);
    return this.db.transaction(() => {
      this.mergeLinked(email, anchors, ignore);
      const stored = this.rows(email, anchors).map(view);
      // Which sources have claimed each record in this pass.
      const taken = new Map<string, Set<PromiseSource>>();
      const claim = (promiseId: string, source: PromiseSource) => taken.set(promiseId, new Set([...(taken.get(promiseId) ?? []), source]));
      const pairs = checked.flatMap((candidate, index) => stored.map((promise, order) => ({ index, order, promise, score: promiseScore(candidate.text, candidate.source, promise, ignore).score })))
        .filter((pair) => pair.score > 0)
        .sort((a, b) => b.score - a.score || a.index - b.index || a.order - b.order);
      // Candidate index -> the record it was matched to.
      const assigned = new Map<number, string>();
      for (const pair of pairs) {
        if (assigned.has(pair.index) || taken.has(pair.promise.promiseId)) continue;
        assigned.set(pair.index, pair.promise.promiseId);
        claim(pair.promise.promiseId, checked[pair.index].source);
      }
      // A leftover line that says a claimed record's promise again (the live note and the transcript) adds nothing,
      // but only when it is the one line that does, as the link merge decides: two lines in one sentence stay two.
      const sayAgain = (promise: SessionPromise) => checked.map((_, index) => index)
        .filter((index) => assigned.get(index) !== promise.promiseId && promiseScore(checked[index].text, checked[index].source, promise, ignore).saidAgain);
      const added: string[] = [];
      for (const [index, candidate] of checked.entries()) {
        if (assigned.has(index)) continue;
        const again = stored.find((promise) => taken.has(promise.promiseId) && !taken.get(promise.promiseId)!.has(candidate.source)
          && promiseScore(candidate.text, candidate.source, promise, ignore).saidAgain && sayAgain(promise).length === 1);
        if (again) { assigned.set(index, again.promiseId); claim(again.promiseId, candidate.source); continue; }
        const promise = this.insert(email, anchors, candidate);
        stored.push(promise);
        assigned.set(index, promise.promiseId);
        claim(promise.promiseId, candidate.source);
        added.push(promise.promiseId);
      }
      return { promises: this.rows(email, anchors).map(view), added };
    }).immediate();
  }

  /**
   * Once an agenda and a session are one closeout, a promise both sides found
   * in their text is kept once. A pair is the same promise said again (an
   * edited record by its current text) with no other candidate on either
   * side: an ambiguous match ("the ankle video" and "the mobility video"
   * against "the ankle mobility drill video") deletes nothing. Of a pair, a
   * copy found in text and never touched by the coach is deleted while it is
   * still proposed: the decided copy, else the older one, stays. A copy no
   * text would bring back if a wrong link is undone (added by hand or by the
   * job), or one the coach has edited, declined or restored, is never deleted,
   * and no decision is copied from one copy to the other: both stay visible
   * and the coach decides the duplicate once. Returns how many went.
   */
  mergeLinked(clientEmail: string, anchors: CloseoutAnchors, ignore: ReadonlySet<string> = new Set()): number {
    if (!anchors.agendaId || !anchors.sessionId) return 0;
    const email = validateClientEmail(clientEmail);
    if (!this.db.inTransaction) return this.db.transaction(() => this.mergeLinked(email, anchors, ignore)).immediate();
    const rows = this.rows(email, anchors).map(view);
    const onAgenda = rows.filter((promise) => promise.agendaId);
    const onSession = rows.filter((promise) => promise.sessionId);
    const pairs = onAgenda.flatMap((left) => onSession.map((right) => ({ left, right, ...promiseScore(left.text, left.source, right, ignore, true) })))
      .filter((pair) => pair.saidAgain);
    const count = (id: string) => pairs.filter((pair) => pair.left.promiseId === id || pair.right.promiseId === id).length;
    const touched = (promise: SessionPromise) => promise.source === 'manual' || promise.source === 'agent' || edited(promise) || promise.revision > 1;
    const deletable = (promise: SessionPromise) => promise.status === 'proposed' && !touched(promise);
    const drop: string[] = [];
    for (const { left, right } of pairs) {
      if (count(left.promiseId) > 1 || count(right.promiseId) > 1) continue;
      const loser = deletable(left) && deletable(right) ? (left.createdAt <= right.createdAt ? right : left)
        : deletable(left) ? left : deletable(right) ? right : null;
      if (loser) drop.push(loser.promiseId);
    }
    const remove = this.db.prepare("DELETE FROM session_promises WHERE client_email = ? AND promise_id = ? AND status = 'proposed'");
    for (const id of drop) remove.run(email, id);
    return drop.length;
  }

  /**
   * One promise named by the coach in Closeout or by the nightly job. When the
   * closeout already holds the same promise, returns that record, whatever its
   * status, and writes nothing: the job learns it was declined or queued.
   */
  propose(clientEmail: string, anchors: CloseoutAnchors, candidate: PromiseCandidate, ignore: ReadonlySet<string> = new Set()): { promise: SessionPromise; created: boolean } {
    const email = validateClientEmail(clientEmail);
    const checked = validateCandidate(candidate);
    return this.db.transaction(() => {
      const existing = matchPromise(checked.text, this.rows(email, anchors).map(view), new Set(), ignore, checked.source);
      if (existing) return { promise: existing, created: false };
      return { promise: this.insert(email, anchors, checked), created: true };
    }).immediate();
  }

  /**
   * Clears evidence that may quote a recording's transcript, for the session
   * store to call inside the transaction that deletes the recording. Evidence
   * supplied by hand or by the job to a closeout with a recording is anchored
   * on that session, which is its provenance: it may have been copied from the
   * transcript, so it is cleared unless text that outlives the recording holds
   * the whole passage (the session's notes, recap and dictation note, or a
   * linked agenda's live note). Detected evidence is a line of that text and
   * stays. Text, status and decision stay. Returns how many were cleared.
   */
  clearRecordingEvidence(clientEmail: string, sessionId: string): number {
    const email = validateClientEmail(clientEmail);
    const supplied = this.db.prepare(`SELECT promise_id, evidence FROM session_promises
      WHERE client_email = ? AND session_id = ? AND source IN ('manual', 'agent') AND evidence != ''`).all(email, sessionId) as Array<{ promise_id: string; evidence: string }>;
    if (!supplied.length) return 0;
    const session = this.db.prepare('SELECT content_json FROM sessions WHERE client_email = ? AND id = ?').get(email, sessionId) as { content_json: string } | undefined;
    const draft = (session ? JSON.parse(session.content_json) : {}) as { notes?: Record<string, unknown>; recap?: Record<string, unknown>; dictation?: { note?: unknown } };
    const liveNotes = this.db.prepare('SELECT live_note FROM session_agendas WHERE client_email = ? AND linked_session_id = ?').all(email, sessionId) as Array<{ live_note: string }>;
    const kept = [...Object.values(draft.notes ?? {}), ...Object.values(draft.recap ?? {}), draft.dictation?.note, ...liveNotes.map((row) => row.live_note)]
      .flat().filter((value): value is string => typeof value === 'string');
    const clear = this.db.prepare("UPDATE session_promises SET evidence = '' WHERE client_email = ? AND promise_id = ?");
    const cleared = supplied.filter((row) => !holdsPassage(kept, row.evidence));
    for (const row of cleared) clear.run(email, row.promise_id);
    return cleared.length;
  }

  /**
   * Clears the evidence of every promise anchored on a draft, for the session
   * store to call inside the transaction that deletes the draft, before its
   * promises move to a linked agenda: the draft's notes and transcript go with
   * it. Text, status and decision stay. Returns how many were cleared.
   */
  clearDraftEvidence(clientEmail: string, sessionId: string): number {
    return this.db.prepare("UPDATE session_promises SET evidence = '' WHERE client_email = ? AND session_id = ? AND evidence != ''")
      .run(validateClientEmail(clientEmail), sessionId).changes;
  }

  private insert(email: string, anchors: CloseoutAnchors, candidate: PromiseCandidate): SessionPromise {
    const onAgenda = candidate.source === 'live_note' ? Boolean(anchors.agendaId) : !anchors.sessionId;
    const agendaId = onAgenda ? anchors.agendaId : null;
    const sessionId = onAgenda ? null : anchors.sessionId;
    const promiseId = randomUUID();
    const now = Date.now();
    this.db.prepare(`INSERT INTO session_promises (promise_id, client_email, agenda_id, session_id, source, text, detected_text, fingerprint, evidence, status, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', 1, ?, ?)`)
      .run(promiseId, email, agendaId, sessionId, candidate.source, candidate.text, candidate.text, promiseFingerprint(candidate.text), candidate.evidence, now, now);
    return view(this.row(email, promiseId)!);
  }

  private write(email: string, row: PromiseRow, changes: { text?: string; status?: SessionPromiseStatus }): SessionPromise {
    const now = Date.now();
    const status = changes.status ?? row.status;
    const decidedAt = status === 'proposed' ? null : changes.status ? now : row.decided_at;
    this.db.prepare('UPDATE session_promises SET text = ?, status = ?, revision = ?, updated_at = ?, decided_at = ? WHERE client_email = ? AND promise_id = ? AND revision = ?')
      .run(changes.text ?? row.text, status, row.revision + 1, now, decidedAt, email, row.promise_id, row.revision);
    return view(this.row(email, row.promise_id)!);
  }

  /** Rewords a proposed promise before it is queued. Its first wording still matches a regenerated recap. */
  edit(clientEmail: string, promiseId: string, expectedRevision: number, text: unknown): SessionPromise {
    const email = validateClientEmail(clientEmail);
    const id = validatePromiseId(promiseId);
    const revision = validateRevision(expectedRevision);
    const next = validateText(text);
    return this.db.transaction(() => {
      const row = this.current(email, id, revision);
      if (row.status !== 'proposed') throw new SessionConflictError(`This promise is already ${row.status}`);
      return this.write(email, row, { text: next });
    }).immediate();
  }

  /** Not a follow-up. Declined promises stay listed and can be restored. */
  decline(clientEmail: string, promiseId: string, expectedRevision: number): SessionPromise {
    const email = validateClientEmail(clientEmail);
    const id = validatePromiseId(promiseId);
    const revision = validateRevision(expectedRevision);
    return this.db.transaction(() => {
      const row = this.current(email, id, revision);
      if (row.status === 'declined') return view(row);
      if (row.status !== 'proposed') throw new SessionConflictError(`This promise is already ${row.status}; decide it on the follow-ups page`);
      return this.write(email, row, { status: 'declined' });
    }).immediate();
  }

  /** Takes back a decline: the promise is proposed again. */
  restore(clientEmail: string, promiseId: string, expectedRevision: number): SessionPromise {
    const email = validateClientEmail(clientEmail);
    const id = validatePromiseId(promiseId);
    const revision = validateRevision(expectedRevision);
    return this.db.transaction(() => {
      const row = this.current(email, id, revision);
      if (row.status === 'proposed') return view(row);
      if (row.status !== 'declined') throw new SessionConflictError(`This promise is already ${row.status}`);
      return this.write(email, row, { status: 'proposed' });
    }).immediate();
  }

  /**
   * Records that the promise's key is in the triage queue. Idempotent; a
   * declined promise is refused. Callers write the triage item first and mark
   * second; a crash in between leaves an item whose promise is still
   * proposed, which the next read of the closeout or queue of the key marks.
   */
  markQueued(clientEmail: string, promiseId: string): SessionPromise {
    const email = validateClientEmail(clientEmail);
    const id = validatePromiseId(promiseId);
    return this.db.transaction(() => {
      const row = this.row(email, id);
      if (!row) throw new SessionNotFoundError('Promise not found');
      if (row.status === 'queued') return view(row);
      if (row.status === 'declined') throw new SessionConflictError('This promise was declined');
      return this.write(email, row, { status: 'queued' });
    }).immediate();
  }

  /**
   * Retention (`data:retention`): a promise still proposed and untouched since
   * `cutoff` (epoch ms) is deleted; a decided one keeps its record, so it is
   * never proposed again, but loses its verbatim extract (the evidence passage
   * and the wording first found; the fingerprint still matches it) once it was
   * decided at or before `cutoff`. Its text stays as the decision's label, as
   * in the triage history. Counts both; changes them only with `execute`.
   */
  prune(cutoff: number, execute: boolean): { deleted: number; cleared: number } {
    const stale = "status = 'proposed' AND updated_at <= ?";
    const decided = "status != 'proposed' AND decided_at <= ? AND (evidence != '' OR detected_text != '')";
    if (!execute) {
      const count = (where: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM session_promises WHERE ${where}`).get(cutoff) as { n: number }).n;
      return { deleted: count(stale), cleared: count(decided) };
    }
    return this.db.transaction(() => ({
      deleted: this.db.prepare(`DELETE FROM session_promises WHERE ${stale}`).run(cutoff).changes,
      cleared: this.db.prepare(`UPDATE session_promises SET evidence = '', detected_text = '' WHERE ${decided}`).run(cutoff).changes,
    })).immediate();
  }
}
