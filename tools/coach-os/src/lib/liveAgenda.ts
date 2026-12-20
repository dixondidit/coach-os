import type { AgendaExercise, SessionAgenda, SessionAgendaItem, SessionAgendaStatus } from './sessionAgendaStore';

/**
 * The browser's side of a Session Agenda (issue #463): the Cockpit's check-offs
 * and its one autosaving live note, written to `/api/session-agenda` with the
 * store's optimistic `revision`. Nothing here touches React or the DOM, so the
 * unit tests drive it with a fake transport.
 */

/** `unsaved` waits out the typing pause; `retry` means the last write failed; `conflict` means the note changed elsewhere and the coach must choose. */
export type AgendaSaveState = 'saved' | 'unsaved' | 'saving' | 'retry' | 'conflict';

export type LiveAgendaView = {
  /** The server's copy with the edits still on their way applied on top. */
  agenda: SessionAgenda;
  save: AgendaSaveState;
  /** Why the last write failed, while `save` is `retry`. */
  error: string | null;
  /** The note the server holds, while `save` is `conflict`, so the choice is not made blind. */
  otherNote: string | null;
  /** True while an edit is not yet stored, for the leave-this-client guard. */
  dirty: boolean;
};

type AgendaAnswer = { status: number; body: { agenda?: SessionAgenda; error?: string } };

/**
 * How writes and re-reads reach the server. Both reject when the server was not
 * reached. `signal` aborts the request and the read of its answer; `LiveAgenda`
 * stops waiting at its deadline whether or not the transport honours it.
 */
export type AgendaTransport = {
  post(body: Record<string, unknown>, options?: { keepalive?: boolean; signal?: AbortSignal }): Promise<AgendaAnswer>;
  get(email: string, agendaId: string, signal?: AbortSignal): Promise<AgendaAnswer>;
};

const ENDPOINT = '/api/session-agenda';

async function answer(response: Response): Promise<AgendaAnswer> {
  return { status: response.status, body: await response.json().catch(() => ({})) as AgendaAnswer['body'] };
}

/** The real transport. `keepalive` lets a write outlive the page that sent it. */
export const agendaTransport: AgendaTransport = {
  post: async (body, { keepalive = false, signal } = {}) => answer(await fetch(ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive, signal })),
  get: async (email, agendaId, signal) => answer(await fetch(`${ENDPOINT}?${new URLSearchParams({ email, id: agendaId })}`, { headers: { Accept: 'application/json' }, signal })),
};

/** Every agenda the list call returns for a client: active ones soonest first, then recent closed and cancelled ones. */
export async function fetchAgendas(email: string, signal?: AbortSignal): Promise<SessionAgenda[]> {
  const response = await fetch(`${ENDPOINT}?${new URLSearchParams({ email })}`, { signal, headers: { Accept: 'application/json' } });
  const body = await response.json().catch(() => ({})) as { agendas?: SessionAgenda[]; error?: string };
  if (!response.ok || !body.agendas) throw new Error(body.error || `Could not load the session agenda (${response.status}).`);
  return body.agendas;
}

/** Every agenda scheduled on one date, whatever its status. */
export async function fetchAgendasOn(email: string, date: string, signal?: AbortSignal): Promise<SessionAgenda[]> {
  const response = await fetch(`${ENDPOINT}?${new URLSearchParams({ email, on: date })}`, { signal, headers: { Accept: 'application/json' } });
  const body = await response.json().catch(() => ({})) as { agendas?: SessionAgenda[]; error?: string };
  if (!response.ok || !body.agendas) throw new Error(body.error || `Could not load the session agenda (${response.status}).`);
  return body.agendas;
}

/** The agenda linked to a recording session, whatever its status, or null. */
export async function fetchLinkedAgenda(email: string, sessionId: string, signal?: AbortSignal): Promise<SessionAgenda | null> {
  const response = await fetch(`${ENDPOINT}?${new URLSearchParams({ email, sessionId })}`, { signal, headers: { Accept: 'application/json' } });
  const body = await response.json().catch(() => ({})) as { agenda?: SessionAgenda | null; error?: string };
  if (!response.ok) throw new Error(body.error || `Could not load the session agenda (${response.status}).`);
  return body.agenda ?? null;
}

