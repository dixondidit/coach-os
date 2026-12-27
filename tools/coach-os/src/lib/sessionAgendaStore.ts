import { z } from 'zod';
import { anatomyDemoSchema } from '../../../../src/lib/anatomyDemo';
import type Database from 'better-sqlite3';
import { coachDay } from './dateKeys';
import {
  SessionConflictError,
  SessionNotFoundError,
  SessionValidationError,
  validateClientEmail,
  validateDate,
  validateRevision,
  validateSessionId,
} from './sessionReview';

export type SessionAgendaStatus = 'active' | 'closed' | 'cancelled';

/** One approved bullet. `id` is the caller's, stable across edits, so a check-off survives a reorder. */
export type SessionAgendaItem = { id: string; text: string; tag: string; checked: boolean; message?: AgendaMessage };

const agendaMessageSchema = z.strictObject({
  conversationId: z.string().min(1).max(100),
  messageId: z.string().min(1).max(100),
  /** The newest message the coach had on screen: anything the client writes after it is not covered. */
  through: z.number().int().nonnegative(),
  savedAt: z.number().int().nonnegative(),
  /** The message has a video, so the live call offers it. */
  video: z.boolean().optional(),
  /** The booked session it waits for, and the day that session was on. The bullet follows it to another day. */
  session: z.strictObject({ id: z.string().min(1).max(100), date: z.string().max(10) }).optional(),
  /** When that session was cancelled. */
  cancelledAt: z.number().int().optional(),
  /** Its day went by, and then a reply or Nothing needed dealt with the message. */
  settled: z.boolean().optional(),
  /** The conversation was already out of To review, so undo puts it back. */
  addressed: z.boolean().optional(),
  /** The agenda was started for this bullet, so undo takes it away again. */
  startedAgenda: z.boolean().optional(),
});
/** The client message a bullet came from (issue #82). */
export type AgendaMessage = z.infer<typeof agendaMessageSchema>;

// Store only the demo reference. Show obtains a fresh signed URL on every play.
const exerciseSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  name: z.string().trim().min(1).max(500),
  demo: z.union([
    z.strictObject({ kind: z.enum(['video', 'image']), id: z.string().max(512).regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_:.-]*$/) }),
    anatomyDemoSchema.pick({ motionId: true, cameraPreset: true, defaultPhase: true }).extend({ kind: z.literal('anatomy') }),
  ]),
  shown: z.boolean(),
  done: z.boolean(),
});
export type AgendaExercise = z.input<typeof exerciseSchema>;

function validateExercises(value: unknown): AgendaExercise[] {
  const result = z.array(exerciseSchema).max(50).safeParse(value);
  if (!result.success || new Set(result.data.map(item => item.id)).size !== result.data.length) {
    throw new SessionValidationError('Give up to 50 exercises with valid demos and unique item ids');
  }
  return result.data;
}

export type SessionAgenda = {
  agendaId: string;
  clientEmail: string;
  scheduledDate: string;
  revision: number;
  status: SessionAgendaStatus;
  linkedSessionId: string | null;
  items: SessionAgendaItem[];
  exercises: AgendaExercise[];
  liveNote: string;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
};

/** The fields an update may replace. An omitted field is left as it is. */
export type SessionAgendaChanges = { items?: unknown; exercises?: unknown; liveNote?: unknown; scheduledDate?: unknown; status?: unknown };

