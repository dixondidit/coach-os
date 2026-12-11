import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  archiveClientVideos, clientVideoArchivePath, clientVideoDownloadFilename, ensureClientVideoArchived, parseByteRange, type ArchiveListItem,
} from '../tools/coach-os/src/lib/clientVideoArchive';
import { GET as archiveGET, POST as archivePOST } from '../tools/coach-os/src/pages/api/client-communication/videos/[messageId]/archive';
import { describeAtRiskVideos } from '../tools/coach-os/src/lib/todayDashboard';

const API = 'https://worker.example.test';
const EMAIL = 'alex@example.test';
const READY = '11111111-1111-4111-8111-111111111111';
const BUILDING = '22222222-2222-4222-8222-222222222222';
const BROKEN = '33333333-3333-4333-8333-333333333333';
const NOW = Date.UTC(2026, 9, 27, 12);
const DAY = 24 * 60 * 60 * 1000;

function item(messageId: string, extra: Partial<ArchiveListItem> = {}): ArchiveListItem {
  return { messageId, clientEmail: EMAIL, status: 'ready', readyAt: NOW - DAY, scheduledDeletionAt: NOW + 80 * DAY, archivedAt: null, durationSeconds: 30, sizeBytes: 1000, conversationTitle: 'Goblet squat', ...extra };
}

type Call = { method: string; url: string; body?: string };

/** A fake Worker plus Stream download host, recording every request. */
function fakeWorker(videos: ArchiveListItem[], sources: Record<string, Record<string, unknown> | number>, downloads: Record<string, Response | (() => Response)> = {}) {
  const calls: Call[] = [];
  const archived: Record<string, number> = {};
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method || 'GET';
    calls.push({ method, url: url.toString(), body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.origin === 'https://download.example.test') {
      const download = downloads[url.pathname.slice(1)];
      if (!download) return new Response('missing', { status: 404 });
      return typeof download === 'function' ? download() : download;
    }
    assert.equal(url.origin, API);
    assert.equal((init?.headers as Record<string, string>)['CF-Access-Client-Id'], 'service-id');
    // The Worker's CSRF guard refuses a write without a JSON content type (it has no Origin to check).
    if (method !== 'GET') {
      assert.equal((init?.headers as Record<string, string>)['Content-Type'], 'application/json', `${method} ${url.pathname} must send JSON`);
      assert.equal(typeof init?.body, 'string', `${method} ${url.pathname} must carry a body`);
    }
    if (url.pathname === '/api/admin/communication/videos') {
      assert.equal(url.searchParams.get('filter'), 'unarchived');
      return Response.json({ videos });
    }
    const match = /^\/api\/admin\/communication\/videos\/([^/]+)\/(archive-source|archived)$/.exec(url.pathname);
    assert.ok(match, `unexpected request ${url.pathname}`);
    const [, id, action] = match;
    if (action === 'archived') {
      archived[id] = JSON.parse(String(init?.body)).sizeBytes;
      return Response.json({ messageId: id, archivedAt: NOW, archiveSizeBytes: archived[id] });
    }
    const source = sources[id];
    if (typeof source === 'number') return Response.json({ error: 'nope' }, { status: source });
    return Response.json({ messageId: id, clientEmail: EMAIL, ...source });
  }) as typeof fetch;
  return { fetchImpl, calls, archived };
}

