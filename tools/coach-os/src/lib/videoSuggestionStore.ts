import type Database from 'better-sqlite3';
import { z } from 'zod';
import { MAX_SUGGESTED_STILLS, MAX_SUGGESTION_REASON, suggestedStillCount, suggestionId, type VideoSuggestion } from '../../../../src/lib/videoSuggestions';
import { SessionValidationError, validateClientEmail } from './sessionReview';

type Row = { suggestion_id: string; first_ms: number; second_ms: number | null; reason: string; frame_seconds: number };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS client_video_suggestions (
    client_email TEXT NOT NULL,
    message_id TEXT NOT NULL,
    suggestion_id TEXT NOT NULL,
    first_ms INTEGER NOT NULL CHECK(first_ms >= 0),
    second_ms INTEGER CHECK(second_ms > first_ms),
    reason TEXT NOT NULL,
    frame_seconds REAL NOT NULL CHECK(frame_seconds > 0),
    state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting', 'withdrawn', 'dismissed')),
    PRIMARY KEY (client_email, message_id, suggestion_id)
  );
`;

const timeMs = z.number().int().min(0).max(24 * 60 * 60 * 1000);
const suggestionsSchema = z.array(z.object({
  timesMs: z.union([z.tuple([timeMs]), z.tuple([timeMs, timeMs]).refine(([first, second]) => first < second)]),
  reason: z.string().trim().min(1, 'Every suggestion needs a short reason').max(MAX_SUGGESTION_REASON, `A reason is at most ${MAX_SUGGESTION_REASON} characters`),
  frameSeconds: z.number().min(1 / 1000).max(5),
})).min(1, 'Suggest at least one still');
const idsSchema = z.array(z.string().max(40)).min(1).max(100);
const messageIdSchema = z.uuid().toLowerCase();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  throw new SessionValidationError(issue.code === 'too_small' || issue.code === 'too_big' ? issue.message : `Invalid suggestion: ${issue.path.join('.') || 'suggestions'}`);
}
/** Checks what an agent suggests, without storing it. */
export function parseSuggestions(value: unknown): Omit<VideoSuggestion, 'id'>[] {
  const suggestions = parse(suggestionsSchema, value);
  if (suggestedStillCount(suggestions) > MAX_SUGGESTED_STILLS) throw new SessionValidationError(`Suggest up to ${MAX_SUGGESTED_STILLS} stills for one video. A pair counts as two`);
  if (new Set(suggestions.map(({ timesMs }) => suggestionId(timesMs))).size < suggestions.length) throw new SessionValidationError('Two suggestions are for the same frame');
  return suggestions;
}

/**
 * Stills an agent suggests for client videos (issue #84), in the private
 * `sessions.sqlite`. Reached as `SessionStore.videoSuggestions`, which shares
 * that store's connection. `client_email` puts them in client erasure. They are
 * apart from reply drafts: nothing here reads or writes one.
 *
 * What was dismissed or withdrawn keeps its times but not its reason. An agent
 * that suggests a dismissed frame again does not bring it back, and one the
 * agent withdrew while the coach had it open can still be dismissed.
 */
export class VideoSuggestionStore {
  constructor(private db: Database.Database) { this.db.exec(SCHEMA); }

  /** The suggestions waiting for the coach, in the order of the video. */
  list(clientEmail: string, messageId: string): VideoSuggestion[] {
    const rows = this.db.prepare("SELECT suggestion_id, first_ms, second_ms, reason, frame_seconds FROM client_video_suggestions WHERE client_email = ? AND message_id = ? AND state = 'waiting' ORDER BY first_ms, second_ms")
      .all(validateClientEmail(clientEmail), parse(messageIdSchema, messageId)) as Row[];
    return rows.map(row => ({ id: row.suggestion_id, timesMs: row.second_ms === null ? [row.first_ms] : [row.first_ms, row.second_ms], reason: row.reason, frameSeconds: row.frame_seconds }));
  }

  /** Replaces what an agent suggested before. `skipped` are the ones the coach has already dismissed. */
  suggest(clientEmail: string, messageId: string, input: unknown, options: { dryRun?: boolean } = {}): { suggestions: VideoSuggestion[]; skipped: string[] } {
    const email = validateClientEmail(clientEmail);
    const id = parse(messageIdSchema, messageId);
    const given = parseSuggestions(input).map(suggestion => ({ id: suggestionId(suggestion.timesMs), ...suggestion }));
    return this.db.transaction(() => {
      const dismissed = new Set((this.db.prepare("SELECT suggestion_id FROM client_video_suggestions WHERE client_email = ? AND message_id = ? AND state = 'dismissed'").all(email, id) as Row[]).map(row => row.suggestion_id));
      const suggestions = given.filter(suggestion => !dismissed.has(suggestion.id)).sort((a, b) => a.timesMs[0] - b.timesMs[0]);
      const skipped = given.filter(suggestion => dismissed.has(suggestion.id)).map(suggestion => suggestion.id);
      if (options.dryRun) return { suggestions, skipped };
      this.withdraw(email, id);
      for (const { id: suggestion, timesMs: [first, second], reason, frameSeconds } of suggestions) {
        this.db.prepare("INSERT INTO client_video_suggestions (client_email, message_id, suggestion_id, first_ms, second_ms, reason, frame_seconds) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET state = 'waiting', reason = excluded.reason, frame_seconds = excluded.frame_seconds")
          .run(email, id, suggestion, first, second ?? null, reason, frameSeconds);
      }
      return { suggestions: this.list(email, id), skipped };
    }).immediate();
  }

  /** An agent takes back what it suggested. What the coach dismissed stays dismissed. */
  withdraw(clientEmail: string, messageId: string, options: { dryRun?: boolean } = {}) {
    if (!options.dryRun) this.db.prepare("UPDATE client_video_suggestions SET state = 'withdrawn', reason = '' WHERE client_email = ? AND message_id = ? AND state = 'waiting'").run(validateClientEmail(clientEmail), parse(messageIdSchema, messageId));
  }

  /** The coach is done with these. Resolves with what is still waiting, which includes any suggested since. */
  dismiss(clientEmail: string, messageId: string, input: unknown): VideoSuggestion[] {
    const email = validateClientEmail(clientEmail);
    const id = parse(messageIdSchema, messageId);
    const ids = parse(idsSchema, input);
    const dismiss = this.db.prepare("UPDATE client_video_suggestions SET state = 'dismissed', reason = '' WHERE client_email = ? AND message_id = ? AND suggestion_id = ?");
    this.db.transaction(() => { for (const suggestion of ids) dismiss.run(email, id, suggestion); }).immediate();
    return this.list(email, id);
  }
}
