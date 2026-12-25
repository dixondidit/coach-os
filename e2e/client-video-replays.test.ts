import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { R2Bucket } from '@cloudflare/workers-types';
import { eraseClient } from '../src/lib/clientErasure';
import { loadLibrarySubmissions, setClientVideoContext, signClientVideoPlayback } from '../src/lib/clientMessageVideos';
import { claimReplays, cleanReplays, pendingReplay, publishReplay, recordReplayUpload, serveReplay } from '../src/lib/clientVideoReplays';
import { replayUpload } from '../src/lib/replayUpload';
import { prepareVideoReplays } from '../tools/coach-os/src/lib/clientVideoReplays';
import { migrationFiles } from './support/d1-migrations.mjs';
import { d1 } from './support/transactional-d1';

const DAY = 86_400_000;
const CLIENT = 'client@example.test';
const OTHER = 'other@example.test';
const endpoint = 'https://worker.example.test/api/communication/videos';
const data = '0123456789';
const created = Date.UTC(2024, 1, 29, 15, 22, 13, 450);
const cutoff = Date.UTC(2026, 1, 28, 15, 22, 13, 450);

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../db/migrations', import.meta.url).pathname;
  for (const file of migrationFiles(dir)) sql.exec(readFileSync(join(dir, file), 'utf8'));
  const db = d1(sql);
  for (const email of [CLIENT, OTHER]) sql.prepare("INSERT INTO clients (email, name) VALUES (?, 'Client')").run(email);

  function video(at = created, email = CLIENT, sender = 'client', id = crypto.randomUUID()) {
    sql.prepare("INSERT INTO client_conversations (id, client_email, title, updated_at, exercise_name) VALUES (?, ?, 'Private', ?, 'Row')").run(id, email, at);
    sql.prepare("INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, ?, '', ?)").run(id, id, sender, at + 30);
    sql.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, preview_url,
      size_bytes, archived_at, archive_size_bytes, created_at, scheduled_deletion_at, upload_expires_at, duration_seconds)
      VALUES (?, ?, ?, 'ready', 'https://stream.example.test', 10000, ?, ?, ?, ?, ?, 24)`)
      .run(id, 'stream-' + id, email, at + DAY, data.length, at, at + 90 * DAY, at + 1000);
    return id;
  }
  const row = (id: string) => sql.prepare('SELECT * FROM client_video_replays WHERE message_id = ?').get(id);
  const library = (now: number, enabled = true) => loadLibrarySubmissions(db, CLIENT, now, enabled);
  const keys = new Set<string>();
  const bucket = {
    async get(key: string, { range }: { range?: { offset: number; length: number } }) {
      if (!keys.has(key)) return null;
      const bytes = range ? data.slice(range.offset, range.offset + range.length) : data;
      return { size: data.length, etag: 'opaque', body: new Response(bytes).body };
    },
    async delete(batch: string | string[]) { for (const key of [batch].flat()) keys.delete(key); },
  } as unknown as R2Bucket;
  async function prepare(now: number) {
    for (const job of await claimReplays(db, now)) {
      const ticket = String(job.ticket);
      const copy = await pendingReplay(db, ticket, now);
      keys.add(copy!.object_key);
      assert.ok(await publishReplay(db, ticket, 'opaque', now));
    }
  }
  const read = (id: string, now: number, range = '', email: string | null = CLIENT, storage = bucket) =>
    serveReplay(db, storage, email, id, new Request(endpoint, { headers: { Range: range } }), now);
  return { db, sql, video, row, library, keys, bucket, prepare, read };
}

test('one Library entry crosses day 90 with its original date, order and set, then ends at the UTC anniversary', async () => {
  const { db, sql, video, library, read, prepare, keys, bucket } = fixture();
  const id = video();
  const newer = video(created + 45 * DAY);
  const handoff = created + 90 * DAY;
  sql.prepare(`UPDATE client_message_videos SET exercise_name = 'Split squat', workout_date = '2024-02-28',
    exercise_stable_id = 'split', occurrence_id = 'occ', set_round = 3, set_side = 'left' WHERE message_id = ?`).run(id);
  assert.deepEqual(await claimReplays(db, created + 76 * DAY - 1), []);
  await prepare(created + 76 * DAY);
  assert.equal(keys.size, 1);
  assert.equal((await read(id, handoff - 1)).status, 404);
  const before = await library(handoff - 1);
  assert.deepEqual(before.map(entry => entry.video.messageId), [newer, id]);
  assert.deepEqual(before[1], {
    exerciseName: 'Split squat', exerciseStableId: 'split', occurrenceId: 'occ',
    video: { messageId: id, createdAt: created + 30, workoutDate: '2024-02-28', setLabel: 'Set 3 · Left', durationSeconds: 24, aspect: null },
  });
  assert.deepEqual(await library(handoff), before);
  assert.deepEqual(await library(handoff, false), [before[0]]);
  await assert.rejects(signClientVideoPlayback({ db, email: CLIENT, messageId: id, now: handoff,
    stream: () => { throw new Error('Unexpected Stream access'); } }), { status: 410 });
  assert.equal(await (await read(id, handoff)).text(), data);
  assert.equal((await read(id, cutoff - 1)).status, 200);
  assert.equal((await read(id, cutoff, 'bytes=0-1')).status, 404);
  assert.deepEqual(await library(cutoff), []);
  assert.equal(keys.size, 1);
  await cleanReplays(db, bucket, cutoff);
  assert.equal(keys.size, 0);
  assert.equal(sql.prepare('SELECT archived_at FROM client_message_videos WHERE message_id = ?').get(id)!.archived_at, created + DAY);
});

test('each range checks client, owner, sender, exercise context and active status before using storage', async () => {
  const { sql, video, read, prepare, row, db, keys, bucket } = fixture();
  const now = created + 200 * DAY;
  const id = video();
  const coach = video(created, CLIENT, 'coach');
  const general = video();
  sql.prepare('UPDATE client_conversations SET exercise_name = NULL WHERE id = ?').run(general);
  const foreign = video(created, OTHER);
  const mismatch = video();
  sql.prepare('UPDATE client_conversations SET client_email = ? WHERE id = ?').run(OTHER, mismatch);
  const unarchived = video();
  sql.prepare('UPDATE client_message_videos SET archived_at = NULL WHERE message_id = ?').run(unarchived);
  await prepare(now);
  assert.equal(keys.size, 2);
  for (const denied of [coach, general, foreign, mismatch, unarchived, crypto.randomUUID()]) {
    assert.equal((await read(denied, now, 'bytes=0-1')).status, 404);
  }
  assert.equal((await read(id, now, 'bytes=1-2', null)).status, 401);
  assert.equal((await read(id, now, 'bytes=1-2', OTHER)).status, 404);
  for (const [range, part, contentRange] of [['bytes=0-1', '01', '0-1'], ['bytes=7-', '789', '7-9'], ['bytes=-2', '89', '8-9']]) {
    const response = await read(id, now, range);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes ${contentRange}/10`);
    assert.equal(response.headers.get('content-length'), String(part.length));
    assert.equal(await response.text(), part);
  }
  const invalid = await read(id, now, 'bytes=10-');
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */10');

  sql.prepare("UPDATE client_messages SET sender = 'coach' WHERE id = ?").run(id);
  assert.equal((await read(id, now, 'bytes=6-')).status, 404);
  sql.prepare("UPDATE client_messages SET sender = 'client' WHERE id = ?").run(id);
  sql.prepare('UPDATE client_conversations SET exercise_name = NULL WHERE id = ?').run(id);
  assert.equal((await read(id, now, 'bytes=6-')).status, 404);
  sql.prepare("UPDATE client_conversations SET exercise_name = 'Row' WHERE id = ?").run(id);
  sql.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(CLIENT);
  assert.equal((await read(id, now, 'bytes=6-')).status, 404);
  await cleanReplays(db, bucket, now);
  assert.equal(row(id), undefined);
  assert.equal(keys.size, 1);
  assert.equal((await read(foreign, now, 'bytes=0-1', OTHER)).status, 206);
});

