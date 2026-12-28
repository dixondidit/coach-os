/**
 * The caller's side of `client:videos` (issue #78): what an agent uses to go
 * through client videos, mark where the movement starts, suggest stills
 * (issue #84), grab them for a reply draft and write review briefs (issue #85). It talks only to
 * Coach OS routes that leave messages unread. `fetch` and the wait are passed
 * in, so tests run it against the real route handlers with no network.
 */
import { randomUUID } from 'node:crypto';
import { createWriteStream, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { compareGeometry, defaultCompareLayout, frameTimeLabel, MARKUP_MAX_FRAMES } from '../../../../src/lib/frameMarkup';
import type { ReplyDraftFrame, ReplyDraftPanel } from '../../../../src/lib/replyDrafts';
import type { BriefSource, VideoBrief } from '../../../../src/lib/videoBriefs';
import type { VideoMarks } from '../../../../src/lib/videoMarks';
import { MAX_SUGGESTED_STILLS, type VideoSuggestion } from '../../../../src/lib/videoSuggestions';
import type { DraftStills } from './clientDraftsClient';
import { clientVideoArchivePath } from './clientVideoArchive';
import type { MarkedReviewVideo } from './reviewVideos';
import type { AgendaConnection } from './sessionAgendaClient';
import type { BriefInput } from './videoBriefStore';
import { evenlySpaced, frameOnScreen, grabFrame, readVideoFrames, saveContactSheet, saveFrame, type VideoFrames } from './videoFrames';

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

const post = (deps: VideosDeps, { email, messageId }: VideoRef, action: 'archive' | 'marks' | 'suggestions' | 'brief', body: object) =>
  send(deps, `/api/client-communication/videos/${encodeURIComponent(messageId)}/${action}`, { email }, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: deps.connection.origin }, body: JSON.stringify(body),
  });

function fileAt(path: string | null): string | null {
  return path && statSync(path, { throwIfNoEntry: false })?.size ? resolve(path) : null;
}

/** Where this machine already has the video, or null. */
function localPath(deps: VideosDeps, { email, messageId }: VideoRef, saveTo?: string): string | null {
  return fileAt(clientVideoArchivePath(deps.videosDir, email, messageId)) ?? (saveTo ? fileAt(clientVideoArchivePath(saveTo, email, messageId)) : null);
}

/** Videos waiting for review, in the order to answer them: a direct question, reported pain, then the longest wait. `path` is the local copy when this machine has one. */
export async function listVideos(deps: VideosDeps, email?: string) {
  const response = await send(deps, '/api/client-videos', { filter: 'review', ...(email === undefined ? {} : { email }) });
  const { videos, hasMore } = await response.json() as { videos: MarkedReviewVideo[]; hasMore: boolean };
  return { videos: videos.map(video => ({ ...video, path: localPath(deps, { email: video.clientEmail, messageId: video.messageId }) })), hasMore };
}

/**
 * Makes sure Coach OS has archived the video, and says where the file is here.
 * On a machine that is not the Coach OS host, `saveTo` names a folder to copy
 * it into, under the client's email; without it that is an error, since there is no local path to give.
 */
