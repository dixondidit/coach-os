export const prerender = false;

import type { APIRoute } from 'astro';
import { createHash } from 'node:crypto';
import { regenerationTranscript, type SessionAudioLayout, type SessionJobKind } from '../../lib/sessionProcessing';
import { liveTranscriptionEngine } from '../../lib/liveSessionEngine';
import { readSessionWorkerHealth } from '../../lib/sessionWorkerHealth';
import { SessionConflictError, SessionNotFoundError } from '../../lib/sessionStore';
import { SessionValidationError, validateClientEmail, validateDate, validateSessionId } from '../../lib/sessionReview';
import { getSessionProcessingStore, getSessionStore, hasSessionIngestBearer, readSessionFormData, readSessionJson, sessionDataDirectory, sessionErrorResponse, sessionResponse } from '../../lib/sessionRoute';
import { requireActiveSessionClient } from '../../lib/sessionClientRegistry';

// Re-exported for existing callers; the singleton lives with the session store's.
export { getSessionProcessingStore };

export function maxSessionJobBytes(): number {
  const configured = Number(process.env.COACH_OS_SESSION_MAX_UPLOAD_BYTES || 512 * 1024 * 1024);
  return Number.isSafeInteger(configured) && configured >= 1024 && configured <= 2 * 1024 * 1024 * 1024 ? configured : 512 * 1024 * 1024;
}

function assertWriteAuth(request: Request): void {
  if (hasSessionIngestBearer(request)) return;
  // A client that sends a token must send the right one, even if its Origin
  // would pass on its own; otherwise a stale token goes unnoticed. 401 matches
  // GET /api/session-recording-clients.
  if (request.headers.has('authorization')) {
    const error = new SessionValidationError('Upload token is not valid'); error.status = 401; throw error;
  }
  const incoming = new URL(request.url);
  const expected = process.env.COACH_OS_PUBLIC_ORIGIN || incoming.origin;
  if (request.headers.get('origin') !== expected) {
    const error = new SessionValidationError('Forbidden'); error.status = 403; throw error;
  }
}

function kind(value: FormDataEntryValue | null): SessionJobKind {
  if (value !== 'session' && value !== 'dictation') throw new SessionValidationError('kind must be session or dictation');
  return value;
}

function audioLayout(value: FormDataEntryValue | null): Exclude<SessionAudioLayout, 'transcript-only'> {
  if (value === null || value === '') return 'mono';
  if (value === 'mono' || value === 'stereo-coach-client') return value;
  throw new SessionValidationError('audioLayout must be mono or stereo-coach-client');
}

function liveTranscriptWaitMs(): number {
  const configured = Number(process.env.COACH_OS_LIVE_TRANSCRIPT_WAIT_MS ?? 10 * 60_000);
  return Number.isSafeInteger(configured) && configured >= 0 && configured <= 60 * 60_000 ? configured : 10 * 60_000;
}

export const GET: APIRoute = async ({ request }) => {
  try {
    const url = new URL(request.url);
    const email = validateClientEmail(url.searchParams.get('email'));
    const id = url.searchParams.get('id') || undefined;
    const artifactJobId = url.searchParams.get('artifact');
    if (artifactJobId) {
      const job = getSessionProcessingStore().getById(email, artifactJobId);
      if (!job) throw new SessionNotFoundError('Job not found');
      const artifact = getSessionProcessingStore().readCheckpoint(job.id, job.kind === 'session' ? 'generated-draft.json' : 'generated-dictation.json');
      const transcript = getSessionProcessingStore().readCheckpoint(job.id, 'generated-transcript.json');
      return sessionResponse({ artifact, transcript });
    }
    return sessionResponse({ jobs: getSessionProcessingStore().list(email, id), worker: await readSessionWorkerHealth(sessionDataDirectory()) });
  } catch (error) { return sessionErrorResponse(error); }
};

