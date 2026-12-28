import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { stillFromSuggestion } from '../src/lib/videoSuggestions';
import { eraseLocalClient } from '../tools/coach-os/src/lib/clientErasure';
import { listDrafts, writeDraft } from '../tools/coach-os/src/lib/clientDraftsClient';
import { contactSheet, fullFrames, grabStills, listVideos, suggestStills, withdrawStills, type VideosDeps } from '../tools/coach-os/src/lib/clientVideosClient';
import { evenlySpaced, frameOnScreen, readVideoFrames, steadyFrame } from '../tools/coach-os/src/lib/videoFrames';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import * as draftsApi from '../tools/coach-os/src/pages/api/client-communication/drafts';
import { GET as marksGET } from '../tools/coach-os/src/pages/api/client-communication/videos/[messageId]/marks';
import { GET as suggestionsGET, POST as suggestionsPOST } from '../tools/coach-os/src/pages/api/client-communication/videos/[messageId]/suggestions';
import { GET as videosGET } from '../tools/coach-os/src/pages/api/client-videos';
import { NUMBERED, numberedFootage, numberShown } from './support/numbered-footage';

/**
 * Suggested stills, the frames an agent chooses them from (issue #84) and the
 * stills it puts in a reply draft,
 * through the real Coach OS route handlers and real FFmpeg. Every frame of the
 * synthetic footage carries its own number.
 */

const CLIENT = 'lifter@example.test';
const OTHER = 'other@example.test';
const WORKER = 'https://worker.example.test';
const origin = 'https://coachos.example.test';
const THIRTY = '00000000-0000-4000-8000-000000000030';
const SIXTY = '00000000-0000-4000-8000-000000000060';
const ref = { email: CLIENT, messageId: SIXTY };

const dataDir = await mkdtemp(join(tmpdir(), 'video-suggestions-'));
const videosDir = join(dataDir, 'client-videos');
const out = join(dataDir, 'out');
process.env.COACH_OS_SESSION_DATA_DIR = dataDir;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;
process.env.COACH_OS_LIBRARY_API_URL = WORKER;
await mkdir(join(videosDir, CLIENT), { recursive: true });
// H.264 with B-frames, as Stream's downloads are.
const mp4 = ['-c:v', 'libx264', '-bf', '2', '-f', 'mp4'];
const videos = [{ messageId: THIRTY, fps: 30 }, { messageId: SIXTY, fps: 60 }].map(video => ({ ...video, seconds: 3 as number | null, path: join(videosDir, CLIENT, `${video.messageId}.mp4`) }));
await Promise.all(videos.map(({ path, fps }) => numberedFootage(path, { fps, seconds: 3, codec: mp4 })));

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  assert.equal(`${url.origin}${url.pathname}`, `${WORKER}/api/admin/communication/videos`);
  const { email, messageId } = Object.fromEntries(url.searchParams);
  return Response.json({ hasMore: false, videos: videos.filter(video => email === CLIENT && (!messageId || video.messageId === messageId)).map(video => ({ messageId: video.messageId, clientEmail: CLIENT, conversationId: 'thread', conversationTitle: 'Video', note: '', sentAt: 0, durationSeconds: video.seconds })) });
}) as typeof fetch;
test.after(async () => {
  globalThis.fetch = realFetch;
  getSessionStore().close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Coach OS as `client:videos` reaches it. The archive copies are already on disk, so nothing else is asked for. */
const coachOs = (async (input: URL, init: RequestInit = {}) => {
  const request = new Request(`http://127.0.0.1:4322${input.pathname}${input.search}`, init);
  const [, messageId, action] = /^\/api\/client-communication\/videos\/([^/]+)\/(marks|suggestions)$/.exec(input.pathname) ?? [];
  const context = { request, url: new URL(request.url), params: { messageId } } as unknown as Parameters<typeof suggestionsPOST>[0];
  if (action === 'marks') { assert.equal(request.method, 'GET'); return marksGET(context); }
  if (action === 'suggestions') return request.method === 'POST' ? suggestionsPOST(context) : suggestionsGET(context);
  if (input.pathname === '/api/client-communication/drafts') return request.method === 'POST' ? draftsApi.POST(context) : draftsApi.GET(context);
  assert.equal(`${request.method} ${input.pathname}`, 'GET /api/client-videos');
  return videosGET(context);
}) as unknown as typeof fetch;
const deps: VideosDeps = { fetch: coachOs, connection: { target: origin, origin }, videosDir, wait: async () => undefined };
const dismiss = async (ids: string[]) => {
  const url = new URL(`${origin}/api/client-communication/videos/${SIXTY}/suggestions?email=${encodeURIComponent(CLIENT)}`);
  return coachOs(url as never, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'dismiss', ids }) });
};
const waiting = () => getSessionStore().videoSuggestions.list(CLIENT, SIXTY);
const still = (time: number, reason = 'bottom of a rep') => ({ times: [time] as [number], reason });

