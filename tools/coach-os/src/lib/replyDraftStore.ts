import type Database from 'better-sqlite3';
import { z } from 'zod';
import { OVERLAY_TAG_LENGTH, PATH_MAX_POINTS, type Shape } from '../../../../src/lib/frameMarkup';
import { draftIsEmpty, draftPictures, hasPath, type DraftClosed, type DraftEnd, type ReplyDraftContent, type StoredReplyDraft } from '../../../../src/lib/replyDrafts';
import { SessionConflictError, SessionValidationError, validateClientEmail } from './sessionReview';

type Row = {
  client_email: string; draft_key: string; message_id: string; revision: number; save_id: string; conversation_id: string | null;
  title: string; written_by: 'coach' | 'agent'; content_json: string; sent_revision: number | null; updated_at: number;
};

const uuid = z.uuid().toLowerCase();
const size = z.number().int().min(1).max(20_000);
const number = z.number().min(-1e6).max(1e6);
const point = z.strictObject({ x: number, y: number });
const colour = z.string().regex(/^#[0-9a-f]{6}$/i);
const ownPanel = { panel: z.literal([0, 1]).optional() };
const shape: z.ZodType<Shape> = z.discriminatedUnion('tool', [
  z.strictObject({ ...ownPanel, tool: z.literal('pen'), colour, points: z.array(point).max(20_000) }),
  z.strictObject({ ...ownPanel, tool: z.literal('angle'), colour, points: z.array(point).length(3) }),
  z.strictObject({ ...ownPanel, tool: z.enum(['line', 'arrow', 'ellipse']), colour, from: point, to: point }),
  z.strictObject({ ...ownPanel, tool: z.literal('spotlight'), colour, from: point, to: point }),
  z.strictObject({ ...ownPanel, tool: z.literal('text'), colour, at: point, text: z.string().max(4000), scale: z.number().positive().max(1000).optional() }),
  z.strictObject({ ...ownPanel, tool: z.literal('path'), colour, points: z.array(z.strictObject({ x: number, y: number, timeMs: z.number().int().nonnegative() })).min(2).max(PATH_MAX_POINTS), drift: z.boolean().optional() }),
]);
const picture = { width: size, height: size };
const timeMs = z.number().int().nonnegative();
const panels = z.array(z.strictObject({
  timeMs: timeMs.nullable(), label: z.string().max(500), ...picture, image: uuid, tag: z.string().max(OVERLAY_TAG_LENGTH).optional(), tint: z.boolean().optional(),
  top: z.strictObject({ x: number, y: number, scale: z.number().positive().max(100), flip: z.boolean(), opacity: z.number().min(0).max(1) }).optional(),
})).length(2);
const pictures = { image: uuid.nullable(), compare: z.strictObject({ layout: z.enum(['side', 'stacked']), panels }).nullable(), overlay: panels.optional() };
const kinds = (still: { image: unknown; compare: unknown; overlay?: unknown; traced?: unknown }) => [still.image, still.compare, still.overlay, still.traced].filter(Boolean).length;
const contentSchema: z.ZodType<ReplyDraftContent> = z.strictObject({
  body: z.string().max(4000),
  notify: z.boolean().nullable(),
  workoutDate: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/),
  occurrenceId: z.string().max(200),
  frames: z.array(z.strictObject({
    timeMs, ...picture, shapes: z.array(shape).max(500), ...pictures, traced: z.strictObject(pictures).refine(still => kinds(still) === 1).optional(),
  }).refine(frame => kinds(frame) === 1 && hasPath(frame.shapes) === Boolean(frame.traced))).max(4),
});
const keySchema = z.string().max(120).regex(/^(new|(conversation|live):.+|video:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i);
const saveSchema = z.object({
  key: keySchema, messageId: uuid, saveId: uuid, revision: z.number().int().nonnegative(),
  conversationId: z.string().min(1).max(100).nullable(), title: z.string().max(500), content: contentSchema,
});
const identifySchema = z.object({ key: keySchema, messageId: uuid, saveId: uuid, revision: z.number().int().positive(), as: uuid });
export type ReplyDraftSave = z.infer<typeof saveSchema>;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SessionValidationError(`Invalid draft: ${result.error.issues[0]?.path.join('.') || 'draft'}`);
  return result.data;
}
export const parseDraftSave = (value: unknown) => parse(saveSchema, value);

