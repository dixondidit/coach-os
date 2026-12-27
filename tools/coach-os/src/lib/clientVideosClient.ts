/**
 * The caller's side of `client:videos` (issue #78): what an agent uses to go
 * through client videos and mark where the movement starts. It talks only to
 * Coach OS routes that leave messages unread. `fetch` and the wait are passed
 * in, so tests run it against the real route handlers with no network.
 */
import { createWriteStream, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { VideoMarks } from '../../../../src/lib/videoMarks';
import { clientVideoArchivePath } from './clientVideoArchive';
import type { MarkedReviewVideo } from './reviewVideos';
import type { AgendaConnection } from './sessionAgendaClient';

export type VideosDeps = {
  fetch: typeof fetch;
  connection: AgendaConnection;
  /** This machine's `<session data dir>/client-videos`, which holds the archive when Coach OS runs here. */
  videosDir: string;
  /** Between asks while Stream builds the MP4. */
  wait?: () => Promise<void>;
};
export type VideoRef = { email: string; messageId: string };

const ARCHIVE_ATTEMPTS = 200;
const DOWNLOAD_TIMEOUT_MS = 55 * 60_000;

async function send(deps: VideosDeps, path: string, query: Record<string, string>, init: RequestInit = {}): Promise<Response> {
  const url = new URL(path, deps.connection.target);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  const response = await deps.fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'error', ...init }).catch((error: unknown) => {
    throw new Error(`Could not reach Coach OS at ${deps.connection.target}: ${error instanceof Error ? error.message : String(error)}`);
  });
  if (response.ok) return response;
  const payload = await response.json().catch(() => null) as { error?: unknown } | null;
  throw new Error(typeof payload?.error === 'string' ? payload.error : `${path} answered ${response.status}`);
}

const post = (deps: VideosDeps, { email, messageId }: VideoRef, action: 'archive' | 'marks', body: object) =>
  send(deps, `/api/client-communication/videos/${encodeURIComponent(messageId)}/${action}`, { email }, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: deps.connection.origin }, body: JSON.stringify(body),
  });

function fileAt(path: string | null): string | null {
  return path && statSync(path, { throwIfNoEntry: false })?.size ? resolve(path) : null;
}

/** Where this machine already has the video, or null. */
function localPath(deps: VideosDeps, { email, messageId }: VideoRef, saveTo?: string): string | null {
  return fileAt(clientVideoArchivePath(deps.videosDir, email, messageId)) ?? (saveTo ? fileAt(savedPath(saveTo, messageId)) : null);
}
const savedPath = (saveTo: string, messageId: string) => join(saveTo, `${messageId.toLowerCase()}.mp4`);

/** Videos waiting for review, newest first; `path` is the local copy when this machine has one. */
export async function listVideos(deps: VideosDeps, email?: string) {
  const response = await send(deps, '/api/client-videos', { filter: 'review', ...(email ? { email } : {}) });
  const { videos, hasMore } = await response.json() as { videos: MarkedReviewVideo[]; hasMore: boolean };
  return { videos: videos.map(video => ({ ...video, path: localPath(deps, { email: video.clientEmail, messageId: video.messageId }) })), hasMore };
}

/**
 * Makes sure Coach OS has archived the video, and says where the file is here.
 * On a machine that is not the Coach OS host, `saveTo` names a folder to copy
 * it into; without it that is an error, since there is no local path to give.
 */
export async function archiveVideo(deps: VideosDeps, ref: VideoRef, options: { saveTo?: string; dryRun?: boolean } = {}) {
  if (!clientVideoArchivePath(deps.videosDir, ref.email, ref.messageId)) throw new Error('Give a client email and a message id from `list`');
  const existing = localPath(deps, ref, options.saveTo);
  if (existing) return { action: 'none' as const, path: existing, ...(options.dryRun ? { dryRun: true } : {}) };
  if (options.dryRun) return { action: 'archive' as const, path: null, dryRun: true };
  for (let attempt = 1; (await (await post(deps, ref, 'archive', {})).json() as { status: string }).status !== 'archived'; attempt += 1) {
    if (attempt === ARCHIVE_ATTEMPTS) throw new Error('Stream is still preparing the video. Try again in a few minutes.');
    await (deps.wait?.() ?? new Promise(done => setTimeout(done, 3000)));
  }
  const archived = localPath(deps, ref);
  if (archived) return { action: 'archived' as const, path: archived };
  if (!options.saveTo) throw new Error('Coach OS has archived this video, but on another machine. Run this there, or pass --save-to DIR for a copy here.');
  await mkdir(options.saveTo, { recursive: true, mode: 0o700 });
  const path = savedPath(options.saveTo, ref.messageId);
  const partial = `${path}.${process.pid}.part`;
  try {
    const { body } = await send(deps, `/api/client-communication/videos/${encodeURIComponent(ref.messageId)}/archive`, { email: ref.email }, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    await pipeline(Readable.fromWeb(body as unknown as NodeReadableStream), createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
    await rename(partial, path);
  } finally { await rm(partial, { force: true }); }
  return { action: 'saved' as const, path: resolve(path) };
}

/** Sets an agent's marks, replacing any an agent set before. `null` clears them. Refused where the coach has set the marks. */
export async function markVideo(deps: VideosDeps, ref: VideoRef, marks: { startMs: number; endMs: number | null } | null, dryRun = false) {
  const response = await post(deps, ref, 'marks', { ...(marks ? { action: 'set', ...marks } : { action: 'clear' }), setBy: 'agent', dryRun });
  const stored = (await response.json() as { marks: VideoMarks | null }).marks;
  return { action: marks ? 'set' as const : 'clear' as const, ...ref, marks: stored, ...(dryRun ? { dryRun: true } : {}) };
}