/** The numbers in the tiles of a picture, each `NUMBERED.width` wide with `gap` between. */
async function numbersIn(path: string, columns = 1, rows = 1, gap = 0) {
  const width = columns * (NUMBERED.width + gap) - gap, height = rows * (NUMBERED.height + gap) - gap;
  const { stdout } = await promisify(execFile)('ffmpeg', ['-v', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { encoding: 'buffer', maxBuffer: 1e8 });
  assert.equal(stdout.length, width * height, 'the picture is the size expected');
  return Array.from({ length: columns * rows }, (_, tile) => numberShown((x, y) =>
    stdout[(Math.floor(tile / columns) * (NUMBERED.height + gap) + Math.floor(y * NUMBERED.height)) * width + tile % columns * (NUMBERED.width + gap) + Math.floor(x * NUMBERED.width)]));
}

test('a time means the frame on screen then, given back as its middle, and one outside the video is refused', async () => {
  for (const { path, fps } of videos) {
    const frames = await readVideoFrames(path);
    assert.equal(frames.starts.length, fps * 3);
    assert.ok(Math.abs(frames.frameSeconds - 1 / fps) < 1e-4);
    for (const index of [0, 1, 47, fps * 3 - 1]) {
      // Just after it appears, and just before the next one does.
      for (const part of [0.05, 0.95]) assert.deepEqual(frameOnScreen(frames, (index + part) / fps), { index, seconds: Math.round((index + 0.5) / fps * 1000) / 1000 });
    }
    for (const outside of [3, 3.01, 90, -1]) assert.throws(() => frameOnScreen(frames, outside), /The video is 3\.00 seconds long/);
    assert.deepEqual(evenlySpaced(frames, 1, 2, 3).map(({ index }) => index), [fps, fps * 1.5, fps * 2]);
    assert.equal(evenlySpaced(frames, 0, 0.1, 50).length, fps / 10 + 1);
  }
  // A phone that drops to 30 fps halfway still gives a sheet spaced by the clock.
  const changing = { starts: [...Array.from({ length: 60 }, (_, index) => index / 60), ...Array.from({ length: 30 }, (_, index) => 1 + index / 30)], end: 2, frameSeconds: 2 / 90, offset: 0 };
  assert.deepEqual(evenlySpaced(changing, 0, 1.5, 4).map(({ index }) => index), [0, 30, 60, 75]);
  // No one frame length fits it. One dropped frame changes nothing.
  assert.equal(steadyFrame(changing.starts), null);
  assert.ok(Math.abs(steadyFrame(changing.starts.slice(0, 60).filter((_, index) => index !== 20))! - 1 / 60) < 1e-9);
});

test('full-size frames and the contact sheet show the frames their times say, across the movement marks', async () => {
  for (const { messageId, fps } of videos) {
    const { frames } = await fullFrames(deps, { email: CLIENT, messageId }, [0, 20.5 / fps, 2.999], { out });
    assert.deepEqual(await Promise.all(frames.map(async frame => (await numbersIn(frame.path))[0])), [0, 20, fps * 3 - 1]);
    assert.equal((await stat(frames[0].path)).mode & 0o777, 0o600);
  }
  await assert.rejects(fullFrames(deps, ref, [1, 3.5], { out }), /outside it/);

  const whole = await contactSheet(deps, ref, { out, count: 4 });
  assert.deepEqual([whole.start, whole.end, whole.framesPerSecond, whole.times.length], [0, 3, 60, 4]);
  getSessionStore().videoMarks.set(CLIENT, SIXTY, { startMs: 1000, endMs: 2000 }, { setBy: 'agent' });
  const sheet = await contactSheet(deps, ref, { out, count: 6 });
  assert.deepEqual([sheet.start, sheet.end], [1, 2]);
  const numbers = await numbersIn(sheet.path, 2, 3, 4);
  assert.deepEqual(numbers, [60, 72, 84, 96, 108, 120]);
  assert.deepEqual(numbers.map(number => Math.round((number + 0.5) / 60 * 1000) / 1000), sheet.times);
  assert.deepEqual((await contactSheet(deps, ref, { out, count: 2, start: 0.5, end: 0.7 })).times, [0.508, 0.708]);
});

test('an agent suggests up to 8 stills inside the video, and suggesting again replaces them without touching the reply draft', async () => {
  const drafts = () => getSessionStore().replyDrafts.list(CLIENT);
  const dry = await suggestStills(deps, ref, [still(1)], { dryRun: true });
  assert.deepEqual([dry.dryRun, dry.suggestions.length, waiting().length], [true, 1, 0]);

  const { suggestions } = await suggestStills(deps, ref, [still(2.01, 'bottom of rep 3'), { times: [2.5, 0.5], reason: 'first and last rep' }]);
  assert.deepEqual(suggestions.map(({ timesMs, reason }) => ({ timesMs, reason })), [{ timesMs: [508, 2508], reason: 'first and last rep' }, { timesMs: [2008], reason: 'bottom of rep 3' }]);
  assert.ok(Math.abs(suggestions[0].frameSeconds - 1 / 60) < 1e-4);
  assert.deepEqual((await listVideos(deps, CLIENT)).videos.find(video => video.messageId === SIXTY)?.suggestions, suggestions);

  const before = waiting();
  await assert.rejects(suggestStills(deps, ref, [still(1), still(3)]), /3\.00 seconds long; 3 is outside it/);
  await assert.rejects(suggestStills(deps, ref, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map(time => still(time)).concat({ times: [1, 2], reason: 'pair' } as never)), /up to 8 stills/);
  await assert.rejects(suggestStills(deps, ref, [{ times: [1, 1.001], reason: 'pair' }]), /two different frames/);
  await assert.rejects(suggestStills(deps, ref, [still(1), still(1.001)]), /same frame/);
  await assert.rejects(suggestStills(deps, ref, [still(1, 'x'.repeat(201))]), /at most 200/);
  // The route holds the same lines for a caller that skips the command.
  const direct = (timesMs: number[]) => coachOs(new URL(`${origin}/api/client-communication/videos/${SIXTY}/suggestions?email=${encodeURIComponent(CLIENT)}`) as never, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'suggest', suggestions: timesMs.map(time => ({ timesMs: [time], reason: 'x', frameSeconds: 1 / 60 })) }) });
  for (const times of [[3000], [3050], [1, 2, 3, 4, 5, 6, 7, 8, 9], []]) assert.equal((await direct(times)).status, 400);
  // The archive copy says how long the video is; Stream may round either way or give nothing.
  videos[1].seconds = 3.05;
  assert.equal((await direct([3025])).status, 400);
  await rename(videos[1].path, `${videos[1].path}.away`);
  await writeFile(videos[1].path, 'not a video');
  assert.equal((await direct([1000])).status, 400);
  await rename(`${videos[1].path}.away`, videos[1].path);
  for (const seconds of [2.95, null]) {
    videos[1].seconds = seconds;
    assert.equal((await direct([3050])).status, 400);
    assert.deepEqual((await suggestStills(deps, ref, [still(2.99)], { dryRun: true })).suggestions.map(({ id }) => id), ['2992']);
    await rename(videos[1].path, `${videos[1].path}.away`);
    assert.equal((await direct([2992])).status, 400);
    await rename(`${videos[1].path}.away`, videos[1].path);
  }
  videos[1].seconds = 3;
  assert.deepEqual(waiting(), before);

  await suggestStills(deps, ref, [still(1)]);
  assert.deepEqual(waiting().map(({ timesMs }) => timesMs), [[1008]]);
  await withdrawStills(deps, ref);
  assert.deepEqual([waiting(), drafts()], [[], []]);
});

