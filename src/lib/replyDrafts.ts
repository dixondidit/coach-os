import type { OverlayPanel, Shape } from './frameMarkup';
import { deleteBrowserDraft, listBrowserDrafts } from './markupDrafts';

/**
 * Unsent coach replies (issue #79), kept in Coach OS so the same draft is there
 * in every tab and browser. This is the browser's side: it autosaves, retries
 * and handles conflicts. Nothing here touches React, so the unit tests drive it
 * against the real route handlers. The store and its rules are
 * `tools/coach-os/src/lib/replyDraftStore.ts`. Only Coach OS has the route, so
 * a draft never reaches the Worker or the client's app before it is sent.
 */

/** One picture in a compare still. `image` is a stored picture's id; `timeMs` is null for a library or 3D demo. */
export type ReplyDraftPanel = { timeMs: number | null; label: string; width: number; height: number; image: string } & OverlayPanel;
/**
 * A still. One made of two pictures keeps those instead, and is put together
 * again when it opens. Two laid over each other (issue #86) are in `overlay`,
 * not `compare`: a tab opened before there were overlays would draw a layout it
 * does not know as stacked, and could send that. This way it says the still
 * could not load, and neither saves over it nor sends it.
 */
type StillPictures = {
  image: string | null;
  compare: { layout: 'side' | 'stacked'; panels: ReplyDraftPanel[] } | null;
  overlay?: ReplyDraftPanel[];
};
/**
 * With a path among its marks (issue #87), a still's pictures are in `traced`,
 * for the same reason: a tab opened before there were paths cannot draw one.
 */
export type ReplyDraftFrame = { timeMs: number; width: number; height: number; shapes: Shape[] } & StillPictures & { traced?: StillPictures };
export const hasPath = (shapes: readonly Shape[]) => shapes.some(shape => shape.tool === 'path');
export const keepStill = (shapes: readonly Shape[], pictures: StillPictures): StillPictures & Pick<ReplyDraftFrame, 'traced'> => hasPath(shapes) ? { image: null, compare: null, traced: pictures } : pictures;
export const keptStill = (frame: ReplyDraftFrame): StillPictures => frame.traced ?? frame;
export type ReplyDraftContent = {
  body: string;
  /** Also notify by email; null follows the client's setting. */
  notify: boolean | null;
  /** What a message that starts a new conversation is about. */
  workoutDate: string;
  occurrenceId: string;
  frames: ReplyDraftFrame[];
};
export type StoredReplyDraft = {
  key: string;
  /** The reply's identity, so a retried send stores it once. */
  messageId: string;
  revision: number;
  /** Names the write that stored this, so a browser that never heard back knows its own. */
  saveId: string;
  conversationId: string | null;
  title: string;
  /** An agent's draft becomes the coach's with the coach's first edit. */
  writtenBy: 'coach' | 'agent';
  content: ReplyDraftContent;
  updatedAt: number;
};
export type DraftAbout = { conversationId: string | null; title: string };
/** Why a draft is gone. */
export type DraftClosed = 'sent' | 'discarded';
/** How a draft ended. `revision` is the one whose reply is stored, null when that is not known. */
export type DraftEnd = { outcome: DraftClosed; revision: number | null };
/** What a send carries, so the server can tell a stale tab's and delete the draft once the reply is stored. */
export type DraftSend = { messageId: string; revision: number; content: ReplyDraftContent };