/**
 * Starts an agenda with no bullets, so a session nobody prepped still has a
 * live note. Throws with the server's reason when it is refused. Pass the same
 * `agendaId` (a UUID) on a retry: if the first try was stored and only its
 * answer was lost, the server answers with that row instead of refusing the date.
 */
export async function startBlankAgenda(email: string, scheduledDate: string, agendaId: string): Promise<SessionAgenda> {
  const sent = await agendaTransport.post({ action: 'create', email, agendaId, scheduledDate, items: [] });
  if (!sent.body.agenda) throw new Error(sent.body.error || `Could not start a note (${sent.status}).`);
  return sent.body.agenda;
}

/**
 * The agenda the Cockpit opens on: the active one on `date`, else the next one
 * coming, else the latest one already past. `active` is in date order, as the
 * list call returns it.
 */
export function pickAgenda(active: SessionAgenda[], date: string): SessionAgenda | null {
  return active.find((agenda) => agenda.scheduledDate >= date) ?? active.at(-1) ?? null;
}

/**
 * The agenda whose capture belongs beside a recording session in Session
 * Review: the one linked to it, else one scheduled on the session's date that
 * no other session claims. A closed agenda matches (the session is usually
 * over by review time); a cancelled one matches only by link. Two unlinked
 * sessions on one date both match that date's agenda.
 */
export function agendaForSession(agendas: SessionAgenda[], session: { id: string; date: string }): SessionAgenda | null {
  const sameDay = agendas.filter((agenda) => agenda.scheduledDate === session.date && !agenda.linkedSessionId && agenda.status !== 'cancelled');
  return agendas.find((agenda) => agenda.linkedSessionId === session.id)
    ?? sameDay.find((agenda) => agenda.status === 'active')
    ?? sameDay[0]
    ?? null;
}

/** The agenda to show beside a recording session in Session Review, or null: the linked one, else one scheduled on the session's date. */
export async function fetchSessionCapture(email: string, session: { id: string; date: string }, signal?: AbortSignal): Promise<SessionAgenda | null> {
  return await fetchLinkedAgenda(email, session.id, signal) ?? agendaForSession(await fetchAgendasOn(email, session.date, signal), session);
}

/** The short reference a bullet's "to note" tap drops into the live note: `#2 ✓ `. */
export function agendaReference(position: number): string {
  return `#${position} ✓ `;
}

/** How long typing must pause before the note is saved. */
export const NOTE_SAVE_DELAY_MS = 600;
/** Waits between automatic retries of a write the server never answered; the last one repeats. */
export const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
/** How long one write or re-read may take, answer included, before it counts as unanswered. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** A stale-revision refusal re-reads and tries again this many times before it is reported as a failure. */
const STALE_ATTEMPTS = 3;

type Outcome = { ok: true } | { ok: false; message: string; retryable: boolean };

const UNREACHABLE = 'Coach OS did not answer.';

/**
 * One agenda being worked in the Cockpit. Edits apply at once to `view()` and
 * are written in the background, one write at a time, each carrying the
 * revision the last answer gave:
 *
 *   const live = new LiveAgenda(agenda, agendaTransport);
 *   live.subscribe(render);
 *   live.setNote(text);        // saved after a typing pause
 *   live.toggle(itemId);       // saved at once
 *   await live.change({ scheduledDate });   // resolves with an error message, or null
 *
 * A write the server did not answer, or did not answer within
 * `REQUEST_TIMEOUT_MS`, is retried on a timer and by `retry()`; the retry
 * re-reads first if the server moved on, so a write that did land is not
 * stored twice or taken for someone else's.
 * A stale revision is re-read and the edits are replayed on the newer copy;
 * if the note itself was changed elsewhere, `save` becomes `conflict` and
 * nothing is overwritten until `resolve` says which note to keep.
 */
