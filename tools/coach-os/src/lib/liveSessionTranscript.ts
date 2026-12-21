import type { LiveSessionTranscriptItem, LiveSessionTranscriptListResponse } from '../../../../src/lib/realtimeProtocol';
import { coachDay } from './dateKeys';
import { libraryServiceHeaders } from './libraryApi';
import { sessionClientDisplayName } from './sessionClientRegistry';
import type { SessionProcessingStore } from './sessionProcessing';
import type { SessionSegment } from './sessionReview';
import type { SessionStore } from './sessionStore';

/**
 * Automated speaker-attributed transcription ingestion for live sessions (#581, Option A).
 *
 * Parses Cloudflare RealtimeKit's `transcript.csv` into deterministic
 * `SessionSegment[]` (`Coach` vs. client first name via `custom_participant_id`),
 * fetches via the Worker proxy with exponential backoff for R2's transient
 * `404 NoSuchKey` race, and polls `/api/admin/live-sessions?transcriptStatus=ready`
 * after re-verifying `session_recording_preferences`.
 */

const DEFAULT_MAX_NOSUCHKEY_ATTEMPTS = 4;
const DEFAULT_BASE_RETRY_DELAY_MS = 2_000;
const DEFAULT_LOCAL_UPLOAD_GRACE_MS = 60_000;
const DEFAULT_MAX_NOSUCHKEY_AGE_MS = 30 * 60_000;
const MAX_REVIEW_SEGMENTS = 5_000;
const MAX_SEGMENT_TEXT_LENGTH = 20_000;

function firstName(clientName?: string | null): string {
  return (clientName || '').trim().split(/\s+/)[0] || '';
}

/** RFC-4180 CSV parser supporting quoted fields, escaped quotes, embedded commas, and newlines. */
export function parseCsvRows(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((value) => value.trim().length > 0));
}

type ColumnMap = {
  start: number;
  customParticipantId: number;
  displayName: number;
  text: number;
  end?: number;
};

const DEFAULT_COLUMNS: ColumnMap = {
  start: 0,
  customParticipantId: 3,
  displayName: 4,
  text: 5,
};

function detectHeader(firstRow: string[]): ColumnMap | null {
  const normalized = firstRow.map((cell) => cell.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const startIdx = normalized.findIndex((h) => h === 'start_time' || h === 'start' || h === 'timestamp' || h === 'time' || h === 'start_ms');
  const textIdx = normalized.findIndex((h) => h === 'text' || h === 'transcript' || h === 'transcript_text' || h === 'utterance');
  if (startIdx === -1 || textIdx === -1) return null;
  const customIdx = normalized.findIndex((h) => h === 'custom_participant_id' || h === 'customparticipantid' || h === 'participant_id');
  const nameIdx = normalized.findIndex((h) => h === 'display_name' || h === 'displayname' || h === 'participant_name' || h === 'name' || h === 'speaker');
  const endIdx = normalized.findIndex((h) => h === 'end_time' || h === 'end' || h === 'end_ms');
  return {
    start: startIdx,
    customParticipantId: customIdx >= 0 ? customIdx : DEFAULT_COLUMNS.customParticipantId,
    displayName: nameIdx >= 0 ? nameIdx : DEFAULT_COLUMNS.displayName,
    text: textIdx,
    ...(endIdx >= 0 ? { end: endIdx } : {}),
  };
}

// Contemporary live sessions only. Short numeric offsets are relative milliseconds.
const MIN_UNIX_MS = Date.UTC(2000, 0, 1);

function parseTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return numeric >= MIN_UNIX_MS / 1000 && numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  }
  const clockMatch = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,3}))?)?$/.exec(trimmed);
  if (clockMatch) {
    const hasHours = clockMatch[3] !== undefined;
    const hours = hasHours ? Number(clockMatch[1]) : 0;
    const minutes = hasHours ? Number(clockMatch[2]) : Number(clockMatch[1]);
    const seconds = hasHours ? Number(clockMatch[3]) : Number(clockMatch[2]);
    const millis = clockMatch[4] ? Number(clockMatch[4].padEnd(3, '0')) : 0;
    return ((hours * 3600 + minutes * 60 + seconds) * 1000) + millis;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) return parsedDate;
  return null;
}

