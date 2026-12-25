import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { SessionValidationError, validateClientEmail, validateSessionId, type SessionSegment } from './sessionReview';
import { SessionConflictError } from './sessionStore';

export type SessionJobState = 'queued' | 'preparing' | 'transcribing' | 'drafting' | 'completed' | 'failed' | 'conflict';
export type SessionJobKind = 'session' | 'dictation';
export type SessionAudioLayout = 'mono' | 'stereo-coach-client' | 'transcript-only';
export type SessionTranscriptSource = 'openai' | 'workers-ai';
export type SessionJob = {
  id: string; sessionId: string; kind: SessionJobKind; state: SessionJobState; error?: string;
  createdAt: number; updatedAt: number;
  queuedAt: number; startedAt: number | null; finishedAt: number | null;
  processingMs: number; attempts: number;
  progress: { completedChunks: number; totalChunks: number | null };
};

export type SessionJobRecord = SessionJob & {
  clientEmail: string; sourcePath: string; originalName: string;
  mimeType: string; contentHash: string; expectedRevision: number; recordingRevision: number | null; attempts: number;
  /** Redraft notes and recap from the transcript on hand instead of preparing and transcribing audio. */
  regenerate: boolean;
  /** Channel layout of the recorded audio (`mono`, dual-channel live `stereo-coach-client`, or `transcript-only`). */
  audioLayout: SessionAudioLayout;
  /** Associated Cloudflare RealtimeKit `live_sessions.id`, if created from a live video session (#581). */
  liveSessionId: string | null;
  recordingStartedAtMs: number | null;
  /** Preferred transcription engine (`openai` or Cloudflare `workers-ai`). */
  transcriptSource: SessionTranscriptSource;
  /** Optional epoch ms delay before claiming (lets Workers AI transcript arrive before stereo FFmpeg fallback). */
  readyAfter: number | null;
};

type JobRow = {
  id: string; session_id: string; client_email: string; kind: SessionJobKind; state: SessionJobState;
  source_path: string; original_name: string; mime_type: string; content_hash: string;
  queued_at: number | null; started_at: number | null; finished_at: number | null;
  processing_ms: number; processing_updated_at: number | null; completed_chunks: number; total_chunks: number | null;
  expected_revision: number; error: string | null; attempts: number; created_at: number; updated_at: number;
  recording_revision: number | null;
  regenerate: number;
  audio_layout: SessionAudioLayout;
  live_session_id: string | null;
  recording_started_at_ms: number | null;
  transcript_source: SessionTranscriptSource;
  ready_after: number | null;
};

export type LiveSessionConsentRecord = {
  liveSessionId: string;
  clientEmail: string;
  recordingRevision: number;
  revokedAt: number | null;
  firstReadyAt: number | null;
  audioPurgedAt: number | null;
  createdAt: number;
};

export type LateLiveAudioOutcome =
  | { outcome: 'no_existing_job' }
  | { outcome: 'revoked' }
  | { outcome: 'already_archived'; job: SessionJobRecord }
  | { outcome: 'busy'; job: SessionJobRecord }
  | { outcome: 'purged'; job: SessionJobRecord | null }
  | { outcome: 'attached'; job: SessionJobRecord }
  | { outcome: 'skipped_resolved'; job: SessionJobRecord };

type TranscriptTiming = { absoluteStartMs: number; callStartMs: number; callEndMs: number };

export type IngestLiveTranscriptOutcome =
  | { outcome: 'attached'; job: SessionJobRecord }
  | { outcome: 'created'; job: SessionJobRecord }
  | { outcome: 'deferred_upload_in_flight' }
  | { outcome: 'purged' };

export type IntakeReservation = { sessionId: string; assetId: string; fingerprint: string; attachedRevision: number | null };

function safeExtension(filename: string): string {
  const extension = extname(filename).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.bin';
}

/**
 * The transcript a regenerated draft is written from: the coach's reviewed segments
 * when the review holds any, otherwise the transcript the job itself generated
 * (a conflicted job may never have reached the review).
 */
export function regenerationTranscript(session: { segments: SessionSegment[] }, retained: unknown): SessionSegment[] {
  if (session.segments.some((segment) => segment.text.trim())) return session.segments;
  const segments = (retained as { segments?: unknown } | null)?.segments;
  return Array.isArray(segments) ? segments as SessionSegment[] : [];
}

/** Job states the worker may still act on. A finished job is completed, failed, or conflict. */
const ACTIVE_JOB_STATES = "'queued','preparing','transcribing','drafting'";
/**
 * An intake reserves a session id, attaches the audio, then enqueues its job within one
 * upload request. A reservation with no job after this long belongs to a failed upload.
 */
export const LIVE_INTAKE_MS = 15 * 60_000;
export const ACTIVE_JOB_DELETE_MESSAGE = 'A recording for this session is still processing. Delete the draft after it finishes.';
export const LIVE_INTAKE_DELETE_MESSAGE = 'A recording upload for this session is still in progress. Delete the draft after it finishes.';

export class SessionProcessingStore {
  private db: Database.Database;
  readonly dataDir: string;
  readonly sourceDir: string;
  readonly workDir: string;
  readonly checkpointDir: string;