export const EMPTY_DRAFT: ReplyDraftContent = { body: '', notify: null, workoutDate: '', occurrenceId: '', frames: [] };
export const NEW_MESSAGE_DRAFT = 'new';
export const conversationDraftKey = (conversationId: string) => `conversation:${conversationId}`;
/** A mark-up's draft: a client video's, or `live:<session>` for frames grabbed in a live call. */
export const markupDraftKey = (sourceId: string) => sourceId.startsWith('live:') ? sourceId : `video:${sourceId}`;
export const draftIsEmpty = (content: ReplyDraftContent) => !content.body.trim() && !content.frames.length;
export const draftPictures = (content: ReplyDraftContent) => content.frames.map(keptStill).flatMap(frame => [...(frame.image ? [frame.image] : []), ...(frame.compare?.panels ?? frame.overlay ?? []).map(panel => panel.image)]);
/**
 * Adds the draft to a send's URL. The server deletes it as it stores the
 * reply. `keep` leaves it until `confirmSent`: a mark-up's stills go up after
 * the reply is stored, so they must outlast an answer that never arrives.
 */
export function draftQuery(send: DraftSend | null | undefined, keep = false): Record<string, string> {
  return send?.revision ? { draft: send.messageId, draftRevision: String(send.revision), ...(keep ? { draftKeep: '1' } : {}) } : {};
}

/** Equal as JSON, whatever order the keys are in. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const [left, right] = [a, b] as Record<string, unknown>[];
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(key => same(left[key], right[key]));
}

const SAVE_DELAY_MS = 500;
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
/** Browsers refuse a request that outlives its page above 64 KB. */
const KEEPALIVE_LIMIT = 60_000;
const UNREACHABLE = 'Coach OS did not answer.';

type Answer = { status: number; draft?: StoredReplyDraft | null; closed?: DraftEnd | null; error?: string };
export type DraftSaveState = 'saved' | 'unsaved' | 'saving' | 'retry' | 'conflict';

/**
 * One draft being worked on. Edits show at once and are saved in the
 * background, one write at a time, each naming the revision it was made on. A
 * write made on an older revision is refused: when the newer one is this
 * browser's own unanswered save, the edits carry on over it; when it is not,
 * `save` is `conflict` and nothing is written until `resolve`.
 */
export class ReplyDraft {
  private server: StoredReplyDraft | null = null;
  /** What is not saved yet, or null. */
  private local: ReplyDraftContent | null = null;
  private messageId: string = crypto.randomUUID();
  private unanswered = new Set<string>();
  private flight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private error: string | null = null;
  private other: { draft: StoredReplyDraft | null; closed: DraftClosed | null } | null = null;
  /** A send or a discard is under way, and edits wait for it. */
  private holding = false;
  /** A send that got no answer. Its reply may be stored. */
  private unheard: DraftSend | null = null;
  private version = 0;
  /** An old browser copy being imported, and what deletes it once it is stored or let go. */
  private brought: ReplyDraftContent | null = null;
  private settled: (() => void) | null = null;
  /** Whether the coach is drawing or dragging, which nothing from elsewhere may replace. The save after it finds the other one. */
  inHand: (() => boolean) | null = null;

  constructor(readonly key: string, private about: DraftAbout, private drafts: ReplyDrafts) {}

  get content() { return this.local ?? this.server?.content ?? EMPTY_DRAFT; }
  view() {
    return {
      key: this.key,
      conversationId: this.server?.conversationId ?? this.about.conversationId,
      title: this.about.title || this.server?.title || '',
      content: this.content,
      save: (this.other ? 'conflict' : this.flight ? 'saving' : this.error ? 'retry' : this.pending ? 'unsaved' : 'saved') as DraftSaveState,
      error: this.error,
      /** In a conflict: what the other tab or browser left, or why it is gone. */
      other: this.other,
      writtenBy: this.local ? 'coach' as const : this.server?.writtenBy ?? 'coach',
      updatedAt: this.server?.updatedAt ?? 0,
      /** Counts the times the content was replaced from elsewhere, for an editor that keeps its own copy. */
      version: this.version,
    };
  }
  /** Something here is not in Coach OS yet. */
  get unsaved() { return Boolean(this.other) || this.pending || (this.local !== null && this.holding); }
  private get pending() {
    return this.local !== null && !this.other && !this.holding && !(draftIsEmpty(this.local) && !this.server && !this.unanswered.size);
  }
  setAbout(about: DraftAbout) { this.about = about; }