export const POST: APIRoute = async ({ request }) => {
  try {
    assertWriteAuth(request);
    if ((request.headers.get('content-type') || '').includes('application/json')) {
      const body = await readSessionJson(request);
      const email = validateClientEmail(body.email);
      if (body.action !== 'retry' && body.action !== 'regenerate') throw new SessionValidationError('action must be retry or regenerate');
      requireActiveSessionClient(email);
      const recording = getSessionStore().assertRecordingEnabled(email);
      const jobId = validateSessionId(body.jobId);
      if (body.action === 'regenerate') {
        const existing = getSessionProcessingStore().getById(email, jobId);
        if (!existing) throw new SessionNotFoundError('Job not found');
        const session = getSessionStore().get(email, existing.sessionId);
        if (!session) throw new SessionNotFoundError('Session not found');
        if (!regenerationTranscript(session, getSessionProcessingStore().readCheckpoint(existing.id, 'generated-transcript.json')).length) {
          throw new SessionValidationError('This session has no transcript to regenerate from');
        }
        const job = getSessionProcessingStore().regenerate(email, jobId, session.revision, recording.revision);
        return sessionResponse({ job: getSessionProcessingStore().publicJob(job), sessionId: job.sessionId });
      }
      const job = getSessionProcessingStore().retry(email, jobId, recording.revision);
      return sessionResponse({ job: getSessionProcessingStore().publicJob(job), sessionId: job.sessionId });
    }
    const maximum = maxSessionJobBytes();
    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > maximum + 128 * 1024) throw new SessionValidationError('Recording upload is too large');
    const form = await readSessionFormData(request, maximum + 128 * 1024);
    const email = validateClientEmail(form.get('email'));
    requireActiveSessionClient(email);
    const rawExpectedRev = form.get('expectedRecordingRevision');
    let expectedRecordingRevision: number | undefined;
    if (typeof rawExpectedRev === 'string' && rawExpectedRev.trim()) {
      const parsedRev = Number(rawExpectedRev.trim());
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 1) throw new SessionValidationError('expectedRecordingRevision must be a positive integer');
      expectedRecordingRevision = parsedRev;
    }
    let recording;
    try {
      recording = getSessionStore().assertRecordingEnabled(email, expectedRecordingRevision);
    } catch (error) {
      if (expectedRecordingRevision !== undefined && error instanceof SessionConflictError) {
        return sessionResponse({ error: error.message, code: 'recording_changed' }, 409);
      }
      throw error;
    }
    const file = form.get('file');
    if (!(file instanceof File)) throw new SessionValidationError('file is required');
    if (!file.size || file.size > maximum) throw new SessionValidationError(file.size ? 'Recording upload is too large' : 'file is empty');
    if (!/^(audio|video)\//i.test(file.type)) throw new SessionValidationError('file must be audio or video');
    const jobKind = kind(form.get('kind'));
    const layout = audioLayout(form.get('audioLayout'));
    const rawLiveSessionId = form.get('liveSessionId');
    const liveSessionId = typeof rawLiveSessionId === 'string' && rawLiveSessionId.trim() ? validateSessionId(rawLiveSessionId) : undefined;
    const recordingStartedAtMs = Number(form.get('recordingStartedAtMs'));
    if (liveSessionId && jobKind !== 'session') throw new SessionValidationError('liveSessionId is only allowed for session recordings');
    if (liveSessionId) {
      const liveConsent = getSessionProcessingStore().getLiveSessionConsent(liveSessionId);
      if (liveConsent && (liveConsent.revokedAt !== null || liveConsent.recordingRevision !== recording.revision)) {
        return sessionResponse({ error: 'Recording consent was revoked or changed for this live session.', code: 'recording_changed' }, 409);
      }
    }
    const idempotencyKey = typeof form.get('idempotencyKey') === 'string' ? String(form.get('idempotencyKey')) : '';
    if (!idempotencyKey.trim() || idempotencyKey.trim().length > 200) throw new SessionValidationError('idempotencyKey is required and must be at most 200 characters');
    const bytes = Buffer.from(await file.arrayBuffer());
    try {
      getSessionStore().assertRecordingEnabled(email, recording.revision);
    } catch (error) {
      if (error instanceof SessionConflictError) {
        return sessionResponse({ error: error.message, code: 'recording_changed' }, 409);
      }
      throw error;
    }
    const contentHash = createHash('sha256').update(bytes).digest('hex');
    const prior = getSessionProcessingStore().findByIdempotency(email, idempotencyKey);
    if (prior) {
      if (prior.kind !== jobKind || prior.contentHash !== contentHash) throw new SessionValidationError('idempotencyKey was already used for different content');
      const priorLiveId = prior.liveSessionId ?? liveSessionId;
      if (priorLiveId && getSessionProcessingStore().getLiveSessionConsent(priorLiveId)?.audioPurgedAt != null) {
        return sessionResponse(
          { job: getSessionProcessingStore().publicJob(prior), sessionId: prior.sessionId, audioArchived: false, reason: 'purged' },
          200,
        );
      }
      return sessionResponse({ job: getSessionProcessingStore().publicJob(prior), sessionId: prior.sessionId }, 200);
    }
    const suppliedId = form.get('id');
    const existingId = typeof suppliedId === 'string' && suppliedId ? validateSessionId(suppliedId) : undefined;
    if (jobKind === 'dictation' && !existingId) throw new SessionValidationError('id is required for private dictation');
    let date: string | undefined;
    let title: string | undefined;
    if (!existingId) {
      date = validateDate(form.get('date'));
      const rawTitle = form.get('title');
      if (typeof rawTitle !== 'string' || !rawTitle.trim()) throw new SessionValidationError('title is required');
      if (rawTitle.trim().length > 200) throw new SessionValidationError('title is too long');
      title = rawTitle;
    }
    if (existingId) {
      const duplicate = getSessionProcessingStore().findByContent(email, existingId, jobKind, contentHash);
      if (duplicate) return sessionResponse({ job: getSessionProcessingStore().publicJob(duplicate), sessionId: duplicate.sessionId }, 200);
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({ contentHash, kind: jobKind, sessionId: existingId || null, date: date || null, title: title?.trim() || null })).digest('hex');

    let reservation;
    if (liveSessionId) {
      // Acquire the live_session_id lock/reservation BEFORE any `sessions.create` so
      // neither late audio recovery nor a concurrent transcript poll can resurrect a
      // deleted session, wipe approvals, strand a failed job, or create an orphan draft.
      const coordinated = getSessionProcessingStore().coordinateLiveAudioIntake({
        clientEmail: email,
        liveSessionId,
        idempotencyKey,
        fingerprint,
        recordingRevision: recording.revision,
        sessionId: existingId,
        attachLate: (existingLive) => {
          const existingSession = getSessionStore().get(email, existingLive.sessionId);
          // Attaching clears approvals. Refuse instead of answering "resolved", which would
          // make the browser delete the only copy of audio the coach was told to retry.
          if (existingLive.state === 'conflict' && existingSession && !existingSession.audio.session
            && (existingSession.approvals.recap !== null || existingSession.approvals.transcript !== null
              || getSessionStore().hasPublicationAttempt(existingSession.id))) {
            throw new SessionConflictError('This session is already approved or published, so the recording was not added. It is still saved in this browser.');
          }
          if (
            !existingSession
            || existingSession.audio.session
            || existingSession.approvals.recap !== null
            || existingSession.approvals.transcript !== null
            || getSessionStore().hasPublicationAttempt(existingSession.id)
          ) {
            return 'skipped_resolved';
          }
          const jobs = getSessionProcessingStore();
          const cues = regenerationTranscript(existingSession, jobs.readCheckpoint(existingLive.id, 'generated-transcript.json'));
          const offset = jobs.lateAudioOffsetMs(existingLive.id, cues, recordingStartedAtMs);
          if (offset == null) console.warn('[live-transcripts] Late recording attached without realignment. Verify cue timing before use.');
          getSessionStore().attachAudio(email, existingSession.id, 'session', file.name, bytes, existingSession.revision, undefined, recording.revision, offset);
          if (offset && cues !== existingSession.segments) jobs.shiftRetainedTranscript(existingLive.id, offset);
          return 'attached';
        },
      });
      if (coordinated.outcome === 'revoked') {
        return sessionResponse({ error: 'Recording consent was revoked or changed for this live session.', code: 'recording_changed' }, 409);
      }
      if (coordinated.outcome === 'busy') {
        if (coordinated.job.state === 'failed') {
          return sessionResponse({ error: 'Processing this session\'s transcript failed. Choose Retry processing in Sessions, then retry this upload.' }, 409);
        }
        return sessionResponse({ error: 'Live session transcript is still processing; retry archiving audio shortly.' }, 503);
      }
      if (coordinated.outcome === 'already_archived') {
        if (coordinated.job.contentHash !== contentHash) {
          throw new SessionValidationError('This live session already has an archived recording');
        }
        return sessionResponse({ job: getSessionProcessingStore().publicJob(coordinated.job), sessionId: coordinated.job.sessionId, audioArchived: true }, 200);
      }
      if (coordinated.outcome === 'purged') {
        return sessionResponse(
          {
            ...(coordinated.job ? { job: getSessionProcessingStore().publicJob(coordinated.job), sessionId: coordinated.job.sessionId } : { sessionId: null }),
            audioArchived: false,
            reason: 'purged',
          },
          200,
        );
      }
      if (coordinated.outcome === 'attached' || coordinated.outcome === 'skipped_resolved') {
        return sessionResponse(
          {
            job: getSessionProcessingStore().publicJob(coordinated.job),
            sessionId: coordinated.job.sessionId,
            audioArchived: coordinated.outcome === 'attached',
            ...(coordinated.outcome === 'skipped_resolved' ? { reason: 'resolved' } : {}),
          },
          200,
        );
      }
      if (coordinated.outcome === 'no_existing_job') {
        throw new SessionValidationError('Live intake reservation unavailable');
      }
      reservation = coordinated.reservation;
    } else {
      reservation = getSessionProcessingStore().reserveIntake({ clientEmail: email, idempotencyKey, fingerprint, sessionId: existingId });
    }
    let session;
    if (existingId) {
      session = getSessionStore().get(email, reservation.sessionId);
      if (!session) throw new SessionNotFoundError('Session not found');
    } else {
      session = getSessionStore().create(email, { date: date!, title: title! }, reservation.sessionId);
    }
    const attachedRevision = getSessionProcessingStore().planAttachment(email, idempotencyKey, session.revision + 1, getSessionStore().hasAsset(reservation.assetId));
    session = getSessionStore().attachAudio(email, session.id, jobKind, file.name, bytes, attachedRevision - 1, reservation.assetId, recording.revision);
    const useWorkersAi = Boolean(liveSessionId) && liveTranscriptionEngine() === 'workers-ai';
    const record = getSessionProcessingStore().enqueue({
      clientEmail: email,
      sessionId: session.id,
      kind: jobKind,
      filename: file.name,
      mimeType: file.type,
      bytes,
      idempotencyKey,
      expectedRevision: attachedRevision,
      recordingRevision: recording.revision,
      audioLayout: layout,
      liveSessionId,
      recordingStartedAtMs: liveSessionId && Number.isSafeInteger(recordingStartedAtMs) && recordingStartedAtMs > 0
        ? recordingStartedAtMs : undefined,
      transcriptSource: useWorkersAi ? 'workers-ai' : 'openai',
      readyAfter: useWorkersAi ? Date.now() + liveTranscriptWaitMs() : null,
    });
    return sessionResponse({ job: getSessionProcessingStore().publicJob(record), sessionId: record.sessionId }, 201);
  } catch (error) { return sessionErrorResponse(error); }
};
