import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { briefLine, isPlaceToLook, MAX_BRIEF_CHECKS, MAX_BRIEF_PLACE, MAX_BRIEF_QUESTION, MAX_BRIEF_REPS, withoutDismissed, type VideoBrief } from '../../../../src/lib/videoBriefs';
import { SessionValidationError, validateClientEmail } from './sessionReview';

type Row = { stream_uid: string; content_json: string; prepared_at: number };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS client_video_briefs (
    client_email TEXT NOT NULL,
    message_id TEXT NOT NULL,
    stream_uid TEXT NOT NULL,
    content_json TEXT NOT NULL,
    prepared_at INTEGER NOT NULL,
    PRIMARY KEY (client_email, message_id)
  );
  CREATE TABLE IF NOT EXISTS client_video_brief_writes (
    id TEXT PRIMARY KEY,
    client_email TEXT NOT NULL
  );
`;

const text = (name: string, max: number) => z.string().trim().min(1, `${name} is empty`).max(max, `${name} is at most ${max} characters`)
  .refine(value => !/[\r\n]/.test(value), `${name} is one line`);
const timeMs = z.number().int('A time is a whole number of milliseconds').min(0, 'A time cannot be before the start').max(24 * 60 * 60 * 1000, 'A time is past the end');
const distinct = (times: number[]) => new Set(times).size === times.length;
const briefSchema = z.object({
  question: text('The question', MAX_BRIEF_QUESTION).nullable(),
  /** Quotes, checked against what the client wrote before they are stored. */
  pain: z.array(text('A pain quote', 1000)).max(5, 'Quote up to 5 passages about pain'),
  exercise: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('exercise'), name: text('The exercise', 200) }).strict(),
    z.object({
      mode: z.literal('set'), workoutDate: z.string().max(10), occurrenceId: z.string().min(1).max(200),
      round: z.number().int().min(1).max(50).nullable(), side: z.enum(['', 'left', 'right']).nullable(),
    }).strict(),
  ]).nullable(),
  repsMs: z.array(timeMs).max(MAX_BRIEF_REPS, `Give up to ${MAX_BRIEF_REPS} reps`).refine(distinct, 'Two reps are at the same frame'),
  checks: z.array(z.object({
    timeMs,
    place: text('A point to check', MAX_BRIEF_PLACE).refine(isPlaceToLook, 'Word a point to check as a place to look, like "left knee at the bottom of rep 3": only parts of the body, equipment and moments of a rep, never what is seen there'),
  }).strict()).max(MAX_BRIEF_CHECKS, `Give up to ${MAX_BRIEF_CHECKS} points to check`)
    .refine(checks => distinct(checks.map(check => check.timeMs)), 'Two points to check are at the same frame'),
}).strict();
/** What an agent writes, before Coach OS has checked it against the client's own video, words and workouts. */
export type BriefInput = z.infer<typeof briefSchema>;

const linesSchema = z.array(z.string().max(4200).regex(/^(?:all|question|suggestion|exercise|reps|previous|check:\d+|pain:[\s\S]+)$/)).min(1).max(100);
const messageIdSchema = z.uuid().toLowerCase();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  throw new SessionValidationError(issue.code === 'custom' || issue.code === 'too_small' || issue.code === 'too_big' ? issue.message : `Invalid brief: ${issue.path.join('.') || 'content'}`);
}
export const parseBrief = (value: unknown): BriefInput => parse(briefSchema, value);

const EMPTY = { pain: [], exercise: null, repsMs: [], checks: [] };

/**
 * Review briefs for client videos (issue #85), in the private
 * `sessions.sqlite`. Reached as `SessionStore.videoBriefs`, which shares that
 * store's connection. `client_email` puts them in client erasure. One per
 * video: writing again replaces it. Nothing here reads or writes a reply, a
 * recap or a client file.
 *
 * A dismissed line keeps its name but not its content, and stays dismissed
 * when an agent writes again. A brief belongs to the footage it was written
 * about (`streamUid`), so it is not shown for another.
 */
export class VideoBriefStore {
  constructor(private db: Database.Database) { this.db.exec(SCHEMA); }

  private read(email: string, messageId: string): { streamUid: string; brief: VideoBrief } | null {
    const row = this.db.prepare('SELECT stream_uid, content_json, prepared_at FROM client_video_briefs WHERE client_email = ? AND message_id = ?').get(email, messageId) as Row | undefined;
    return row ? { streamUid: row.stream_uid, brief: { ...JSON.parse(row.content_json) as Omit<VideoBrief, 'preparedAt'>, preparedAt: row.prepared_at } } : null;
  }

  /** The brief for this footage, whether the coach has dismissed the whole of it, and what it says about the order. */
  get(clientEmail: string, messageId: string, streamUid: string | undefined): { brief: VideoBrief | null; dismissed: boolean; signals: Pick<VideoBrief, 'asks' | 'hurts'> | null } {
    const stored = this.read(validateClientEmail(clientEmail), parse(messageIdSchema, messageId));
    if (!stored || stored.streamUid !== streamUid) return { brief: null, dismissed: false, signals: null };
    const brief = withoutDismissed(stored.brief);
    return { brief, dismissed: brief === null, signals: { asks: stored.brief.asks, hurts: stored.brief.hurts } };
  }

  /** Writes the brief, replacing the one there. It takes a `reserve`d write, unless it is a dry run. What the coach dismissed stays dismissed, unless that was for other footage. */
  write(clientEmail: string, messageId: string, streamUid: string, content: Omit<VideoBrief, 'asks' | 'hurts' | 'dismissed' | 'preparedAt'>, options: { reserved: string } | { dryRun: true }): { brief: VideoBrief | null; dismissed: boolean } {
    const email = validateClientEmail(clientEmail);
    const id = parse(messageIdSchema, messageId);
    return this.db.transaction(() => {
      const before = this.read(email, id);
      if ('reserved' in options && !this.release(options.reserved)) throw new SessionValidationError('This client was erased while the brief was being written');
      const dismissed = before?.streamUid === streamUid ? before.brief.dismissed : [];
      const next: VideoBrief = { ...content, asks: Boolean(content.question), hurts: content.pain.length > 0, dismissed, preparedAt: Date.now() };
      const brief = withoutDismissed(next);
      if ('reserved' in options) this.save(email, id, streamUid, next);
      return { brief, dismissed: brief === null };
    }).immediate();
  }

  /** The coach is done with these lines, or with `all` of it. Only ever changes a brief that is there and about the footage the coach was looking at, so an open page brings nothing back. */
  dismiss(clientEmail: string, messageId: string, streamUid: unknown, input: unknown): VideoBrief | null {
    const email = validateClientEmail(clientEmail);
    const id = parse(messageIdSchema, messageId);
    const lines = parse(linesSchema, input);
    return this.db.transaction(() => {
      const stored = this.read(email, id);
      if (!stored || stored.streamUid !== streamUid) return null;
      const next = { ...stored.brief, dismissed: [...new Set([...stored.brief.dismissed, ...lines])] };
      this.save(email, id, stored.streamUid, next);
      return withoutDismissed(next);
    }).immediate();
  }

  /**
   * Says a brief is about to be written, before the Worker is asked about its
   * client. Erasing the client removes this too, and `write` needs it to be
   * there still, so nothing is written for a client erased in between.
   */
  reserve(clientEmail: string): string {
    const id = randomUUID();
    this.db.prepare('INSERT INTO client_video_brief_writes (id, client_email) VALUES (?, ?)').run(id, validateClientEmail(clientEmail));
    return id;
  }
  /** Whether it was still there. */
  release(reserved: string): boolean {
    return this.db.prepare('DELETE FROM client_video_brief_writes WHERE id = ?').run(reserved).changes > 0;
  }

  private save(email: string, id: string, streamUid: string, brief: VideoBrief) {
    const { preparedAt, ...content } = withoutDismissed(brief) ?? { ...EMPTY, asks: brief.asks, hurts: brief.hurts, dismissed: [briefLine.all], preparedAt: brief.preparedAt };
    this.db.prepare('INSERT INTO client_video_briefs (client_email, message_id, stream_uid, content_json, prepared_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET stream_uid = excluded.stream_uid, content_json = excluded.content_json, prepared_at = excluded.prepared_at')
      .run(email, id, streamUid, JSON.stringify(content), preparedAt);
  }
}