  change(patch: Partial<ReplyDraftContent>) {
    const next = { ...this.content, ...patch };
    if (same(next, this.content)) return;
    this.local = next;
    this.emit();
    this.schedule(SAVE_DELAY_MS);
  }

  private emit() { this.drafts.emit(); }
  private schedule(delay: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delay);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** Writes what is unsaved now. */
  flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.flight) return this.flight;
    if (!this.pending) return Promise.resolve();
    return this.fly(async () => {
      while (this.pending) {
        const failure = await this.write();
        if (this.other) return;
        if (failure) {
          this.error = failure.message;
          if (failure.retry) this.schedule(RETRY_DELAYS_MS[Math.min(this.failures++, RETRY_DELAYS_MS.length - 1)]!);
          return;
        }
        this.error = null;
        this.failures = 0;
      }
    });
  }
  private fly(work: () => Promise<void>) {
    this.flight = work().finally(() => { this.flight = null; this.emit(); });
    this.emit();
    return this.flight;
  }

  private request(content: ReplyDraftContent, saveId: string) {
    return { action: 'save', key: this.key, messageId: this.messageId, revision: this.server?.revision ?? 0, saveId, ...this.about, content };
  }
  /** One write; null once it is stored. */
  private async write(): Promise<{ message: string; retry: boolean } | null> {
    const content = this.local!;
    // While a save is unanswered Coach OS may hold something newer than `server`, so going back to that is still a write.
    if (!this.unanswered.size && same(content, this.server?.content)) { this.local = null; return null; }
    if (draftIsEmpty(content)) return this.remove(content);
    const saveId = crypto.randomUUID();
    const held = new Set(this.server ? draftPictures(this.server.content) : []);
    this.unanswered.add(saveId);
    const answer = await this.drafts.post(this.request(content, saveId), draftPictures(content).filter(id => !held.has(id)));
    if (answer.status === 200 && answer.draft) {
      this.server = answer.draft;
      this.unanswered.clear();
      if (this.local === content) this.local = null;
      this.settle();
      return null;
    }
    if (answer.status === 409) { this.refused(answer); return null; }
    const retry = answer.status === 0 || answer.status === 200 || answer.status === 408 || answer.status === 429 || answer.status >= 500;
    if (!retry) this.unanswered.delete(saveId);
    return { message: answer.error || `Save failed (${answer.status}).`, retry };
  }
  private async remove(content: ReplyDraftContent | null): Promise<{ message: string; retry: boolean } | null> {
    if (this.server || this.unanswered.size) {
      const answer = await this.drafts.post({ action: 'discard', key: this.key, messageId: this.messageId, revision: this.server?.revision ?? 0 });
      if (answer.status === 409) { this.refused(answer); return null; }
      if (answer.status !== 200) return { message: answer.error || UNREACHABLE, retry: true };
    }
    if (this.local === content) this.local = null;
    this.restart();
    this.settle();
    return null;
  }

  private owns(draft: StoredReplyDraft) { return this.unanswered.has(draft.saveId) || draft.saveId === this.server?.saveId; }
  /** A write was made on an older revision. Our own newer one is adopted, and the caller tries again. */
  private refused({ draft = null, closed = null }: Answer) {
    if (draft && (this.owns(draft) || same(draft.content, this.local))) { this.server = draft; this.messageId = draft.messageId; return; }
    // An old browser copy that was imported before, by another tab too, or has since been sent or discarded.
    if (this.brought && this.local === this.brought && (draft ? draft.messageId === this.messageId : closed)) { this.take(draft); this.settle(); return; }
    if (this.heard(closed)) {
      if (!draft) return;
      if (!this.local || draftIsEmpty(this.local)) { this.take(draft); return; }
    }
    this.other = { draft, closed: closed?.outcome ?? null };
  }
  /** The send that got no answer went through after all: what was written since is the next reply. */
  private heard(closed: DraftEnd | null): boolean {
    if (closed?.outcome !== 'sent' || this.unheard?.messageId !== this.messageId || this.unheard.revision !== closed.revision) return false;
    this.finish(this.unheard);
    return true;
  }
  private finish(sent: DraftSend) {
    const before = this.content;
    if (this.local && same(this.local, sent.content)) this.local = null;
    this.other = null;
    this.unheard = null;
    this.restart();
    this.settle();
    if (!same(before, this.content)) this.version += 1;
  }
  /** What is written next is another reply. */
  private restart() { this.server = null; this.messageId = crypto.randomUUID(); this.unanswered.clear(); this.error = null; this.failures = 0; }
  private settle() { this.settled?.(); this.settled = null; this.brought = null; }
  private take(draft: StoredReplyDraft | null) {
    const before = this.content;
    this.local = null;
    this.restart();
    if (draft) { this.server = draft; this.messageId = draft.messageId; }
    if (!same(before, this.content)) this.version += 1;
  }

  /** Where this stands, so a list read that began before a write landed is not taken for news. */
  get stamp() { return this.flight ?? this.server; }
  /** Takes what the server has now. Edits not saved yet are never replaced. */
  adopt(draft: StoredReplyDraft | null) {
    if (this.flight || this.holding || this.inHand?.()) return;
    if (draft ? draft.messageId === this.server?.messageId && draft.revision === this.server.revision : !this.server) return;
    if (draft && this.owns(draft)) { this.server = draft; this.messageId = draft.messageId; this.emit(); return; }
    const closed = this.drafts.closed[this.messageId] ?? null;
    if (this.heard(closed) && !draft) this.schedule(SAVE_DELAY_MS);
    else if (this.other) this.other = { draft, closed: closed?.outcome ?? null };
    else if (this.local === null || (draftIsEmpty(this.local) && !this.server)) this.take(draft);
    // One that is gone is explained by the next save.
    else if (draft) this.other = { draft, closed: null };
    this.emit();
  }

  /** Ends a conflict: `mine` saves over the other one, `theirs` drops what is unsaved here. */
  resolve(keep: 'mine' | 'theirs') {
    if (!this.other) return;
    const { draft } = this.other;
    this.other = null;
    if (keep === 'theirs') { this.take(draft); this.settle(); }
    else { this.restart(); if (draft) { this.server = draft; this.messageId = draft.messageId; } }
    this.emit();
    void this.flush();
  }

  /**
   * Deletes the draft as it is now. Resolves with the reason it could not, or
   * null. A newer one from elsewhere is shown instead of deleted, and anything
   * typed after this was asked for stays, as the next reply.
   */
  async discard(): Promise<string | null> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const doomed = this.local;
    let failure: string | null = null;
    /** Drops this side of a conflict. The other one was not what Coach chose to discard. */
    const yielded = () => {
      if (!this.other) return false;
      const { draft } = this.other;
      if (draft) failure = 'This draft changed in another tab or browser, so it was not discarded. Here is the newer one.';
      if (this.local !== null && this.local !== doomed) {
        // Gone already, so what was typed since is the next reply.
        if (!draft) { this.other = null; this.restart(); this.settle(); }
        return true;
      }
      this.other = null;
      this.take(draft);
      this.settle();
      return true;
    };
    this.holding = true;
    try {
      while (this.flight) await this.flight;
      if (!yielded()) await this.fly(async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const before = this.server;
          failure = (await this.remove(doomed))?.message ?? null;
          if (failure || yielded() || !this.server || this.server === before) return;
        }
        failure = UNREACHABLE;
      });
    } finally { this.holding = false; }
    this.emit();
    this.schedule(SAVE_DELAY_MS);
    return failure;
  }

  /**
   * Saves what is unsaved and holds the draft still while its reply is stored.
   * Throws when it cannot: a reply never goes out over a newer draft.
   */
  async beginSend(): Promise<DraftSend> {
    while (this.flight || (this.pending && !this.error)) await this.flush();
    if (this.error && this.pending) await this.flush();
    if (this.other) throw new Error('This draft changed in another tab or browser. Choose which one to keep, then send.');
    if (this.pending) throw new Error(`Your draft could not be saved, so nothing was sent. ${this.error ?? ''}`.trim());
    this.holding = true;
    return { messageId: this.messageId, revision: this.server?.revision ?? 0, content: this.content };
  }
  /**
   * Keeps an attachment's first identity when its draft has another by now,
   * such as after its note was deleted and written again. The draft takes the
   * attachment's, so a note and what goes with it are always one message.
   */
  async sendAs(sent: DraftSend, messageId: string): Promise<DraftSend> {
    if (sent.messageId === messageId) return sent;
    if (!sent.revision) return { ...sent, messageId };
    const { status, draft, error } = await this.drafts.post({ action: 'identify', key: this.key, messageId: sent.messageId, revision: sent.revision, saveId: this.server!.saveId, as: messageId });
    if (status === 200 && draft) {
      this.server = draft;
      this.messageId = messageId;
      return { ...sent, messageId, revision: draft.revision };
    }
    this.release();
    if (status) await this.drafts.refresh(true);
    throw Object.assign(new Error(error || UNREACHABLE), status ? { status } : {});
  }
  /** The reply is stored and its draft deleted. Anything written since stays, as the next reply. */
  finishSend(sent: DraftSend) {
    this.holding = false;
    this.finish(sent);
    this.emit();
    this.schedule(SAVE_DELAY_MS);
  }
  /**
   * The reply is stored, and its stills stay behind as the draft of the next
   * one, which Coach OS gave its own identity. The words that went are cleared,
   * unless another browser has changed them since.
   */
  async finishPart(sent: DraftSend) {
    this.holding = false;
    await this.drafts.refresh(true);
    const { body, notify } = this.content;
    if (body === sent.content.body && notify === sent.content.notify) this.change({ body: '', notify: null });
  }
  /** Lets go of a send that left the draft where it is. */
  release() {
    this.holding = false;
    this.emit();
    this.schedule(SAVE_DELAY_MS);
  }
  /**
   * The send failed. Unless Coach OS refused it, the reply may be stored all
   * the same, so the draft is read again. True when it was: Coach OS has closed
   * the draft as sent, and only the answer was lost.
   */
  async failSend(sent: DraftSend, failure: unknown): Promise<boolean> {
    const { status = 0 } = failure as { status?: number };
    const unheard = status >= 400 && status < 500 ? null : sent;
    this.unheard = unheard;
    // Its identity is spent, and with nothing stored here only this side can give the next try another.
    if ((status === 409 || status === 410) && !sent.revision && !this.server && this.messageId === sent.messageId) this.restart();
    this.release();
    await this.drafts.refresh(true);
    // A save that ran meanwhile finds out the same way.
    while (this.flight) await this.flight;
    const stored = this.unheard !== unheard;
    this.unheard = null;
    return stored;
  }

  /** The page is going away: one last write that outlives it, when it is small enough. */
  leave() {
    if (!this.pending || draftIsEmpty(this.local!)) return;
    const held = new Set(this.server ? draftPictures(this.server.content) : []);
    if (draftPictures(this.local!).some(id => !held.has(id))) return;
    const saveId = crypto.randomUUID();
    if (this.drafts.postLast(this.request(this.local!, saveId))) this.unanswered.add(saveId);
  }

  /** Takes in a mark-up kept by this browser alone, from before drafts were in Coach OS. */
  bring(content: ReplyDraftContent, messageId: string, settled: () => void) {
    if (this.server?.messageId === messageId) { settled(); return; }
    if (this.local) return;
    this.local = this.brought = content;
    this.settled = settled;
    if (this.server) this.other = { draft: this.server, closed: null }; else this.messageId = messageId;
    this.version += 1;
    this.emit();
    void this.flush();
  }
}