export class LiveAgenda {
  /** The typed note while the server has not confirmed it; null when the server's copy is current. */
  private note: string | null = null;
  /** Check-offs the server has not confirmed, by item id. */
  private checks = new Map<string, boolean>();
  // Replay edits by item id against a newer revision without replacing another window's list.
  private exerciseEdits: ((items: AgendaExercise[]) => AgendaExercise[])[] = [];
  /** Notes sent in writes that got no answer. The server may hold any of them, so none counts as someone else's change. */
  private unanswered = new Set<string>();
  private flight: Promise<unknown> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failed: string | null = null;
  private failures = 0;
  private conflict = false;
  private disposed = false;
  private listeners = new Set<() => void>();
  private cached: LiveAgendaView | null = null;

  constructor(private server: SessionAgenda, private transport: AgendaTransport) {}

  /** Calls `listener` after every change to `view()`. Returns the unsubscribe. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** The same object until something changes, so it can back `useSyncExternalStore`. */
  view = (): LiveAgendaView => {
    this.cached ??= {
      agenda: { ...this.server, items: this.items(), exercises: this.exercises(), liveNote: this.note ?? this.server.liveNote },
      save: this.conflict ? 'conflict' : this.flight ? 'saving' : this.failed ? 'retry' : this.dirty ? 'unsaved' : 'saved',
      error: this.failed,
      otherNote: this.conflict ? this.server.liveNote : null,
      dirty: this.dirty,
    };
    return this.cached;
  };

  private get dirty() { return this.note !== null || this.checks.size > 0 || this.exerciseEdits.length > 0; }

  /** True when a write would carry something: a note in conflict is held back until `resolve`. */
  private get pending() { return this.exerciseEdits.length > 0 || this.checks.size > 0 || (this.note !== null && !this.conflict); }

  private items(): SessionAgendaItem[] {
    return this.server.items.map((item) => (this.checks.has(item.id) ? { ...item, checked: this.checks.get(item.id)! } : item));
  }

  private emit() {
    this.cached = null;
    // Edits can settle without a write (typed back, dropped for the other note, found stored by a re-read). Nothing unsaved means nothing failed.
    if (!this.dirty) { this.failed = null; this.failures = 0; }
    for (const listener of this.listeners) listener();
  }

  private schedule(delay: number) {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delay);
    // Under Node (the unit tests) a waiting retry must not hold the process open.
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Replaces the live note and saves it once typing pauses. */
  setNote(text: string) {
    // Typing the note back to the stored text needs no write, unless a write may have landed unseen.
    this.note = !this.flight && this.unanswered.size === 0 && text === this.server.liveNote ? null : text;
    this.emit();
    if (this.pending) this.schedule(NOTE_SAVE_DELAY_MS);
  }

  /** Checks or unchecks a bullet and saves at once. */
  toggle(itemId: string) {
    const item = this.items().find((candidate) => candidate.id === itemId);
    if (!item) return;
    this.checks.set(itemId, !item.checked);
    this.emit();
    void this.flush();
  }

  private exercises() {
    return this.exerciseEdits.reduce((items, edit) => edit(items), this.server.exercises);
  }

  private editExercises(edit: (items: AgendaExercise[]) => AgendaExercise[]) {
    this.exerciseEdits.push(edit);
    this.emit();
    void this.flush();
  }

  addExercise(item: AgendaExercise) {
    this.editExercises(items => items.some(other => other.id === item.id) ? items : [...items, item]);
  }

  removeExercise(id: string) {
    this.editExercises(items => items.filter(item => item.id !== id));
  }

  markExercise(id: string, patch: Partial<Pick<AgendaExercise, 'shown' | 'done'>>) {
    this.editExercises(items => items.map(item => item.id === id ? { ...item, ...patch } : item));
  }