test('an agent puts stills and a pair in the reply draft, the very frames asked for, until the coach edits it', async () => {
  const target = { email: CLIENT, videoMessageId: SIXTY };
  const saved = async () => (await listDrafts(deps, CLIENT)).drafts;
  const numberOf = async (image: string) => {
    const path = join(dataDir, `${image}.png`);
    await writeFile(path, getSessionStore().replyDrafts.picture(CLIENT, `video:${SIXTY}`, image)!.bytes);
    return (await numbersIn(path))[0];
  };
  const { width, height } = NUMBERED;

  await writeDraft(deps, target, { text: 'Hips', stills: await grabStills(deps, ref, [[1]], { dryRun: true }) }, { dryRun: true });
  assert.deepEqual(await saved(), []);
  const { draft } = await writeDraft(deps, target, { text: 'Hips shift', notify: false, stills: await grabStills(deps, ref, [[2.99], [2.5, 0.5], [0]]) });
  const [first, pair, last] = draft.content.frames;
  assert.deepEqual([draft.writtenBy, draft.content.body, draft.content.notify, draft.content.frames.length], ['agent', 'Hips shift', false, 3]);
  assert.deepEqual([first, last].map(frame => [frame.timeMs, frame.width, frame.height, frame.compare]), [[8, width, height, null], [2992, width, height, null]]);
  assert.deepEqual(await Promise.all([first, last].map(frame => numberOf(frame.image!))), [0, 179]);
  assert.deepEqual([pair.timeMs, pair.image, pair.compare!.panels.map(panel => [panel.timeMs, panel.label])], [508, null, [[508, 'Still at 0:00.50'], [2508, 'Still at 0:02.50']]]);
  assert.deepEqual(await Promise.all(pair.compare!.panels.map(panel => numberOf(panel.image))), [30, 150]);

  // Left out, the stills stay. Given, they replace the ones there.
  const reworded = (await writeDraft(deps, target, { text: 'Hips shift late' }, { replaces: draft.saveId })).draft;
  assert.deepEqual([reworded.content.body, reworded.content.frames], ['Hips shift late', draft.content.frames]);
  const swapped = (await writeDraft(deps, target, { stills: await grabStills(deps, ref, [[1]]) }, { replaces: reworded.saveId })).draft;
  assert.deepEqual([swapped.content.body, swapped.content.notify, swapped.content.frames.map(({ timeMs }) => timeMs)], ['Hips shift late', false, [1008]]);
  assert.equal(getSessionStore().replyDrafts.picture(CLIENT, draft.key, first.image!), null);

  await assert.rejects(grabStills(deps, ref, [[0], [0.5], [1], [1.5], [2]]), /up to 4 stills/);
  await assert.rejects(grabStills(deps, ref, [[1], [1.001, 2]]), /the same frame/);
  await assert.rejects(grabStills(deps, ref, [[1, 1.001]]), /two different frames/);
  await assert.rejects(grabStills(deps, ref, [[3]]), /outside it/);

  const { store, ...coach } = { store: getSessionStore().replyDrafts, ...swapped };
  const edited = store.save(CLIENT, { ...coach, saveId: crypto.randomUUID(), content: { ...coach.content, body: 'Mine now' } }, { writtenBy: 'coach' });
  await assert.rejects(writeDraft(deps, target, { stills: await grabStills(deps, ref, [[2]]) }, { replaces: edited.saveId }), /coach has written/);
  assert.deepEqual((await saved()).map(({ content }) => [content.body, content.frames[0].timeMs]), [['Mine now', 1008]]);
  store.discard(CLIENT, edited, { writtenBy: 'coach' });
});