/** Every draft for one client. */
export class ReplyDrafts {
  loaded = false;
  /** Why the drafts could not be read, or null. */
  error: string | null = null;
  /** How recent drafts ended, by the reply's identity. */
  closed: Record<string, DraftEnd> = {};
  private all = new Map<string, ReplyDraft>();
  private pictures = new Map<string, Blob>();
  private ids = new WeakMap<Blob, string>();
  private listeners = new Set<() => void>();
  private changes = 0;
  private imported = false;
  private reading: Promise<void> | null = null;

  constructor(readonly email: string, private send: typeof fetch = (...args) => fetch(...args)) {}

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  /** Changes with every change to any draft, for `useSyncExternalStore`. */
  snapshot = () => this.changes;
  emit() { this.changes += 1; for (const listener of this.listeners) listener(); }

  private url(query: Record<string, string> = {}) { return `/api/client-communication/drafts?${new URLSearchParams({ email: this.email, ...query })}`; }

  draft(key: string, about?: DraftAbout): ReplyDraft {
    let draft = this.all.get(key);
    if (!draft) this.all.set(key, draft = new ReplyDraft(key, about ?? { conversationId: null, title: '' }, this));
    else if (about) draft.setAbout(about);
    return draft;
  }
  /** The drafts with something in them, newest first. */
  list() { return [...this.all.values()].map(draft => draft.view()).filter(view => !draftIsEmpty(view.content) || view.save === 'conflict').sort((a, b) => b.updatedAt - a.updatedAt); }
  get unsaved() { return [...this.all.values()].some(draft => draft.unsaved); }
  leave() { for (const draft of this.all.values()) draft.leave(); }