export class TranscriptSegmentLimitError extends Error {
  constructor(readonly count: number) {
    super(`Transcript has ${count} turns after coalescing same-speaker utterances, exceeding the ${MAX_REVIEW_SEGMENTS}-segment review limit`);
    this.name = 'TranscriptSegmentLimitError';
  }
}

/**
 * Keeps parsed segments within `validateSessionDraft`'s 5,000-segment limit by
 * coalescing adjacent same-speaker turns losslessly (preserving speaker identity
 * and every word). If even coalesced alternating turns exceed 5,000, throws
 * `TranscriptSegmentLimitError` rather than silently dropping speech.
 */
function boundSegmentsForReview(segments: SessionSegment[], idPrefix: string): SessionSegment[] {
  if (segments.length <= MAX_REVIEW_SEGMENTS) return segments;
  const merged: SessionSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.speaker === seg.speaker && prev.text.length + seg.text.length + 1 <= MAX_SEGMENT_TEXT_LENGTH) {
      prev.end = Math.max(prev.end, seg.end);
      prev.text = `${prev.text} ${seg.text}`.trim();
    } else {
      merged.push({ ...seg });
    }
  }
  if (merged.length > MAX_REVIEW_SEGMENTS) {
    throw new TranscriptSegmentLimitError(merged.length);
  }
  return merged.map((seg, index) => ({ ...seg, id: `${idPrefix}-${index}` }));
}

function resolveSpeaker(customParticipantId: string, displayName: string, clientName?: string | null): string {
  const custom = customParticipantId.trim().toLowerCase();
  if (custom === 'coach' || custom.startsWith('coach-')) return 'Coach';
  if (custom.startsWith('client-')) return firstName(clientName) || firstName(displayName) || 'Client';
  const fallback = displayName.trim();
  return fallback ? fallback.slice(0, 100) : 'Speaker';
}

/**
 * Parses RealtimeKit's `transcript.csv` into speaker-attributed `SessionSegment[]`.
 *
 * RealtimeKit CSV row order:
 *   0: start_time (relative ms, clock, Unix seconds or ms, or ISO)
 *   1: peer_id
 *   2: user_id
 *   3: custom_participant_id (`coach` or `client-<liveSessionId>`)
 *   4: display_name
 *   5: transcript text
 */
export function parseRealtimeTranscriptCsv(csvText: string, options: TranscriptOptions = {}): SessionSegment[] {
  return parseTranscript(csvText, options).segments;
}

type TranscriptOptions = { clientName?: string | null; idPrefix?: string; recordingStartedAtMs?: number | null };

function parseTranscript(csvText: string, options: TranscriptOptions): { segments: SessionSegment[]; absoluteStartMs?: number } {
  const rows = parseCsvRows(csvText);
  if (!rows.length) return { segments: [] };

  const headerMap = detectHeader(rows[0]);
  const cols = headerMap ?? DEFAULT_COLUMNS;
  const dataRows = headerMap ? rows.slice(1) : rows;
  const idPrefix = (options.idPrefix || 'rtk').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'rtk';

  const rawEntries: Array<{ startMs: number; endMs: number | null; speaker: string; text: string; order: number }> = [];
  for (let i = 0; i < dataRows.length; i++) {
    const cells = dataRows[i];
    const text = (cells[cols.text] ?? '').trim();
    if (!text) continue;
    const startMs = parseTimestampMs(cells[cols.start] ?? '');
    if (startMs === null) continue;
    const endMs = cols.end !== undefined ? parseTimestampMs(cells[cols.end] ?? '') : null;
    const speaker = resolveSpeaker(
      cells[cols.customParticipantId] ?? '',
      cells[cols.displayName] ?? '',
      options.clientName,
    );
    rawEntries.push({ startMs, endMs, speaker, text: text.slice(0, 20_000), order: i });
  }
  if (!rawEntries.length) return { segments: [] };

  // Only the recorder knows how much silence preceded speech. Without it, anchor
  // absolute times to the earliest utterance and leave relative offsets alone.
  let firstAbsoluteMs = Infinity;
  let allAbsolute = true;
  for (const { startMs, endMs } of rawEntries) {
    if (startMs >= MIN_UNIX_MS) firstAbsoluteMs = Math.min(firstAbsoluteMs, startMs);
    if (startMs < MIN_UNIX_MS || (endMs !== null && endMs < MIN_UNIX_MS)) allAbsolute = false;
  }
  const origin = options.recordingStartedAtMs;
  // The room may already have speech when capture starts. Clamp those turns
  // to zero without shifting the rest of the recording.
  const offsetMs = origin != null && Number.isSafeInteger(origin) && origin >= MIN_UNIX_MS ? origin : firstAbsoluteMs;
  const relative = (ms: number) => ms >= MIN_UNIX_MS ? ms - offsetMs : ms;
  for (const entry of rawEntries) {
    entry.startMs = relative(entry.startMs);
    if (entry.endMs !== null) entry.endMs = relative(entry.endMs);
  }
  rawEntries.sort((a, b) => (a.startMs - b.startMs) || (a.order - b.order));

  const parsed = rawEntries.map((entry, index) => {
    const endMs = entry.endMs ?? rawEntries[index + 1]?.startMs ?? entry.startMs;
    return {
      id: `${idPrefix}-${index}`,
      start: Math.round(Math.max(0, entry.startMs)) / 1000,
      end: Math.round(Math.max(0, entry.startMs, endMs)) / 1000,
      speaker: entry.speaker,
      text: entry.text,
      reviewed: false,
    };
  });
  return {
    segments: boundSegmentsForReview(parsed, idPrefix),
    absoluteStartMs: allAbsolute ? firstAbsoluteMs : undefined,
  };
}

