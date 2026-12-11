import { createWriteStream } from 'node:fs';
import { link, mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

/**
 * The Coach OS copy of client message videos (issue #278). Cloudflare Stream
 * deletes each video 90 days after upload; this job copies every ready video
 * to `<session data dir>/client-videos/<client email>/<messageId>.mp4` first,
 * so the nightly offsite backup holds it and Coach OS can still play it.
 * Nothing here ever deletes an archive copy.
 */

export const CLIENT_VIDEOS_DIRNAME = 'client-videos';
export const ARCHIVE_STATUS_FILENAME = 'archive-status.json';

const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@/\\]+@[^\s@/\\]+\.[^\s@/\\]+$/;
const API_TIMEOUT_MS = 30_000;
// Stream's signed download URL lives an hour; a several-hundred-MB clip must finish inside it.
const DOWNLOAD_TIMEOUT_MS = 55 * 60_000;

export function isClientVideoMessageId(value: unknown): value is string {
  return typeof value === 'string' && MESSAGE_ID.test(value);
}

/** Lowercased client email that is safe to use as one directory name, or null. */
export function clientVideoEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email) || email.includes('..')) return null;
  return email;
}

export function resolveSessionDataDir(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return env.COACH_OS_SESSION_DATA_DIR?.trim() || join(cwd, '.session-data');
}

export function clientVideosDir(sessionDataDir = resolveSessionDataDir()): string {
  return join(sessionDataDir, CLIENT_VIDEOS_DIRNAME);
}

/** Where one archived video lives, or null when the email or message id is not safe. */
export function clientVideoArchivePath(videosDir: string, email: unknown, messageId: unknown): string | null {
  const safeEmail = clientVideoEmail(email);
  if (!safeEmail || !isClientVideoMessageId(messageId)) return null;
  return join(videosDir, safeEmail, `${messageId.toLowerCase()}.mp4`);
}

export type ByteRange = { start: number; end: number };

/**
 * One `Range: bytes=` request against a file of `size` bytes. `null` means
 * serve the whole file (no header, or a form this route does not split, such
 * as several ranges); `'unsatisfiable'` means answer 416.
 */
export function parseByteRange(header: string | null, size: number): ByteRange | null | 'unsatisfiable' {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, first, last] = match;
  if (!first && !last) return null;
  if (size === 0) return 'unsatisfiable';
  if (!first) {
    const suffix = Number(last);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size) return 'unsatisfiable';
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  if (end < start) return 'unsatisfiable';
  return { start, end };
}

export type ArchiveListItem = {
  messageId: string;
  clientEmail: string;
  /** Whose video: the client's form check, or the coach's reply (issue #287). Archived alike. */
  sender?: 'coach' | 'client';
  status: string;
  readyAt: number | null;
  scheduledDeletionAt: number;
  archivedAt: number | null;
  durationSeconds: number | null;
  sizeBytes: number;
  conversationTitle: string;
};

export type ArchiveRunStatus = { lastRunAt: string; archived: number; pending: number; failed: number; error?: string };

export type ArchiveVideoOutcome =
  | { messageId: string; result: 'archived'; sizeBytes: number; resumed: boolean }
  | { messageId: string; result: 'pending'; percentComplete: number | null }
  | { messageId: string; result: 'failed'; error: string };

export type ArchiveRunResult = ArchiveRunStatus & { outcomes: ArchiveVideoOutcome[] };

/** All archiving needs to know about one video: whose it is and which message carries it. */
export type ArchiveVideoRef = Pick<ArchiveListItem, 'messageId' | 'clientEmail'>;

export type ArchiveOptions = {
  /** The main app's origin, COACH_OS_LIBRARY_API_URL. */
  apiUrl: string;
  /** Cloudflare Access service-token headers. */
  headers: Record<string, string>;
  /** `<session data dir>/client-videos`. */
  videosDir: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
};

class ArchiveRequestError extends Error {}

/**
 * One Worker request with the service token. Every write carries a JSON body,
 * even an empty one: the Worker's Astro CSRF guard treats a POST without a
 * content type as a form post and refuses it without a matching Origin, which
 * this job never sends. That 403 ("Cross-site POST form submissions are
 * forbidden") was what every hourly run's `archive-source` call got.
 */
