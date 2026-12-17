import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { ClientSessionPreview, SessionDraft } from './sessionReview';
import { SessionValidationError, validateClientEmail, validateRevision, validateSessionId } from './sessionReview';
import { SessionConflictError, SessionNotFoundError, SessionStore } from './sessionStore';
import { SessionProcessingStore } from './sessionProcessing';
import { RECORDING_OFF_CODE, SessionRecordingDisabledError } from './sessionRecordingPreference';

export const SESSION_PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
export const MAX_SESSION_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;

let store: SessionStore | undefined;
let processingStore: SessionProcessingStore | undefined;

export function sessionDataDirectory(): string {
  return process.env.COACH_OS_SESSION_DATA_DIR || join(process.cwd(), '.session-data');
}

export function getSessionStore(): SessionStore {
  if (!store) store = new SessionStore(sessionDataDirectory());
  return store;
}

export function getSessionProcessingStore(): SessionProcessingStore {
  if (!processingStore) processingStore = new SessionProcessingStore(sessionDataDirectory());
  return processingStore;
}

export function listSessionSummaries(clientEmail: string) {
  const processing = getSessionProcessingStore();
  const latest = new Map<string, string>();
  for (const job of processing.list(clientEmail)) {
    if (!latest.has(job.sessionId)) latest.set(job.sessionId, job.state);
  }
  return getSessionStore().listSummaries(clientEmail, processing.activeSessionIds(clientEmail))
    .map(item => ({ ...item, processingState: latest.get(item.id) }));
}

/** Same rule as SessionSummary.deletable, for one session. */
export function isSessionDeletable(clientEmail: string, id: string): boolean {
  return !getSessionStore().hasPublicationAttempt(id) && !getSessionProcessingStore().activeSessionIds(clientEmail).has(id);
}

/**
 * Delete an unpublished draft with its versions, assets, audio, and finished jobs.
 * The jobs database stays locked across the session delete, so no upload or retry
 * can attach to the session while it is removed.
 */
export function deleteSessionDraft(clientEmail: string, id: string, expectedRevision: number): void {
  getSessionProcessingStore().deleteSessionJobs(clientEmail, id, () => getSessionStore().deleteDraft(clientEmail, id, expectedRevision));
}

/**
 * Delete a session's raw audio everywhere it is stored, and its transcript, keeping notes,
 * the recap and publication rows. Allowed after publication. Refuses while a job or upload
 * for the session is live.
 */
export function deleteSessionRecording(clientEmail: string, id: string, expectedRevision: number) {
  return getSessionProcessingStore().deleteSessionRecording(clientEmail, id, { transcripts: true },
    () => getSessionStore().deleteRecording(clientEmail, id, expectedRevision));
}

/** True when the request carries the native ingest token (`COACH_OS_SESSION_INGEST_TOKEN`). */
export function hasSessionIngestBearer(request: Request): boolean {
  const expected = process.env.COACH_OS_SESSION_INGEST_TOKEN;
  const authorization = request.headers.get('authorization');
  if (!expected || !authorization?.startsWith('Bearer ')) return false;
  const supplied = authorization.slice(7);
  const a = Buffer.from(expected); const b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function assertSessionWriteOrigin(request: Request): void {
  const incoming = new URL(request.url);
  const expected = process.env.COACH_OS_PUBLIC_ORIGIN || incoming.origin;
  if (request.headers.get('Origin') !== expected) {
    const error = new SessionValidationError('Forbidden: Origin mismatch');
    error.status = 403;
    throw error;
  }
}

export async function readSessionJson(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_JSON_BYTES) throw new SessionValidationError('Request body is too large');
  const bytes = await readBoundedBody(request, MAX_JSON_BYTES);
  const text = new TextDecoder().decode(bytes);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new SessionValidationError('Request body must be valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SessionValidationError('Request body must be an object');
  return value as Record<string, unknown>;
}

export async function readBoundedBody(request: Request, maximum: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximum) {
        await reader.cancel();
        throw new SessionValidationError('Request body is too large');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

export async function readSessionFormData(request: Request, maximum: number): Promise<FormData> {
  const bytes = await readBoundedBody(request, maximum);
  const buffered = new Request(request.url, { method: 'POST', headers: request.headers, body: bytes });
  try { return await buffered.formData(); } catch { throw new SessionValidationError('Request body must be valid multipart form data'); }
}

export function sessionResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: SESSION_PRIVATE_HEADERS });
}

export function sessionErrorResponse(error: unknown): Response {
  if (error instanceof SessionValidationError || error instanceof SessionNotFoundError || error instanceof SessionConflictError) {
    // `recording_off` lets an uploader tell a refusal it must not retry from other 403s.
    return sessionResponse({ error: error.message, ...(error instanceof SessionRecordingDisabledError ? { code: RECORDING_OFF_CODE } : {}) }, error.status);
  }
  return sessionResponse({ error: 'Session request failed' }, 500);
}

export function sessionAndPreview(sessionStore: SessionStore, clientEmail: string, id: string) {
  const preview = sessionStore.clientPreview(clientEmail, id);
  if (!preview) throw new SessionNotFoundError('Session not found');
  const session = sessionStore.get(clientEmail, id)!;
  const deletable = isSessionDeletable(clientEmail, id);
  return { session, preview, deletable } satisfies { session: ReturnType<SessionStore['get']>; preview: ClientSessionPreview; deletable: boolean };
}

export function parseSessionIdentity(value: Record<string, unknown>): { email: string; id: string; revision: number } {
  return { email: validateClientEmail(value.email), id: validateSessionId(value.id), revision: validateRevision(value.revision) };
}

export function requireDraft(value: unknown): SessionDraft {
  if (!value || typeof value !== 'object') throw new SessionValidationError('draft is required');
  return value as SessionDraft;
}