async function withDir<T>(run: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'client-videos-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const options = (dir: string, fetchImpl: typeof fetch) => ({ apiUrl: API, headers: { 'CF-Access-Client-Id': 'service-id' }, videosDir: dir, fetch: fetchImpl, now: () => NOW });

test('archive run downloads ready videos, leaves in-progress ones, and reports failures without stopping', () => withDir(async (dir) => {
  const mp4 = new Uint8Array(4096).fill(7);
  const worker = fakeWorker(
    [item(READY), item(BUILDING), item(BROKEN)],
    {
      [READY]: { status: 'ready', percentComplete: 100, url: 'https://download.example.test/ready', expiresAt: NOW / 1000 + 3600 },
      [BUILDING]: { status: 'inprogress', percentComplete: 40 },
      [BROKEN]: { status: 'ready', percentComplete: 100, url: 'https://download.example.test/broken' },
    },
    { ready: new Response(mp4, { headers: { 'Content-Length': String(mp4.byteLength) } }), broken: new Response('gone', { status: 403 }) },
  );
  const result = await archiveClientVideos(options(dir, worker.fetchImpl));

  assert.deepEqual({ archived: result.archived, pending: result.pending, failed: result.failed }, { archived: 1, pending: 1, failed: 1 });
  const saved = clientVideoArchivePath(dir, EMAIL, READY)!;
  assert.equal((await readFile(saved)).byteLength, 4096);
  assert.deepEqual(worker.archived, { [READY]: 4096 });
  assert.equal(await stat(clientVideoArchivePath(dir, EMAIL, BUILDING)!).catch(() => null), null);
  assert.equal(await stat(clientVideoArchivePath(dir, EMAIL, BROKEN)!).catch(() => null), null);
  // No partial download is left behind for the failed video.
  assert.deepEqual((await readdir(join(dir, EMAIL))).sort(), [`${READY}.mp4`]);
  const status = JSON.parse(await readFile(join(dir, 'archive-status.json'), 'utf8'));
  assert.deepEqual(status, { lastRunAt: new Date(NOW).toISOString(), archived: 1, pending: 1, failed: 1 });
}));

test('a file already on disk is recorded without downloading again', () => withDir(async (dir) => {
  const saved = clientVideoArchivePath(dir, EMAIL, READY)!;
  await mkdir(join(dir, EMAIL), { recursive: true });
  await writeFile(saved, new Uint8Array(1234));
  const worker = fakeWorker([item(READY)], {});
  const result = await archiveClientVideos(options(dir, worker.fetchImpl));

  assert.equal(result.archived, 1);
  assert.deepEqual(result.outcomes, [{ messageId: READY, result: 'archived', sizeBytes: 1234, resumed: true }]);
  assert.deepEqual(worker.archived, { [READY]: 1234 });
  assert.equal(worker.calls.some(call => call.url.includes('archive-source') || call.url.includes('download.example.test')), false);
}));

test('empty or short downloads fail, and the archived report is retried on the next run', () => withDir(async (dir) => {
  const worker = fakeWorker([item(READY)], { [READY]: { status: 'ready', url: 'https://download.example.test/ready' } }, {
    ready: () => new Response(new Uint8Array(10), { headers: { 'Content-Length': '20' } }),
  });
  const short = await archiveClientVideos(options(dir, worker.fetchImpl));
  assert.equal(short.failed, 1);
  assert.match((short.outcomes[0] as { error: string }).error, /cut short/);
  assert.deepEqual(await readdir(join(dir, EMAIL)), []);

  const empty = fakeWorker([item(READY)], { [READY]: { status: 'ready', url: 'https://download.example.test/ready' } }, { ready: () => new Response(new Uint8Array(0)) });
  assert.equal((await archiveClientVideos(options(dir, empty.fetchImpl))).failed, 1);

  // The MP4 lands but recording it fails: the next run only reports it.
  let archivedCalls = 0;
  const flaky = fakeWorker([item(READY)], { [READY]: { status: 'ready', url: 'https://download.example.test/ready' } }, { ready: () => new Response(new Uint8Array(99)) });
  const failingArchived = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/archived') && archivedCalls++ === 0) return Response.json({ error: 'D1 busy' }, { status: 500 });
    return flaky.fetchImpl(input, init);
  }) as typeof fetch;
  const first = await archiveClientVideos(options(dir, failingArchived));
  assert.equal(first.failed, 1);
  const downloadsBefore = flaky.calls.filter(call => call.url.startsWith('https://download.example.test')).length;
  const second = await archiveClientVideos(options(dir, failingArchived));
  assert.equal(second.archived, 1);
  assert.equal(flaky.calls.filter(call => call.url.startsWith('https://download.example.test')).length, downloadsBefore);
  assert.deepEqual(flaky.archived, { [READY]: 99 });
}));

