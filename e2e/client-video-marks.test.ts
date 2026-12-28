import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listClientVideosForReview } from '../src/lib/clientMessageVideos';
import { markTime, playbackStart, posterTime, type VideoMarks } from '../src/lib/videoMarks';
import { archiveVideo, listVideos, markVideo, type VideosDeps } from '../tools/coach-os/src/lib/clientVideosClient';
import { eraseLocalClient } from '../tools/coach-os/src/lib/clientErasure';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { GET as threadGET } from '../tools/coach-os/src/pages/api/client-communication';
import { GET as archiveGET, POST as archivePOST } from '../tools/coach-os/src/pages/api/client-communication/videos/[messageId]/archive';
import { POST as marksPOST } from '../tools/coach-os/src/pages/api/client-communication/videos/[messageId]/marks';
import { GET as videosGET } from '../tools/coach-os/src/pages/api/client-videos';
import { migrationFiles } from './support/d1-migrations.mjs';
import { d1 } from './support/transactional-d1';

/**
 * Movement marks and `client:videos` (issue #78), through the real Coach OS
 * route handlers and the Worker's real list query on the real schema. The
 * footage is synthetic: ten seconds, still for the first six.
 */

const CLIENT = 'mover@example.test';
const OTHER = 'other@example.test';
const WORKER = 'https://worker.example.test';
const origin = 'https://coachos.example.test';
const DAY = 24 * 60 * 60 * 1000;
const footage = fileURLToPath(new URL('./fixtures/client-video-still-opening-10s.webm', import.meta.url));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const dataDir = await mkdtemp(join(tmpdir(), 'client-video-marks-'));
process.env.COACH_OS_SESSION_DATA_DIR = dataDir;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;
process.env.COACH_OS_LIBRARY_API_URL = WORKER;
const realFetch = globalThis.fetch;
test.after(async () => {
  globalThis.fetch = realFetch;
  getSessionStore().close();
  await rm(dataDir, { recursive: true, force: true });
});

const sql = new DatabaseSync(':memory:');
const migrations = fileURLToPath(new URL('../db/migrations', import.meta.url));
for (const file of migrationFiles(migrations)) sql.exec(readFileSync(join(migrations, file), 'utf8'));

function seedVideo(n: number, options: { email?: string; sender?: string; addressed?: boolean; status?: string; expired?: boolean; archived?: boolean; seconds?: number | null } = {}) {
  const { email = CLIENT, sender = 'client', seconds = 10 } = options;
  const now = Date.now();
  sql.prepare("INSERT OR IGNORE INTO client_plans (email, data) VALUES (?, '{}')").run(email);
  sql.prepare('INSERT INTO client_conversations (id, client_email, title, exercise_name, addressed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`conversation-${n}`, email, 'Goblet squat', 'Goblet squat', options.addressed ? now : null, now);
  sql.prepare("INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, ?, 'How is my depth?', ?)").run(id(n), `conversation-${n}`, sender, now + n);
  sql.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, upload_expires_at, created_at, scheduled_deletion_at, archived_at)
    VALUES (?, ?, ?, ?, 1000, ?, ?, ?, ?, ?)`).run(id(n), `uid-${n}`, email, options.status ?? 'ready', seconds, now, now, options.expired ? now - 1 : now + 80 * DAY, options.archived ? now : null);
  return id(n);
}
const readState = () => JSON.stringify([
  sql.prepare('SELECT * FROM client_conversations ORDER BY id').all(),
  sql.prepare('SELECT * FROM client_messages ORDER BY id').all(),
]);

/** The Worker as Coach OS reaches it. Any request it does not know, such as one that marks a thread read, fails the test. */
let building = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = new URL(String(input));
  if (url.origin === 'https://download.example.test') return new Response(await readFile(footage));
  assert.equal(url.origin, WORKER);
  if (url.pathname === '/api/admin/communication/videos' && url.searchParams.get('filter') === 'review') {
    return Response.json(await listClientVideosForReview(d1(sql), { email: url.searchParams.get('email'), messageId: url.searchParams.get('messageId') }));
  }
  if (url.pathname === '/api/admin/communication' && !init.body) {
    return Response.json({ conversation: {}, messages: [
      { id: id(1), sender: 'client', video: { status: 'ready' } }, { id: id(2), sender: 'coach', video: { status: 'ready' } }, { id: 'feedback:1', sender: 'client' },
    ] });
  }
  const [, messageId, action] = /^\/api\/admin\/communication\/videos\/([^/]+)\/(archive-source|archived)$/.exec(url.pathname) ?? assert.fail(`unexpected ${init.method} ${url}`);
  if (action === 'archived') {
    sql.prepare('UPDATE client_message_videos SET archived_at = 1 WHERE message_id = ?').run(messageId);
    return Response.json({ messageId });
  }
  return Response.json({ messageId, clientEmail: CLIENT, ...(building-- > 0 ? { status: 'inprogress', percentComplete: 50 } : { status: 'ready', url: 'https://download.example.test/video' }) });
}) as typeof fetch;

/** Coach OS as `client:videos` reaches it. */
const coachOs = (async (input: URL, init: RequestInit = {}) => {
  const request = new Request(`http://127.0.0.1:4322${input.pathname}${input.search}`, init);
  const [, messageId, action] = /^\/api\/client-communication\/videos\/([^/]+)\/(archive|marks)$/.exec(input.pathname) ?? [];
  const context = { request, url: new URL(request.url), params: { messageId } } as unknown as Parameters<typeof marksPOST>[0];
  if (action === 'marks') return marksPOST(context);
  if (action === 'archive') return request.method === 'POST' ? archivePOST(context) : archiveGET(context);
  assert.equal(`${request.method} ${input.pathname}`, 'GET /api/client-videos');
  return videosGET(context);
}) as unknown as typeof fetch;
const deps: VideosDeps = { fetch: coachOs, connection: { target: origin, origin }, videosDir: join(dataDir, 'client-videos'), wait: async () => undefined };
const asCoach = (messageId: string, body: object, from = origin) => marksPOST({
  request: new Request('http://127.0.0.1:4322/', { method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify({ setBy: 'coach', ...body }) }),
  url: new URL(`http://127.0.0.1:4322/?email=${encodeURIComponent(CLIENT)}`), params: { messageId },
} as unknown as Parameters<typeof marksPOST>[0]);
const who = ({ startMs, endMs, setBy }: VideoMarks) => ({ startMs, endMs, setBy });