test('restoring an archived client or a cleared exercise tag brings their replays back', async () => {
  const { db, sql, video, read, prepare, bucket, keys, library } = fixture();
  const now = created + 200 * DAY;
  const ids = [video(), video()];
  sql.prepare('UPDATE client_conversations SET exercise_name = NULL WHERE id = ?').run(ids[1]);
  const tag = (mode: 'exercise' | 'clear') => setClientVideoContext(db, CLIENT, { action: 'video-context', messageId: ids[1], mode, exerciseName: 'Row' }, now);
  await tag('exercise');
  await prepare(now);
  assert.equal(keys.size, 2);

  await tag('clear');
  await cleanReplays(db, bucket, now);
  assert.equal(keys.size, 1);
  sql.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(CLIENT);
  await cleanReplays(db, bucket, now);
  assert.equal(keys.size, 0);

  sql.prepare("UPDATE clients SET status = 'active' WHERE email = ?").run(CLIENT);
  await tag('exercise');
  await prepare(now + DAY);
  for (const id of ids) assert.equal((await read(id, now + DAY)).status, 200);
  assert.equal((await library(now + DAY)).length, 2);
});

test('a client restored after a failed erasure does not get their erased replays back', async () => {
  const { db, sql, video, read, prepare, bucket, keys } = fixture();
  const now = Date.now();
  const id = video(now - 110 * DAY);
  await prepare(now);
  sql.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(CLIENT);
  const provider = { deleteAsset: async () => {} };
  const offline = { ...bucket, delete: async () => { throw new Error('offline'); } };
  await assert.rejects(eraseClient({ db, email: CLIENT, stream: provider, images: provider, replays: offline, execute: true }), /offline/);
  await cleanReplays(db, bucket, now);
  sql.prepare("UPDATE clients SET status = 'active' WHERE email = ?").run(CLIENT);
  await prepare(now + DAY);
  assert.equal((await read(id, now + DAY)).status, 404);
  assert.equal(keys.size, 0);
});

