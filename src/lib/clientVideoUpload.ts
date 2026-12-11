/**
 * Browser half of a client message video (issue #278): read the clip's length,
 * then send its bytes to Cloudflare Stream over tus.
 *
 * The upload survives a dropped connection or a locked phone. Every failure
 * waits, asks Stream how many bytes it already holds (HEAD), and carries on
 * from there, so nothing is sent twice. It keeps trying while the page is open
 * and wakes early when the browser comes back online or the page is shown
 * again. Only a closed upload window (Stream answers 404/410) or a cancel ends it.
 * Aborting `signal` stops the request in flight and any wait before a retry at
 * once, so a client can pause a transfer stuck on a dead connection (issue #519).
 */

/** Stream wants chunks of at least 5 MiB, in multiples of 256 KiB. */
export const TUS_CHUNK_BYTES = 10 * 1024 * 1024;
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

export type TusResponse = { status: number; header: (name: string) => string | null };
export type TusSend = (request: {
  method: 'HEAD' | 'PATCH';
  url: string;
  headers: Record<string, string>;
  body?: Blob;
  onUploadProgress?: (loaded: number) => void;
  signal?: AbortSignal;
}) => Promise<TusResponse>;

export class UploadWindowClosedError extends Error {
  constructor() {
    super('The upload window for this video has closed. Send it again.');
    this.name = 'UploadWindowClosedError';
  }
}

export class UploadCancelledError extends Error {
  constructor() {
    super('Upload cancelled');
    this.name = 'UploadCancelledError';
  }
}

export type UploadState = { sent: number; total: number; waiting: boolean };

export async function tusUpload(options: {
  url: string;
  file: Blob;
  onState?: (state: UploadState) => void;
  signal?: AbortSignal;
  send?: TusSend;
  /** Resolves after the delay, or sooner when it is worth trying again. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  chunkBytes?: number;
}) {
  const send = options.send ?? xhrSend;
  const wait = options.wait ?? waitForRetry;
  const chunkBytes = options.chunkBytes ?? TUS_CHUNK_BYTES;
  const total = options.file.size;
  const report = (sent: number, waiting = false) => options.onState?.({ sent: Math.min(sent, total), total, waiting });
  const tus = { 'Tus-Resumable': '1.0.0' };
  let failures = 0;
  let offset = 0;
  report(0);

  while (true) {
    if (options.signal?.aborted) throw new UploadCancelledError();
    try {
      const head = await send({ method: 'HEAD', url: options.url, headers: tus, signal: options.signal });
      if (head.status === 404 || head.status === 410) throw new UploadWindowClosedError();
      if (head.status < 200 || head.status >= 300) throw new Error(`Upload status check failed (${head.status})`);
      offset = readOffset(head, total);
      report(offset);
      while (offset < total) {
        if (options.signal?.aborted) throw new UploadCancelledError();
        const start = offset;
        const response = await send({
          method: 'PATCH',
          url: options.url,
          headers: { ...tus, 'Upload-Offset': String(start), 'Content-Type': 'application/offset+octet-stream' },
          body: options.file.slice(start, Math.min(total, start + chunkBytes)),
          onUploadProgress: (loaded) => report(start + loaded),
          signal: options.signal,
        });
        if (response.status === 404 || response.status === 410) throw new UploadWindowClosedError();
        if (response.status < 200 || response.status >= 300) throw new Error(`Upload chunk failed (${response.status})`);
        const next = readOffset(response, total);
        if (next <= start) throw new Error('Upload made no progress');
        offset = next;
        failures = 0;
        report(offset);
      }
      return;
    } catch (error) {
      if (error instanceof UploadWindowClosedError || error instanceof UploadCancelledError) throw error;
      if (options.signal?.aborted) throw new UploadCancelledError();
      report(offset, true);
      await wait(RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)], options.signal);
      failures += 1;
    }
  }
}

function readOffset(response: TusResponse, total: number) {
  const value = Number(response.header('Upload-Offset'));
  if (!Number.isSafeInteger(value) || value < 0 || value > total) throw new Error('Upload offset is invalid');
  return value;
}

/** XHR, not fetch, because only XHR reports upload progress inside a chunk. */
const xhrSend: TusSend = (request) => new Promise((resolve, reject) => {
  const xhr = new XMLHttpRequest();
  xhr.open(request.method, request.url);
  for (const [name, value] of Object.entries(request.headers)) xhr.setRequestHeader(name, value);
  if (request.onUploadProgress) xhr.upload.onprogress = (event) => request.onUploadProgress!(event.loaded);
  xhr.onload = () => resolve({ status: xhr.status, header: (name) => xhr.getResponseHeader(name) });
  xhr.onerror = () => reject(new Error('Network error'));
  xhr.ontimeout = () => reject(new Error('Upload timed out'));
  xhr.onabort = () => reject(new Error('Upload aborted'));
  // A stalled chunk on a dead connection must fail so the loop can resume.
  xhr.timeout = 120_000;
  // Before send() an abort fires no event, so an already-aborted request rejects here.
  if (request.signal?.aborted) { reject(new Error('Upload aborted')); return; }
  const abort = () => xhr.abort();
  request.signal?.addEventListener('abort', abort, { once: true });
  xhr.onloadend = () => request.signal?.removeEventListener('abort', abort);
  xhr.send(request.body ?? null);
});

function waitForRetry(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      window.removeEventListener('online', done);
      document.removeEventListener('visibilitychange', onVisible);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const onVisible = () => { if (document.visibilityState === 'visible') done(); };
    const timer = setTimeout(done, ms);
    window.addEventListener('online', done);
    document.addEventListener('visibilitychange', onVisible);
    signal?.addEventListener('abort', done);
    // An abort before the wait began fires no event.
    if (signal?.aborted) done();
  });
}

