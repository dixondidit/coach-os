import Database from 'better-sqlite3';
import type { SessionPublicationPayload, SessionPublicationReceipt } from '../../../../src/lib/sessionPublication';
import type { SessionPublicationStatus } from './sessionReview';
import { mkdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SessionRecordingDisabledError, type RecordingChange, type SessionRecordingPreference } from './sessionRecordingPreference';
import { SessionAgendaStore } from './sessionAgendaStore';
import { SessionPromiseStore } from './sessionPromiseStore';
import { VideoMarkStore } from './videoMarkStore';
import { VideoSuggestionStore } from './videoSuggestionStore';
import { VideoBriefStore } from './videoBriefStore';
import { ReplyDraftStore } from './replyDraftStore';
import {
  emptySessionDraft,
  type ClientSessionPreview,
  SessionConflictError,
  type SessionDraft,
  SessionNotFoundError,
  type SessionReview,
  type SessionSummary,
  SessionValidationError,
  validateClientEmail,
  validateDate,
  validateRevision,
  validateSessionDraft,
  validateSessionId,
} from './sessionReview';

export { SessionConflictError, SessionNotFoundError };

export const PUBLISHED_SESSION_DELETE_MESSAGE = 'This session has been sent for publication, so it is kept. Only drafts that were never published can be deleted.';

type SessionRow = {
  id: string;
  client_email: string;
  revision: number;
  content_json: string;
  recap_approval: number | null;
  transcript_approval: number | null;
  created_at: number;
  updated_at: number;
};

type AssetRow = { asset_id: string; stored_name: string; original_name: string };

function safeExtension(filename: string): string {
  const extension = extname(filename).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.bin';
}

export class SessionStore {
  private db: Database.Database;
  private assetDir: string;
  /** Session Agendas and live notes (issue #460), in the same database and on the same connection. */
  readonly agendas: SessionAgendaStore;
  /** Durable promise records for the post-session closeout (issue #465), on the same connection. */
  readonly promises: SessionPromiseStore;
  /** Movement marks on client videos (issue #78), on the same connection. */
  readonly videoMarks: VideoMarkStore;
  /** Stills an agent suggests for client videos (issue #84), on the same connection. */
  readonly videoSuggestions: VideoSuggestionStore;
  /** Private review briefs for client videos (issue #85), on the same connection. */
  readonly videoBriefs: VideoBriefStore;
  /** Unsent coach replies (issue #79), on the same connection. */
  readonly replyDrafts: ReplyDraftStore;