test('a failed listing is recorded in the status file and unsafe entries never touch the disk', () => withDir(async (dir) => {
  const down = (async () => Response.json({ error: 'Unauthorized' }, { status: 401 })) as typeof fetch;
  const result = await archiveClientVideos(options(dir, down));
  assert.match(result.error || '', /401/);
  const status = JSON.parse(await readFile(join(dir, 'archive-status.json'), 'utf8'));
  assert.match(status.error, /Listing videos failed/);

  const worker = fakeWorker([item('../../etc/passwd'), item(READY, { clientEmail: '../evil@example.test' })], {});
  const unsafe = await archiveClientVideos(options(dir, worker.fetchImpl));
  assert.equal(unsafe.failed, 2);
  assert.equal(worker.calls.length, 1);
}));

test('archive paths and byte ranges are strict', () => {
  assert.equal(clientVideoArchivePath('/data', 'Alex@Example.test', READY.toUpperCase()), `/data/alex@example.test/${READY}.mp4`);
  for (const email of ['a/b@example.test', '..@example.test', 'a@b..test', 'nobody', '']) assert.equal(clientVideoArchivePath('/data', email, READY), null);
  for (const id of ['', 'abc', `${READY}/x`, `../${READY}`]) assert.equal(clientVideoArchivePath('/data', EMAIL, id), null);

  assert.equal(parseByteRange(null, 100), null);
  assert.deepEqual(parseByteRange('bytes=0-1', 100), { start: 0, end: 1 });
  assert.deepEqual(parseByteRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=50-500', 100), { start: 50, end: 99 });
  assert.equal(parseByteRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseByteRange('bytes=5-2', 100), 'unsatisfiable');
  assert.equal(parseByteRange('bytes=0-1,5-6', 100), null);
});

test('the archive route serves the MP4 with byte ranges, and 404s when there is no copy', async () => {
  const previous = process.env.COACH_OS_SESSION_DATA_DIR;
  await withDir(async (dir) => {
    process.env.COACH_OS_SESSION_DATA_DIR = dir;
    try {
      const bytes = Uint8Array.from({ length: 1000 }, (_, index) => index % 256);
      await mkdir(join(dir, 'client-videos', EMAIL), { recursive: true });
      await writeFile(join(dir, 'client-videos', EMAIL, `${READY}.mp4`), bytes);
      const call = (messageId: string, email: string, range?: string) => archiveGET({
        params: { messageId },
        url: new URL(`https://coach.example.test/api/client-communication/videos/${messageId}/archive?email=${encodeURIComponent(email)}`),
        request: new Request('https://coach.example.test/', { headers: range ? { Range: range } : {} }),
      } as any) as Promise<Response>;

      const whole = await call(READY, EMAIL);
      assert.equal(whole.status, 200);
      assert.equal(whole.headers.get('Content-Type'), 'video/mp4');
      assert.equal(whole.headers.get('Accept-Ranges'), 'bytes');
      assert.equal(whole.headers.get('Content-Length'), '1000');
      assert.equal(whole.headers.get('Cache-Control'), 'private, no-store');
      assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), bytes);

      // Safari's opening probe.
      const probe = await call(READY, EMAIL, 'bytes=0-1');
      assert.equal(probe.status, 206);
      assert.equal(probe.headers.get('Content-Range'), 'bytes 0-1/1000');
      assert.equal(probe.headers.get('Content-Length'), '2');
      assert.deepEqual([...new Uint8Array(await probe.arrayBuffer())], [0, 1]);

      const tail = await call(READY, EMAIL, 'bytes=998-');
      assert.equal(tail.status, 206);
      assert.equal(tail.headers.get('Content-Range'), 'bytes 998-999/1000');
      assert.deepEqual([...new Uint8Array(await tail.arrayBuffer())], [998 % 256, 999 % 256]);

      const beyond = await call(READY, EMAIL, 'bytes=1000-');
      assert.equal(beyond.status, 416);
      assert.equal(beyond.headers.get('Content-Range'), 'bytes */1000');

      const missing = await call(BUILDING, EMAIL);
      assert.equal(missing.status, 404);
      assert.equal(missing.headers.get('Content-Type')?.includes('application/json'), true);
      assert.equal((await call(READY, 'other@example.test')).status, 404);
      assert.equal((await call('../secrets', EMAIL)).status, 400);
      assert.equal((await call(READY, '../client-videos/alex@example.test')).status, 400);
    } finally {
      if (previous === undefined) delete process.env.COACH_OS_SESSION_DATA_DIR;
      else process.env.COACH_OS_SESSION_DATA_DIR = previous;
    }
  });
});

