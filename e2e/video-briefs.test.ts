import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { communicationGet } from '../src/lib/communicationRoute';
import { listClientVideosForReview, setClientVideoContext } from '../src/lib/clientMessageVideos';
import { clientVideoBriefSource } from '../src/lib/clientVideoBriefSource';
import { CommunicationError } from '../src/lib/clientCommunication';
import { deniesPain, inReviewOrder, inTheirWords, isPlaceToLook, noteSignals, painIn, type VideoBrief } from '../src/lib/videoBriefs';
import { eraseLocalClient } from '../tools/coach-os/src/lib/clientErasure';
import { briefSource, listVideos, writeBrief as writeBriefOf, type BriefIdeas, type VideoRef, type VideosDeps } from '../tools/coach-os/src/lib/clientVideosClient';
import { getSessionStore } from '../tools/coach-os/src/lib/sessionRoute';
import { GET as threadGET } from '../tools/coach-os/src/pages/api/client-communication';
import { GET as briefGET, POST as briefPOST } from '../tools/coach-os/src/pages/api/client-communication/videos/[messageId]/brief';
import { GET as videosGET } from '../tools/coach-os/src/pages/api/client-videos';
import { migrationFiles } from './support/d1-migrations.mjs';
import { numberedFootage } from './support/numbered-footage';
import { d1 } from './support/transactional-d1';

/**
 * Private review briefs (issue #85), through the real Coach OS route handlers
 * and the Worker's real queries on the real schema. Clients and footage are
 * synthetic.
 */

const CLIENT = 'lifter@example.test';
const WORKER = 'https://worker.example.test';
const origin = 'https://coachos.example.test';
const DAY = 86_400_000;
const NOW = Date.now();
const dateKey = (at: number) => new Date(at).toISOString().slice(0, 10);
const today = dateKey(NOW), lastWeek = dateKey(NOW - 7 * DAY);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const dataDir = await mkdtemp(join(tmpdir(), 'video-briefs-'));
const videosDir = join(dataDir, 'client-videos');
process.env.COACH_OS_SESSION_DATA_DIR = dataDir;
process.env.COACH_OS_PUBLIC_ORIGIN = origin;
process.env.COACH_OS_LIBRARY_API_URL = WORKER;
process.env.COACH_OS_REVIEW_BRIEFS = 'true';

const sql = new DatabaseSync(':memory:');
const migrations = fileURLToPath(new URL('../db/migrations', import.meta.url));
for (const file of migrationFiles(migrations)) sql.exec(readFileSync(join(migrations, file), 'utf8'));
const squat = (date: string, occurrenceId: string) => ({ date, title: 'Lower A', nodes: [{ kind: 'group', title: 'Strength', rounds: 2, children: [
  { kind: 'prescription', occurrenceId, exerciseStableId: 'ex:squat', name: 'Back squat', uniform: true, perRound: [{ reps: '5', load: '135#', rpe: '' }], notes: '' },
] }] });
sql.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(CLIENT, JSON.stringify({ trainingPlan: [squat(lastWeek, 'squat-1'), squat(today, 'squat-2')] }));