test('playback begins a second before the movement, and as usual without a mark, near zero or past the end', () => {
  const at = (startMs: number | null, seconds: number | null = 10) => playbackStart({ startMs, endMs: null, setBy: 'agent', setAt: 1 }, seconds);
  assert.equal(at(6200), 5200);
  assert.equal(at(1500), 500);
  for (const near of [0, 400, 1000, 1499]) assert.equal(at(near), 0);
  assert.equal(at(10_000), 0);
  assert.equal(at(15_000), 0);
  assert.equal(at(15_000, null), 14_000); // unknown length: the player settles it
  assert.equal(at(null), 0);
  assert.equal(playbackStart(null, 10), 0);
  assert.equal(playbackStart(undefined, 10), 0);
  assert.deepEqual([markTime(0), markTime(6249), markTime(59_960), markTime(75_300)], ['0:00.0', '0:06.2', '1:00.0', '1:15.3']);
});

test('a full client:videos run lists, archives and marks a video, and leaves every message unread', async () => {
  const messageId = seedVideo(1);
  seedVideo(2, { sender: 'coach' });
  seedVideo(3, { addressed: true });
  seedVideo(4, { status: 'processing' });
  seedVideo(5, { expired: true });
  seedVideo(6, { expired: true, archived: true });
  seedVideo(7, { email: OTHER });
  sql.prepare("INSERT INTO clients (email, name, status) VALUES ('gone@example.test', 'Gone', 'archived')").run();
  seedVideo(8, { email: 'gone@example.test' });
  const before = readState();
  const ref = { email: CLIENT, messageId };

  assert.deepEqual((await listVideos(deps)).videos.map(video => video.messageId), [id(1), id(6), id(7)]);
  const listed = await listVideos(deps, CLIENT);
  assert.equal(listed.hasMore, false);
  const { sentAt, ...video } = listed.videos[0];
  assert.equal(typeof sentAt, 'number');
  assert.deepEqual(video, { messageId, streamUid: 'uid-1', clientEmail: CLIENT, conversationId: 'conversation-1', conversationTitle: 'Goblet squat', exerciseName: 'Goblet squat', note: 'How is my depth?', durationSeconds: 10, archivedAt: null, unread: true, marks: null, suggestions: [], brief: null, briefDismissed: false, answered: false, asks: true, hurts: false, path: null });

  assert.deepEqual(await archiveVideo(deps, ref, { dryRun: true }), { action: 'archive', path: null, dryRun: true });
  assert.equal((await listVideos(deps, CLIENT)).videos[0].archivedAt, null);
  building = 2; // Stream is still building the MP4 for the first two asks
  const archived = await archiveVideo(deps, ref);
  assert.equal(archived.action, 'archived');
  assert.deepEqual(await readFile(archived.path!), await readFile(footage));
  assert.deepEqual(await archiveVideo(deps, ref), { action: 'none', path: archived.path });

  const dry = await markVideo(deps, ref, { startMs: 6200, endMs: 9500 }, true);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(who(dry.marks!), { startMs: 6200, endMs: 9500, setBy: 'agent' });
  assert.equal((await listVideos(deps, CLIENT)).videos[0].marks, null);

  await markVideo(deps, ref, { startMs: 5000, endMs: 9500 });
  await markVideo(deps, ref, { startMs: 6200, endMs: null }); // an agent may correct an agent
  const after = (await listVideos(deps, CLIENT)).videos[0];
  assert.deepEqual(who(after.marks!), { startMs: 6200, endMs: null, setBy: 'agent' });
  assert.equal(after.path, archived.path);
  assert.equal(after.unread, true);

  assert.equal((await markVideo(deps, ref, null, true)).marks, null);
  assert.ok((await listVideos(deps, CLIENT)).videos[0].marks);
  await markVideo(deps, ref, null);
  assert.equal((await listVideos(deps, CLIENT)).videos[0].marks, null);
  assert.equal(readState(), before);
});