  constructor(dataDir: string) {
    if (!dataDir) throw new SessionValidationError('Session data directory is required');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.assetDir = join(dataDir, 'audio');
    mkdirSync(this.assetDir, { recursive: true, mode: 0o700 });
    this.db = new Database(join(dataDir, 'sessions.sqlite'));
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        client_email TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        recap_approval INTEGER,
        transcript_approval INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_client_date ON sessions(client_email, updated_at DESC);
      CREATE TABLE IF NOT EXISTS session_versions (
        session_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(session_id, revision),
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS session_assets (
        asset_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        client_email TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('session', 'dictation')),
        stored_name TEXT NOT NULL,
        original_name TEXT NOT NULL,
        byte_length INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS session_publication_attempts (
        publication_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        client_email TEXT NOT NULL,
        revision INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('publishing', 'published', 'failed', 'unknown')),
        receipt_json TEXT,
        error TEXT,
        updated_at INTEGER NOT NULL,
        UNIQUE(session_id, revision)
      );
      CREATE TABLE IF NOT EXISTS session_recording_history (
        client_email TEXT NOT NULL,
        revision INTEGER NOT NULL,
        enabled INTEGER NOT NULL,
        source TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (client_email, revision)
      );
      CREATE TABLE IF NOT EXISTS session_recording_preferences (
        client_email TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
        revision INTEGER NOT NULL CHECK(revision > 0),
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO session_versions (session_id, revision, content_json, created_at)
        SELECT id, revision, content_json, updated_at FROM sessions;
    `);
    this.agendas = new SessionAgendaStore(this.db);
    this.promises = new SessionPromiseStore(this.db);
    this.videoMarks = new VideoMarkStore(this.db);
    this.videoSuggestions = new VideoSuggestionStore(this.db);
    this.videoBriefs = new VideoBriefStore(this.db);
    this.replyDrafts = new ReplyDraftStore(this.db);
  }

  close() { this.db.close(); }

  getRecordingPreference(clientEmail: string): SessionRecordingPreference {
    const email = validateClientEmail(clientEmail);
    const row = this.db.prepare('SELECT enabled, revision, updated_at FROM session_recording_preferences WHERE client_email = ?')
      .get(email) as { enabled: number; revision: number; updated_at: number } | undefined;
    return row ? { enabled: row.enabled === 1, revision: row.revision, updatedAt: row.updated_at }
      : { enabled: false, revision: 0, updatedAt: null };
  }

  /** Emails whose recording preference is On. A missing row means Off, so it is never listed. */
  recordingEnabledEmails(): Set<string> {
    const rows = this.db.prepare('SELECT client_email FROM session_recording_preferences WHERE enabled = 1').all() as { client_email: string }[];
    return new Set(rows.map((row) => row.client_email));
  }

  recordingHistory(clientEmail: string): RecordingChange[] {
    const rows = this.db.prepare(`SELECT enabled, revision, source, updated_at AS updatedAt
      FROM session_recording_history WHERE client_email = ? ORDER BY revision DESC LIMIT 20`)
      .all(validateClientEmail(clientEmail)) as (Omit<RecordingChange, 'enabled'> & { enabled: number })[];
    return rows.map(row => ({ ...row, enabled: row.enabled === 1 }));
  }

  setRecordingPreference(clientEmail: string, enabled: boolean, expectedRevision: number, source: RecordingChange['source'] = 'settings'): SessionRecordingPreference {
    const email = validateClientEmail(clientEmail);
    if (typeof enabled !== 'boolean') throw new SessionValidationError('enabled must be a boolean');
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw new SessionValidationError('expectedRevision must be a nonnegative integer');
    }
    return this.db.transaction(() => {
      const current = this.getRecordingPreference(email);
      if (current.revision !== expectedRevision) throw new SessionConflictError('The recording setting changed. Review it before retrying.');
      const now = Date.now();
      if (current.revision === 0) {
        this.db.prepare('INSERT INTO session_recording_preferences (client_email, enabled, revision, updated_at) VALUES (?, ?, 1, ?)')
          .run(email, enabled ? 1 : 0, now);
      } else {
        this.db.prepare('UPDATE session_recording_preferences SET enabled = ?, revision = ?, updated_at = ? WHERE client_email = ? AND revision = ?')
          .run(enabled ? 1 : 0, current.revision + 1, now, email, current.revision);
      }
      this.db.prepare('INSERT INTO session_recording_history (client_email, revision, enabled, source, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(email, current.revision + 1, enabled ? 1 : 0, source, now);
      return { enabled, revision: current.revision + 1, updatedAt: now };
    }).immediate();
  }

  assertRecordingEnabled(clientEmail: string, expectedRevision?: number): SessionRecordingPreference {
    const preference = this.getRecordingPreference(clientEmail);
    if (expectedRevision !== undefined && preference.revision !== expectedRevision) {
      throw new SessionConflictError('The recording setting changed. Review it before retrying.');
    }
    if (!preference.enabled) throw new SessionRecordingDisabledError();
    return preference;
  }

  private row(clientEmail: string, id: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE client_email = ? AND id = ?').get(clientEmail, id) as SessionRow | undefined;
  }

  private hydrate(row: SessionRow): SessionReview {
    const draft = validateSessionDraft(JSON.parse(row.content_json));
    const assets = this.db.prepare('SELECT kind FROM session_assets WHERE client_email = ? AND session_id = ?').all(row.client_email, row.id) as Array<{ kind: string }>;
    return {
      id: row.id, clientEmail: row.client_email, revision: row.revision, ...draft,
      audio: { session: assets.some(({ kind }) => kind === 'session'), dictation: assets.some(({ kind }) => kind === 'dictation') },
      approvals: { recap: row.recap_approval, transcript: row.transcript_approval },
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  list(clientEmail: string): SessionReview[] {
    const email = validateClientEmail(clientEmail);
    const rows = this.db.prepare('SELECT * FROM sessions WHERE client_email = ? ORDER BY date(json_extract(content_json, \'$.date\')) DESC, updated_at DESC').all(email) as SessionRow[];
    return rows.map((row) => this.hydrate(row));
  }

  // Only matching IDs leave the private store. Avoid sending transcripts for the whole client history.
  searchHistory(clientEmail: string, query: string) {
    const rows = this.db.prepare(`
      SELECT id FROM sessions WHERE client_email = ? AND (
        instr(lower(json_extract(content_json, '$.title')), lower(?)) > 0 OR
        EXISTS (SELECT 1 FROM json_each(content_json, '$.segments') AS segment
          WHERE instr(lower(json_extract(segment.value, '$.text')), lower(?)) > 0)
      )
    `).all(validateClientEmail(clientEmail), query, query) as { id: string }[];
    return rows.map(row => row.id);
  }

  /**
   * `activeSessionIds` are sessions a recording job or upload may still write to
   * (see SessionProcessingStore.activeSessionIds); they are not deletable.
   */
  listSummaries(clientEmail: string, activeSessionIds: ReadonlySet<string> = new Set()): SessionSummary[] {
    const email = validateClientEmail(clientEmail);
    const rows = this.db.prepare(`
      SELECT id, client_email, revision,
        json_extract(content_json, '$.date') AS date,
        json_extract(content_json, '$.title') AS title,
        json_extract(content_json, '$.dictation.status') AS dictation_status,
        recap_approval, transcript_approval, updated_at,
        (SELECT p.state FROM session_publication_attempts p WHERE p.session_id = sessions.id AND p.client_email = sessions.client_email
          AND (p.revision = sessions.revision OR p.state IN ('publishing','unknown'))
          ORDER BY p.revision DESC LIMIT 1) AS publication_state,
        EXISTS(SELECT 1 FROM session_assets a WHERE a.session_id = sessions.id AND a.client_email = sessions.client_email AND a.kind = 'session') AS has_session_audio,
        EXISTS(SELECT 1 FROM session_assets a WHERE a.session_id = sessions.id AND a.client_email = sessions.client_email AND a.kind = 'dictation') AS has_dictation_audio,
        EXISTS(SELECT 1 FROM session_publication_attempts p WHERE p.session_id = sessions.id) AS has_publication_attempt
      FROM sessions WHERE client_email = ?
      ORDER BY date DESC, updated_at DESC
    `).all(email) as Array<{
      id: string; client_email: string; revision: number; date: string; title: string;
      dictation_status: SessionReview['dictation']['status']; recap_approval: number | null;
      transcript_approval: number | null; updated_at: number; has_session_audio: number; has_dictation_audio: number;
      publication_state: SessionPublicationStatus['state'] | null; has_publication_attempt: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      clientEmail: row.client_email,
      date: row.date,
      title: row.title,
      revision: row.revision,
      publicationState: row.publication_state ?? 'unpublished',
      audio: { session: Boolean(row.has_session_audio), dictation: Boolean(row.has_dictation_audio) },
      approvals: { recap: row.recap_approval, transcript: row.transcript_approval },
      updatedAt: row.updated_at,
      dictation: { status: row.dictation_status },
      deletable: !row.has_publication_attempt && !activeSessionIds.has(row.id),
    }));
  }

  hasPublicationAttempt(id: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM session_publication_attempts WHERE session_id = ? LIMIT 1').get(validateSessionId(id)));
  }

  /**
   * Delete an unpublished draft: the session row, and its versions, assets and closeout
   * promises by cascade (promises move to a linked agenda instead, without their evidence).
   * Its audio files are removed after the delete commits. A session with any publication
   * attempt is kept, because reconciliation and restore depend on those rows. Callers must
   * first make sure no recording job or upload can still write to the session.
   */
  deleteDraft(clientEmail: string, id: string, expectedRevision: number): void {
    const email = validateClientEmail(clientEmail);
    const sessionId = validateSessionId(id);
    const revision = validateRevision(expectedRevision);
    const files = this.db.transaction(() => {
      const current = this.row(email, sessionId);
      if (!current) throw new SessionNotFoundError('Session not found');
      if (this.hasPublicationAttempt(sessionId)) throw new SessionConflictError(PUBLISHED_SESSION_DELETE_MESSAGE);
      if (current.revision !== revision) throw new SessionConflictError('Session was changed; reload before deleting');
      const assets = this.db.prepare('SELECT stored_name FROM session_assets WHERE session_id = ?').all(sessionId) as Array<{ stored_name: string }>;
      this.promises.clearDraftEvidence(email, sessionId);
      // Closeout promises move to the linked agenda, so its decisions outlive the draft; with none they go with it.
      this.db.prepare(`UPDATE session_promises SET agenda_id = (SELECT agenda_id FROM session_agendas WHERE linked_session_id = ?), session_id = NULL
        WHERE session_id = ? AND EXISTS (SELECT 1 FROM session_agendas WHERE linked_session_id = ?)`).run(sessionId, sessionId, sessionId);
      this.db.prepare('DELETE FROM sessions WHERE client_email = ? AND id = ? AND revision = ?').run(email, sessionId, revision);
      return assets.map(({ stored_name }) => join(this.assetDir, basename(stored_name)));
    }).immediate();
    for (const file of files) rmSync(file, { force: true });
  }

  /**
   * Sessions whose recap was first published at or before `cutoff` (epoch ms) and that still
   * hold raw audio. The daily retention sweep (sessionRetention.ts) removes that audio.
   */
  sessionsWithAudioPublishedBefore(cutoff: number): Array<{ clientEmail: string; id: string }> {
    const rows = this.db.prepare(`
      SELECT p.client_email, p.session_id FROM session_publication_attempts p
      WHERE p.state = 'published' AND EXISTS (SELECT 1 FROM session_assets a WHERE a.session_id = p.session_id)
      GROUP BY p.client_email, p.session_id
      HAVING MIN(json_extract(p.receipt_json, '$.publishedAt')) <= ?
    `).all(cutoff) as Array<{ client_email: string; session_id: string }>;
    return rows.map((row) => ({ clientEmail: row.client_email, id: row.session_id }));
  }

  /**
   * Remove a session's raw audio (session recording and private dictation), keeping the
   * transcript, notes, recap and publication rows. Files are removed after the rows commit.
   * Returns the number of audio files removed. Used by the retention sweep.
   */
  deleteAudio(clientEmail: string, id: string): number {
    const email = validateClientEmail(clientEmail);
    const sessionId = validateSessionId(id);
    const files = this.db.transaction(() => this.removeAssetRows(email, sessionId)).immediate();
    for (const file of files) rmSync(file, { force: true });
    return files.length;
  }

  /**
   * The "Delete recording and transcript" action, allowed before or after publication: removes
   * the raw audio and the transcript from the session and from every saved version, and clears
   * the transcript approval, and clears closeout promise evidence that may quote the transcript.
   * Notes, the recap, its approval, the promises' decisions and the publication rows stay.
   * The revision moves on so an open tab cannot save the transcript back. Callers must first
   * make sure no recording job or upload can still write to the session.
   */
  deleteRecording(clientEmail: string, id: string, expectedRevision: number): SessionReview {
    const email = validateClientEmail(clientEmail);
    const sessionId = validateSessionId(id);
    const revision = validateRevision(expectedRevision);
    const files = this.db.transaction(() => {
      const current = this.row(email, sessionId);
      if (!current) throw new SessionNotFoundError('Session not found');
      if (current.revision !== revision) throw new SessionConflictError('Session was changed; reload before deleting the recording');
      const files = this.removeAssetRows(email, sessionId);
      this.promises.clearRecordingEvidence(email, sessionId);
      this.db.prepare("UPDATE session_versions SET content_json = json_set(content_json, '$.segments', json('[]')) WHERE session_id = ?").run(sessionId);
      const content = JSON.stringify({ ...JSON.parse(current.content_json), segments: [] });
      const now = Date.now();
      this.db.prepare('UPDATE sessions SET revision = ?, content_json = ?, transcript_approval = NULL, updated_at = ? WHERE client_email = ? AND id = ? AND revision = ?')
        .run(revision + 1, content, now, email, sessionId, revision);
      this.db.prepare('INSERT INTO session_versions (session_id, revision, content_json, created_at) VALUES (?, ?, ?, ?)').run(sessionId, revision + 1, content, now);
      return files;
    }).immediate();
    for (const file of files) rmSync(file, { force: true });
    return this.hydrate(this.row(email, sessionId)!);
  }

  private removeAssetRows(email: string, sessionId: string): string[] {
    const assets = this.db.prepare('SELECT stored_name FROM session_assets WHERE client_email = ? AND session_id = ?').all(email, sessionId) as Array<{ stored_name: string }>;
    this.db.prepare('DELETE FROM session_assets WHERE client_email = ? AND session_id = ?').run(email, sessionId);
    return assets.map(({ stored_name }) => join(this.assetDir, basename(stored_name)));
  }

  get(clientEmail: string, id: string): SessionReview | null {
    const row = this.row(validateClientEmail(clientEmail), validateSessionId(id));
    return row ? this.hydrate(row) : null;
  }

  create(clientEmail: string, input: { date: string; title: string; draft?: SessionDraft } | SessionDraft, reservedId?: string): SessionReview {
    const email = validateClientEmail(clientEmail);
    const candidate = 'draft' in input && input.draft ? input.draft : input;
    const draft = 'notes' in candidate
      ? validateSessionDraft(candidate)
      : emptySessionDraft(validateDate(candidate.date), typeof candidate.title === 'string' ? candidate.title : '');
    const validated = validateSessionDraft(draft);
    const id = reservedId ? validateSessionId(reservedId) : randomUUID();
    const now = Date.now();
    this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO sessions (id, client_email, revision, content_json, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)')
        .run(id, email, JSON.stringify(validated), now, now);
      this.db.prepare('INSERT OR IGNORE INTO session_versions (session_id, revision, content_json, created_at) VALUES (?, 1, ?, ?)')
        .run(id, JSON.stringify(validated), now);
    })();
    const created = this.row(email, id);
    if (!created) throw new SessionConflictError('Reserved session id belongs to another client');
    const hydrated = this.hydrate(created);
    if (reservedId && (hydrated.date !== validated.date || hydrated.title !== validated.title)) throw new SessionConflictError('Reserved session metadata does not match the existing session');
    return hydrated;
  }

  save(clientEmail: string, id: string, expectedRevision: number, draft: SessionDraft, expectedRecordingRevision?: number): SessionReview {
    const email = validateClientEmail(clientEmail);
    const sessionId = validateSessionId(id);
    const revision = validateRevision(expectedRevision);
    const validated = validateSessionDraft(draft);
    const now = Date.now();
    this.db.transaction(() => {
      if (expectedRecordingRevision !== undefined) this.assertRecordingEnabled(email, expectedRecordingRevision);
      const result = this.db.prepare(`UPDATE sessions SET revision = revision + 1, content_json = ?, recap_approval = NULL,
        transcript_approval = NULL, updated_at = ? WHERE client_email = ? AND id = ? AND revision = ?`)
        .run(JSON.stringify(validated), now, email, sessionId, revision);
      if (!result.changes) this.throwMissingOrConflict(email, sessionId);
      this.db.prepare('INSERT INTO session_versions (session_id, revision, content_json, created_at) VALUES (?, ?, ?, ?)')
        .run(sessionId, revision + 1, JSON.stringify(validated), now);
    }).immediate();
    return this.hydrate(this.row(email, sessionId)!);
  }

  approve(clientEmail: string, id: string, expectedRevision: number, kind: 'recap' | 'transcript'): SessionReview {
    const email = validateClientEmail(clientEmail);
    const sessionId = validateSessionId(id);
    const revision = validateRevision(expectedRevision);
    const current = this.row(email, sessionId);
    if (!current) throw new SessionNotFoundError('Session not found');
    if (current.revision !== revision) throw new SessionConflictError('Session was changed; reload before approving');
    const session = this.hydrate(current);
    // The private coach note is optional. Only a "reviewed" claim without any note is rejected.
    if (session.dictation.status === 'reviewed' && !session.audio.dictation && !session.dictation.note.trim()) {
      throw new SessionValidationError('Reviewed private dictation requires attached audio or a private typed note');
    }
    if (kind === 'recap' && !session.recap.takeaways.trim()) throw new SessionValidationError('Recap takeaways are required before approval');
    if (kind === 'transcript' && session.segments.some((segment) => segment.text.trim() && !segment.reviewed)) {
      throw new SessionValidationError('Every nonempty transcript segment must be reviewed before approval');
    }
    if (kind === 'transcript' && !session.segments.some((segment) => segment.text.trim())) {
      throw new SessionValidationError('Transcript must contain at least one nonempty segment before approval');
    }
    const column = kind === 'recap' ? 'recap_approval' : 'transcript_approval';
    const nextRevision = revision + 1;
    const now = Date.now();
    this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE sessions SET revision = ?, ${column} = ?, updated_at = ? WHERE client_email = ? AND id = ? AND revision = ?`)
        .run(nextRevision, nextRevision, now, email, sessionId, revision);
      if (!result.changes) throw new SessionConflictError('Session was changed; reload before approving');
      this.db.prepare('INSERT INTO session_versions (session_id, revision, content_json, created_at) VALUES (?, ?, ?, ?)')
        .run(sessionId, nextRevision, current.content_json, now);
    })();
    return this.hydrate(this.row(email, sessionId)!);
  }

  hasAsset(assetId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM session_assets WHERE asset_id = ?').get(validateSessionId(assetId)));
  }

  attachAudio(clientEmail: string, id: string, kind: 'session' | 'dictation', filename: string, bytes: Buffer, expectedRevision: number, reservedAssetId?: string, expectedRecordingRevision?: number, liveOffsetMs?: number): SessionReview {
    const email = validateClientEmail(clientEmail);
    const sessionId = validateSessionId(id);
    const revision = validateRevision(expectedRevision);
    if (kind !== 'session' && kind !== 'dictation') throw new SessionValidationError('Audio kind is invalid');
    if (!bytes.length) throw new SessionValidationError('Audio file is empty');
    const assetId = reservedAssetId ? validateSessionId(reservedAssetId) : randomUUID();
    const storedName = `${assetId}${safeExtension(filename)}`;
    const tempName = `${storedName}.tmp`;
    let wroteAsset = false;
    try {
      this.db.transaction(() => {
        if (expectedRecordingRevision !== undefined) this.assertRecordingEnabled(email, expectedRecordingRevision);
        const current = this.row(email, sessionId);
        if (!current) throw new SessionNotFoundError('Session not found');
        if (reservedAssetId) {
          const existing = this.db.prepare('SELECT session_id, client_email, kind FROM session_assets WHERE asset_id = ?').get(assetId) as { session_id: string; client_email: string; kind: string } | undefined;
          if (existing) {
            if (existing.session_id !== sessionId || existing.client_email !== email || existing.kind !== kind) throw new SessionConflictError('Reserved audio asset does not match this intake');
            return;
          }
        }
        if (current.revision !== revision) throw new SessionConflictError('Session was changed; reload before uploading');
        writeFileSync(join(this.assetDir, tempName), bytes, { mode: 0o600 });
        renameSync(join(this.assetDir, tempName), join(this.assetDir, storedName));
        wroteAsset = true;
        this.db.prepare('INSERT INTO session_assets (asset_id, session_id, client_email, kind, stored_name, original_name, byte_length, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(assetId, sessionId, email, kind, storedName, filename.slice(0, 255), bytes.length, Date.now());
        const session = this.hydrate(current!);
        if (kind === 'dictation') session.dictation.status = 'attached';
        if (kind === 'session' && liveOffsetMs) {
          const shift = (seconds: number) => Math.max(0, Math.round(seconds * 1000) + liveOffsetMs) / 1000;
          session.segments = session.segments.map(s => ({ ...s, start: shift(s.start), end: shift(s.end) }));
        }
        const update = this.db.prepare('UPDATE sessions SET revision = revision + 1, content_json = ?, recap_approval = NULL, transcript_approval = NULL, updated_at = ? WHERE client_email = ? AND id = ? AND revision = ?')
          .run(JSON.stringify({ date: session.date, title: session.title, notes: session.notes, recap: session.recap, segments: session.segments, checklist: session.checklist, dictation: session.dictation }), Date.now(), email, sessionId, revision);
        if (!update.changes) throw new SessionConflictError('Session was changed; reload before uploading');
        this.db.prepare('INSERT INTO session_versions (session_id, revision, content_json, created_at) VALUES (?, ?, ?, ?)')
          .run(sessionId, revision + 1, JSON.stringify({ date: session.date, title: session.title, notes: session.notes, recap: session.recap, segments: session.segments, checklist: session.checklist, dictation: session.dictation }), Date.now());
      }).immediate();
    } catch (error) {
      if (wroteAsset) try { unlinkSync(join(this.assetDir, storedName)); } catch {}
      try { unlinkSync(join(this.assetDir, tempName)); } catch {}
      throw error;
    }
    return this.hydrate(this.row(email, sessionId)!);
  }

  /** The newest stored audio file of `kind` for a session, located but not read, so callers can stream ranges of it. */
  audio(clientEmail: string, id: string, kind: 'session' | 'dictation'): { path: string; size: number; filename: string } | null {
    const email = validateClientEmail(clientEmail);
    const sessionId = validateSessionId(id);
    if (kind !== 'session' && kind !== 'dictation') throw new SessionValidationError('Audio kind is invalid');
    const asset = this.db.prepare('SELECT asset_id, stored_name, original_name FROM session_assets WHERE client_email = ? AND session_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(email, sessionId, kind) as AssetRow | undefined;
    if (!asset) return null;
    const path = join(this.assetDir, asset.stored_name);
    return { path, size: statSync(path).size, filename: asset.original_name };
  }

  clientPreview(clientEmail: string, id: string): ClientSessionPreview | null {
    const session = this.get(clientEmail, id);
    if (!session) return null;
    const version = (revision: number | null): SessionDraft | null => {
      if (revision == null) return null;
      const row = this.db.prepare('SELECT content_json FROM session_versions WHERE session_id = ? AND revision = ?').get(session.id, revision) as { content_json: string } | undefined;
      return row ? validateSessionDraft(JSON.parse(row.content_json)) : null;
    };
    const recapVersion = version(session.approvals.recap);
    const transcriptVersion = version(session.approvals.transcript);
    return {
      id: session.id, clientEmail: session.clientEmail, date: session.date, title: session.title, updatedAt: session.updatedAt,
      recap: recapVersion ? { ...recapVersion.recap } : null,
      transcript: transcriptVersion ? transcriptVersion.segments.map(({ id, start, end, speaker, text }) => ({ id, start, end, speaker, text })) : null,
      approvals: { ...session.approvals },
    };
  }

  publicationStatus(clientEmail: string, id: string): SessionPublicationStatus {
    const session = this.get(clientEmail, id);
    if (!session) throw new SessionNotFoundError('Session not found');
    const rows = this.publicationRows(session.clientEmail, session.id);
    const pending = rows.find((row) => row.state === 'publishing' || row.state === 'unknown');
    const current = rows.find((row) => row.revision === session.revision);
    const published = rows.find((row) => row.state === 'published');
    const active = pending || current;
    // A process can die after reserving or sending. Never infer remote failure.
    const state = active?.state === 'publishing' && Date.now() - active.updated_at > 45_000 ? 'unknown' : active?.state || 'unpublished';
    const receipt = published?.receipt_json ? JSON.parse(published.receipt_json) as SessionPublicationReceipt : null;
    return { state, revision: session.revision, publicationId: active?.publication_id || null,
      lastPublishedRevision: published?.revision ?? null, publishedAt: receipt?.publishedAt ?? null,
      error: active?.error ?? null, pendingRevision: pending?.revision ?? null };
  }

  private publicationRows(email: string, id: string): PublicationAttempt[] {
    return this.db.prepare('SELECT * FROM session_publication_attempts WHERE client_email = ? AND session_id = ? ORDER BY revision DESC').all(email, id) as PublicationAttempt[];
  }

  preparePublication(clientEmail: string, id: string, expectedRevision: number): SessionPublicationPayload {
    const email = validateClientEmail(clientEmail);
    const sessionId = validateSessionId(id);
    const revision = validateRevision(expectedRevision);
    return this.db.transaction(() => {
      const session = this.get(email, sessionId);
      if (!session) throw new SessionNotFoundError('Session not found');
      if (session.revision !== revision) throw new SessionConflictError('Session changed; reload and approve the saved version before publishing');
      if (session.approvals.recap !== revision) throw new SessionConflictError('Approve the current saved recap before publishing');
      if (!session.recap.overview.trim()) throw new SessionValidationError('Write and save a session overview, then approve it before publishing');
      const rows = this.publicationRows(email, sessionId);
      if (rows.some((row) => row.state === 'publishing' || row.state === 'unknown')) {
        throw new SessionConflictError('Reconcile the pending publication before publishing again');
      }
      const existing = rows.find((row) => row.revision === revision);
      if (existing) {
        if (existing.state !== 'published') this.markPublication(existing.publication_id, 'publishing');
        return JSON.parse(existing.payload_json) as SessionPublicationPayload;
      }
      // Deliberate field projection: never serialize a private SessionReview.
      const payload: SessionPublicationPayload = {
        publicationId: randomUUID(), sessionId, clientEmail: email, revision,
        date: session.date, overview: session.recap.overview, topics: [...session.recap.topics],
        recap: { takeaways: session.recap.takeaways, feedback: session.recap.feedback, nextSteps: session.recap.nextSteps },
      };
      this.db.prepare(`INSERT INTO session_publication_attempts
        (publication_id, session_id, client_email, revision, payload_json, state, updated_at)
        VALUES (?, ?, ?, ?, ?, 'publishing', ?)`)
        .run(payload.publicationId, sessionId, email, revision, JSON.stringify(payload), Date.now());
      return payload;
    })();
  }

  reconciliationPayload(clientEmail: string, id: string): SessionPublicationPayload {
    const session = this.get(clientEmail, id);
    if (!session) throw new SessionNotFoundError('Session not found');
    const rows = this.publicationRows(session.clientEmail, session.id);
    const attempt = rows.find((row) => row.state === 'publishing' || row.state === 'unknown')
      || rows.find((row) => row.revision === session.revision);
    if (!attempt) throw new SessionConflictError('There is no publication to reconcile');
    return JSON.parse(attempt.payload_json) as SessionPublicationPayload;
  }

  markPublication(publicationId: string, state: 'publishing' | 'unknown' | 'failed', error: string | null = null) {
    // A late timeout or rejection must never erase an already confirmed receipt.
    this.db.prepare("UPDATE session_publication_attempts SET state = ?, error = ?, updated_at = ? WHERE publication_id = ? AND state != 'published'")
      .run(state, error, Date.now(), publicationId);
  }

  confirmPublication(payload: SessionPublicationPayload, receipt: SessionPublicationReceipt) {
    if (receipt.publicationId !== payload.publicationId || receipt.sessionId !== payload.sessionId
      || receipt.clientEmail !== payload.clientEmail || receipt.revision !== payload.revision
      || !Number.isSafeInteger(receipt.publishedAt) || receipt.publishedAt <= 0) {
      throw new SessionValidationError('Publication receipt does not match the approved snapshot');
    }
    this.db.prepare("UPDATE session_publication_attempts SET state = 'published', receipt_json = ?, error = NULL, updated_at = ? WHERE publication_id = ? AND client_email = ? AND session_id = ? AND revision = ?")
      .run(JSON.stringify(receipt), Date.now(), payload.publicationId, payload.clientEmail, payload.sessionId, payload.revision);
  }

  /**
   * Rebuild a session from a recap that production D1 already holds, after the private
   * database was lost. The session keeps its published identity and revision so later
   * edits continue the same revision chain, and its approval and receipt reflect the
   * delivered state. Private notes, dictation, transcript, and audio are not recoverable
   * from a publication. An existing session is never overwritten.
   */
  restorePublication(payload: SessionPublicationPayload, publishedAt: number, title = 'Restored from published recap'): { restored: boolean; session: SessionReview } {
    const email = validateClientEmail(payload.clientEmail);
    const sessionId = validateSessionId(payload.sessionId);
    const revision = validateRevision(payload.revision);
    if (typeof payload.publicationId !== 'string' || !payload.publicationId.trim()) throw new SessionValidationError('publicationId is required');
    if (!Number.isSafeInteger(publishedAt) || publishedAt <= 0) throw new SessionValidationError('publishedAt must be a positive integer');
    const draft = validateSessionDraft({
      ...emptySessionDraft(validateDate(payload.date), title),
      recap: {
        overview: payload.overview, topics: Array.isArray(payload.topics) ? [...payload.topics] : [],
        takeaways: payload.recap?.takeaways, feedback: payload.recap?.feedback, nextSteps: payload.recap?.nextSteps,
      },
    });
    const receipt: SessionPublicationReceipt = { publicationId: payload.publicationId, sessionId, clientEmail: email, revision, publishedAt };
    const now = Date.now();
    return this.db.transaction(() => {
      const existing = this.db.prepare('SELECT client_email FROM sessions WHERE id = ?').get(sessionId) as { client_email: string } | undefined;
      if (existing) {
        if (existing.client_email !== email) throw new SessionConflictError('Session id belongs to another client');
        return { restored: false, session: this.hydrate(this.row(email, sessionId)!) };
      }
      const content = JSON.stringify(draft);
      this.db.prepare('INSERT INTO sessions (id, client_email, revision, content_json, recap_approval, transcript_approval, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)')
        .run(sessionId, email, revision, content, revision, now, now);
      this.db.prepare('INSERT INTO session_versions (session_id, revision, content_json, created_at) VALUES (?, ?, ?, ?)')
        .run(sessionId, revision, content, now);
      this.db.prepare(`INSERT INTO session_publication_attempts
        (publication_id, session_id, client_email, revision, payload_json, state, receipt_json, updated_at)
        VALUES (?, ?, ?, ?, ?, 'published', ?, ?)`)
        .run(payload.publicationId, sessionId, email, revision, JSON.stringify(payload), JSON.stringify(receipt), now);
      return { restored: true, session: this.hydrate(this.row(email, sessionId)!) };
    }).immediate();
  }

  private throwMissingOrConflict(email: string, id: string): never {
    if (!this.row(email, id)) throw new SessionNotFoundError('Session not found');
    throw new SessionConflictError('Session was changed; reload and try again');
  }
}

type PublicationAttempt = {
  publication_id: string; session_id: string; client_email: string; revision: number;
  payload_json: string; state: 'publishing' | 'published' | 'failed' | 'unknown';
  receipt_json: string | null; error: string | null; updated_at: number;
};