export async function archiveVideo(deps: VideosDeps, ref: VideoRef, options: { saveTo?: string; dryRun?: boolean } = {}) {
  const savedPath = clientVideoArchivePath(options.saveTo ?? deps.videosDir, ref.email, ref.messageId);
  if (!savedPath) throw new Error('Give a client email and a message id from `list`');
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
  await mkdir(dirname(savedPath), { recursive: true, mode: 0o700 });
  const partial = `${savedPath}.${process.pid}.part`;
  try {
    const { body } = await send(deps, `/api/client-communication/videos/${encodeURIComponent(ref.messageId)}/archive`, { email: ref.email }, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    await pipeline(Readable.fromWeb(body as unknown as NodeReadableStream), createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
    await rename(partial, savedPath);
  } finally { await rm(partial, { force: true }); }
  return { action: 'saved' as const, path: resolve(savedPath) };
}

/** Sets an agent's marks, replacing any an agent set before. `null` clears them. Refused where the coach has set the marks. */
export async function markVideo(deps: VideosDeps, ref: VideoRef, marks: { startMs: number; endMs: number | null } | null, dryRun = false) {
  const response = await post(deps, ref, 'marks', { ...(marks ? { action: 'set', ...marks } : { action: 'clear' }), setBy: 'agent', dryRun });
  const stored = (await response.json() as { marks: VideoMarks | null }).marks;
  return { action: marks ? 'set' as const : 'clear' as const, ...ref, marks: stored, ...(dryRun ? { dryRun: true } : {}) };
}

/** The archive copy on this machine, made first when it is not here, and its frames. */
async function openVideo(deps: VideosDeps, ref: VideoRef, saveTo?: string) {
  const { path } = await archiveVideo(deps, ref, { saveTo });
  return { path, frames: await readVideoFrames(path!) };
}

/**
 * Writes one JPEG of `count` frames evenly spaced across the movement: from the
 * marks when the video has them, else the whole video. Each tile shows its time.
 */
export async function contactSheet(deps: VideosDeps, ref: VideoRef, options: { out: string; count?: number; start?: number; end?: number; saveTo?: string }) {
  const { path, frames } = await openVideo(deps, ref, options.saveTo);
  const { marks } = await (await send(deps, `/api/client-communication/videos/${encodeURIComponent(ref.messageId)}/marks`, { email: ref.email })).json() as { marks: VideoMarks | null };
  const start = options.start ?? (marks?.startMs ?? 0) / 1000;
  const markedEnd = marks?.endMs != null && marks.endMs / 1000 > start ? marks.endMs / 1000 : frames.end;
  const end = options.end ?? markedEnd;
  if (end <= start) throw new Error('The end must come after the start');
  const picked = evenlySpaced(frames, start, end, options.count ?? 24);
  const sheet = resolve(join(options.out, `${ref.messageId.toLowerCase()}-sheet.jpg`));
  await saveContactSheet(path!, frames, picked, sheet);
  return { ...ref, path: sheet, start, end: Math.min(end, frames.end), framesPerSecond: Math.round(100 * frames.starts.length / (frames.end - frames.starts[0])) / 100, times: picked.map(({ seconds }) => seconds) };
}

/** Writes the frame at each time at the video's own size. */
export async function fullFrames(deps: VideosDeps, ref: VideoRef, times: number[], options: { out: string; saveTo?: string }) {
  const { path, frames } = await openVideo(deps, ref, options.saveTo);
  const picked = times.map(time => frameOnScreen(frames, time));
  const saved = [];
  for (const frame of picked) {
    const to = resolve(join(options.out, `${ref.messageId.toLowerCase()}-${frame.seconds.toFixed(3)}s.jpg`));
    await saveFrame(path!, frames, frame, to);
    saved.push({ time: frame.seconds, path: to });
  }
  return { ...ref, frames: saved };
}

/** One still, or two to compare, in seconds. */
export type StillTimes = [number] | [number, number];
export type StillIdea = { times: StillTimes; reason: string };

/** The frames on screen at a still's times, earliest first. */
function framesOf(frames: VideoFrames, times: StillTimes) {
  const picked = times.map(time => frameOnScreen(frames, time)).sort((a, b) => a.index - b.index);
  if (picked[0].index === picked[1]?.index) throw new Error('A pair needs two different frames');
  return picked;
}
const timeMsOf = ({ seconds }: { seconds: number }) => Math.round(seconds * 1000);

/**
 * Suggests stills for the coach, replacing what an agent suggested before.
 * Each time is checked against the archive copy, which is what the coach's
 * browser plays, and moved to the middle of its frame. What the coach has
 * dismissed is not suggested again, and is listed in `skipped`.
 */
export async function suggestStills(deps: VideosDeps, ref: VideoRef, ideas: StillIdea[], options: { saveTo?: string; dryRun?: boolean } = {}) {
  if (ideas.reduce((sum, { times }) => sum + times.length, 0) > MAX_SUGGESTED_STILLS) throw new Error(`Suggest up to ${MAX_SUGGESTED_STILLS} stills for one video. A pair counts as two`);
  if (options.dryRun && !localPath(deps, ref, options.saveTo)) throw new Error('This video is not on this machine yet. Run archive first');
  const { frames } = await openVideo(deps, ref, options.saveTo);
  const suggestions = ideas.map(({ times, reason }) => {
    return { timesMs: framesOf(frames, times).map(timeMsOf), reason, frameSeconds: frames.frameSeconds };
  });
  const response = await post(deps, ref, 'suggestions', { action: 'suggest', suggestions, dryRun: options.dryRun === true });
  const stored = await response.json() as { suggestions: VideoSuggestion[]; skipped: string[] };
  return { action: 'suggest' as const, ...ref, ...stored, ...(options.dryRun ? { dryRun: true } : {}) };
}

/**
 * Grabs stills for a reply draft, as Mark up itself would: the picture at the
 * video's own size, named by the middle of its frame, and a pair as one compare
 * still. Nothing is saved until `writeDraft` is given them.
 */
export async function grabStills(deps: VideosDeps, ref: VideoRef, stills: StillTimes[], options: { saveTo?: string; dryRun?: boolean } = {}): Promise<DraftStills> {
  if (stills.length > MARKUP_MAX_FRAMES) throw new Error(`A reply carries up to ${MARKUP_MAX_FRAMES} stills. A pair is one still`);
  if (options.dryRun && !localPath(deps, ref, options.saveTo)) throw new Error('This video is not on this machine yet. Run client:videos archive first');
  const { path, frames } = await openVideo(deps, ref, options.saveTo);
  const picked = stills.map(times => framesOf(frames, times)).sort(([a], [b]) => a.index - b.index);
  const indexes = picked.flat().map(({ index }) => index);
  if (new Set(indexes).size < indexes.length) throw new Error('Two of these stills are the same frame');
  const pictures = new Map<string, Blob>();
  const grabbed: ReplyDraftFrame[] = [];
  for (const still of picked) {
    const panels: ReplyDraftPanel[] = [];
    for (const frame of still) {
      const { png, width, height } = await grabFrame(path!, frames, frame);
      const image = randomUUID();
      pictures.set(image, new Blob([new Uint8Array(png)], { type: 'image/png' }));
      panels.push({ timeMs: timeMsOf(frame), label: `Still at ${frameTimeLabel(timeMsOf(frame) / 1000)}`, width, height, image });
    }
    const [{ image, width, height }] = panels;
    const timeMs = timeMsOf(still[0]);
    if (panels.length === 1) { grabbed.push({ timeMs, width, height, shapes: [], image, compare: null }); continue; }
    const layout = defaultCompareLayout(panels);
    const size = compareGeometry(panels, layout);
    grabbed.push({ timeMs, width: size.width, height: size.height, shapes: [], image: null, compare: { layout, panels } });
  }
  return { frames: grabbed, pictures };
}

/** Takes back what an agent suggested. */
export async function withdrawStills(deps: VideosDeps, ref: VideoRef, dryRun = false) {
  const { suggestions } = await (await post(deps, ref, 'suggestions', { action: 'withdraw', dryRun })).json() as { suggestions: VideoSuggestion[] };
  return { action: 'withdraw' as const, ...ref, suggestions, ...(dryRun ? { dryRun: true } : {}) };
}

/** What a review brief is written from. Refused unless this coach has turned briefs on. */
export async function briefSource(deps: VideosDeps, ref: VideoRef): Promise<BriefSource> {
  return await (await send(deps, `/api/client-communication/videos/${encodeURIComponent(ref.messageId)}/brief`, { email: ref.email, for: 'agent' })).json() as BriefSource;
}

export type BriefIdeas = Pick<BriefInput, 'question' | 'pain' | 'exercise'> & { reps: number[]; checks: { seconds: number; place: string }[] };

/**
 * Writes the review brief of a video, replacing the one there. Times are
 * checked against the archive copy and moved to the middle of their frame, like
 * stills. What the coach has dismissed is not shown again. `streamUid` names
 * the footage the agent read, so its times never land on a replacement.
 */
export async function writeBrief(deps: VideosDeps, ref: VideoRef, streamUid: string, { reps, checks, ...rest }: BriefIdeas, options: { saveTo?: string; dryRun?: boolean } = {}) {
  let toMs = (seconds: number) => Math.round(seconds * 1000);
  if (reps.length || checks.length) {
    // Asked first, so with briefs off nothing is archived for one.
    if ((await briefSource(deps, ref)).streamUid !== streamUid) throw new Error('This video is not the footage the brief was written from. Run facts again');
    if (options.dryRun && !localPath(deps, ref, options.saveTo)) throw new Error('This video is not on this machine yet. Run archive first');
    const { frames } = await openVideo(deps, ref, options.saveTo);
    toMs = seconds => Math.round(frameOnScreen(frames, seconds).seconds * 1000);
  }
  const brief: BriefInput = { ...rest, repsMs: reps.map(toMs), checks: checks.map(({ seconds, place }) => ({ timeMs: toMs(seconds), place })) };
  const stored = await (await post(deps, ref, 'brief', { action: 'write', streamUid, brief, dryRun: options.dryRun === true })).json() as { brief: VideoBrief | null; dismissed: boolean };
  return { action: 'brief' as const, ...ref, ...stored, ...(options.dryRun ? { dryRun: true } : {}) };
}