type AgendaRow = {
  agenda_id: string;
  client_email: string;
  scheduled_date: string;
  revision: number;
  status: SessionAgendaStatus;
  linked_session_id: string | null;
  items_json: string;
  exercises_json: string;
  live_note: string;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ITEM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const STATUSES: readonly SessionAgendaStatus[] = ['active', 'closed', 'cancelled'];
const MAX_ITEMS = 50;
const MAX_ITEM_TEXT = 500;
const MAX_TAG = 40;
const MAX_LIVE_NOTE = 20_000;
/** How many closed or cancelled agendas `list` returns after the active ones. */
const RECENT_LIMIT = 20;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS session_agendas (
    agenda_id TEXT PRIMARY KEY,
    client_email TEXT NOT NULL,
    scheduled_date TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    status TEXT NOT NULL CHECK(status IN ('active', 'closed', 'cancelled')),
    linked_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    items_json TEXT NOT NULL,
    live_note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS session_agendas_client_date ON session_agendas(client_email, scheduled_date DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS session_agendas_active_date ON session_agendas(client_email, scheduled_date) WHERE status = 'active';
  CREATE UNIQUE INDEX IF NOT EXISTS session_agendas_linked_session ON session_agendas(linked_session_id) WHERE linked_session_id IS NOT NULL;
`;

export function validateAgendaId(value: unknown): string {
  if (typeof value !== 'string' || !UUID_RE.test(value.toLowerCase())) throw new SessionValidationError('agendaId must be a UUID');
  return value.toLowerCase();
}

export function validateAgendaItems(value: unknown): SessionAgendaItem[] {
  if (!Array.isArray(value)) throw new SessionValidationError('items must be an array');
  if (value.length > MAX_ITEMS) throw new SessionValidationError(`items holds at most ${MAX_ITEMS} bullets`);
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new SessionValidationError('Each agenda item must be an object');
    const { id, text, tag = '', checked = false, message } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || !ITEM_ID_RE.test(id)) throw new SessionValidationError('Agenda item id is invalid');
    if (seen.has(id)) throw new SessionValidationError('Agenda item ids must be unique');
    seen.add(id);
    if (typeof text !== 'string' || !text.trim()) throw new SessionValidationError('Agenda item text is required');
    if (text.length > MAX_ITEM_TEXT) throw new SessionValidationError('Agenda item text is too long');
    if (typeof tag !== 'string' || tag.length > MAX_TAG) throw new SessionValidationError('Agenda item tag is invalid');
    if (typeof checked !== 'boolean') throw new SessionValidationError('Agenda item checked must be a boolean');
    const source = agendaMessageSchema.optional().safeParse(message);
    if (!source.success) throw new SessionValidationError('Agenda item message is invalid');
    return { id, text: text.trim(), tag: tag.trim(), checked, ...(source.data ? { message: source.data } : {}) };
  });
}

function validateLiveNote(value: unknown): string {
  if (typeof value !== 'string') throw new SessionValidationError('liveNote must be a string');
  if (value.length > MAX_LIVE_NOTE) throw new SessionValidationError('liveNote is too long');
  return value;
}

function validateStatus(value: unknown): SessionAgendaStatus {
  const status = STATUSES.find((candidate) => candidate === value);
  if (!status) throw new SessionValidationError('status must be active, closed or cancelled');
  return status;
}

function view(row: AgendaRow): SessionAgenda {
  return {
    agendaId: row.agenda_id,
    clientEmail: row.client_email,
    scheduledDate: row.scheduled_date,
    revision: row.revision,
    status: row.status,
    linkedSessionId: row.linked_session_id,
    items: JSON.parse(row.items_json) as SessionAgendaItem[],
    exercises: JSON.parse(row.exercises_json),
    liveNote: row.live_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

/**
 * Approved Session Agendas and the live note taken during the session (issue
 * #460), in `session_agendas` inside the private `sessions.sqlite`. Reached as
 * `SessionStore.agendas`, which shares that store's connection.
 *
 * An agenda belongs to one client and one scheduled date, and needs no
 * recording: it can be created, edited, rescheduled and closed with
 * `linkedSessionId` never set. A client has at most one active agenda per
 * date, and any number across dates. A recording session links to at most one
 * agenda. Every method takes the client email and finds nothing under another
 * client's.
 *
 * `revision` belongs to the agenda alone. No method here writes to `sessions`,
 * so a check-off or a note never clears a recap approval.
 */
export class SessionAgendaStore {
  /** Creates the table and its indexes in one transaction. `db` must already hold `sessions`. */
  constructor(private db: Database.Database) {
    this.db.transaction(() => {
      this.db.exec(SCHEMA);
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('session_agendas') WHERE name = 'exercises_json'").get()) {
        this.db.exec("ALTER TABLE session_agendas ADD COLUMN exercises_json TEXT NOT NULL DEFAULT '[]'");
      }
    }).immediate();
  }

  private row(email: string, agendaId: string): AgendaRow | undefined {
    return this.db.prepare('SELECT * FROM session_agendas WHERE client_email = ? AND agenda_id = ?').get(email, agendaId) as AgendaRow | undefined;
  }

  private activeRow(email: string, date: string): AgendaRow | undefined {
    return this.db.prepare("SELECT * FROM session_agendas WHERE client_email = ? AND scheduled_date = ? AND status = 'active'").get(email, date) as AgendaRow | undefined;
  }

  /** The revision-checked row for a write, or 404 for a missing agenda and 409 for a stale revision. */
  private current(email: string, agendaId: string, revision: number): AgendaRow {
    const row = this.row(email, agendaId);
    if (!row) throw new SessionNotFoundError('Agenda not found');
    if (row.revision !== revision) throw new SessionConflictError('Agenda was changed; reload and try again');
    return row;
  }

  private assertDateFree(email: string, date: string, agendaId: string) {
    const taken = this.activeRow(email, date);
    if (taken && taken.agenda_id !== agendaId) throw new SessionConflictError('This client already has an active agenda on that date');
  }

  get(clientEmail: string, agendaId: string): SessionAgenda | null {
    const row = this.row(validateClientEmail(clientEmail), validateAgendaId(agendaId));
    return row ? view(row) : null;
  }

  /** The client's active agenda for a date, or null. Closed and cancelled agendas never match. */
  activeOn(clientEmail: string, scheduledDate: string): SessionAgenda | null {
    const row = this.activeRow(validateClientEmail(clientEmail), validateDate(scheduledDate));
    return row ? view(row) : null;
  }

  /** Every agenda the client has scheduled on a date, whatever its status, most recently changed first. Session Review matches a recording to its day's agenda with this. */
  onDate(clientEmail: string, scheduledDate: string): SessionAgenda[] {
    const rows = this.db.prepare('SELECT * FROM session_agendas WHERE client_email = ? AND scheduled_date = ? ORDER BY updated_at DESC')
      .all(validateClientEmail(clientEmail), validateDate(scheduledDate)) as AgendaRow[];
    return rows.map(view);
  }

  /** The agenda linked to one of the client's recording sessions, whatever its status, or null. */
  forSession(clientEmail: string, sessionId: string): SessionAgenda | null {
    const row = this.db.prepare('SELECT * FROM session_agendas WHERE client_email = ? AND linked_session_id = ?')
      .get(validateClientEmail(clientEmail), validateSessionId(sessionId)) as AgendaRow | undefined;
    return row ? view(row) : null;
  }

  /** Every active agenda, soonest first, then the most recently scheduled closed and cancelled ones. */
  list(clientEmail: string): SessionAgenda[] {
    const email = validateClientEmail(clientEmail);
    // One transaction, so an agenda closed between the two reads is not listed twice or dropped.
    return this.db.transaction(() => {
      const active = this.db.prepare("SELECT * FROM session_agendas WHERE client_email = ? AND status = 'active' ORDER BY scheduled_date, created_at").all(email) as AgendaRow[];
      const recent = this.db.prepare("SELECT * FROM session_agendas WHERE client_email = ? AND status != 'active' ORDER BY scheduled_date DESC, closed_at DESC LIMIT ?").all(email, RECENT_LIMIT) as AgendaRow[];
      return [...active, ...recent].map(view);
    })();
  }

  /**
   * Stores a new agenda under the caller's `agendaId`. When that id already
   * exists, returns the stored row and writes nothing, so replaying a create
   * whose response was lost never undoes a later reschedule or note.
   */
  create(clientEmail: string, input: { agendaId: unknown; scheduledDate: unknown; items: unknown; exercises?: unknown; liveNote?: unknown }): { agenda: SessionAgenda; created: boolean } {
    const email = validateClientEmail(clientEmail);
    const agendaId = validateAgendaId(input.agendaId);
    return this.db.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM session_agendas WHERE agenda_id = ?').get(agendaId) as AgendaRow | undefined;
      if (existing) {
        if (existing.client_email !== email) throw new SessionConflictError('Agenda id belongs to another client');
        return { agenda: view(existing), created: false };
      }
      // Only a new row reads the rest of the payload, so a replay is answered whatever it carries.
      const scheduledDate = validateDate(input.scheduledDate);
      const items = validateAgendaItems(input.items);
      const exercises = input.exercises === undefined ? [] : validateExercises(input.exercises);
      const liveNote = input.liveNote === undefined ? '' : validateLiveNote(input.liveNote);
      this.assertDateFree(email, scheduledDate, agendaId);
      const now = Date.now();
      this.db.prepare(`INSERT INTO session_agendas (agenda_id, client_email, scheduled_date, revision, status, items_json, exercises_json, live_note, created_at, updated_at)
        VALUES (?, ?, ?, 1, 'active', ?, ?, ?, ?, ?)`).run(agendaId, email, scheduledDate, JSON.stringify(items), JSON.stringify(exercises), liveNote, now, now);
      return { agenda: view(this.row(email, agendaId)!), created: true };
    }).immediate();
  }

  /**
   * Replaces the given fields: bullets and their check-offs, the live note, the
   * scheduled date, or the status (`closed` and `cancelled` end an agenda,
   * `active` reopens it). Works on an agenda of any status, so a note can
   * still be added after closing.
   */
  update(clientEmail: string, agendaId: string, expectedRevision: number, changes: SessionAgendaChanges): SessionAgenda {
    const email = validateClientEmail(clientEmail);
    const id = validateAgendaId(agendaId);
    const revision = validateRevision(expectedRevision);
    const items = changes.items === undefined ? undefined : validateAgendaItems(changes.items);
    const exercises = changes.exercises === undefined ? undefined : validateExercises(changes.exercises);
    const liveNote = changes.liveNote === undefined ? undefined : validateLiveNote(changes.liveNote);
    const scheduledDate = changes.scheduledDate === undefined ? undefined : validateDate(changes.scheduledDate);
    const status = changes.status === undefined ? undefined : validateStatus(changes.status);
    if (items === undefined && exercises === undefined && liveNote === undefined && scheduledDate === undefined && status === undefined) {
      throw new SessionValidationError('Give at least one of items, exercises, liveNote, scheduledDate or status');
    }
    return this.db.transaction(() => {
      const current = this.current(email, id, revision);
      const nextStatus = status ?? current.status;
      const nextDate = scheduledDate ?? current.scheduled_date;
      if (nextStatus === 'active') this.assertDateFree(email, nextDate, id);
      const now = Date.now();
      // The retention clock starts when an agenda first leaves active, and a later note does not restart it.
      const closedAt = nextStatus === 'active' ? null : current.closed_at ?? now;
      this.db.prepare(`UPDATE session_agendas SET revision = ?, scheduled_date = ?, status = ?, items_json = ?, exercises_json = ?, live_note = ?, updated_at = ?, closed_at = ?
        WHERE client_email = ? AND agenda_id = ? AND revision = ?`)
        .run(revision + 1, nextDate, nextStatus, items ? JSON.stringify(items) : current.items_json, exercises ? JSON.stringify(exercises) : current.exercises_json, liveNote ?? current.live_note, now, closedAt, email, id, revision);
      return view(this.row(email, id)!);
    }).immediate();
  }

  /**
   * Links the agenda to one of the same client's recording sessions, or
   * unlinks it with `null`. A session under another client's email is not
   * found, and one already linked to another agenda is refused. The session
   * row is not touched. Deleting the session later clears the link.
   */
  linkSession(clientEmail: string, agendaId: string, expectedRevision: number, sessionId: string | null): SessionAgenda {
    const email = validateClientEmail(clientEmail);
    const id = validateAgendaId(agendaId);
    const revision = validateRevision(expectedRevision);
    const linked = sessionId === null ? null : validateSessionId(sessionId);
    return this.db.transaction(() => {
      this.current(email, id, revision);
      if (linked && !this.db.prepare('SELECT 1 FROM sessions WHERE client_email = ? AND id = ?').get(email, linked)) {
        throw new SessionNotFoundError('Session not found for this client');
      }
      if (linked && this.db.prepare('SELECT 1 FROM session_agendas WHERE linked_session_id = ? AND agenda_id != ?').get(linked, id)) {
        throw new SessionConflictError('That session is already linked to another agenda');
      }
      this.db.prepare('UPDATE session_agendas SET revision = ?, linked_session_id = ?, updated_at = ? WHERE client_email = ? AND agenda_id = ? AND revision = ?')
        .run(revision + 1, linked, Date.now(), email, id, revision);
      return view(this.row(email, id)!);
    }).immediate();
  }

  /**
   * Agendas past retention: closed or cancelled at or before `cutoff` (epoch
   * ms), or abandoned, meaning still active with a scheduled date before the
   * cutoff's day in the coach's calendar and no write since the cutoff. Returns how
   * many; deletes them only with `execute`. Closeout promises go with an
   * agenda, except those of one linked to a recording, which move to it.
   */
  prune(cutoff: number, execute: boolean): number {
    const where = "(status != 'active' AND closed_at <= ?) OR (status = 'active' AND scheduled_date < ? AND updated_at <= ?)";
    const values = [cutoff, coachDay(new Date(cutoff)), cutoff];
    if (execute) return this.db.transaction(() => {
      // Closeout promises (issue #465) of an agenda linked to a recording move to that recording, so its decisions outlive the agenda.
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_promises'").get()) {
        this.db.prepare(`UPDATE session_promises SET session_id = (SELECT linked_session_id FROM session_agendas a WHERE a.agenda_id = session_promises.agenda_id), agenda_id = NULL
          WHERE agenda_id IN (SELECT agenda_id FROM session_agendas WHERE (${where}) AND linked_session_id IS NOT NULL)`).run(...values);
      }
      return this.db.prepare(`DELETE FROM session_agendas WHERE ${where}`).run(...values).changes;
    }).immediate();
    return (this.db.prepare(`SELECT COUNT(*) AS due FROM session_agendas WHERE ${where}`).get(...values) as { due: number }).due;
  }
}