test('an agent cannot mark a place past the end, or another client\'s or the coach\'s video', async () => {
  await assert.rejects(markVideo(deps, { email: CLIENT, messageId: id(1) }, { startMs: 10_000, endMs: null }), /The video is 10 seconds long/);
  await assert.rejects(markVideo(deps, { email: CLIENT, messageId: id(1) }, { startMs: 6000, endMs: 12_000 }), /The video is 10 seconds long/);
  await assert.rejects(markVideo(deps, { email: CLIENT, messageId: id(1) }, { startMs: 6000, endMs: 5000 }), /end must come after its start/);
  await assert.rejects(markVideo(deps, { email: OTHER, messageId: id(1) }, { startMs: 1, endMs: null }), /no such video/);
  await assert.rejects(markVideo(deps, { email: CLIENT, messageId: id(2) }, { startMs: 1, endMs: null }), /no such video/);
  assert.equal(getSessionStore().videoMarks.get(OTHER, id(1)), null);
});

test('an empty --email is refused rather than listing every client', async () => {
  await assert.rejects(listVideos(deps, ''), /email is invalid/);
});

test('the coach corrects an agent\'s mark, and an agent can then neither set nor clear it', async () => {
  const ref = { email: CLIENT, messageId: id(1) };
  await markVideo(deps, ref, { startMs: 3000, endMs: 5000 });
  assert.equal((await asCoach(id(1), { action: 'set', startMs: 6000 }, 'https://elsewhere.example.test')).status, 403);
  // Past the agent's end, so that end goes; then the end alone, which keeps the start.
  const corrected = await (await asCoach(id(1), { action: 'set', startMs: 6000 })).json() as { marks: VideoMarks };
  assert.deepEqual(who(corrected.marks), { startMs: 6000, endMs: null, setBy: 'coach' });
  await asCoach(id(1), { action: 'set', endMs: 9000 });

  for (const write of [{ startMs: 1000, endMs: null }, null]) {
    for (const dryRun of [true, false]) await assert.rejects(markVideo(deps, ref, write, dryRun), /coach has set the marks/);
  }
  assert.deepEqual(who(getSessionStore().videoMarks.get(CLIENT, id(1))!), { startMs: 6000, endMs: 9000, setBy: 'coach' });

  // Clearing is the coach's decision too: an agent does not bring the mark back.
  await asCoach(id(1), { action: 'clear' });
  await assert.rejects(markVideo(deps, ref, { startMs: 1000, endMs: null }), /coach has set the marks/);
  assert.deepEqual(who(getSessionStore().videoMarks.get(CLIENT, id(1))!), { startMs: null, endMs: null, setBy: 'coach' });
  assert.equal((await asCoach(id(1), { action: 'set', endMs: 9000 })).status, 400);
  await asCoach(id(1), { action: 'set', startMs: 6000 });
});