/** How long a finished draft's identity is remembered, so a save that arrives late cannot bring it back. */
const CLOSED_FOR_MS = 30 * 24 * 60 * 60 * 1000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS reply_drafts (
    client_email TEXT NOT NULL,
    draft_key TEXT NOT NULL,
    message_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    save_id TEXT NOT NULL,
    conversation_id TEXT,
    title TEXT NOT NULL,
    written_by TEXT NOT NULL CHECK(written_by IN ('coach', 'agent')),
    content_json TEXT NOT NULL,
    sent_revision INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (client_email, draft_key)
  );
  CREATE TABLE IF NOT EXISTS reply_draft_pictures (
    client_email TEXT NOT NULL,
    draft_key TEXT NOT NULL,
    picture_id TEXT NOT NULL,
    content_type TEXT NOT NULL CHECK(content_type IN ('image/png', 'image/jpeg')),
    bytes BLOB NOT NULL,
    PRIMARY KEY (client_email, draft_key, picture_id)
  );
  CREATE TABLE IF NOT EXISTS reply_drafts_closed (
    client_email TEXT NOT NULL,
    message_id TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('sent', 'discarded')),
    sent_revision INTEGER,
    last_revision INTEGER NOT NULL,
    closed_at INTEGER NOT NULL,
    PRIMARY KEY (client_email, message_id)
  );
  CREATE TABLE IF NOT EXISTS reply_attempts (
    client_email TEXT NOT NULL,
    message_id TEXT NOT NULL,
    conversation_id TEXT,
    request_hash TEXT NOT NULL,
    tried_at INTEGER NOT NULL,
    PRIMARY KEY (client_email, message_id)
  );