  constructor(dataDir: string) {
    if (!dataDir) throw new SessionValidationError('Session data directory is required');
    this.dataDir = dataDir;
    this.sourceDir = join(dataDir, 'job-sources');
    this.workDir = join(dataDir, 'job-work');
    this.checkpointDir = join(dataDir, 'job-checkpoints');
    for (const directory of [dataDir, this.sourceDir, this.workDir, this.checkpointDir]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new Database(join(dataDir, 'session-jobs.sqlite'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_jobs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        client_email TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('session', 'dictation')),
        state TEXT NOT NULL CHECK(state IN ('queued','preparing','transcribing','drafting','completed','failed','conflict')),
        source_path TEXT NOT NULL,
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        expected_revision INTEGER NOT NULL,
        recording_revision INTEGER CHECK(recording_revision > 0),
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_until INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(client_email, idempotency_key),
        UNIQUE(client_email, session_id, kind, content_hash)
      );
      CREATE INDEX IF NOT EXISTS session_jobs_client ON session_jobs(client_email, created_at DESC);
      CREATE INDEX IF NOT EXISTS session_jobs_claim ON session_jobs(state, lease_until, created_at);
      CREATE TABLE IF NOT EXISTS session_intake_reservations (
        client_email TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        session_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        attached_revision INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(client_email, idempotency_key)
      );
      CREATE TABLE IF NOT EXISTS live_session_consents (
        live_session_id TEXT PRIMARY KEY,
        client_email TEXT NOT NULL,
        recording_revision INTEGER NOT NULL CHECK(recording_revision > 0),
        revoked_at INTEGER,
        first_ready_at INTEGER,
        audio_purged_at INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
    // Additive migration: old checkpoints and queued jobs remain usable. Serialize
    // schema inspection with ALTERs when web and worker start simultaneously.
    this.db.transaction(() => {
      const columns = new Set((this.db.prepare("PRAGMA table_info('session_jobs')").all() as Array<{ name: string }>).map(row => row.name));
      for (const [name, definition] of Object.entries({
        queued_at: 'INTEGER', started_at: 'INTEGER', finished_at: 'INTEGER',
        processing_ms: 'INTEGER NOT NULL DEFAULT 0', processing_updated_at: 'INTEGER',
        completed_chunks: 'INTEGER NOT NULL DEFAULT 0', total_chunks: 'INTEGER',
        recording_revision: 'INTEGER CHECK(recording_revision > 0)',
        regenerate: 'INTEGER NOT NULL DEFAULT 0 CHECK(regenerate IN (0, 1))',
        audio_layout: "TEXT NOT NULL DEFAULT 'mono' CHECK(audio_layout IN ('mono', 'stereo-coach-client', 'transcript-only'))",
        live_session_id: 'TEXT',
        recording_started_at_ms: 'INTEGER',
        transcript_source: "TEXT NOT NULL DEFAULT 'openai' CHECK(transcript_source IN ('openai', 'workers-ai'))",
        ready_after: 'INTEGER',
      })) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE session_jobs ADD COLUMN ${name} ${definition}`);
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS session_jobs_live_session ON session_jobs(client_email, live_session_id)');
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS session_jobs_unique_live ON session_jobs(client_email, live_session_id) WHERE live_session_id IS NOT NULL');
    }).immediate();
    this.db.transaction(() => {
      const reservationColumns = new Set((this.db.prepare("PRAGMA table_info('session_intake_reservations')").all() as Array<{ name: string }>).map(row => row.name));
      if (!reservationColumns.has('attached_revision')) this.db.exec('ALTER TABLE session_intake_reservations ADD COLUMN attached_revision INTEGER');
      if (!reservationColumns.has('live_session_id')) this.db.exec('ALTER TABLE session_intake_reservations ADD COLUMN live_session_id TEXT');
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS session_intake_unique_live ON session_intake_reservations(client_email, live_session_id) WHERE live_session_id IS NOT NULL');
    }).immediate();
  }

  close() { this.db.close(); }

  private hydrate(row: JobRow): SessionJobRecord {
    return {
      id: row.id, sessionId: row.session_id, clientEmail: row.client_email, kind: row.kind,
      state: row.state, sourcePath: row.source_path, originalName: row.original_name,
      mimeType: row.mime_type, contentHash: row.content_hash, expectedRevision: row.expected_revision,
      recordingRevision: row.recording_revision, regenerate: row.regenerate === 1,
      audioLayout: row.audio_layout ?? 'mono',
      liveSessionId: row.live_session_id ?? null,
      recordingStartedAtMs: row.recording_started_at_ms ?? null,
      transcriptSource: row.transcript_source ?? 'openai',
      readyAfter: row.ready_after ?? null,
      attempts: row.attempts, ...(row.error ? { error: row.error } : {}),
      createdAt: row.created_at, updatedAt: row.updated_at,
      queuedAt: row.queued_at ?? row.created_at, startedAt: row.started_at, finishedAt: row.finished_at,
      processingMs: row.processing_ms,
      progress: { completedChunks: row.completed_chunks, totalChunks: row.total_chunks },
    };
  }

  enqueue(input: {
    clientEmail: string;
    sessionId: string;
    kind: SessionJobKind;
    filename: string;
    mimeType: string;
    bytes: Buffer;
    idempotencyKey: string;
    expectedRevision: number;
    recordingRevision?: number;
    audioLayout?: Exclude<SessionAudioLayout, 'transcript-only'>;
    liveSessionId?: string;
    recordingStartedAtMs?: number;
    transcriptSource?: SessionTranscriptSource;
    readyAfter?: number | null;
  }): SessionJobRecord {
    const email = validateClientEmail(input.clientEmail);
    const sessionId = validateSessionId(input.sessionId);
    if (input.kind !== 'session' && input.kind !== 'dictation') throw new SessionValidationError('kind is invalid');
    if (!input.bytes.length) throw new SessionValidationError('file is empty');
    if (input.recordingRevision !== undefined && (!Number.isSafeInteger(input.recordingRevision) || input.recordingRevision < 1)) {
      throw new SessionValidationError('recordingRevision must be a positive integer');
    }
    const audioLayout: SessionAudioLayout = input.audioLayout ?? 'mono';
    if (audioLayout !== 'mono' && audioLayout !== 'stereo-coach-client') throw new SessionValidationError('audioLayout is invalid');
    const transcriptSource: SessionTranscriptSource = input.transcriptSource ?? 'openai';
    if (transcriptSource !== 'openai' && transcriptSource !== 'workers-ai') throw new SessionValidationError('transcriptSource is invalid');
    const liveSessionId = input.liveSessionId ? validateSessionId(input.liveSessionId) : null;
    const readyAfter = input.readyAfter ?? null;
    const key = input.idempotencyKey.trim();
    if (!key || key.length > 200) throw new SessionValidationError('idempotencyKey is required and must be at most 200 characters');
    const hash = createHash('sha256').update(input.bytes).digest('hex');
    const existing = this.db.prepare(`SELECT * FROM session_jobs WHERE client_email = ? AND (idempotency_key = ? OR (session_id = ? AND kind = ? AND content_hash = ?)) ORDER BY created_at LIMIT 1`)
      .get(email, key, sessionId, input.kind, hash) as JobRow | undefined;
    if (existing) {
      if (existing.session_id !== sessionId || existing.kind !== input.kind || existing.content_hash !== hash) {
        throw new SessionValidationError('idempotencyKey was already used for different content');
      }
      return this.hydrate(existing);
    }
    const id = randomUUID();
    const stored = `${id}${safeExtension(input.filename)}`;
    const finalPath = join(this.sourceDir, stored);
    const tempPath = `${finalPath}.tmp`;
    writeFileSync(tempPath, input.bytes, { mode: 0o600 });
    renameSync(tempPath, finalPath);
    const now = Date.now();
    try {
      this.db.prepare(`INSERT INTO session_jobs
        (id, session_id, client_email, kind, state, source_path, original_name, mime_type, content_hash, idempotency_key, expected_revision, recording_revision, audio_layout, live_session_id, recording_started_at_ms, transcript_source, ready_after, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, sessionId, email, input.kind, finalPath, basename(input.filename).slice(0, 255), input.mimeType.slice(0, 100), hash, key, input.expectedRevision, input.recordingRevision ?? null, audioLayout, liveSessionId, input.recordingStartedAtMs ?? null, transcriptSource, readyAfter, now, now);
    } catch (error) {
      try { unlinkSync(finalPath); } catch {}
      throw error;
    }
    return this.getById(email, id)!;
  }

  /** Records the starting recording preference revision for an opted-in live session (#581). */
  recordLiveSessionConsent(liveSessionId: string, clientEmail: string, recordingRevision: number): void {
    const id = validateSessionId(liveSessionId);
    const email = validateClientEmail(clientEmail);
    if (!Number.isSafeInteger(recordingRevision) || recordingRevision < 1) {
      throw new SessionValidationError('recordingRevision must be a positive integer');
    }
    this.db.prepare(`
      INSERT INTO live_session_consents (live_session_id, client_email, recording_revision, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(live_session_id) DO NOTHING
    `).run(id, email, recordingRevision, Date.now());
  }

  getLiveSessionConsent(liveSessionId: string): LiveSessionConsentRecord | null {
    const row = this.db.prepare('SELECT * FROM live_session_consents WHERE live_session_id = ?')
      .get(validateSessionId(liveSessionId)) as {
        live_session_id: string; client_email: string; recording_revision: number;
        revoked_at: number | null; first_ready_at: number | null; audio_purged_at: number | null; created_at: number;
      } | undefined;
    if (!row) return null;
    return {
      liveSessionId: row.live_session_id,
      clientEmail: row.client_email,
      recordingRevision: row.recording_revision,
      revokedAt: row.revoked_at,
      firstReadyAt: row.first_ready_at,
      audioPurgedAt: row.audio_purged_at,
      createdAt: row.created_at,
    };
  }

  markLiveSessionRevoked(liveSessionId: string, clientEmail?: string): void {
    const id = validateSessionId(liveSessionId);
    const now = Date.now();
    const updated = this.db.prepare('UPDATE live_session_consents SET revoked_at = COALESCE(revoked_at, ?) WHERE live_session_id = ?').run(now, id);
    if (!updated.changes && clientEmail) {
      this.db.prepare(`
        INSERT OR IGNORE INTO live_session_consents (live_session_id, client_email, recording_revision, revoked_at, created_at)
        VALUES (?, ?, 1, ?, ?)
      `).run(id, validateClientEmail(clientEmail), now, now);
    }
  }

  /**
   * Persists the first timestamp Coach OS observed a live session transcript as
   * ready on its existing `live_session_consents` row, so NoSuchKey expiry never
   * runs from call start and missing consent is never fabricated from current prefs.
   */
  recordLiveSessionFirstReady(liveSessionId: string, now = Date.now()): number | null {
    const id = validateSessionId(liveSessionId);
    return this.db.transaction(() => {
      const existing = this.db.prepare('SELECT first_ready_at FROM live_session_consents WHERE live_session_id = ?')
        .get(id) as { first_ready_at: number | null } | undefined;
      if (!existing) return null;
      if (existing.first_ready_at != null) return existing.first_ready_at;
      this.db.prepare('UPDATE live_session_consents SET first_ready_at = ? WHERE live_session_id = ?').run(now, id);
      return now;
    }).immediate();
  }

  /**
   * Atomically ingests a Workers AI live transcript under `session-jobs.sqlite`'s
   * immediate write lock:
   * - If the live session's recording/draft was deleted (`audio_purged_at`), returns `purged`.
   * - If a local audio job already exists for `(clientEmail, liveSessionId)`, attaches `live-transcript.json`.
   * - If a local audio upload reservation is currently in flight for `liveSessionId`, defers so
   *   neither path can race to create an orphan duplicate draft.
   * - Only when neither exists does it invoke `createSession()` and enqueue a `transcript-only` job.
   */
  ingestLiveTranscript(input: {
    clientEmail: string;
    liveSessionId: string;
    segments: SessionSegment[];
    recordingStartedAtMs?: number | null;
    timing?: TranscriptTiming;
    idempotencyKey: string;
    recordingRevision: number;
    createSession: () => { id: string; revision: number };
    now?: number;
  }): IngestLiveTranscriptOutcome {
    const email = validateClientEmail(input.clientEmail);
    const liveSessionId = validateSessionId(input.liveSessionId);
    if (!input.segments.length) throw new SessionValidationError('Live transcript segments are required');
    if (!Number.isSafeInteger(input.recordingRevision) || input.recordingRevision < 1) {
      throw new SessionValidationError('recordingRevision must be a positive integer');
    }
    const key = input.idempotencyKey.trim();
    if (!key || key.length > 200) throw new SessionValidationError('idempotencyKey is required and must be at most 200 characters');
    const now = input.now ?? Date.now();

    return this.db.transaction(() => {
      const consent = this.getLiveSessionConsent(liveSessionId);
      if (consent?.audioPurgedAt != null) return { outcome: 'purged' } as const;

      const existing = this.findByLiveSessionId(email, liveSessionId) ?? this.findByIdempotency(email, key);
      if (existing) {
        if (existing.state === 'queued' && !this.readCheckpoint(existing.id, 'live-transcript.json')) {
          // An upload may have committed between parsing and taking this lock. Reparse next poll.
          if (existing.recordingStartedAtMs !== (input.recordingStartedAtMs ?? null)) {
            return { outcome: 'deferred_upload_in_flight' } as const;
          }
          this.writeCheckpoint(existing.id, 'live-transcript.json', { segments: input.segments });
          this.db.prepare("UPDATE session_jobs SET ready_after = NULL, updated_at = ? WHERE id = ? AND state = 'queued'")
            .run(now, existing.id);
        }
        return { outcome: 'attached', job: this.getById(email, existing.id)! } as const;
      }

      const liveUploadInFlight = this.db.prepare(`
        SELECT 1 FROM session_intake_reservations
        WHERE client_email = ? AND live_session_id = ? AND created_at > ?
        LIMIT 1
      `).get(email, liveSessionId, now - LIVE_INTAKE_MS);
      if (liveUploadInFlight) return { outcome: 'deferred_upload_in_flight' } as const;

      const created = input.createSession();
      const id = randomUUID();
      const hash = createHash('sha256').update(JSON.stringify(input.segments)).digest('hex');
      this.writeCheckpoint(id, 'live-transcript.json', { segments: input.segments, timing: input.timing });
      this.db.prepare(`INSERT INTO session_jobs
        (id, session_id, client_email, kind, state, source_path, original_name, mime_type, content_hash, idempotency_key, expected_revision, recording_revision, audio_layout, live_session_id, transcript_source, ready_after, created_at, updated_at)
        VALUES (?, ?, ?, 'session', 'queued', '', 'live-transcript.csv', 'text/csv', ?, ?, ?, ?, 'transcript-only', ?, 'workers-ai', NULL, ?, ?)`)
        .run(id, validateSessionId(created.id), email, hash, key, created.revision, input.recordingRevision, liveSessionId, now, now);
      return { outcome: 'created', job: this.getById(email, id)! } as const;
    }).immediate();
  }

  /**
   * Coordinates a live-session audio upload under `session-jobs.sqlite`'s
   * immediate write lock before any `sessions.create` runs:
   * - If the session/recording was already deleted (`audio_purged_at`), returns `purged`
   *   even when the deleted session's job rows were already removed.
   * - If a job already exists for `liveSessionId`, runs `attach` (for completed or
   *   conflicted `transcript-only` jobs) or returns `busy` / `already_archived`.
   * - Otherwise reserves `live_session_id` in `session_intake_reservations` in the
   *   same transaction so a concurrent poller sees the upload in flight and defers.
   */
  coordinateLiveAudioIntake(input: {
    clientEmail: string;
    liveSessionId: string;
    idempotencyKey: string;
    fingerprint: string;
    recordingRevision: number;
    sessionId?: string;
    attachLate: (existingJob: SessionJobRecord) => 'attached' | 'skipped_resolved';
  }): LateLiveAudioOutcome | { outcome: 'reserved'; reservation: IntakeReservation } {
    const email = validateClientEmail(input.clientEmail);
    const liveId = validateSessionId(input.liveSessionId);
    const key = input.idempotencyKey.trim();
    if (!key || key.length > 200) throw new SessionValidationError('idempotencyKey is required and must be at most 200 characters');

    return this.db.transaction(() => {
      const consent = this.getLiveSessionConsent(liveId);
      // Re-verify live-session consent under the write lock (after file.arrayBuffer()) so
      // a mid-upload revocation can never archive audio.
      if (consent && (consent.revokedAt != null || consent.recordingRevision !== input.recordingRevision)) {
        return { outcome: 'revoked' } as const;
      }
      const existing = this.findByLiveSessionId(email, liveId);
      if (consent?.audioPurgedAt != null) return { outcome: 'purged', job: existing ?? null } as const;
      if (existing) {
        if (existing.audioLayout !== 'transcript-only') return { outcome: 'already_archived', job: existing } as const;
        // A conflict is finished too: the coach's edits won and nothing more will run by itself.
        if (existing.state !== 'completed' && existing.state !== 'conflict') return { outcome: 'busy', job: existing } as const;
        const result = input.attachLate(existing);
        return { outcome: result, job: existing } as const;
      }

      const now = Date.now();
      const existingRes = this.db.prepare('SELECT session_id, asset_id, fingerprint, attached_revision, idempotency_key FROM session_intake_reservations WHERE client_email = ? AND (idempotency_key = ? OR live_session_id = ?) LIMIT 1')
        .get(email, key, liveId) as { session_id: string; asset_id: string; fingerprint: string; attached_revision: number | null; idempotency_key: string } | undefined;
      if (existingRes) {
        if (existingRes.idempotency_key !== key || existingRes.fingerprint !== input.fingerprint) {
          throw new SessionValidationError('idempotencyKey was already used for different content or metadata');
        }
        // Refresh created_at on retry so a previously expired reservation stays live while
        // this upload finishes, preventing a concurrent poller from creating a second draft.
        this.db.prepare('UPDATE session_intake_reservations SET created_at = ? WHERE client_email = ? AND idempotency_key = ?')
          .run(now, email, key);
        return {
          outcome: 'reserved',
          reservation: { sessionId: existingRes.session_id, assetId: existingRes.asset_id, fingerprint: existingRes.fingerprint, attachedRevision: existingRes.attached_revision },
        } as const;
      }

      const reservation: IntakeReservation = {
        sessionId: input.sessionId ? validateSessionId(input.sessionId) : randomUUID(),
        assetId: randomUUID(),
        fingerprint: input.fingerprint,
        attachedRevision: null,
      };
      this.db.prepare('INSERT INTO session_intake_reservations (client_email, idempotency_key, fingerprint, session_id, asset_id, live_session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(email, key, reservation.fingerprint, reservation.sessionId, reservation.assetId, liveId, now);
      return { outcome: 'reserved', reservation } as const;
    }).immediate();
  }

  /** Only align untouched, absolute transcript-only cues when the recording is recovered. */
  lateAudioOffsetMs(jobId: string, current: SessionSegment[], startedAtMs: number): number | undefined {
    const checkpoint = this.readCheckpoint(jobId, 'live-transcript.json') as {
      segments?: SessionSegment[]; timing?: TranscriptTiming;
    } | null;
    const timing = checkpoint?.timing;
    const original = checkpoint?.segments;
    if (!timing || !Number.isFinite(timing.absoluteStartMs) || !Number.isSafeInteger(startedAtMs)
      || !(startedAtMs >= timing.callStartMs && startedAtMs < timing.callEndMs)
      || !Array.isArray(original) || original.length !== current.length) return;
    if (current.some((s, i) => s.reviewed || s.id !== original[i].id || s.text !== original[i].text
      || s.speaker !== original[i].speaker || s.start !== original[i].start || s.end !== original[i].end)) return;
    return Math.round(timing.absoluteStartMs - startedAtMs);
  }

  /**
   * Moves a conflicted job's retained transcript onto a recording attached late.
   * The review never received those cues, so a later regeneration reads them here.
   */
  shiftRetainedTranscript(jobId: string, offsetMs: number): void {
    const retained = this.readCheckpoint(jobId, 'generated-transcript.json') as { segments?: SessionSegment[] } | null;
    if (!offsetMs || !Array.isArray(retained?.segments)) return;
    const shift = (seconds: number) => Math.max(0, Math.round(seconds * 1000) + offsetMs) / 1000;
    this.writeCheckpoint(jobId, 'generated-transcript.json', { segments: retained.segments.map(s => ({ ...s, start: shift(s.start), end: shift(s.end) })) });
  }

  enqueueLiveTranscript(input: {
    clientEmail: string;
    sessionId: string;
    liveSessionId: string;
    segments: SessionSegment[];
    idempotencyKey: string;
    expectedRevision: number;
    recordingRevision: number;
  }): SessionJobRecord {
    const result = this.ingestLiveTranscript({
      clientEmail: input.clientEmail,
      liveSessionId: input.liveSessionId,
      segments: input.segments,
      idempotencyKey: input.idempotencyKey,
      recordingRevision: input.recordingRevision,
      createSession: () => ({ id: input.sessionId, revision: input.expectedRevision }),
    });
    if (result.outcome !== 'attached' && result.outcome !== 'created') {
      throw new SessionConflictError(`Could not enqueue live transcript (${result.outcome})`);
    }
    return result.job;
  }

  findByLiveSessionId(clientEmail: string, liveSessionId: string): SessionJobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM session_jobs WHERE client_email = ? AND live_session_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(validateClientEmail(clientEmail), validateSessionId(liveSessionId)) as JobRow | undefined;
    return row ? this.hydrate(row) : null;
  }

  /** Attaches a Workers AI `transcript.csv` to a waiting live-session job and makes it immediately claimable. */
  attachLiveTranscript(jobId: string, segments: SessionSegment[]): void {
    const id = validateSessionId(jobId);
    if (!segments.length) throw new SessionValidationError('Live transcript segments are required');
    this.writeCheckpoint(id, 'live-transcript.json', { segments });
    this.db.prepare("UPDATE session_jobs SET ready_after = NULL, updated_at = ? WHERE id = ? AND state = 'queued'")
      .run(Date.now(), id);
  }

  /** Releases a waiting live-session job to transcribe its archived local stereo `.webm` via OpenAI. */
  fallbackLiveTranscriptToOpenAi(jobId: string): void {
    const id = validateSessionId(jobId);
    this.db.prepare("UPDATE session_jobs SET transcript_source = 'openai', ready_after = NULL, updated_at = ? WHERE id = ? AND state = 'queued'")
      .run(Date.now(), id);
  }

  list(clientEmail: string, sessionId?: string): SessionJob[] {
    const email = validateClientEmail(clientEmail);
    const rows = sessionId
      ? this.db.prepare('SELECT * FROM session_jobs WHERE client_email = ? AND session_id = ? ORDER BY created_at DESC').all(email, validateSessionId(sessionId))
      : this.db.prepare('SELECT * FROM session_jobs WHERE client_email = ? ORDER BY created_at DESC').all(email);
    return (rows as JobRow[]).map((row) => this.publicJob(this.hydrate(row)));
  }

  getById(clientEmail: string, id: string): SessionJobRecord | null {
    const row = this.db.prepare('SELECT * FROM session_jobs WHERE client_email = ? AND id = ?').get(validateClientEmail(clientEmail), validateSessionId(id)) as JobRow | undefined;
    return row ? this.hydrate(row) : null;
  }

  findByIdempotency(clientEmail: string, idempotencyKey: string): SessionJobRecord | null {
    const key = idempotencyKey.trim();
    if (!key) return null;
    const row = this.db.prepare('SELECT * FROM session_jobs WHERE client_email = ? AND idempotency_key = ?').get(validateClientEmail(clientEmail), key) as JobRow | undefined;
    return row ? this.hydrate(row) : null;
  }

  findByContent(clientEmail: string, sessionId: string, kind: SessionJobKind, contentHash: string): SessionJobRecord | null {
    const row = this.db.prepare('SELECT * FROM session_jobs WHERE client_email = ? AND session_id = ? AND kind = ? AND content_hash = ? ORDER BY created_at LIMIT 1')
      .get(validateClientEmail(clientEmail), validateSessionId(sessionId), kind, contentHash) as JobRow | undefined;
    return row ? this.hydrate(row) : null;
  }

  reserveIntake(input: { clientEmail: string; idempotencyKey: string; fingerprint: string; sessionId?: string }): IntakeReservation {
    const email = validateClientEmail(input.clientEmail);
    const key = input.idempotencyKey.trim();
    if (!key || key.length > 200) throw new SessionValidationError('idempotencyKey is required and must be at most 200 characters');
    const existing = this.db.prepare('SELECT session_id, asset_id, fingerprint, attached_revision FROM session_intake_reservations WHERE client_email = ? AND idempotency_key = ?')
      .get(email, key) as { session_id: string; asset_id: string; fingerprint: string; attached_revision: number | null } | undefined;
    if (existing) {
      if (existing.fingerprint !== input.fingerprint) throw new SessionValidationError('idempotencyKey was already used for different content or metadata');
      return { sessionId: existing.session_id, assetId: existing.asset_id, fingerprint: existing.fingerprint, attachedRevision: existing.attached_revision };
    }
    const reservation: IntakeReservation = { sessionId: input.sessionId ? validateSessionId(input.sessionId) : randomUUID(), assetId: randomUUID(), fingerprint: input.fingerprint, attachedRevision: null };
    try {
      this.db.prepare('INSERT INTO session_intake_reservations (client_email, idempotency_key, fingerprint, session_id, asset_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(email, key, reservation.fingerprint, reservation.sessionId, reservation.assetId, Date.now());
      return reservation;
    } catch {
      const raced = this.db.prepare('SELECT session_id, asset_id, fingerprint, attached_revision FROM session_intake_reservations WHERE client_email = ? AND idempotency_key = ?').get(email, key) as { session_id: string; asset_id: string; fingerprint: string; attached_revision: number | null };
      if (raced.fingerprint !== input.fingerprint) throw new SessionValidationError('idempotencyKey was already used for different content or metadata');
      return { sessionId: raced.session_id, assetId: raced.asset_id, fingerprint: raced.fingerprint, attachedRevision: raced.attached_revision };
    }
  }

  /**
   * Fixes the revision an upload's audio lands on, so a replay enqueues the same job.
   * Until the audio is `stored` there is nothing to replay: a retry after a failed
   * write plans again from the draft as the coach has it now.
   */
  planAttachment(clientEmail: string, idempotencyKey: string, attachedRevision: number, stored = true): number {
    const email = validateClientEmail(clientEmail);
    const key = idempotencyKey.trim();
    this.db.prepare('UPDATE session_intake_reservations SET attached_revision = ? WHERE client_email = ? AND idempotency_key = ? AND (attached_revision IS NULL OR ?)')
      .run(attachedRevision, email, key, stored ? 0 : 1);
    const row = this.db.prepare('SELECT attached_revision FROM session_intake_reservations WHERE client_email = ? AND idempotency_key = ?').get(email, key) as { attached_revision: number | null } | undefined;
    if (!row?.attached_revision) throw new SessionValidationError('Intake reservation is unavailable');
    return row.attached_revision;
  }

  /** Sessions a queued or running job, or an unfinished upload, may still write to. */
  activeSessionIds(clientEmail: string): Set<string> {
    const email = validateClientEmail(clientEmail);
    const rows = this.db.prepare(`
      SELECT session_id FROM session_jobs WHERE client_email = ? AND state IN (${ACTIVE_JOB_STATES})
      UNION SELECT session_id FROM session_intake_reservations r WHERE r.client_email = ? AND r.created_at > ?
        AND NOT EXISTS (SELECT 1 FROM session_jobs j WHERE j.client_email = r.client_email AND j.idempotency_key = r.idempotency_key)
    `).all(email, email, Date.now() - LIVE_INTAKE_MS) as Array<{ session_id: string }>;
    return new Set(rows.map(({ session_id }) => session_id));
  }

  /** Refuses while a job for the session is queued or running, or an upload for it is live. */
  private assertSessionIdle(email: string, id: string): void {
    const active = this.db.prepare(`SELECT 1 FROM session_jobs WHERE client_email = ? AND session_id = ? AND state IN (${ACTIVE_JOB_STATES}) LIMIT 1`).get(email, id);
    if (active) throw new SessionConflictError(ACTIVE_JOB_DELETE_MESSAGE);
    const intake = this.db.prepare(`SELECT 1 FROM session_intake_reservations r WHERE r.client_email = ? AND r.session_id = ? AND r.created_at > ?
      AND NOT EXISTS (SELECT 1 FROM session_jobs j WHERE j.client_email = r.client_email AND j.idempotency_key = r.idempotency_key) LIMIT 1`).get(email, id, Date.now() - LIVE_INTAKE_MS);
    if (intake) throw new SessionConflictError(LIVE_INTAKE_DELETE_MESSAGE);
  }

  /** Remove a job's copy of the uploaded recording and its prepared audio chunks. */
  private removeJobMedia(job: { id: string; source_path: string }): void {
    if (job.source_path) rmSync(join(this.sourceDir, basename(job.source_path)), { force: true });
    rmSync(join(this.workDir, basename(job.id)), { recursive: true, force: true });
  }

  /**
   * Delete a session's finished jobs and, through `deleteSession`, the session itself,
   * while holding this database's write lock so no upload, retry, or regeneration can
   * start in between. Refuses while a job is queued or running or an upload is live.
   * The jobs' source audio, work files, and checkpoints are removed after commit.
   */
  deleteSessionJobs(clientEmail: string, sessionId: string, deleteSession: () => void): void {
    const email = validateClientEmail(clientEmail);
    const id = validateSessionId(sessionId);
    const removed = this.db.transaction(() => {
      this.assertSessionIdle(email, id);
      const jobs = this.db.prepare('SELECT id, source_path, live_session_id FROM session_jobs WHERE client_email = ? AND session_id = ?').all(email, id) as Array<{ id: string; source_path: string; live_session_id: string | null }>;
      const now = Date.now();
      for (const job of jobs) {
        if (job.live_session_id) {
          this.db.prepare(`
            INSERT INTO live_session_consents (live_session_id, client_email, recording_revision, audio_purged_at, created_at)
            VALUES (?, ?, 1, ?, ?)
            ON CONFLICT(live_session_id) DO UPDATE SET audio_purged_at = COALESCE(audio_purged_at, excluded.audio_purged_at)
          `).run(job.live_session_id, email, now, now);
        }
      }
      this.db.prepare('DELETE FROM session_jobs WHERE client_email = ? AND session_id = ?').run(email, id);
      deleteSession();
      return jobs;
    }).immediate();
    for (const job of removed) {
      this.removeJobMedia(job);
      rmSync(join(this.checkpointDir, basename(job.id)), { recursive: true, force: true });
    }
  }

  /**
   * Run `deleteAudio` (the session store's own audio removal), then remove every job copy
   * of the session's recording, all under this database's write lock, so no upload or
   * retry can start in between. Refuses while a job is queued or running or an
   * upload is live. With `transcripts`, the jobs' checkpoints (provider transcripts and
   * generated drafts) go too. Job rows stay, so a replayed upload is still recognised
   * and not stored again. Used by the retention sweep and the delete-recording action.
   */
  deleteSessionRecording<T>(clientEmail: string, sessionId: string, options: { transcripts: boolean }, deleteAudio: () => T): T {
    const email = validateClientEmail(clientEmail);
    const id = validateSessionId(sessionId);
    // Files go while the lock is held, so a retry cannot requeue a job whose copy is being removed.
    return this.db.transaction(() => {
      this.assertSessionIdle(email, id);
      const jobs = this.db.prepare('SELECT id, source_path, live_session_id FROM session_jobs WHERE client_email = ? AND session_id = ?').all(email, id) as Array<{ id: string; source_path: string; live_session_id: string | null }>;
      const result = deleteAudio();
      const now = Date.now();
      for (const job of jobs) {
        if (job.live_session_id) {
          this.db.prepare(`
            INSERT INTO live_session_consents (live_session_id, client_email, recording_revision, audio_purged_at, created_at)
            VALUES (?, ?, 1, ?, ?)
            ON CONFLICT(live_session_id) DO UPDATE SET audio_purged_at = COALESCE(audio_purged_at, excluded.audio_purged_at)
          `).run(job.live_session_id, email, now, now);
        }
        this.removeJobMedia(job);
        if (options.transcripts) rmSync(join(this.checkpointDir, basename(job.id)), { recursive: true, force: true });
      }
      return result;
    }).immediate();
  }

  /**
   * Remove the recording copies of every completed job. A job does this itself when it
   * completes; the sweep repeats it for jobs that completed before that existed.
   */
  deleteCompletedJobMedia(): void {
    const jobs = this.db.prepare("SELECT id, source_path FROM session_jobs WHERE state = 'completed'").all() as Array<{ id: string; source_path: string }>;
    for (const job of jobs) this.removeJobMedia(job);
  }

  retry(clientEmail: string, id: string, recordingRevision?: number): SessionJobRecord {
    const email = validateClientEmail(clientEmail);
    const jobId = validateSessionId(id);
    if (recordingRevision !== undefined && (!Number.isSafeInteger(recordingRevision) || recordingRevision < 1)) {
      throw new SessionValidationError('recordingRevision must be a positive integer');
    }
    const now = Date.now();
    // One write transaction, so a recording deletion cannot remove the copy between the check and the requeue.
    const result = this.db.transaction(() => {
      const existing = this.getById(email, jobId);
      if (existing && !existing.regenerate && existing.audioLayout !== 'transcript-only' && !existsSync(existing.sourcePath)) {
        throw new SessionValidationError('The recording for this job was deleted, so it cannot be processed again');
      }
      return this.db.prepare(`UPDATE session_jobs SET state = 'queued', error = NULL, lease_until = NULL, ready_after = NULL, queued_at = ?, started_at = NULL, finished_at = NULL, processing_updated_at = NULL, updated_at = ?${recordingRevision === undefined ? '' : ', recording_revision = ?'} WHERE client_email = ? AND id = ? AND state IN ('failed','conflict')`)
        .run(now, now, ...(recordingRevision === undefined ? [] : [recordingRevision]), email, jobId);
    }).immediate();
    if (!result.changes) {
      const current = this.getById(email, jobId);
      if (!current) throw new SessionValidationError('Job not found');
      throw new SessionValidationError('Only failed or conflicted jobs can be retried');
    }
    return this.getById(email, jobId)!;
  }

  /**
   * Requeue a finished client-session job to redraft the private notes and client
   * recap from the transcript already on hand. Transcription checkpoints stay; the
   * draft, overview, and applied-draft checkpoints are cleared first so a claim that
   * races this request cannot reuse them. The session revision pins the review the
   * coach chose to replace, so a later coach edit still surfaces as a conflict.
   */
  regenerate(clientEmail: string, id: string, expectedRevision: number, recordingRevision: number): SessionJobRecord {
    const email = validateClientEmail(clientEmail);
    const jobId = validateSessionId(id);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new SessionValidationError('expectedRevision must be a positive integer');
    if (!Number.isSafeInteger(recordingRevision) || recordingRevision < 1) throw new SessionValidationError('recordingRevision must be a positive integer');
    const current = this.getById(email, jobId);
    if (!current) throw new SessionValidationError('Job not found');
    if (current.kind !== 'session') throw new SessionValidationError('Only client session recordings can be regenerated');
    if (current.state !== 'completed' && current.state !== 'conflict') throw new SessionValidationError('Only completed or conflicted jobs can be regenerated');
    for (const name of ['generated-draft.json', 'generated-recap-metadata.json', 'final-draft.json']) {
      try { unlinkSync(this.checkpointPath(jobId, name)); } catch {}
    }
    const now = Date.now();
    const result = this.db.prepare(`UPDATE session_jobs SET state = 'queued', regenerate = 1, expected_revision = ?, recording_revision = ?, error = NULL, lease_until = NULL, queued_at = ?, started_at = NULL, finished_at = NULL, processing_updated_at = NULL, updated_at = ? WHERE client_email = ? AND id = ? AND kind = 'session' AND state IN ('completed','conflict')`)
      .run(expectedRevision, recordingRevision, now, now, email, jobId);
    if (!result.changes) throw new SessionValidationError('Only completed or conflicted jobs can be regenerated');
    return this.getById(email, jobId)!;
  }

  claim(leaseMs = 10 * 60_000, now = Date.now()): SessionJobRecord | null {
    let claimed: string | null = null;
    this.db.transaction(() => {
      const row = this.db.prepare(`SELECT id FROM session_jobs WHERE (state = 'queued' AND (ready_after IS NULL OR ready_after <= ?)) OR (state IN ('preparing','transcribing','drafting') AND lease_until < ?) ORDER BY created_at LIMIT 1`).get(now, now) as { id: string } | undefined;
      if (!row) return;
      const result = this.db.prepare(`UPDATE session_jobs SET state = 'preparing', attempts = attempts + 1, started_at = ?, finished_at = NULL, processing_updated_at = ?, lease_until = ?, updated_at = ?, error = NULL WHERE id = ? AND ((state = 'queued' AND (ready_after IS NULL OR ready_after <= ?)) OR lease_until < ?)`)
        .run(now, now, now + leaseMs, now, row.id, now, now);
      if (result.changes) claimed = row.id;
    }).immediate();
    if (!claimed) return null;
    const row = this.db.prepare('SELECT * FROM session_jobs WHERE id = ?').get(claimed) as JobRow;
    return this.hydrate(row);
  }

  transition(id: string, state: SessionJobState, error?: string, expectedAttempts?: number): SessionJobRecord {
    const jobId = validateSessionId(id);
    const now = Date.now();
    const active = ['preparing', 'transcribing', 'drafting'].includes(state);
    const result = this.db.prepare(`UPDATE session_jobs SET state = ?, error = ?, lease_until = ?, updated_at = ?,
      processing_ms = processing_ms + CASE WHEN processing_updated_at IS NOT NULL THEN MAX(0, ? - processing_updated_at) ELSE 0 END,
      processing_updated_at = ?, finished_at = ? WHERE id = ? ${expectedAttempts == null ? '' : 'AND attempts = ?'}`)
      .run(state, error ? error.slice(0, 1000) : null, active ? now + 10 * 60_000 : null, now,
        now, active ? now : null, active || state === 'queued' ? null : now, jobId, ...(expectedAttempts == null ? [] : [expectedAttempts]));
    if (!result.changes) throw new Error('Session job lease was lost');
    const row = this.db.prepare('SELECT * FROM session_jobs WHERE id = ?').get(jobId) as JobRow | undefined;
    if (!row) throw new SessionValidationError('Job not found');
    // A completed job never needs its audio again: retry takes only failed or conflicted
    // jobs, and regeneration reads the transcript. Checkpoints (transcripts) stay.
    if (state === 'completed') this.removeJobMedia(row);
    return this.hydrate(row);
  }

  renew(id: string, expectedAttempts: number): void {
    const now = Date.now();
    const result = this.db.prepare(`UPDATE session_jobs SET lease_until = ?, updated_at = ?,
      processing_ms = processing_ms + CASE WHEN processing_updated_at IS NOT NULL THEN MAX(0, ? - processing_updated_at) ELSE 0 END,
      processing_updated_at = ? WHERE id = ? AND attempts = ? AND state IN ('preparing','transcribing','drafting')`)
      .run(now + 10 * 60_000, now, now, now, validateSessionId(id), expectedAttempts);
    if (!result.changes) throw new Error('Session job lease was lost');
  }

  updateProgress(id: string, completedChunks: number, totalChunks: number, expectedAttempts: number): void {
    if (!Number.isSafeInteger(completedChunks) || !Number.isSafeInteger(totalChunks) || totalChunks < 1 || completedChunks < 0 || completedChunks > totalChunks) {
      throw new SessionValidationError('Invalid transcription progress');
    }
    const now = Date.now();
    const result = this.db.prepare(`UPDATE session_jobs SET completed_chunks = ?, total_chunks = ?, updated_at = ?,
      processing_ms = processing_ms + CASE WHEN processing_updated_at IS NOT NULL THEN MAX(0, ? - processing_updated_at) ELSE 0 END,
      processing_updated_at = ? WHERE id = ? AND attempts = ? AND state IN ('preparing','transcribing','drafting')`)
      .run(completedChunks, totalChunks, now, now, now, validateSessionId(id), expectedAttempts);
    if (!result.changes) throw new Error('Session job lease was lost');
  }

  checkpointPath(jobId: string, name: string): string {
    const directory = join(this.checkpointDir, validateSessionId(jobId));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return join(directory, name.replace(/[^a-zA-Z0-9._-]/g, '_'));
  }

  readCheckpoint(jobId: string, name: string): unknown | null {
    try { return JSON.parse(readFileSync(this.checkpointPath(jobId, name), 'utf8')); } catch { return null; }
  }

  writeCheckpoint(jobId: string, name: string, value: unknown, expectedAttempts?: number): void {
    if (expectedAttempts != null) {
      const active = this.db.prepare(`SELECT 1 FROM session_jobs WHERE id = ? AND attempts = ? AND state IN ('preparing','transcribing','drafting')`).get(validateSessionId(jobId), expectedAttempts);
      if (!active) throw new Error('Session job lease was lost');
    }
    const target = this.checkpointPath(jobId, name);
    const temp = `${target}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, target);
  }

  publicJob(job: SessionJobRecord): SessionJob {
    return { id: job.id, sessionId: job.sessionId, kind: job.kind, state: job.state, ...(job.error ? { error: job.error } : {}), createdAt: job.createdAt, updatedAt: job.updatedAt,
      queuedAt: job.queuedAt, startedAt: job.startedAt, finishedAt: job.finishedAt,
      processingMs: job.processingMs, attempts: job.attempts, progress: job.progress };
  }
}