test('an upload that storage will not abort is reported without keeping other expired replays', async () => {
  const { db, video, prepare, bucket, keys, row } = fixture();
  const now = created + 200 * DAY;
  video();
  await prepare(now);
  const stuck = video();
  const [{ ticket }] = await claimReplays(db, now);
  assert.ok(await recordReplayUpload(db, String(ticket), 'stuck', now));
  const storage = { ...bucket, resumeMultipartUpload: () => ({ abort: async () => { throw new Error('internal error (10001)'); } }) } as unknown as R2Bucket;
  await assert.rejects(cleanReplays(db, storage, cutoff), /10001/);
  assert.equal(keys.size, 0);
  assert.equal(row(stuck)!.state, 'deleting');
});

test('outages are retryable, missing or detached copies retire permanently, deletion failures keep cleanup work', async () => {
  const { db, sql, video, read, prepare, keys, row, bucket, library } = fixture();
  const now = created + 200 * DAY;
  const id = video();
  const detached = video();
  await prepare(now);
  const down = { ...bucket, get: async () => { throw new Error('private object path'); } };
  const unavailable = await read(id, now, '', CLIENT, down);
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), '');
  assert.equal(await (await read(id, now)).text(), data);
  keys.delete(String(row(id)!.object_key));
  assert.equal((await read(id, now)).status, 404);
  sql.prepare('DELETE FROM client_message_videos WHERE message_id = ?').run(detached);
  assert.deepEqual(await library(now), []);
  await assert.rejects(cleanReplays(db, { ...bucket, delete: async () => { throw new Error('offline'); } }, now), /offline/);
  assert.equal(keys.size, 1);
  assert.equal(row(id)!.state, 'deleting');
  await cleanReplays(db, bucket, now);
  assert.equal(keys.size, 0);
  assert.deepEqual(await claimReplays(db, now + DAY), []);
});