  moveExercise(id: string, delta: -1 | 1) {
    // Anchor to the neighbor so a replay after a lost answer cannot step twice.
    const current = this.exercises();
    const index = current.findIndex(item => item.id === id);
    if (index < 0) return;
    const neighbor = current[index + delta];
    if (!neighbor) return;
    this.editExercises(items => {
      const item = items.find(entry => entry.id === id);
      const rest = items.filter(entry => entry.id !== id);
      const at = rest.findIndex(entry => entry.id === neighbor.id);
      if (!item || at < 0) return items;
      rest.splice(delta < 0 ? at : at + 1, 0, item);
      return rest;
    });
  }

  /** Writes whatever is unsaved now, skipping the typing pause. */
  flush(): Promise<unknown> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.flight) return this.flight;
    if (!this.pending) return Promise.resolve();
    return this.fly(async () => {
      while (this.pending) {
        const outcome = await this.write({});
        if (!outcome.ok) {
          this.failed = outcome.message;
          if (outcome.retryable) this.schedule(RETRY_DELAYS_MS[Math.min(this.failures, RETRY_DELAYS_MS.length - 1)]!);
          this.failures += 1;
          return;
        }
        this.emit();
      }
    });
  }

  /**
   * For a page on its way out: sends whatever is unsaved in one last write that
   * outlives the page, even while another write is in the air (a closing page
   * can cut that one off). Nothing is read back. Best effort: if both land, the
   * later one is refused as stale and changes nothing, so typing done after the
   * first was sent is stored only when that first one was cut off.
   */
  leave() {
    if (!this.pending) return;
    // A page restored from the back/forward cache carries on, and must not read this write back as someone else's.
    if (this.note !== null && !this.conflict) this.unanswered.add(this.note);
    void this.transport.post({ action: 'update', email: this.server.clientEmail, agendaId: this.server.agendaId, revision: this.server.revision, ...this.unsaved() }, { keepalive: true }).catch(() => {});
  }

  /** Tries a failed write again now. */
  retry() { return this.flush(); }

  /**
   * Reschedules, closes or reopens the agenda, carrying any unsaved edits in
   * the same write. Resolves with the reason it was refused (a taken date, an
   * unreachable server) or null; a refusal leaves the agenda as it was.
   */
  async change(changes: { scheduledDate?: string; status?: SessionAgendaStatus }): Promise<string | null> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    while (this.flight) await this.flight;
    const outcome = await this.fly(() => this.write(changes));
    const refused = outcome.ok ? null : outcome.message;
    // Edits made while this write was in the air go out now; ones that rode along and were not stored fall back to the autosave.
    if (this.pending) {
      if (refused) this.schedule(NOTE_SAVE_DELAY_MS);
      else void this.flush();
    }
    return refused;
  }

  /** Ends a note conflict: `mine` writes the typed note over the other one, `theirs` drops the typed note. */
  resolve(keep: 'mine' | 'theirs') {
    if (!this.conflict) return;
    this.conflict = false;
    if (keep === 'theirs') this.note = null;
    this.emit();
    void this.flush();
  }

  /** Takes a newer copy read from the list (the agenda was edited in chat or another window), keeping unsaved edits on top. */
  adopt(agenda: SessionAgenda) {
    if (this.flight || agenda.agendaId !== this.server.agendaId || agenda.revision <= this.server.revision) return;
    this.rebase(agenda);
    this.emit();
  }

  /** Stops the timers. Unsaved edits are not written; flush first. */
  dispose() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }

  /** The fields a write would carry now. A note in conflict is held back; the rest still goes. */
  private unsaved() {
    return {
      ...(this.note !== null && !this.conflict ? { liveNote: this.note } : {}),
      ...(this.exerciseEdits.length ? { exercises: this.exercises() } : {}),
      ...(this.checks.size > 0 ? { items: this.items() } : {}),
    };
  }

  /** Runs the one write allowed at a time; `view()` reads `saving` until it settles. */
  private fly<T>(work: () => Promise<T>): Promise<T> {
    const flight = work().finally(() => { this.flight = null; this.emit(); });
    this.flight = flight;
    this.emit();
    return flight;
  }

  /** Runs one request, aborting it and rejecting once `REQUEST_TIMEOUT_MS` passes, so a request that never settles cannot hold the agenda in `saving`. */
  private async bounded<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      // Rejects before aborting, so a transport that settles on abort cannot win the race.
      timer = setTimeout(() => { reject(new Error('timed out')); controller.abort(); }, REQUEST_TIMEOUT_MS);
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      return await Promise.race([send(controller.signal), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Moves onto a newer server copy. Unsaved check-offs carry over; an unsaved note does too unless someone else changed the server's note under it, which is a conflict. */
  private rebase(fresh: SessionAgenda) {
    // The server's note is ours if it is the one we started from or one we sent and never heard back about.
    const ours = fresh.liveNote === this.server.liveNote || this.unanswered.has(fresh.liveNote);
    this.server = fresh;
    this.unanswered.clear();
    if (this.note !== null) {
      if (fresh.liveNote === this.note) this.note = null;
      else if (!ours) this.conflict = true;
    }
    if (this.exerciseEdits.length && JSON.stringify(this.exercises()) === JSON.stringify(fresh.exercises)) this.exerciseEdits = [];
    for (const [id, checked] of this.checks) {
      const item = fresh.items.find((candidate) => candidate.id === id);
      if (!item || item.checked === checked) this.checks.delete(id);
    }
  }

  /** A write that ended with its edits stored ends any failed state, whether the autosave or a reschedule carried it. */
  private settled(): Outcome {
    this.failed = null;
    this.failures = 0;
    return { ok: true };
  }

  /** One update, re-read and replayed while the revision is stale. */
  private async write(changes: { scheduledDate?: string; status?: SessionAgendaStatus }): Promise<Outcome> {
    let sending: string | null = null;
    try {
      for (let attempt = 0; attempt < STALE_ATTEMPTS; attempt += 1) {
        // A note in conflict is held back; the rest of the write still goes.
        const note = this.conflict ? null : this.note;
        const exerciseCount = this.exerciseEdits.length;
        const checks = new Map(this.checks);
        const revision = this.server.revision;
        const fields = { ...changes, ...this.unsaved() };
        // A re-read can show the edits already stored (the write landed and its answer was lost).
        if (Object.keys(fields).length === 0) return this.settled();
        sending = note;
        const body = { action: 'update', email: this.server.clientEmail, agendaId: this.server.agendaId, revision, ...fields };
        const sent = await this.bounded((signal) => this.transport.post(body, { signal }));
        sending = null;
        if (sent.status === 200 && sent.body.agenda) {
          this.server = sent.body.agenda;
          this.exerciseEdits.splice(0, exerciseCount);
          this.unanswered.clear();
          if (this.note === note) this.note = null;
          for (const [id, checked] of checks) if (this.checks.get(id) === checked) this.checks.delete(id);
          return this.settled();
        }
        if (sent.status !== 409) {
          // The write may be stored all the same: a 5xx can come from in front of the server, and a 200 can lose its body on the way back.
          const unsure = sent.status >= 500 || sent.status === 200;
          if (unsure && note !== null) this.unanswered.add(note);
          return { ok: false, message: sent.body.error || (sent.status === 200 ? UNREACHABLE : `Save failed (${sent.status}).`), retryable: unsure };
        }
        const { clientEmail, agendaId } = this.server;
        const read = await this.bounded((signal) => this.transport.get(clientEmail, agendaId, signal));
        if (read.status !== 200 || !read.body.agenda) return { ok: false, message: read.body.error || `Save failed (${read.status}).`, retryable: read.status >= 500 };
        // The same revision means the refusal was about the change itself, such as a date already taken.
        if (read.body.agenda.revision === revision) return { ok: false, message: sent.body.error || 'The agenda could not be changed.', retryable: false };
        this.rebase(read.body.agenda);
      }
      return { ok: false, message: 'The agenda keeps changing elsewhere.', retryable: true };
    } catch {
      // Unreached, cut off or timed out: the write may still be stored, so its note is not someone else's when the retry re-reads.
      if (sending !== null) this.unanswered.add(sending);
      return { ok: false, message: UNREACHABLE, retryable: true };
    }
  }
}