test('what the coach dismisses stays dismissed when an agent suggests it again', async () => {
  await suggestStills(deps, ref, [still(1), still(2), still(2.5)]);
  assert.equal((await dismiss(['1008'])).status, 200);
  assert.deepEqual(waiting().map(({ id }) => id), ['2008', '2508']);
  await withdrawStills(deps, ref);
  const again = await suggestStills(deps, ref, [still(1), still(2)]);
  assert.deepEqual([again.suggestions.map(({ id }) => id), again.skipped], [['2008'], ['1008']]);
  assert.equal((await dismiss([])).status, 400);
  // The coach still had this one open when the agent replaced it.
  await suggestStills(deps, ref, [still(2.5)]);
  assert.deepEqual(waiting().map(({ id }) => id), ['2508']);
  await dismiss(['2008']);
  assert.deepEqual((await suggestStills(deps, ref, [still(2), still(2.5)])).skipped, ['2008']);
});

test('suggestions need the client\'s own video, and erasing the client removes them', async () => {
  const theirs = { email: OTHER, messageId: SIXTY };
  await mkdir(join(videosDir, OTHER), { recursive: true });
  await numberedFootage(join(videosDir, OTHER, `${SIXTY}.mp4`), { fps: 30, seconds: 1, codec: mp4 });
  await assert.rejects(suggestStills(deps, theirs, [still(0.5)]), /no such video/);
  const locations = { coachDbPath: join(dataDir, 'none.db'), sessionDataDir: dataDir, clientFilesDir: join(dataDir, 'none'), followUpsDir: join(dataDir, 'none') };
  // Waiting, withdrawn and dismissed alike.
  const left = () => eraseLocalClient({ ...locations, email: CLIENT, execute: false }).filter(item => item.place === 'sessions.sqlite client_video_suggestions' && item.count > 0);
  assert.equal(waiting().length, 1);
  assert.ok(left()[0].count > 1);
  eraseLocalClient({ ...locations, email: CLIENT, execute: true });
  // A page still open on the client puts nothing back.
  await dismiss(['2508']);
  assert.deepEqual([waiting(), left()], [[], []]);
});

test('a still comes from a suggestion when it is that frame or was grabbed after going there, not by being near', () => {
  assert.equal(stillFromSuggestion(1000, [800, 1000], {}), 1000);
  assert.equal(stillFromSuggestion(1000, [800, 1067], { 1000: 1067 }), 1067);
  // Stepping from one of a pair onto the other leaves each its own still.
  assert.equal(stillFromSuggestion(1000, [1000, 1100], { 1000: 1100 }), 1000);
  assert.equal(stillFromSuggestion(1000, [800, 1800], {}), null);
  // The first was grabbed on the second's frame, and the second a step on.
  const links = { 1000: 1067, 1067: 1133 };
  assert.deepEqual([1000, 1067].map(time => stillFromSuggestion(time, [1067, 1133], links)), [1067, 1133]);
});