test('erasure blocks pending uploads and stale retries, even after the message ID is reused', async () => {
  const { db, sql, video, prepare, bucket, keys, read } = fixture();
  const now = Date.now();
  const at = now - 110 * DAY;
  const id = video(at);
  const other = video(at, OTHER);
  await prepare(now);
  const waiting = video(at);
  const [job] = await claimReplays(db, now);
  const ticket = String(job.ticket);
  const provider = { deleteAsset: async () => {} };
  const erase = (replays?: R2Bucket, execute = true) => eraseClient({ db, email: CLIENT, stream: provider, images: provider, replays, execute });
  assert.equal((await erase(bucket, false)).tables.client_video_replays, 2);
  assert.equal(keys.size, 2);
  await assert.rejects(erase(), /Playback storage/);
  await assert.rejects(erase({ ...bucket, delete: async () => { throw new Error('offline'); } }), /offline/);
  assert.equal((await read(id, now)).status, 404);
  assert.equal(await publishReplay(db, ticket, 'late', now), false);
  await erase(bucket);
  assert.equal(keys.size, 1);
  assert.equal((await read(other, now, '', OTHER)).status, 200);
  assert.equal(await pendingReplay(db, ticket, now), null);
  video(at, OTHER, 'client', waiting);
  const [replacement] = await claimReplays(db, now);
  assert.notEqual(replacement.ticket, ticket);
  const stale = new Request(endpoint, { method: 'POST', body: JSON.stringify({ action: 'start', ticket }) });
  assert.equal((await replayUpload(db, bucket, stale)).status, 409);
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM client_message_videos WHERE client_email = ?').get(CLIENT)!.n, 0);
});

test('the hourly job rotates missing files, retries failed uploads and recovers a completed object without uploading it twice', async t => {
  const { db, sql, video, row, bucket, read, keys } = fixture();
  const now = Date.now();
  const missing = video(now - 145 * DAY);
  const id = video(now - 89 * DAY);
  const videosDir = await mkdtemp(join(tmpdir(), 'replays-'));
  t.after(() => rm(videosDir, { recursive: true, force: true }));
  await mkdir(join(videosDir, CLIENT));
  const file = join(videosDir, CLIENT, `${id}.mp4`);
  await writeFile(file, data);
  const attempts: string[] = [];
  let completions = 0;
  let aborted = 0;
  const storage = {
    ...bucket,
    head: async (key: string) => keys.has(key) ? { size: data.length, etag: 'opaque' } : null,
    createMultipartUpload: async () => ({ uploadId: crypto.randomUUID() }),
    resumeMultipartUpload: (key: string, uploadId: string) => ({
      async abort() { aborted++; },
      async uploadPart(partNumber: number, body: ReadableStream) {
        attempts.push(uploadId);
        assert.equal(await new Response(body).text(), data);
        if (attempts.length === 1) throw new Error('interrupted');
        return { partNumber, etag: 'part' };
      },
      async complete() {
        completions++;
        keys.add(key);
        throw new Error('lost acknowledgement');
      },
    }),
  } as unknown as R2Bucket;
  const options = {
    apiUrl: endpoint, headers: {}, videosDir,
    fetch: async (url: URL | RequestInfo, init?: RequestInit) => {
      const request = new Request(url, init);
      if (init?.body instanceof Blob) request.headers.set('Content-Length', String(init.body.size));
      return replayUpload(db, storage, request);
    },
  };
  const retry = () => sql.exec('UPDATE client_video_replays SET attempted_at = 0');
  assert.deepEqual(await prepareVideoReplays(options), { prepared: 0, failed: 2 });
  assert.equal(row(missing)!.upload_id, null);
  assert.equal(row(id)!.state, 'pending');
  assert.deepEqual(await prepareVideoReplays(options), { prepared: 0, failed: 0 });
  retry();
  assert.deepEqual(await prepareVideoReplays(options), { prepared: 0, failed: 2 });
  assert.equal(aborted, 1);
  assert.equal(new Set(attempts).size, 2);
  retry();
  assert.deepEqual(await prepareVideoReplays(options), { prepared: 1, failed: 1 });
  assert.equal(completions, 1);
  assert.equal(await (await read(id, now + DAY)).text(), data);
  await cleanReplays(db, storage, now + 700 * DAY);
  assert.equal(keys.size, 0);
  assert.equal(await readFile(file, 'utf8'), data);
});