/** What happens once, between the Worker reading a video and Coach OS hearing about it. */
let meanwhile: (() => void) | null = null;
let down = false;
async function answered<T>(reading: Promise<T>): Promise<T> {
  const read = await reading;
  const happens = meanwhile;
  meanwhile = null;
  happens?.();
  return read;
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  const { email, messageId, filter } = Object.fromEntries(url.searchParams);
  assert.equal(url.origin, WORKER);
  if (url.pathname === '/api/admin/communication') return Response.json(await communicationGet(d1(sql), email, 'coach', url));
  assert.equal(url.pathname, '/api/admin/communication/videos');
  if (down) return Response.json({ error: 'Down' }, { status: 503 });
  try {
    return Response.json(filter === 'brief' ? await answered( clientVideoBriefSource(d1(sql), email, messageId)) : await listClientVideosForReview(d1(sql), { email, messageId }));
  } catch (error) {
    if (error instanceof CommunicationError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}) as typeof fetch;
test.after(async () => {
  globalThis.fetch = realFetch;
  getSessionStore().close();
  await rm(dataDir, { recursive: true, force: true });
});

const call = (path: string, body?: object) => {
  const request = new Request(`${origin}${path}`, body && { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const url = new URL(request.url);
  const messageId = /videos\/([^/]+)\/brief$/.exec(url.pathname)?.[1];
  const context = { request, url, params: { messageId } } as unknown as Parameters<typeof briefPOST>[0];
  if (messageId) return body ? briefPOST(context) : briefGET(context);
  return url.pathname === '/api/client-videos' ? videosGET(context) : threadGET(context);
};
const coachOs = ((input: URL, init: RequestInit = {}) => call(`${input.pathname}${input.search}`, init.body ? JSON.parse(String(init.body)) : undefined)) as unknown as typeof fetch;
const deps: VideosDeps = { fetch: coachOs, connection: { target: origin, origin }, videosDir };

function message(n: number, conversation: string, sender: 'client' | 'coach', body: string, sentAt: number) {
  sql.prepare('INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, ?, ?, ?)').run(id(n), conversation, sender, body, sentAt);
}
function conversation(name: string, about: { exercise?: string; date?: string; occurrence?: string } = {}) {
  sql.prepare('INSERT INTO client_conversations (id, client_email, title, exercise_name, workout_date, occurrence_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(name, CLIENT, name, about.exercise ?? null, about.date ?? null, about.occurrence ?? null, NOW);
}
function video(n: number, conversationId: string, note: string, sentAt: number) {
  message(n, conversationId, 'client', note, sentAt);
  sql.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, upload_expires_at, created_at, scheduled_deletion_at)
    VALUES (?, ?, ?, 'ready', 100, 3, ?, ?, ?)`).run(id(n), `uid-${n}`, CLIENT, sentAt, sentAt, NOW + 80 * DAY);
  return { email: CLIENT, messageId: id(n) };
}
/** Written from the footage that is there now. */
const writeBrief = (to: VideosDeps, ref: VideoRef, ideas: BriefIdeas, options?: { dryRun?: boolean }) =>
  writeBriefOf(to, ref, String(sql.prepare('SELECT stream_uid FROM client_message_videos WHERE message_id = ?').get(ref.messageId)?.stream_uid), ideas, options);
const nothing: BriefIdeas = { question: null, pain: [], exercise: null, reps: [], checks: [] };
const path = (n: number) => `/api/client-communication/videos/${id(n)}/brief?email=${encodeURIComponent(CLIENT)}`;
const facts = async (n: number) => (await call(path(n))).json();
const dismissOn = async (streamUid: string, n: number, ...lines: string[]) => (await (await call(path(n), { action: 'dismiss', streamUid, lines })).json()).brief as VideoBrief | null;
const dismiss = (n: number, ...lines: string[]) => dismissOn(`uid-${n}`, n, ...lines);
const listed = async (n: number) => (await listVideos(deps, CLIENT)).videos.find(({ messageId }) => messageId === id(n))!;
const inThread = async (conversationId: string, n: number) => {
  const thread = await (await call(`/api/client-communication?email=${encodeURIComponent(CLIENT)}&conversationId=${conversationId}`)).json();
  return thread.messages.find((item: { id: string }) => item.id === id(n)).video.brief as VideoBrief | null;
};
function rows() {
  const local = new DatabaseSync(join(dataDir, 'sessions.sqlite'), { readOnly: true });
  try { return local.prepare('SELECT COUNT(*) AS n FROM client_video_briefs').get()!.n; } finally { local.close(); }
}
const readState = () => JSON.stringify(sql.prepare('SELECT id, coach_read_at, client_read_at, addressed_at FROM client_conversations ORDER BY id').all());

// Last week's squat with the coach's reply, then two sets in one thread today, then a video with nothing attached.
conversation('last-week', { exercise: 'Back squat', date: lastWeek, occurrence: 'squat-1' });
video(1, 'last-week', 'First try', NOW - 7 * DAY);
message(2, 'last-week', 'coach', 'Sit back a little more.', NOW - 6 * DAY);
conversation('today', { exercise: 'Back squat', date: today, occurrence: 'squat-2' });
const first = video(3, 'today', 'My left knee pinches at the bottom.', NOW - 5000);
const second = video(4, 'today', 'Better depth on this one?', NOW - 4000);
conversation('loose');
const loose = video(5, 'loose', 'No pain today, just filming.', NOW - 6000);
sql.prepare(`INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, exercise_name, changed_at) VALUES (?, ?, 'squat-2', 1, '', 140, 5, 'Back squat', '2026-01-01T00:00:00Z')`).run(CLIENT, today);
await mkdir(join(videosDir, CLIENT), { recursive: true });
await numberedFootage(join(videosDir, CLIENT, `${id(3)}.mp4`), { fps: 30, seconds: 3 });

test('a brief is written by command, moved onto real frames, and written again without a second one', async () => {
  const before = readState();
  const source = await briefSource(deps, first);
  assert.deepEqual(source.exercise!.sets.map(({ planned, done }) => [planned, done]), [['135 × 5', '140 × 5'], ['135 × 5', null]]);
  assert.deepEqual([source.previous!.messageId, source.previous!.reply!.body], [id(1), 'Sit back a little more.']);
  assert.deepEqual(source.workouts, []);

  const ideas = { ...nothing, question: 'Is my depth better?', pain: ['left knee pinches'], reps: [2, 1], checks: [{ seconds: 1.5, place: 'left knee at the bottom of rep 1' }] };
  assert.equal((await writeBrief(deps, first, ideas, { dryRun: true })).dryRun, true);
  assert.equal(await inThread('today', 3), null);
  await writeBrief(deps, first, ideas);
  const brief = (await inThread('today', 3))!;
  assert.deepEqual([brief.question, brief.pain, brief.repsMs, brief.checks], ['Is my depth better?', ['My left knee pinches at the bottom.'], [1017, 2016], [{ timeMs: 1517, place: 'left knee at the bottom of rep 1' }]]);

  await writeBrief(deps, first, { ...ideas, question: 'How is my depth?' });
  assert.equal((await inThread('today', 3))!.question, 'How is my depth?');
  assert.equal(rows(), 1);
  assert.equal(readState(), before);
});

test('it refuses a finding, invented words, a time outside the video and a fourth point', async () => {
  const kept = await inThread('today', 3);
  for (const [change, reason] of [
    [{ checks: [{ seconds: 1, place: 'left knee caves in' }] }, /place to look/],
    [{ pain: ['my hip hurts'] }, /own words/],
    [{ reps: [3.2] }, /3\.00 seconds long/],
    [{ checks: [0.5, 1, 1.5, 2].map(seconds => ({ seconds, place: 'left knee' })) }, /up to 3 points/],
    [{ exercise: { mode: 'exercise', name: 'Front squat' } }, /already about Back squat/],
  ] as [Partial<BriefIdeas>, RegExp][]) await assert.rejects(writeBrief(deps, first, { ...nothing, ...change }), reason);
  assert.equal((await call(path(3), { action: 'write', brief: { question: null, pain: [], exercise: null, repsMs: [3000], checks: [] } })).status, 400);
  assert.deepEqual(await inThread('today', 3), kept);
  for (const place of ['left knee at the bottom of rep 3', 'Feet before the first rep', 'bar path from rep 4 to rep 5', 'left foot, right foot', 'upper back between the first and last rep', 'back angle during the descent', 'hip height relative to the knees']) assert.ok(isPlaceToLook(place), place);
  for (const place of ['knees are uneven', 'depth too shallow', 'does the knee track?', "heel isn't down", 'Heels lift off the floor', 'knees in at the bottom', 'hips rise first', 'knees back', 'hips left at the top', 'knee pain', 'butt wink']) assert.ok(!isPlaceToLook(place), place);
});

test('a dismissed line stays dismissed when an agent runs again, and so does the whole brief', async () => {
  const again = { ...nothing, question: 'How is my depth?', checks: [{ seconds: 1.5, place: 'left knee at the bottom of rep 1' }, { seconds: 2.5, place: 'feet at the top' }] };
  await dismiss(3, 'question', 'check:1517', 'previous');
  const { brief } = await writeBrief(deps, first, again);
  assert.equal('question' in brief!, false);
  assert.deepEqual(brief!.checks.map(({ timeMs }) => timeMs), [2516]);
  // The note says it hurts, so the brief does even when the agent leaves it out.
  assert.deepEqual(brief!.pain, ['My left knee pinches at the bottom.']);
  assert.ok(brief!.dismissed.includes('previous'));
  assert.equal(await dismiss(3, 'all'), null);
  assert.deepEqual((await writeBrief(deps, first, again)).brief, null);
  const { brief: listedBrief, briefDismissed } = await listed(3);
  assert.deepEqual([listedBrief, briefDismissed, await inThread('today', 3)], [null, true, null]);
  // Nor does a run that fails half-way bring any of it back, or leave a brief where there was none.
  down = true;
  for (const video of [first, loose]) await assert.rejects(writeBriefOf(deps, video, 'uid-3', { ...nothing, question: 'Again?' }), /Down/);
  down = false;
  assert.deepEqual([(await listed(3)).briefDismissed, (await writeBrief(deps, first, again)).brief], [true, null]);
  assert.equal(rows(), 1);
});

test('a second video in one thread has the first as its previous one, and only its own brief', async () => {
  await writeBrief(deps, second, { ...nothing, question: 'Is the depth better?' });
  // What hurt in the first one is not said of this one.
  await assert.rejects(writeBrief(deps, second, { ...nothing, pain: ['left knee pinches'] }), /own words/);
  assert.equal((await inThread('today', 4))!.question, 'Is the depth better?');
  const { previous } = await facts(4);
  assert.deepEqual([previous.messageId, previous.reply], [id(3), null]);
  // A reply sent after this video answers this one, unless it shows the first one's stills.
  message(6, 'today', 'coach', 'Both look strong.', NOW - 3000);
  assert.equal((await facts(4)).previous.reply, null);
  sql.prepare("INSERT INTO client_message_images (message_id, position, image_id, client_email, status, content_type, size_bytes, upload_expires_at, created_at, source_video_message_id, source_time_ms) VALUES (?, 0, 'image-1', ?, 'ready', 'image/jpeg', 1, 1, 1, ?, 0)").run(id(6), CLIENT, id(3));
  assert.equal((await facts(4)).previous.reply.body, 'Both look strong.');
});

test('the reply shown with a previous video is about that one, and may come after the current video', async () => {
  conversation('mixed', { exercise: 'Row' });
  video(10, 'mixed', 'Row', NOW - 90_000);
  video(11, 'mixed', 'Deadlift', NOW - 80_000);
  sql.prepare("UPDATE client_message_videos SET exercise_name = 'Deadlift' WHERE message_id = ?").run(id(11));
  message(12, 'mixed', 'coach', 'For the deadlift, keep the bar close.', NOW - 70_000);
  conversation('row-again', { exercise: 'Row' });
  const again = video(13, 'row-again', 'Row again', NOW - 60_000);
  const { previous } = await facts(13);
  assert.deepEqual([previous.messageId, previous.reply], [id(10), null]);
  conversation('deadlift-again', { exercise: 'Deadlift' });
  video(14, 'deadlift-again', 'Deadlift again', NOW - 75_000);
  assert.equal((await facts(14)).previous.reply.body, 'For the deadlift, keep the bar close.');
  // Gone from Stream with no archive copy, there is nothing to write about.
  sql.prepare('UPDATE client_message_videos SET scheduled_deletion_at = 1 WHERE message_id = ?').run(id(13));
  await assert.rejects(briefSource(deps, again), /no such video/);
  for (const n of [10, 11, 12, 13, 14]) for (const [table, key] of [['client_message_videos', 'message_id'], ['client_messages', 'id']]) sql.prepare(`DELETE FROM ${table} WHERE ${key} = ?`).run(id(n));
});

test('with no exercise attached one is suggested from the workouts, and only the coach attaches it', async () => {
  const source = await briefSource(deps, loose);
  assert.deepEqual([source.exercise, source.previous, source.workouts.map(({ date }) => date)], [null, null, [today, lastWeek]]);
  const pick = (occurrenceId: string, round: number) => ({ ...nothing, exercise: { mode: 'set', workoutDate: today, occurrenceId, round, side: null } }) as BriefIdeas;
  await assert.rejects(writeBrief(deps, loose, pick('made-up', 1)), /from `workouts`/);
  await assert.rejects(writeBrief(deps, loose, pick('squat-2', 9)), /no Set 9/);
  const { brief } = await writeBrief(deps, loose, pick('squat-2', 1));
  assert.deepEqual(brief!.exercise, { mode: 'set', name: 'Back squat', workoutTitle: 'Lower A', workoutDate: today, occurrenceId: 'squat-2', round: 1, side: '' });
  assert.deepEqual(brief!.pain, []);
  assert.deepEqual(await facts(5), { exercise: null, previous: null });

  await setClientVideoContext(d1(sql), CLIENT, { action: 'video-context', messageId: id(5), mode: 'set', workoutDate: today, occurrenceId: 'squat-2', round: 1 });
  const now = await facts(5);
  assert.deepEqual([now.exercise.name, now.exercise.sets.length, now.exercise.sets[0].done, now.previous.messageId], ['Back squat', 1, '140 × 5', id(1)]);
  // The first ever video of it has nothing before.
  assert.equal((await facts(1)).previous, null);
});

test('waiting videos go by a direct question, reported pain, then the longest wait, with pain as the client wrote it', async () => {
  // The coach has written after 1, 3 and 4. The brief of 3 asked and named pain, though all of it is dismissed.
  assert.deepEqual((await listVideos(deps, CLIENT)).videos.map(({ messageId, answered }) => [messageId, answered]), [[id(5), false], [id(3), true], [id(4), true], [id(1), true]]);
  await assert.rejects(writeBrief(deps, loose, { ...nothing, pain: ['pain today'] }), /no pain there/);
  // The question is in the brief alone. Dismissing it, or all of it, does not move the video.
  await writeBrief(deps, loose, { ...nothing, question: 'Is this right?' });
  for (const line of ['question', 'all']) { await dismiss(5, line); assert.equal((await listed(5)).asks, true); }
  const waiting = (messageId: string, note: string, sentAt: number, answered = false) => ({ messageId, sentAt, answered, ...noteSignals(note) });
  assert.deepEqual(inReviewOrder([
    waiting('old', 'Set 1', 1), waiting('answered', 'My hip aches. Why?', 0, true), waiting('newer-pain', 'Hip aches.', 3), waiting('older-pain', 'My hip aches.', 2), waiting('asks', 'ok?', 6), waiting('both', 'My hip aches. Why?', 7),
  ]).map(({ messageId }) => messageId), ['both', 'asks', 'older-pain', 'newer-pain', 'old', 'answered']);
  assert.deepEqual(painIn('Felt great, no knee pain. It didn’t hurt.\nBut my hip was sore after!'), ['But my hip was sore after!']);
  for (const fine of ['I did not feel any knee pain.', 'No lower back pain or numbness', 'It never hurts', 'Pain-free today']) assert.deepEqual(painIn(fine), [], fine);
  for (const hurts of ['I did not sleep and my knee hurts', 'No it hurts', 'Still not pain free', 'No pain but sore', 'It is not my knee, my hip aches']) assert.deepEqual(painIn(hurts), [hurts]);
  assert.ok(deniesPain('Pain-free today.') && deniesPain('I did not feel any knee pain') && !deniesPain('My hip hurts') && !deniesPain('Feels tight'));
  assert.deepEqual(inTheirWords('Set 2. It does not hurt today. Thanks', 'hurt today'), ['It does not hurt today.']);
  assert.deepEqual(inTheirWords('No knee pain on set one. My knee pain is back.', 'knee pain'), ['No knee pain on set one.', 'My knee pain is back.']);
});

test('a brief is not shown for footage that replaced what it was written about', async () => {
  await dismiss(4, 'question');
  sql.prepare("UPDATE client_message_videos SET stream_uid = 'uid-new' WHERE message_id = ?").run(id(4));
  assert.deepEqual([await inThread('today', 4), (await listed(4)).brief], [null, null]);
  await assert.rejects(writeBriefOf(deps, second, 'uid-4', { ...nothing, question: 'From the old footage?' }), /not the footage/);
  // Written again, nothing dismissed on the old footage is missing, nor what a page still showing it dismisses.
  assert.equal((await writeBrief(deps, second, { ...nothing, question: 'And now?' })).brief!.question, 'And now?');
  assert.equal(await dismiss(4, 'all'), null);
  assert.equal((await inThread('today', 4))!.question, 'And now?');
});

test('off by default: an agent gets and writes nothing, and nothing is archived for it', async () => {
  delete process.env.COACH_OS_REVIEW_BRIEFS;
  try {
    await assert.rejects(briefSource(deps, second), /off for this coach/);
    await assert.rejects(writeBrief(deps, second, { ...nothing, question: 'Why?' }), /off for this coach/);
    await assert.rejects(writeBrief(deps, second, { ...nothing, reps: [1] }), /off for this coach/);
    // What was written before can still be read and dismissed.
    assert.equal((await inThread('today', 4))!.question, 'And now?');
  } finally { process.env.COACH_OS_REVIEW_BRIEFS = 'true'; }
});

test('no brief is in what the client app gets, and erasing the client removes every one', async () => {
  const client = JSON.stringify([
    await communicationGet(d1(sql), CLIENT, 'client', new URL(`${WORKER}/?conversationId=today`)), await communicationGet(d1(sql), CLIENT, 'client', new URL(WORKER)),
  ]);
  assert.match(client, /Better depth on this one/);
  assert.doesNotMatch(client, /brief|And now\?|stream/i);

  const erase = (execute: boolean) => eraseLocalClient({ coachDbPath: join(dataDir, 'none.db'), sessionDataDir: dataDir, clientFilesDir: join(dataDir, 'none'), followUpsDir: join(dataDir, 'none'), email: CLIENT, execute })
    .find(({ place }) => place === 'sessions.sqlite client_video_briefs')?.count;
  const gone = () => { for (const table of ['client_message_images', 'client_message_videos', 'client_messages', 'client_conversations']) sql.exec(`DELETE FROM ${table}`); };
  // Erased while one is on its way: nothing is left of it.
  // Another one starting right after does not let the first one through.
  let other: Promise<unknown> = Promise.resolve();
  meanwhile = () => { gone(); assert.equal(erase(true), 3); other = assert.rejects(writeBriefOf(deps, second, 'uid-new', { ...nothing, question: 'Later' }), /no such video/); };
  await assert.rejects(writeBrief(deps, second, { ...nothing, question: 'Late' }), /was erased/);
  await other;
  assert.equal(erase(false), undefined);
  // Nor does a page left open bring one back.
  assert.equal(await dismissOn('uid-new', 4, 'question'), null);
  assert.equal(erase(false), undefined);
});
