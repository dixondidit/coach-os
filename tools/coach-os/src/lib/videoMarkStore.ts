import type Database from 'better-sqlite3';
import type { VideoMarks } from '../../../../src/lib/videoMarks';
import { isClientVideoMessageId } from './clientVideoArchive';
import { SessionConflictError, SessionValidationError, validateClientEmail } from './sessionReview';

type MarkRow = { start_ms: number | null; end_ms: number | null; set_by: VideoMarks['setBy']; set_at: number };

/** `dryRun` checks everything and returns what would be stored, without storing it. */
type WriteOptions = { setBy: unknown; dryRun?: boolean };

const MAX_MS = 24 * 60 * 60 * 1000;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS client_video_marks (
    client_email TEXT NOT NULL,
    message_id TEXT NOT NULL,
    start_ms INTEGER CHECK(start_ms >= 0),
    end_ms INTEGER CHECK(end_ms > start_ms),
    set_by TEXT NOT NULL CHECK(set_by IN ('coach', 'agent')),
    set_at INTEGER NOT NULL,
    PRIMARY KEY (client_email, message_id),
    CHECK(start_ms IS NOT NULL OR (end_ms IS NULL AND set_by = 'coach'))
  );
`;

function validateMs(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_MS) {
    throw new SessionValidationError(`${field} must be a whole number of milliseconds from the beginning of the video`);
  }
  return value;
}

function validateSetBy(value: unknown): VideoMarks['setBy'] {
  if (value !== 'coach' && value !== 'agent') throw new SessionValidationError('setBy must be coach or agent');
  return value;
}

function validateMessageId(value: unknown): string {
  if (!isClientVideoMessageId(value)) throw new SessionValidationError('messageId must be a UUID');
  return value.toLowerCase();
}

/**
 * Movement marks on client videos (issue #78), in `client_video_marks` inside
 * the private `sessions.sqlite`. Reached as `SessionStore.videoMarks`, which
 * shares that store's connection. `client_email` puts them in client erasure.
 *
 * The coach wins. Once the coach has set or cleared a video's marks, an agent's
 * write is refused, so clearing leaves a row that says so. An agent's own marks may
 * be replaced or cleared by either.
 */
export class VideoMarkStore {
  constructor(private db: Database.Database) { this.db.exec(SCHEMA); }

  get(clientEmail: string, messageId: string): VideoMarks | null {
    const row = this.db.prepare('SELECT start_ms, end_ms, set_by, set_at FROM client_video_marks WHERE client_email = ? AND message_id = ?')
      .get(validateClientEmail(clientEmail), validateMessageId(messageId)) as MarkRow | undefined;
    return row ? { startMs: row.start_ms, endMs: row.end_ms, setBy: row.set_by, setAt: row.set_at } : null;
  }

  private write(clientEmail: string, messageId: string, options: WriteOptions, next: (current: VideoMarks | null, setBy: VideoMarks['setBy']) => Pick<VideoMarks, 'startMs' | 'endMs'> | null): VideoMarks | null {
    const email = validateClientEmail(clientEmail);
    const id = validateMessageId(messageId);
    const setBy = validateSetBy(options.setBy);
    return this.db.transaction(() => {
      const current = this.get(email, id);
      if (setBy === 'agent' && current?.setBy === 'coach') throw new SessionConflictError('The coach has set the marks on this video, so an agent cannot change them');
      const marks = next(current, setBy);
      if (!marks) {
        if (!options.dryRun) this.db.prepare('DELETE FROM client_video_marks WHERE client_email = ? AND message_id = ?').run(email, id);
        return null;
      }
      const stored = { ...marks, setBy, setAt: Date.now() };
      if (!options.dryRun) {
        this.db.prepare('INSERT OR REPLACE INTO client_video_marks (client_email, message_id, start_ms, end_ms, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(email, id, stored.startMs, stored.endMs, stored.setBy, stored.setAt);
      }
      return stored;
    }).immediate();
  }

  /** Replaces the given fields. Moving the start past an end that was not given drops that end. */
  set(clientEmail: string, messageId: string, change: { startMs?: unknown; endMs?: unknown }, options: WriteOptions): VideoMarks {
    if (change.startMs === undefined && change.endMs === undefined) throw new SessionValidationError('Give startMs, endMs or both');
    const start = change.startMs === undefined ? undefined : validateMs(change.startMs, 'startMs');
    const end = change.endMs === undefined || change.endMs === null ? change.endMs : validateMs(change.endMs, 'endMs');
    return this.write(clientEmail, messageId, options, (current) => {
      const startMs = start ?? current?.startMs ?? null;
      if (startMs === null) throw new SessionValidationError('Set the movement start before its end');
      if (typeof end === 'number' && end <= startMs) throw new SessionValidationError('The movement end must come after its start');
      const kept = current?.endMs != null && current.endMs > startMs ? current.endMs : null;
      return { startMs, endMs: end === undefined ? kept : end };
    })!;
  }

  clear(clientEmail: string, messageId: string, options: WriteOptions): VideoMarks | null {
    return this.write(clientEmail, messageId, options, (_, setBy) => setBy === 'coach' ? { startMs: null, endMs: null } : null);
  }
}