test('Today lists at-risk videos soonest first with the client name and days left', () => {
  const payload = { videos: [
    item(READY, { scheduledDeletionAt: NOW + 10 * DAY - 1000, conversationTitle: 'Goblet squat' }),
    item(BUILDING, { clientEmail: 'sam@example.test', status: 'processing', scheduledDeletionAt: NOW + DAY - 1000, conversationTitle: '' }),
    item('cccccccc-cccc-4ccc-8ccc-cccccccccccc', { sender: 'coach', scheduledDeletionAt: NOW + 5 * DAY - 1000, conversationTitle: 'Goblet squat' }),
    { messageId: 7 },
  ] };
  const items = describeAtRiskVideos(payload, { [EMAIL]: 'Alex' }, NOW);
  assert.deepEqual(items.map(entry => [entry.who, entry.what, entry.href]), [
    ['sam@example.test · Message', 'Stream deletes it in 1 day and it is not archived yet. It is still processing.', '/builder/sam%40example.test?view=messages'],
    ['Your video to Alex · Goblet squat', 'Stream deletes it in 5 days and it is not archived yet.', '/builder/alex%40example.test?view=messages'],
    ['Alex · Goblet squat', 'Stream deletes it in 10 days and it is not archived yet.', '/builder/alex%40example.test?view=messages'],
  ]);
  assert.deepEqual(describeAtRiskVideos({ error: 'down' }, {}, NOW), []);
  assert.deepEqual(describeAtRiskVideos(null, {}, NOW), []);
});

test('on demand (#288): callers share one archive run, a slow copy answers pending and lands later, and Stream building the MP4 is pending too', () => withDir(async (dir) => {
  const mp4 = new Uint8Array(2048).fill(3);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const slow = () => new Response(new ReadableStream({ async pull(controller) { await gate; controller.enqueue(mp4); controller.close(); } }), { headers: { 'Content-Length': String(mp4.byteLength) } });
  const worker = fakeWorker([], {
    [READY]: { status: 'ready', percentComplete: 100, url: 'https://download.example.test/ready' },
    [BUILDING]: { status: 'inprogress', percentComplete: 40 },
  }, { ready: slow });
  const ref = { messageId: READY, clientEmail: EMAIL };
  const downloads = () => worker.calls.filter(call => call.url.startsWith('https://download.example.test')).length;

  // Two clicks while the copy is downloading: one run, both hear pending within the wait.
  const [first, second] = await Promise.all([
    ensureClientVideoArchived(options(dir, worker.fetchImpl), ref, { waitMs: 20 }),
    ensureClientVideoArchived(options(dir, worker.fetchImpl), ref, { waitMs: 20 }),
  ]);
  assert.deepEqual([first, second], [{ messageId: READY, result: 'pending', percentComplete: null }, { messageId: READY, result: 'pending', percentComplete: null }]);
  assert.equal(downloads(), 1);
  // Asking again joins the same run; once the bytes arrive it is archived and recorded once.
  const joined = ensureClientVideoArchived(options(dir, worker.fetchImpl), ref, { waitMs: 5_000 });
  release();
  assert.deepEqual(await joined, { messageId: READY, result: 'archived', sizeBytes: 2048, resumed: false });
  assert.equal(downloads(), 1);
  assert.deepEqual(worker.archived, { [READY]: 2048 });
  assert.equal((await readFile(clientVideoArchivePath(dir, EMAIL, READY)!)).byteLength, 2048);
  // After the run, the hourly job's own check finds the file and only records it.
  assert.deepEqual(await ensureClientVideoArchived(options(dir, worker.fetchImpl), ref), { messageId: READY, result: 'archived', sizeBytes: 2048, resumed: true });
  assert.equal(downloads(), 1);

  assert.deepEqual(await ensureClientVideoArchived(options(dir, worker.fetchImpl), { messageId: BUILDING, clientEmail: EMAIL }, { waitMs: 1_000 }), { messageId: BUILDING, result: 'pending', percentComplete: 40 });
  assert.equal(downloads(), 1);
  assert.equal((await ensureClientVideoArchived(options(dir, worker.fetchImpl), { messageId: 'nope', clientEmail: EMAIL })).result, 'failed');
}));