async function apiJson(options: ArchiveOptions, path: string, init: RequestInit = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const write = Boolean(init.method) && init.method !== 'GET';
  const response = await fetchImpl(new URL(path, options.apiUrl), {
    ...init,
    ...(write ? { body: init.body ?? '{}' } : {}),
    headers: { ...options.headers, ...(write ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
    redirect: 'error',
  });
  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    const detail = typeof payload?.error === 'string' ? payload.error : response.statusText;
    throw new ArchiveRequestError(`${init.method || 'GET'} ${path} answered ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  if (!payload) throw new ArchiveRequestError(`${init.method || 'GET'} ${path} returned no JSON`);
  return payload;
}

async function existingSize(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/**
 * Stream the MP4 to a temporary file beside its final name, then publish it
 * under that name without replacing anything already there: the hourly job
 * and an on-demand download can overlap, and whichever publishes first keeps
 * its copy while the other discards its own, so the archive copy is written
 * once. (Only an empty file, which is nobody's copy, is replaced.)
 */
async function download(options: ArchiveOptions, url: string, finalPath: string, messageId: string): Promise<number> {
  const fetchImpl = options.fetch ?? fetch;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || !response.body) throw new ArchiveRequestError(`MP4 download answered ${response.status}`);
  const temporary = join(dirname(finalPath), `.${messageId}.${process.pid}.${options.now?.() ?? Date.now()}.part`);
  try {
    await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    const size = await existingSize(temporary);
    if (size <= 0) throw new ArchiveRequestError('MP4 download was empty');
    const expected = Number(response.headers.get('Content-Length'));
    if (expected > 0 && size !== expected) throw new ArchiveRequestError(`MP4 download was cut short (${size} of ${expected} bytes)`);
    try {
      await link(temporary, finalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const kept = await existingSize(finalPath);
      if (kept > 0) {
        await unlink(temporary);
        return kept;
      }
      await rename(temporary, finalPath);
      return size;
    }
    await unlink(temporary);
    return size;
  } catch (error) {
    // Only this run's own partial file is removed; an archive copy never is.
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function recordArchived(options: ArchiveOptions, messageId: string, sizeBytes: number) {
  await apiJson(options, `/api/admin/communication/videos/${encodeURIComponent(messageId)}/archived`, { method: 'POST', body: JSON.stringify({ sizeBytes }) });
}

export async function archiveClientVideo(options: ArchiveOptions, video: ArchiveVideoRef): Promise<ArchiveVideoOutcome> {
  const messageId = String(video.messageId);
  const finalPath = clientVideoArchivePath(options.videosDir, video.clientEmail, video.messageId);
  if (!finalPath) return { messageId, result: 'failed', error: 'unsafe client email or message id' };
  try {
    await mkdir(dirname(finalPath), { recursive: true, mode: 0o700 });
    // A run that died after writing the file but before recording it resumes here.
    const kept = await existingSize(finalPath);
    if (kept > 0) {
      await recordArchived(options, messageId, kept);
      return { messageId, result: 'archived', sizeBytes: kept, resumed: true };
    }
    const source = await apiJson(options, `/api/admin/communication/videos/${encodeURIComponent(messageId)}/archive-source`, { method: 'POST' });
    // The caller names the client; the Worker names the owner. A video is never
    // copied into, or recorded as archived under, another client's folder.
    if (clientVideoEmail(source.clientEmail) !== clientVideoEmail(video.clientEmail)) {
      return { messageId, result: 'failed', error: 'video belongs to another client' };
    }
    if (source.status === 'inprogress') {
      return { messageId, result: 'pending', percentComplete: typeof source.percentComplete === 'number' ? source.percentComplete : null };
    }
    if (source.status !== 'ready' || typeof source.url !== 'string') {
      return { messageId, result: 'failed', error: `Stream download status is ${String(source.status)}` };
    }
    const sizeBytes = await download(options, source.url, finalPath, messageId);
    await recordArchived(options, messageId, sizeBytes);
    return { messageId, result: 'archived', sizeBytes, resumed: false };
  } catch (error) {
    return { messageId, result: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

const inFlight = new Map<string, Promise<ArchiveVideoOutcome>>();

/**
 * Archive one video now, for a download or frame grab that cannot wait for the
 * hourly job (issue #288). The same archive step as the job, so a video is
 * either archived by whichever ran first or by this call, never twice: calls
 * for the same video in this process share one run, and a run that outlives
 * `waitMs` carries on while the caller hears `pending` and asks again.
 */
export async function ensureClientVideoArchived(options: ArchiveOptions, video: ArchiveVideoRef, { waitMs }: { waitMs?: number } = {}): Promise<ArchiveVideoOutcome> {
  const key = clientVideoArchivePath(options.videosDir, video.clientEmail, video.messageId) ?? `invalid:${String(video.messageId)}`;
  let run = inFlight.get(key);
  if (!run) {
    run = archiveClientVideo(options, video).finally(() => inFlight.delete(key));
    inFlight.set(key, run);
  }
  if (waitMs === undefined) return run;
  let timer: NodeJS.Timeout | undefined;
  const stillRunning = new Promise<ArchiveVideoOutcome>(resolve => {
    timer = setTimeout(() => resolve({ messageId: String(video.messageId), result: 'pending', percentComplete: null }), waitMs);
  });
  try { return await Promise.race([run, stillRunning]); }
  finally { clearTimeout(timer); }
}

/**
 * The file name a download of an archived video is saved under. The hint comes
 * from what Coach OS shows for the message (client, date, exercise or title);
 * only letters, digits and hyphens survive, and the message id stands in when
 * nothing does.
 */
export function clientVideoDownloadFilename(hint: unknown, messageId: string): string {
  const slug = typeof hint === 'string' ? hint.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100).replace(/-+$/, '') : '';
  return `${slug || messageId.toLowerCase()}.mp4`;
}

async function writeStatus(videosDir: string, status: ArchiveRunStatus) {
  await mkdir(videosDir, { recursive: true, mode: 0o700 });
  const path = join(videosDir, ARCHIVE_STATUS_FILENAME);
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/**
 * One archive run: list every ready, unarchived video and copy each one.
 * `inprogress` downloads are left for the next run. One video's failure never
 * stops the others. The counts land in `client-videos/archive-status.json`.
 */
export async function archiveClientVideos(options: ArchiveOptions): Promise<ArchiveRunResult> {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const lastRunAt = new Date(now()).toISOString();
  let videos: ArchiveListItem[];
  try {
    const payload = await apiJson(options, '/api/admin/communication/videos?filter=unarchived');
    if (!Array.isArray(payload.videos)) throw new ArchiveRequestError('The video list was not an array');
    videos = payload.videos as ArchiveListItem[];
  } catch (error) {
    const status: ArchiveRunStatus = { lastRunAt, archived: 0, pending: 0, failed: 0, error: `Listing videos failed: ${error instanceof Error ? error.message : String(error)}` };
    await writeStatus(options.videosDir, status);
    return { ...status, outcomes: [] };
  }

  const outcomes: ArchiveVideoOutcome[] = [];
  for (const video of videos) {
    const outcome = await archiveClientVideo({ ...options, now }, video);
    outcomes.push(outcome);
    if (outcome.result === 'failed') log(`failed ${outcome.messageId}: ${outcome.error}`);
    else if (outcome.result === 'pending') log(`pending ${outcome.messageId}: Stream is still preparing the MP4${outcome.percentComplete === null ? '' : ` (${outcome.percentComplete}%)`}`);
    else log(`archived ${outcome.messageId} (${outcome.sizeBytes} bytes${outcome.resumed ? ', file already on disk' : ''})`);
  }
  const status: ArchiveRunStatus = {
    lastRunAt,
    archived: outcomes.filter(item => item.result === 'archived').length,
    pending: outcomes.filter(item => item.result === 'pending').length,
    failed: outcomes.filter(item => item.result === 'failed').length,
  };
  await writeStatus(options.videosDir, status);
  return { ...status, outcomes };
}

export function archiveRunSummary(result: ArchiveRunStatus): string {
  if (result.error) return `Client video archive failed: ${result.error}`;
  return `Client video archive: ${result.archived} archived, ${result.pending} pending, ${result.failed} failed`;
}