  /** Reads what Coach OS has now, `anew` when a read already under way is too old. Never rejects; `error` says why it failed. */
  async refresh(anew = false): Promise<void> {
    if (anew) await this.reading;
    this.reading ??= this.read().finally(() => { this.reading = null; });
    return this.reading;
  }
  /** Whether Coach OS knows this reply as sent. Leaves the drafts as they are, so a send goes from what the coach has on screen. */
  async wentAlready(messageId: string): Promise<boolean> {
    try {
      const response = await this.send(this.url(), { signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' } });
      return (await response.json() as { closed?: Record<string, DraftEnd> }).closed?.[messageId]?.outcome === 'sent';
    } catch { return false; }
  }
  private async read() {
    const stamps = new Map([...this.all].map(([key, draft]) => [key, draft.stamp]));
    try {
      const response = await this.send(this.url(), { signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' } });
      const payload = await response.json().catch(() => ({})) as { drafts?: StoredReplyDraft[]; closed?: Record<string, DraftEnd>; error?: string };
      if (!response.ok || !payload.drafts) throw new Error(payload.error || `Drafts could not load (${response.status}).`);
      this.closed = payload.closed ?? {};
      const stored = new Map(payload.drafts.map(draft => [draft.key, draft]));
      for (const key of new Set([...this.all.keys(), ...stored.keys()])) {
        const row = stored.get(key) ?? null;
        const draft = this.draft(key, this.all.has(key) || !row ? undefined : { conversationId: row.conversationId, title: row.title });
        if (draft.stamp === (stamps.get(key) ?? null)) draft.adopt(row);
      }
      this.loaded = true;
      this.error = null;
      // After the first read, so a draft already in Coach OS is never written over by an old copy.
      if (!this.imported) { this.imported = true; await this.importBrowserDrafts(); }
      this.forgetPictures();
    } catch (failure) {
      this.error = failure instanceof TypeError || (failure as Error).name === 'TimeoutError' ? UNREACHABLE : (failure as Error).message;
    }
    this.emit();
  }

  private async importBrowserDrafts() {
    const old = await listBrowserDrafts(this.email).catch(() => []);
    for (const { sourceMessageId, messageId, conversationId, title, body, notify, frames } of old) {
      const content: ReplyDraftContent = {
        ...EMPTY_DRAFT, body, notify,
        frames: frames.map(({ timeMs, width, height, shapes, image, compare }) => ({
          timeMs, width, height, shapes, image: compare ? null : this.keepPicture(image),
          compare: compare ? { layout: compare.layout, panels: compare.panels.map(panel => ({ ...panel, image: this.keepPicture(panel.image) })) } : null,
        })),
      };
      this.draft(markupDraftKey(sourceMessageId), { conversationId: conversationId || null, title })
        .bring(content, messageId, () => void deleteBrowserDraft(sourceMessageId).catch(() => undefined));
    }
  }

  /** The id a picture is stored under. It is uploaded with the first save that uses it. */
  keepPicture(picture: Blob): string {
    let id = this.ids.get(picture);
    if (!id) this.ids.set(picture, id = crypto.randomUUID());
    this.pictures.set(id, picture);
    return id;
  }
  async picture(key: string, id: string): Promise<Blob> {
    const kept = this.pictures.get(id);
    if (kept) return kept;
    const response = await this.send(this.url({ key, picture: id }), { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error('A still in this draft could not load.');
    const picture = await response.blob();
    this.ids.set(picture, id);
    this.pictures.set(id, picture);
    return picture;
  }
  private forgetPictures() {
    const used = new Set([...this.all.values()].flatMap(draft => draftPictures(draft.content)));
    for (const id of this.pictures.keys()) if (!used.has(id)) this.pictures.delete(id);
  }

  /** `status` is 0 when no answer came. */
  async post(request: Record<string, unknown>, pictures: string[] = []): Promise<Answer> {
    const form = new FormData();
    form.set('draft', JSON.stringify(request));
    for (const id of new Set(pictures)) {
      const picture = this.pictures.get(id);
      if (!picture) return { status: 400, error: 'A still in this draft is gone.' };
      form.set(id, picture);
    }
    try {
      const response = await this.send(this.url(), {
        method: 'POST', signal: AbortSignal.timeout(pictures.length ? 180_000 : 15_000),
        ...(pictures.length ? { body: form } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) }),
      });
      return { ...await response.json().catch(() => ({})) as object, status: response.status };
    } catch { return { status: 0, error: UNREACHABLE }; }
  }
  /**
   * The reply is stored and this browser holds what it still has to upload, so
   * the draft can go. If this never arrives the draft stays, and sending it
   * again changes nothing: it has the stored reply's identity. With `rest` the
   * draft stays, as another reply, for the stills that did not go.
   */
  async confirmSent(send: DraftSend | null | undefined, rest = false) {
    if (!send?.revision) return;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { status } = await this.post({ action: 'sent', messageId: send.messageId, revision: rest ? null : send.revision });
      if (status > 0 && status < 500) return;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  postLast(request: Record<string, unknown>): boolean {
    const body = JSON.stringify(request);
    if (new TextEncoder().encode(body).length > KEEPALIVE_LIMIT) return false;
    void this.send(this.url(), { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body }).catch(() => undefined);
    return true;
  }
}

const clients = new Map<string, ReplyDrafts>();
/**
 * This page's drafts for a client. Everything on the page shares them, so work
 * not saved yet outlives the panel it was typed in, and leaving the page warns.
 */
export function replyDrafts(address: string): ReplyDrafts {
  const email = address.trim().toLowerCase();
  if (typeof window === 'undefined') return new ReplyDrafts(email);
  let drafts = clients.get(email);
  if (!drafts) {
    const created = drafts = new ReplyDrafts(email);
    clients.set(email, created);
    window.addEventListener('beforeunload', event => { if (created.unsaved) { event.preventDefault(); event.returnValue = ''; } });
    window.addEventListener('pagehide', () => created.leave());
    window.addEventListener('focus', () => void created.refresh());
  }
  return drafts;
}