test('a video requested under another client is not downloaded, saved there, or recorded as archived', () => withDir(async (dir) => {
  const OTHER = 'sam@example.test';
  const worker = fakeWorker([], { [READY]: { status: 'ready', url: 'https://download.example.test/ready' } }, { ready: new Response(new Uint8Array(64)) });
  const outcome = await ensureClientVideoArchived(options(dir, worker.fetchImpl), { messageId: READY, clientEmail: OTHER });
  assert.deepEqual(outcome, { messageId: READY, result: 'failed', error: 'video belongs to another client' });
  assert.equal(await stat(clientVideoArchivePath(dir, OTHER, READY)!).catch(() => null), null);
  assert.equal(worker.calls.some(call => call.url.startsWith('https://download.example.test')), false);
  assert.deepEqual(worker.archived, {});
}));

test('when another run publishes its copy first, it is kept and the later download is discarded instead of replacing it', () => withDir(async (dir) => {
  const theirs = new Uint8Array(500).fill(1);
  const mine = new Uint8Array(900).fill(2);
  const finalPath = clientVideoArchivePath(dir, EMAIL, READY)!;
  // The hourly job lands its copy while this download is still streaming in, so this run's publish finds the name taken.
  const racing = () => new Response(new ReadableStream({ async pull(controller) { await writeFile(finalPath, theirs); controller.enqueue(mine); controller.close(); } }), { headers: { 'Content-Length': String(mine.byteLength) } });
  const worker = fakeWorker([item(READY)], { [READY]: { status: 'ready', url: 'https://download.example.test/ready' } }, { ready: racing });
  const result = await archiveClientVideos(options(dir, worker.fetchImpl));
  assert.deepEqual(result.outcomes, [{ messageId: READY, result: 'archived', sizeBytes: 500, resumed: false }]);
  assert.deepEqual(new Uint8Array(await readFile(finalPath)), theirs);
  assert.deepEqual(await readdir(join(dir, EMAIL)), [`${READY}.mp4`]);
  assert.deepEqual(worker.archived, { [READY]: 500 });
}));

test('a download file name keeps only letters, digits and hyphens, and falls back to the message id', () => {
  assert.equal(clientVideoDownloadFilename('bob-2026-10-28-goblet-squat', READY), 'bob-2026-10-28-goblet-squat.mp4');
  assert.equal(clientVideoDownloadFilename('Bob / 2026-10-28 — Goblet squat!', READY), 'bob-2026-10-28-goblet-squat.mp4');
  assert.equal(clientVideoDownloadFilename('../../etc/passwd"; x="y', READY), 'etc-passwd-x-y.mp4');
  assert.equal(clientVideoDownloadFilename('', READY.toUpperCase()), `${READY}.mp4`);
  assert.equal(clientVideoDownloadFilename(null, READY), `${READY}.mp4`);
  assert.equal(clientVideoDownloadFilename('x'.repeat(300), READY).length, 104);
});