/** The clip's length in seconds, or null when the browser cannot read it (Stream still enforces the limit). */
export function readVideoDuration(file: Blob, timeoutMs = 8_000) {
  return new Promise<number | null>((resolve) => {
    const video = document.createElement('video');
    const objectUrl = URL.createObjectURL(file);
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(objectUrl);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    video.preload = 'metadata';
    video.muted = true;
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null);
    video.onerror = () => finish(null);
    video.src = objectUrl;
  });
}

/**
 * What a video message was first sent with: its note and where it went. A
 * resume replays exactly this, so the server sees the message it stored, even
 * after the first video in a new conversation has opened that conversation
 * (issue #518).
 */
import { brandingFromDocument, readStorageWithLegacy, storageKey } from './coachBranding';

export type VideoIntent = { body: string; conversationId?: string; workoutDate?: string; occurrenceId?: string; notify?: boolean };

/**
 * A video whose upload has not finished, remembered so picking the same file
 * again after a reload resumes it instead of starting a new message. `owner`
 * is the Communication endpoint it went through and the account it belongs
 * to; `threadId` is the conversation the message landed in, once known. An
 * entry lasts until the upload finishes or its two-hour window closes.
 */
export type PendingUpload = { owner: string; fingerprint: string; messageId: string; intent: VideoIntent; threadId?: string; savedAt: number };

const RESUME_SUFFIX = 'video-uploads:v2';
const resumeKey = () => storageKey(RESUME_SUFFIX, brandingFromDocument());
const RESUME_WINDOW_MS = 2 * 60 * 60 * 1000;

export function fileFingerprint(file: File) {
  return `${file.name}:${file.size}:${file.lastModified}:${file.type}`;
}

/**
 * Whether a send from `intent` continues the pending message: from the
 * conversation it went to or opened (a new one is `message:<id>`, so it is
 * known even when the first answer was lost), or, with no conversation open,
 * from the same workout and exercise; with no note or the note it was first
 * sent with; and with the same email choice, since the stored message carries it.
 */
export function continuesUpload(entry: Pick<PendingUpload, 'messageId' | 'intent' | 'threadId'>, intent: VideoIntent) {
  return (intent.body === '' || intent.body === entry.intent.body)
    && Boolean(intent.notify) === Boolean(entry.intent.notify)
    && (intent.conversationId
      ? [entry.intent.conversationId, entry.threadId, `message:${entry.messageId}`].includes(intent.conversationId)
      : !entry.intent.conversationId && (entry.intent.workoutDate ?? '') === (intent.workoutDate ?? '') && (entry.intent.occurrenceId ?? '') === (intent.occurrenceId ?? ''));
}

/**
 * The pending upload a send of this file should resume, or null for a fresh
 * message: the same owner and file, sent from where it continues that message.
 * Anything else is a new message, so a new note is never swapped for an old one.
 * The newest match wins. Cancel forgets an entry, so a cancelled send never comes back.
 */
export function matchPendingUpload(entries: PendingUpload[], owner: string, fingerprint: string, intent: VideoIntent) {
  return [...entries].reverse().find((entry) => entry.owner === owner && entry.fingerprint === fingerprint && continuesUpload(entry, intent)) ?? null;
}

function readResume(): PendingUpload[] {
  try {
    const parsed = JSON.parse(readStorageWithLegacy(localStorage, RESUME_SUFFIX, brandingFromDocument()) || '[]');
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry?.owner === 'string' && entry.intent && Date.now() - entry.savedAt < RESUME_WINDOW_MS) : [];
  } catch { return []; }
}

export function pendingUpload(owner: string, fingerprint: string, intent: VideoIntent) {
  return matchPendingUpload(readResume(), owner, fingerprint, intent);
}

/** Save a pending upload, or update it once its conversation is known. Keyed by message. */
export function rememberUpload(entry: Omit<PendingUpload, 'savedAt'>) {
  try {
    const entries = readResume();
    const previous = entries.find((item) => item.messageId === entry.messageId);
    // Keep the first save time: the server's upload window does not restart on a resume.
    const next: PendingUpload = { ...entry, threadId: entry.threadId ?? previous?.threadId, savedAt: previous?.savedAt ?? Date.now() };
    localStorage.setItem(resumeKey(), JSON.stringify([...entries.filter((item) => item.messageId !== entry.messageId), next].slice(-10)));
  } catch { /* Private browsing: resume after reload is unavailable, nothing else is. */ }
}

export function forgetUpload(messageId: string) {
  try { localStorage.setItem(resumeKey(), JSON.stringify(readResume().filter((entry) => entry.messageId !== messageId))); }
  catch { /* See rememberUpload. */ }
}