test('a late multipart completion cannot undo cleanup or publish after the source is removed', async () => {
  const { db, sql, video, bucket, keys, read } = fixture();
  const now = Date.now();
  const id = video(now - 100 * DAY);
  const [{ ticket }] = await claimReplays(db, now);
  const storage = {
    ...bucket,
    head: async () => null,
    createMultipartUpload: async () => ({ uploadId: 'inflight' }),
    resumeMultipartUpload: (key: string) => ({
      async abort() { throw new Error('No such upload (10024)'); },
      async complete() {
        // Simulate a provider finish arriving after deletion has swept the key.
        sql.prepare('DELETE FROM client_message_videos WHERE message_id = ?').run(id);
        await cleanReplays(db, storage, now);
        keys.add(key);
        return { size: data.length, etag: 'late' };
      },
    }),
  } as unknown as R2Bucket;
  const submit = (action: string) => replayUpload(db, storage, new Request(endpoint, {
    method: 'POST', body: JSON.stringify({ action, ticket, parts: [{ partNumber: 1, etag: 'part' }] }),
  }));
  assert.equal((await submit('start')).status, 200);
  assert.equal((await submit('complete')).status, 409);
  assert.equal((await submit('complete')).status, 409);
  assert.equal((await read(id, now)).status, 404);
  assert.equal(keys.size, 0);
});

test('a completion that lands after an archive and restore removes only its own file', async () => {
  const { db, sql, video, bucket, keys, prepare, read, row } = fixture();
  const now = Date.now();
  const id = video(now - 100 * DAY);
  const [{ ticket }] = await claimReplays(db, now);
  const status = (value: string) => sql.prepare('UPDATE clients SET status = ? WHERE email = ?').run(value, CLIENT);
  const storage = {
    ...bucket,
    head: async () => null,
    createMultipartUpload: async () => ({ uploadId: 'inflight' }),
    resumeMultipartUpload: (key: string) => ({
      async abort() {},
      async complete() {
        status('archived');
        await cleanReplays(db, storage, now);
        status('active');
        await prepare(now);
        keys.add(key);
        return { size: data.length, etag: 'late' };
      },
    }),
  } as unknown as R2Bucket;
  const submit = (action: string) => replayUpload(db, storage, new Request(endpoint, {
    method: 'POST', body: JSON.stringify({ action, ticket, parts: [{ partNumber: 1, etag: 'part' }] }),
  }));
  assert.equal((await submit('start')).status, 200);
  assert.equal((await submit('complete')).status, 409);
  assert.deepEqual([...keys], [row(id)!.object_key]);
  assert.equal((await read(id, now)).status, 200);
});

test('the bounded work list favors the Stream handoff, rejects stale tickets and respects a 731-day calendar window', async () => {
  const { db, sql, video, read, row } = fixture();
  const start = Date.UTC(2023, 3, 7);
  const end = Date.UTC(2025, 3, 7);
  for (let i = 0; i < 13; i++) video(start);
  const urgent = video(end - 82 * DAY);
  const jobs = await claimReplays(db, end - 1);
  assert.equal(jobs.length, 12);
  assert.ok(jobs.some(job => job.messageId === urgent));
  assert.equal((await claimReplays(db, end - 1)).length, 2);
  const old = jobs.find(job => job.messageId !== urgent)!;
  const oldTicket = String(old.ticket);
  assert.ok(await pendingReplay(db, oldTicket, end - 1));
  assert.equal(await pendingReplay(db, oldTicket, end), null);
  const stale = String(row(urgent)!.ticket);
  assert.equal((await claimReplays(db, end + DAY)).length, 1);
  assert.equal(await pendingReplay(db, stale, end + DAY), null);
  const current = String(row(urgent)!.ticket);
  sql.prepare('UPDATE client_message_videos SET client_email = ? WHERE message_id = ?').run(OTHER, urgent);
  sql.prepare('UPDATE client_conversations SET client_email = ? WHERE id = ?').run(OTHER, urgent);
  assert.equal(await publishReplay(db, current, 'replaced', end + DAY), false);
  assert.equal((await read(urgent, end + 10 * DAY, '', OTHER)).status, 404);
});