test('the archive route saves the copy as an attachment with the given name, and archives on demand only for a same-origin POST', async () => {
  const previous = { dir: process.env.COACH_OS_SESSION_DATA_DIR, api: process.env.COACH_OS_LIBRARY_API_URL, id: process.env.COACH_OS_SERVICE_ID, origin: process.env.COACH_OS_PUBLIC_ORIGIN, fetch: globalThis.fetch };
  await withDir(async (dir) => {
    process.env.COACH_OS_SESSION_DATA_DIR = dir;
    process.env.COACH_OS_LIBRARY_API_URL = API;
    process.env.COACH_OS_SERVICE_ID = 'service-id';
    delete process.env.COACH_OS_PUBLIC_ORIGIN;
    const origin = 'https://coach.example.test';
    const route = (messageId: string, email: string, query = '') => new URL(`${origin}/api/client-communication/videos/${messageId}/archive?email=${encodeURIComponent(email)}${query}`);
    const post = (messageId: string, email: string, headers: Record<string, string>) => archivePOST({ params: { messageId }, url: route(messageId, email), request: new Request(`${origin}/`, { method: 'POST', headers }) } as any) as Promise<Response>;
    try {
      // Not archived yet: the POST runs the job's archive step for this one video.
      const mp4 = new Uint8Array(64).fill(9);
      const worker = fakeWorker([], { [READY]: { status: 'ready', url: 'https://download.example.test/ready' }, [BUILDING]: { status: 'inprogress', percentComplete: 10 } }, { ready: () => new Response(mp4) });
      globalThis.fetch = worker.fetchImpl;
      assert.equal((await post(READY, EMAIL, {})).status, 403);
      assert.equal((await post(READY, EMAIL, { Origin: 'https://evil.test' })).status, 403);
      assert.equal((await post('../x', EMAIL, { Origin: origin })).status, 400);
      assert.equal(worker.calls.length, 0);
      const archived = await post(READY, EMAIL, { Origin: origin });
      assert.equal(archived.status, 200);
      assert.deepEqual(await archived.json(), { status: 'archived', sizeBytes: 64 });
      assert.deepEqual(worker.archived, { [READY]: 64 });
      assert.deepEqual(new Uint8Array(await readFile(join(dir, 'client-videos', EMAIL, `${READY}.mp4`))), mp4);
      const pending = await post(BUILDING, EMAIL, { Origin: origin });
      assert.equal(pending.status, 202);
      assert.deepEqual(await pending.json(), { status: 'pending', percentComplete: 10 });
      const failed = await post(BROKEN, EMAIL, { Origin: origin });
      assert.equal(failed.status, 502);
      assert.match(((await failed.json()) as { error: string }).error, /could not be archived/);

      // The copy downloads as an attachment under the sanitized name; playback stays inline.
      const get = (query: string) => archiveGET({ params: { messageId: READY }, url: route(READY, EMAIL, query), request: new Request(`${origin}/`) } as any) as Promise<Response>;
      const download = await get('&download=Bob%202026-10-28%20Goblet%20squat');
      assert.equal(download.status, 200);
      assert.equal(download.headers.get('Content-Disposition'), 'attachment; filename="bob-2026-10-28-goblet-squat.mp4"');
      assert.equal(download.headers.get('Content-Type'), 'video/mp4');
      assert.deepEqual(new Uint8Array(await download.arrayBuffer()), mp4);
      assert.equal((await get('&download=')).headers.get('Content-Disposition'), `attachment; filename="${READY}.mp4"`);
      assert.equal((await get('')).headers.get('Content-Disposition'), null);
    } finally {
      globalThis.fetch = previous.fetch;
      for (const [key, value] of [['COACH_OS_SESSION_DATA_DIR', previous.dir], ['COACH_OS_LIBRARY_API_URL', previous.api], ['COACH_OS_SERVICE_ID', previous.id], ['COACH_OS_PUBLIC_ORIGIN', previous.origin]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});