export type TranscriptFetchOutcome =
  | { status: 'ok'; csv: string }
  | { status: 'retry_later' }
  | { status: 'unavailable'; reason: string };

/**
 * Fetches `transcript.csv` from the Worker proxy with bounded exponential backoff
 * when R2 answers `404 NoSuchKey` (per #575 spike finding).
 */
export async function fetchTranscriptCsvWithRetry(options: {
  fetchResponse: () => Promise<Response>;
  maxAttempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<TranscriptFetchOutcome> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_NOSUCHKEY_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await options.fetchResponse();
    if (response.ok) {
      return { status: 'ok', csv: await response.text() };
    }
    const payload = await response.json().catch(() => null) as { code?: string; retryable?: boolean; error?: string } | null;
    const isNoSuchKey = response.status === 404 && (payload?.code === 'NoSuchKey' || payload?.retryable === true);
    if (isNoSuchKey) {
      if (attempt < maxAttempts) {
        await sleep(baseDelayMs * 2 ** (attempt - 1));
        continue;
      }
      return { status: 'retry_later' };
    }
    if (response.status === 409 && payload?.retryable) {
      return { status: 'retry_later' };
    }
    if (response.status === 403 || response.status === 404) {
      return { status: 'unavailable', reason: payload?.error || `HTTP ${response.status}` };
    }
    throw new Error(payload?.error || `Worker transcript proxy answered HTTP ${response.status}`);
  }
  return { status: 'retry_later' };
}

function liveSessionDate(unixSeconds: number): string {
  return coachDay(new Date(unixSeconds * 1000));
}

export type LiveSessionPollResult = {
  polled: number;
  ingested: number;
  revoked: number;
  deferred: number;
  unavailable: number;
  errors: number;
};

export type LiveSessionTranscriptPollerOptions = {
  libraryApiUrl: string;
  jobs: SessionProcessingStore;
  sessions: SessionStore;
  headers?: () => Record<string, string>;
  fetchFn?: typeof fetch;
  clientName?: (email: string) => string | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  baseDelayMs?: number;
  localUploadGraceMs?: number;
  maxNoSuchKeyAgeMs?: number;
};

/**
 * Polls `/api/admin/live-sessions?transcriptStatus=ready`, re-verifies
 * `session_recording_preferences`, downloads `transcript.csv` with `NoSuchKey`
 * retry, and attaches the speaker-attributed transcript to the matching live
 * session job (or creates a transcript-only job after the local-upload grace window).
 */
export class LiveSessionTranscriptPoller {
  private readonly libraryApiUrl: string;
  private readonly jobs: SessionProcessingStore;
  private readonly sessions: SessionStore;
  private readonly headers: () => Record<string, string>;
  private readonly fetchFn: typeof fetch;
  private readonly clientName: (email: string) => string | null;
  private readonly now: () => number;
  private readonly sleep?: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly localUploadGraceMs: number;
  private readonly maxNoSuchKeyAgeMs: number;