`;

/** A send, without its words: `hash` tells whether another says the same. */
export type ReplyAttempt = { conversationId: string | null; hash: string };

/** The draft moved on. Carries what is there now, or how it ended. */
export class ReplyDraftConflict extends SessionConflictError {
  constructor(message: string, readonly draft: StoredReplyDraft | null, readonly closed: DraftEnd | null) { super(message); }
}

const view = (row: Row): StoredReplyDraft => ({
  key: row.draft_key, messageId: row.message_id, revision: row.revision, saveId: row.save_id, conversationId: row.conversation_id,
  title: row.title, writtenBy: row.written_by, content: JSON.parse(row.content_json) as ReplyDraftContent, updatedAt: row.updated_at,
});

/**
 * Unsent coach replies (issue #79), in the private `sessions.sqlite`. Reached
 * as `SessionStore.replyDrafts`, which shares that store's connection. Every
 * table's `client_email` puts it in client erasure. Nothing here can send.
 *
 * A write names the draft (`messageId`) and the revision it was made on, and is
 * refused when either has moved on. An agent may write only where there is no
 * draft or an agent's own: once the coach has edited one, it is theirs.
 */
export class ReplyDraftStore {
  constructor(private db: Database.Database) { this.db.exec(SCHEMA); }

  private row(email: string, key: string) {
    return this.db.prepare('SELECT * FROM reply_drafts WHERE client_email = ? AND draft_key = ?').get(email, key) as Row | undefined;
  }
  private rowOf(email: string, messageId: string) {
    return this.db.prepare('SELECT * FROM reply_drafts WHERE client_email = ? AND message_id = ?').get(email, messageId) as Row | undefined;
  }
  private closed(email: string, messageId: string): DraftEnd | null {
    return this.db.prepare('SELECT outcome, sent_revision AS revision FROM reply_drafts_closed WHERE client_email = ? AND message_id = ?').get(email, messageId) as DraftEnd | undefined ?? null;
  }
  /** `lastRevision` is the highest this identity had, so a draft that takes it again never repeats one. */
  private close(email: string, messageId: string, outcome: DraftClosed, lastRevision: number, sentRevision: number | null = null) {
    const now = Date.now();
    this.db.prepare('DELETE FROM reply_drafts_closed WHERE closed_at < ?').run(now - CLOSED_FOR_MS);
    this.db.prepare('INSERT OR IGNORE INTO reply_drafts_closed (client_email, message_id, outcome, sent_revision, last_revision, closed_at) VALUES (?, ?, ?, ?, ?, ?)').run(email, messageId, outcome, sentRevision, lastRevision, now);
  }
  private delete(row: Row) {
    for (const table of ['reply_drafts', 'reply_draft_pictures']) this.db.prepare(`DELETE FROM ${table} WHERE client_email = ? AND draft_key = ?`).run(row.client_email, row.draft_key);
  }
  private conflict(email: string, messageId: string, current?: Row) {
    return new ReplyDraftConflict('This draft changed in another tab or browser.', current ? view(current) : null, this.closed(email, messageId));
  }

  get(clientEmail: string, key: string): StoredReplyDraft | null {
    const row = this.row(validateClientEmail(clientEmail), parse(keySchema, key));
    return row ? view(row) : null;
  }
  /** One client's drafts, or every client's, newest first. */
  list(clientEmail?: string): (StoredReplyDraft & { clientEmail: string })[] {
    const rows = (clientEmail === undefined
      ? this.db.prepare('SELECT * FROM reply_drafts ORDER BY updated_at DESC').all()
      : this.db.prepare('SELECT * FROM reply_drafts WHERE client_email = ? ORDER BY updated_at DESC').all(validateClientEmail(clientEmail))) as Row[];
    return rows.map(row => ({ ...view(row), clientEmail: row.client_email }));
  }
  /** How a client's recent drafts ended, by the reply's identity. */
  outcomes(clientEmail: string): Record<string, DraftEnd> {
    const rows = this.db.prepare('SELECT message_id, outcome, sent_revision AS revision FROM reply_drafts_closed WHERE client_email = ?').all(validateClientEmail(clientEmail)) as ({ message_id: string } & DraftEnd)[];
    return Object.fromEntries(rows.map(({ message_id, ...end }) => [message_id, end]));
  }
  picture(clientEmail: string, key: string, id: string): { contentType: string; bytes: Buffer } | null {
    return this.db.prepare('SELECT content_type AS contentType, bytes FROM reply_draft_pictures WHERE client_email = ? AND draft_key = ? AND picture_id = ?')
      .get(validateClientEmail(clientEmail), key, id.toLowerCase()) as { contentType: string; bytes: Buffer } | undefined ?? null;
  }

  /** Stores a draft with its new pictures. `dryRun` checks it and stores nothing. */
  save(clientEmail: string, input: ReplyDraftSave, options: { writtenBy: 'coach' | 'agent'; pictures?: Map<string, { contentType: string; bytes: Uint8Array }>; dryRun?: boolean }): StoredReplyDraft {
    const email = validateClientEmail(clientEmail);
    const { key, messageId, revision, saveId, conversationId, title, content } = parseDraftSave(input);
    if (draftIsEmpty(content)) throw new SessionValidationError('A draft needs text or a still');
    return this.db.transaction(() => {
      const current = this.row(email, key);
      if (options.writtenBy === 'agent' && current?.written_by === 'coach') throw new SessionConflictError('The coach has written in this draft, so an agent cannot change it');
      if (current ? current.message_id !== messageId || current.revision !== revision : revision !== 0 || this.closed(email, messageId)) throw this.conflict(email, messageId, current);
      const used = new Set(draftPictures(content));
      const held = new Set((this.db.prepare('SELECT picture_id FROM reply_draft_pictures WHERE client_email = ? AND draft_key = ?').all(email, key) as { picture_id: string }[]).map(row => row.picture_id));
      for (const id of used) if (!held.has(id) && !options.pictures?.has(id)) throw new SessionValidationError('A picture in this draft is missing');
      const row: Row = {
        client_email: email, draft_key: key, message_id: messageId, revision: revision + 1, save_id: saveId, conversation_id: conversationId,
        title, written_by: options.writtenBy, content_json: JSON.stringify(content), sent_revision: current?.sent_revision ?? null, updated_at: Date.now(),
      };
      if (options.dryRun) return view(row);
      for (const [id, { contentType, bytes }] of options.pictures ?? []) {
        if (used.has(id) && !held.has(id)) this.db.prepare('INSERT INTO reply_draft_pictures (client_email, draft_key, picture_id, content_type, bytes) VALUES (?, ?, ?, ?, ?)').run(email, key, id, contentType, bytes);
      }
      for (const id of held) if (!used.has(id)) this.db.prepare('DELETE FROM reply_draft_pictures WHERE client_email = ? AND draft_key = ? AND picture_id = ?').run(email, key, id);
      this.db.prepare(`INSERT OR REPLACE INTO reply_drafts (client_email, draft_key, message_id, revision, save_id, conversation_id, title, written_by, content_json, sent_revision, updated_at)
        VALUES (@client_email, @draft_key, @message_id, @revision, @save_id, @conversation_id, @title, @written_by, @content_json, @sent_revision, @updated_at)`).run(row);
      return view(row);
    }).immediate();
  }

  /** Deletes a draft. One already gone is fine; a newer one is refused. */
  discard(clientEmail: string, input: { key: unknown; messageId: unknown; revision: unknown }, options: { writtenBy: 'coach' | 'agent'; dryRun?: boolean }) {
    const email = validateClientEmail(clientEmail);
    const { key, messageId, revision } = parse(z.object({ key: keySchema, messageId: uuid, revision: z.number().int().nonnegative() }), input);
    this.db.transaction(() => {
      const current = this.row(email, key);
      if (current?.message_id === messageId) {
        if (options.writtenBy === 'agent' && current.written_by === 'coach') throw new SessionConflictError('The coach has written in this draft, so an agent cannot discard it');
        if (current.revision !== revision) throw this.conflict(email, messageId, current);
        if (!options.dryRun) this.delete(current);
      } else if (current && revision > 0 && !this.closed(email, messageId)) throw this.conflict(email, messageId, current);
      if (!options.dryRun) this.close(email, messageId, 'discarded', Math.max(revision, current?.message_id === messageId ? current.revision : 0));
    }).immediate();
  }

  has(clientEmail: string, messageId: unknown): boolean {
    return Boolean(this.rowOf(validateClientEmail(clientEmail), parse(uuid, messageId)));
  }
  /**
   * Before a send: refuses one made from a draft that has since changed or been
   * discarded. True when another revision is already the stored reply.
   */
  assertCurrent(clientEmail: string, messageId: string, revision: number): boolean {
    const email = validateClientEmail(clientEmail);
    const current = this.rowOf(email, messageId);
    // Repeating the very send that was stored is fine: only its answer was lost.
    const closed = this.closed(email, messageId);
    if (current ? current.revision !== revision : closed && closed.revision !== revision) throw this.conflict(email, messageId, current);
    return typeof current?.sent_revision === 'number' && current.sent_revision !== revision;
  }
  /** Gives a draft the identity its attachment was first tried under, unless that reply already went. */
  identify(clientEmail: string, input: unknown): StoredReplyDraft {
    const email = validateClientEmail(clientEmail);
    const { key, messageId, revision, saveId, as } = parse(identifySchema, input);
    return this.db.transaction(() => {
      const current = this.row(email, key);
      // Asked before, and only the answer was lost.
      if (current?.message_id === as && current.save_id === saveId) return view(current);
      const taken = this.closed(email, as);
      if (current?.message_id !== messageId || current.revision !== revision || taken?.outcome === 'sent' || this.rowOf(email, as)) throw this.conflict(email, messageId, current);
      const { last = 0 } = this.db.prepare('SELECT last_revision AS last FROM reply_drafts_closed WHERE client_email = ? AND message_id = ?').get(email, as) as { last: number } | undefined ?? {};
      this.db.prepare('DELETE FROM reply_drafts_closed WHERE client_email = ? AND message_id = ?').run(email, as);
      this.db.prepare('UPDATE reply_drafts SET message_id = ?, revision = ?, sent_revision = NULL WHERE client_email = ? AND draft_key = ?').run(as, Math.max(last, revision) + 1, email, key);
      return view(this.row(email, key)!);
    }).immediate();
  }
  /** The last request that went to the Worker under this identity, with or without a draft. */
  tried(clientEmail: string, messageId: string): ReplyAttempt | null {
    return this.db.prepare('SELECT conversation_id AS conversationId, request_hash AS hash FROM reply_attempts WHERE client_email = ? AND message_id = ?').get(validateClientEmail(clientEmail), messageId) as ReplyAttempt | undefined ?? null;
  }
  /** Remembers a request on its way to the Worker; null forgets it. */
  attempt(clientEmail: string, messageId: string, attempt: ReplyAttempt | null) {
    const email = validateClientEmail(clientEmail);
    const now = Date.now();
    this.db.prepare('DELETE FROM reply_attempts WHERE tried_at < ? OR (client_email = ? AND message_id = ?)').run(now - CLOSED_FOR_MS, email, messageId);
    if (attempt) this.db.prepare('INSERT INTO reply_attempts (client_email, message_id, conversation_id, request_hash, tried_at) VALUES (?, ?, ?, ?, ?)').run(email, messageId, attempt.conversationId, attempt.hash, now);
  }
  /** The reply is stored, and its draft stays until the browser holds the uploads. An edit after this is another reply. */
  kept(clientEmail: string, messageId: string, revision: number) {
    this.db.prepare('UPDATE reply_drafts SET sent_revision = ? WHERE client_email = ? AND message_id = ?').run(revision, validateClientEmail(clientEmail), messageId);
  }
  /**
   * After its reply was stored: deletes the draft. One that changed while the
   * reply was on its way (`revision` differs) stays, as another reply. A null
   * `revision` keeps it so whatever it is.
   */
  sent(clientEmail: string, id: unknown, revision: unknown) {
    const email = validateClientEmail(clientEmail);
    const messageId = parse(uuid, id);
    this.db.transaction(() => {
      const current = this.rowOf(email, messageId);
      // Closed already, or erased while the reply was on its way: nothing about it is written again.
      if (!current) return;
      const whole = current.revision === revision;
      this.close(email, messageId, 'sent', current.revision, whole ? current.revision : null);
      if (whole) this.delete(current);
      else this.db.prepare('UPDATE reply_drafts SET message_id = ?, revision = revision + 1, sent_revision = NULL WHERE client_email = ? AND message_id = ?').run(crypto.randomUUID(), email, messageId);
    }).immediate();
  }
}