test('the coach\'s thread carries the marks beside client videos only', async () => {
  const request = new Request(`${origin}/api/client-communication?email=${encodeURIComponent(CLIENT)}&conversationId=conversation-1`);
  const { messages } = await (await threadGET({ request } as Parameters<typeof threadGET>[0])).json() as { messages: { video?: { marks?: VideoMarks } }[] };
  assert.equal(messages[0].video?.marks?.startMs, 6000);
  assert.equal('marks' in messages[1].video!, false);
  assert.equal('video' in messages[2], false);
});

test('off the Coach OS host, archive copies the video into --save-to or says why it cannot', async () => {
  const elsewhere = { ...deps, videosDir: join(dataDir, 'not-the-host') };
  const ref = { email: CLIENT, messageId: id(1) };
  await assert.rejects(archiveVideo(elsewhere, ref), /on another machine/);
  const saveTo = join(dataDir, 'copies');
  const saved = await archiveVideo(elsewhere, ref, { saveTo });
  assert.deepEqual(saved, { action: 'saved', path: join(saveTo, CLIENT, `${id(1)}.mp4`) });
  assert.deepEqual(await readFile(saved.path!), await readFile(footage));
  assert.equal((await stat(saved.path!)).mode & 0o777, 0o600);
  assert.equal((await archiveVideo(elsewhere, ref, { saveTo })).action, 'none');
  // The same message under another client's email is not handed the copy.
  await assert.rejects(archiveVideo(elsewhere, { ...ref, email: OTHER }, { saveTo }), /belongs to another client/);
});

test('erasing the client removes their marks, keeps another client\'s, and an open page cannot bring them back', async () => {
  const { videoMarks } = getSessionStore();
  videoMarks.set(OTHER, id(7), { startMs: 2000 }, { setBy: 'agent' });
  const locations = { coachDbPath: join(dataDir, 'none.db'), sessionDataDir: dataDir, clientFilesDir: join(dataDir, 'none'), followUpsDir: join(dataDir, 'none') };
  assert.ok(eraseLocalClient({ ...locations, email: CLIENT, execute: false }).some(item => item.place === 'sessions.sqlite client_video_marks' && item.count === 1));
  eraseLocalClient({ ...locations, email: CLIENT, execute: true });
  assert.equal(videoMarks.get(CLIENT, id(1)), null);
  assert.equal(videoMarks.get(OTHER, id(7))?.startMs, 2000);
  sql.prepare('DELETE FROM client_message_videos WHERE client_email = ?').run(CLIENT);
  assert.equal((await asCoach(id(1), { action: 'set', startMs: 6000 })).status, 404);
  assert.equal(videoMarks.get(CLIENT, id(1)), null);
});

test('the command refuses flags and times it does not understand before any request', () => {
  const cwd = fileURLToPath(new URL('../tools/coach-os', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/client-videos.ts', ...args, '--url', 'http://127.0.0.1:9'], { encoding: 'utf8', cwd });
  assert.match(run('list', '--dry-run').stderr, /list does not take --dry-run/);
  assert.match(run('mark', '--email', CLIENT, '--message', id(1), '--start', '0:06').stderr, /--start must be a number of seconds/);
  assert.match(run('mark', '--email', CLIENT, '--message', id(1)).stderr, /--start is required/);
});

test('the documented FFmpeg recipe finds the start of the synthetic footage on this machine', async () => {
  const path = join(dataDir, 'footage.mp4');
  await writeFile(path, await readFile(footage));
  const readme = await readFile(new URL('../tools/coach-os/README.md', import.meta.url), 'utf8');
  const filter = /-vf (freezedetect=\S+)/.exec(readme)?.[1];
  assert.ok(filter, 'README documents a freezedetect filter');
  const { stderr } = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', path, '-an', '-vf', filter, '-f', 'null', '-'], { encoding: 'utf8' });
  const end = Number(/freeze_end: ([\d.]+)/.exec(stderr)?.[1]);
  assert.ok(end >= 6 && end < 6.5, `movement starts at 6 s, FFmpeg said ${end}`);
});

test('a resting video shows the start the coach set, never a suggested one or one past the end', () => {
  const marks = (setBy: VideoMarks['setBy'], startMs: number | null): VideoMarks => ({ setBy, startMs, endMs: null, setAt: 1 });
  assert.equal(posterTime(marks('coach', 6200), 10), 6200);
  assert.equal(posterTime(marks('coach', 6200), null), 6200);
  assert.equal(posterTime(marks('agent', 6200), 10), 0);
  assert.equal(posterTime(marks('coach', 60_000), 10), 0);
  assert.equal(posterTime(marks('coach', null), 10), 0);
  assert.equal(posterTime(null, 10), 0);
});