  constructor(options: LiveSessionTranscriptPollerOptions) {
    this.libraryApiUrl = options.libraryApiUrl;
    this.jobs = options.jobs;
    this.sessions = options.sessions;
    this.headers = options.headers ?? libraryServiceHeaders;
    this.fetchFn = options.fetchFn ?? fetch;
    this.clientName = options.clientName ?? sessionClientDisplayName;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_NOSUCHKEY_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
    this.localUploadGraceMs = options.localUploadGraceMs ?? DEFAULT_LOCAL_UPLOAD_GRACE_MS;
    this.maxNoSuchKeyAgeMs = options.maxNoSuchKeyAgeMs ?? DEFAULT_MAX_NOSUCHKEY_AGE_MS;
  }

  private async acknowledge(id: string, outcome: 'consumed' | 'unavailable' | 'revoked'): Promise<void> {
    const response = await this.fetchFn(new URL(`/api/admin/live-sessions/${encodeURIComponent(id)}/transcript`, this.libraryApiUrl), {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome }),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    if (!response.ok) {
      throw new Error(`Failed to acknowledge live transcript ${id}: HTTP ${response.status}`);
    }
  }

  async pollOnce(): Promise<LiveSessionPollResult> {
    const result: LiveSessionPollResult = { polled: 0, ingested: 0, revoked: 0, deferred: 0, unavailable: 0, errors: 0 };
    const listResponse = await this.fetchFn(new URL('/api/admin/live-sessions?transcriptStatus=ready', this.libraryApiUrl), {
      method: 'GET',
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    if (!listResponse.ok) {
      throw new Error(`Live session transcript poll answered HTTP ${listResponse.status}`);
    }
    const payload = await listResponse.json() as LiveSessionTranscriptListResponse;
    const readySessions: LiveSessionTranscriptItem[] = Array.isArray(payload?.sessions) ? payload.sessions : [];
    result.polled = readySessions.length;

    for (const item of readySessions) {
      try {
        await this.processReadySession(item, result);
      } catch (error) {
        result.errors++;
        console.error(`[live-transcripts] failed processing ${item.id}:`, error instanceof Error ? error.message : error);
      }
    }

    return result;
  }

  private async processReadySession(item: LiveSessionTranscriptItem, result: LiveSessionPollResult): Promise<void> {
    const pref = this.sessions.getRecordingPreference(item.clientEmail);
    const recordedConsent = this.jobs.getLiveSessionConsent(item.id);
    // Fail closed if the session was never recorded with a pinned consent revision,
    // was explicitly revoked, or had its consent toggled Off -> On since start.
    if (
      !pref.enabled
      || recordedConsent === null
      || recordedConsent.clientEmail !== item.clientEmail.trim().toLowerCase()
      || recordedConsent.revokedAt !== null
      || recordedConsent.recordingRevision !== pref.revision
    ) {
      await this.acknowledge(item.id, 'revoked');
      result.revoked++;
      return;
    }

    // Never recreate a draft whose recording/session was already deleted by the coach.
    if (recordedConsent.audioPurgedAt !== null) {
      await this.acknowledge(item.id, 'consumed');
      result.ingested++;
      return;
    }

    const existingJob = this.jobs.findByLiveSessionId(item.clientEmail, item.id);
    if (existingJob && (existingJob.state === 'completed' || this.jobs.readCheckpoint(existingJob.id, 'live-transcript.json'))) {
      await this.acknowledge(item.id, 'consumed');
      result.ingested++;
      return;
    }

    const nowMs = this.now();
    const firstReadyAt = this.jobs.recordLiveSessionFirstReady(item.id, nowMs) ?? nowMs;
    const readyAgeMs = Math.max(0, nowMs - firstReadyAt);
    const endReferenceMs = item.endedAt != null ? item.endedAt * 1000 : firstReadyAt;
    const sinceEndMs = Math.max(0, nowMs - endReferenceMs);

    // Give the browser a short grace window to upload the local stereo .webm so
    // audio archive and transcript land on the same Coach Review session.
    if (!existingJob && sinceEndMs < this.localUploadGraceMs) {
      result.deferred++;
      return;
    }

    const fetched = await fetchTranscriptCsvWithRetry({
      fetchResponse: () =>
        this.fetchFn(new URL(`/api/admin/live-sessions/${encodeURIComponent(item.id)}/transcript`, this.libraryApiUrl), {
          method: 'GET',
          headers: this.headers(),
          signal: AbortSignal.timeout(30_000),
          redirect: 'error',
        }),
      maxAttempts: this.maxAttempts,
      baseDelayMs: this.baseDelayMs,
      sleep: this.sleep,
    });

    if (fetched.status === 'retry_later') {
      if (readyAgeMs >= this.maxNoSuchKeyAgeMs) {
        const latestJob = this.jobs.findByLiveSessionId(item.clientEmail, item.id);
        if (latestJob) this.jobs.fallbackLiveTranscriptToOpenAi(latestJob.id);
        await this.acknowledge(item.id, 'unavailable');
        result.unavailable++;
      } else {
        result.deferred++;
      }
      return;
    }

    if (fetched.status === 'unavailable') {
      const latestJob = this.jobs.findByLiveSessionId(item.clientEmail, item.id);
      if (latestJob) this.jobs.fallbackLiveTranscriptToOpenAi(latestJob.id);
      await this.acknowledge(item.id, 'unavailable');
      result.unavailable++;
      return;
    }

    // The browser may have finished uploading while we fetched the CSV.
    const recordingStartedAtMs = this.jobs.findByLiveSessionId(item.clientEmail, item.id)?.recordingStartedAtMs;
    const callStartMs = item.startedAt * 1000;
    const callEndMs = item.endedAt == null ? firstReadyAt : (item.endedAt + 1) * 1000;
    const withinCall = recordingStartedAtMs != null && recordingStartedAtMs >= callStartMs && recordingStartedAtMs < callEndMs;
    let parsed: ReturnType<typeof parseTranscript>;
    try {
      parsed = parseTranscript(fetched.csv, {
        clientName: this.clientName(item.clientEmail),
        recordingStartedAtMs: withinCall ? recordingStartedAtMs : null,
        idPrefix: `rtk-${item.id.slice(0, 8)}`,
      });
    } catch (error) {
      if (error instanceof TranscriptSegmentLimitError) {
        const latestJob = this.jobs.findByLiveSessionId(item.clientEmail, item.id);
        if (latestJob) this.jobs.fallbackLiveTranscriptToOpenAi(latestJob.id);
        await this.acknowledge(item.id, 'unavailable');
        result.unavailable++;
        return;
      }
      throw error;
    }

    // Re-check consent and revocation immediately before persisting the transcript.
    const freshPref = this.sessions.getRecordingPreference(item.clientEmail);
    const freshConsent = this.jobs.getLiveSessionConsent(item.id);
    if (
      !freshPref.enabled
      || freshPref.revision !== pref.revision
      || freshConsent === null
      || freshConsent.revokedAt !== null
      || freshConsent.recordingRevision !== freshPref.revision
    ) {
      await this.acknowledge(item.id, 'revoked');
      result.revoked++;
      return;
    }
    if (freshConsent.audioPurgedAt !== null) {
      await this.acknowledge(item.id, 'consumed');
      result.ingested++;
      return;
    }

    const { segments, absoluteStartMs } = parsed;
    if (!segments.length) {
      const latestJob = this.jobs.findByLiveSessionId(item.clientEmail, item.id);
      if (latestJob) this.jobs.fallbackLiveTranscriptToOpenAi(latestJob.id);
      await this.acknowledge(item.id, 'unavailable');
      result.unavailable++;
      return;
    }

    const ingested = this.jobs.ingestLiveTranscript({
      clientEmail: item.clientEmail,
      liveSessionId: item.id,
      segments,
      recordingStartedAtMs,
      timing: absoluteStartMs == null ? undefined : { absoluteStartMs, callStartMs, callEndMs },
      idempotencyKey: `live-transcript:${item.id}`,
      recordingRevision: freshPref.revision,
      now: nowMs,
      createSession: () => {
        const date = liveSessionDate(item.startedAt);
        const session = this.sessions.create(item.clientEmail, { date, title: 'Live session' });
        return { id: session.id, revision: session.revision };
      },
    });
    if (ingested.outcome === 'deferred_upload_in_flight') {
      result.deferred++;
      return;
    }

    await this.acknowledge(item.id, 'consumed');
    result.ingested++;
  }
}
