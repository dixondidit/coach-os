import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readMigrationOrInitial } from './support/d1-migrations.mjs';
import {
  CLIENT_VIDEO_RETENTION_DAYS,
  CLIENT_VIDEO_UPLOAD_WINDOW_MS,
  clientVideoErrorResponse,
  listClientVideosForArchive,
  markClientVideoUploaded,
  notifyCoachOfClientVideo,
  prepareClientVideoArchive,
  reconcileClientVideoWebhook,
  refreshPendingClientVideos,
  recordClientVideoArchived,
  signClientVideoPlayback,
  signClientVideoPoster,
  startClientVideoUpload,
  type ClientVideoStream,
} from '../src/lib/clientMessageVideos';
import { CLIENT_VIDEO_MAX_SIZE_BYTES } from '../src/lib/clientVideoLimits';
import { clientVideoView, coachVideoView, type ClientVideoRow } from '../src/lib/clientVideoViews';
import { CommunicationError, readCommunication } from '../src/lib/clientCommunication';
import { communicationGet } from '../src/lib/communicationRoute';
import { CloudflareStreamManagementAdapter, type InspectedStreamVideo } from '../src/lib/cloudflareStreamManagement';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { MediaWorkflowError } from '../src/lib/mediaImageWorkflow';
import { CloudflareStreamDiscoveryAdapter } from '../src/lib/mediaProviders';
import { inspectDiscoveredAssetDeletion } from '../src/lib/mediaLifecycle';

/**
 * Client message videos (issue #278, ADR 0042): the server half, how it shows
 * up in Communication, the Stream adapter additions, and the two places media
 * code must keep its hands off client submissions.
 */

const CLIENT = 'client@example.com';
const OTHER = 'other@example.com';
const TEST_EMAIL_FROM = 'notifications@example.com';
const TEST_COACH_EMAIL = 'coach@example.com';
const DAY_MS = 24 * 60 * 60 * 1000;
const PREVIEW = (uid: string) => `https://customer-x.cloudflarestream.com/${uid}/watch`;
const SCHEMA = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations', import.meta.url));

function tableDdl(name: string) {
  const match = new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`).exec(SCHEMA);
  assert.ok(match, `db/schema.sql defines ${name}`);
  return match[0];
}

function uuid(n: number) {
  const hex = n.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const table of ['feedback', 'client_plans', 'client_conversations', 'client_messages', 'client_message_videos', 'client_message_images', 'coach_client_briefs']) {
    sqlite.exec(tableDdl(table));
  }
  // The checked-in migration must apply on top of a schema that already has it.
  sqlite.exec(readMigrationOrInitial(MIGRATIONS_DIR, '0022_client_message_videos.sql'));
  const plan = { trainingPlan: [{ date: '2026-09-09', title: 'Lower body strength', nodes: [{ kind: 'group', rounds: 1, children: [{ kind: 'prescription', occurrenceId: 'occurrence:squat', name: 'Split squat', perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '' }] }] }] };
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(CLIENT, JSON.stringify(plan));
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(OTHER, JSON.stringify(plan));
  const db = d1(sqlite);
  db.sqlite = sqlite;
  return db;
}

function d1(sqlite: DatabaseSync): any {
  const plain = (row: unknown) => (row ? { ...(row as Record<string, unknown>) } : null);
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => plain(statement.get(...values)),
    all: async () => ({ results: statement.all(...values).map(plain) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
    runSync: () => statement.run(...values),
  });
  return {
    prepare: (sql: string) => wrap(sqlite.prepare(sql)),
    // D1 runs a batch as one transaction.
    batch: async (statements: Array<{ runSync: () => unknown }>) => {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.runSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

type Call = { method: string; args: unknown[] };

function inspected(uid: string, overrides: Partial<InspectedStreamVideo> = {}): InspectedStreamVideo {
  return {
    providerAssetId: uid,
    filename: null,
    contentType: null,
    width: 1080,
    height: 1920,
    durationSeconds: 42.5,
    sizeBytes: 5_000_000,
    uploadedAt: null,
    modifiedAt: null,
    requireSignedUrls: true,
    readyToStream: true,
    state: 'ready',
    progressPercent: 100,
    errorCode: null,
    errorMessage: null,
    metadata: { kind: 'client_submission' },
    creator: CLIENT,
    previewUrl: PREVIEW(uid),
    thumbnailUrl: null,
    scheduledDeletionAt: new Date(Date.now() + 90 * DAY_MS).toISOString(),
    ...overrides,
  };
}

function fakeStream(options: { video?: (uid: string) => InspectedStreamVideo; download?: { status: 'inprogress' | 'ready' | 'error'; percentComplete: number | null } } = {}) {
  const calls: Call[] = [];
  let uploads = 0;
  const stream: ClientVideoStream & { calls: Call[]; callsTo: (method: string) => Call[] } = {
    calls,
    callsTo: (method) => calls.filter((call) => call.method === method),
    async createTusUpload(input) {
      calls.push({ method: 'createTusUpload', args: [input] });
      uploads += 1;
      return { providerAssetId: `stream-uid-${uploads}`, uploadUrl: `https://upload.videodelivery.net/tus/upload-${uploads}` };
    },
    async inspectVideo(uid) {
      calls.push({ method: 'inspectVideo', args: [uid] });
      return (options.video ?? ((id) => inspected(id)))(uid);
    },
    async signPlayback(input) {
      calls.push({ method: 'signPlayback', args: [input] });
      return { iframeUrl: `https://customer-x.cloudflarestream.com/signed-token/iframe?autoplay=${input.autoplay ? 'true' : 'false'}`, expiresAt: input.expiresAt };
    },
    async createDownload(uid) {
      calls.push({ method: 'createDownload', args: [uid] });
      return options.download ?? { status: 'inprogress', percentComplete: 40 };
    },
    async signDownload(input) {
      calls.push({ method: 'signDownload', args: [input] });
      return { url: 'https://customer-x.cloudflarestream.com/download-token/downloads/default.mp4', expiresAt: input.expiresAt };
    },
    async setScheduledDeletion(uid, scheduledDeletion) {
      calls.push({ method: 'setScheduledDeletion', args: [uid, scheduledDeletion] });
      return { scheduledDeletionAt: scheduledDeletion };
    },
    async setAccessPolicy(uid, accessPolicy) {
      calls.push({ method: 'setAccessPolicy', args: [uid, accessPolicy] });
      return { requireSignedUrls: accessPolicy === 'private', providerAssetId: uid };
    },
  };
  return stream;
}

const videoRow = (db: any, messageId: string) => db.sqlite.prepare('SELECT * FROM client_message_videos WHERE message_id = ?').get(messageId) as ClientVideoRow | undefined;
const count = (db: any, sql: string) => (db.sqlite.prepare(sql).get() as { n: number }).n;

/** Start an upload, then force the row into the state a test needs. */
async function seedVideo(db: any, stream: ReturnType<typeof fakeStream>, n: number, columns: Partial<ClientVideoRow> = {}, body: Record<string, unknown> = {}) {
  const messageId = uuid(n);
  await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId, sizeBytes: 1_000_000, durationSeconds: 30, ...body } });
  const row = videoRow(db, messageId)!;
  const entries = Object.entries(columns);
  if (entries.length) {
    db.sqlite.prepare(`UPDATE client_message_videos SET ${entries.map(([key]) => `${key} = ?`).join(', ')} WHERE message_id = ?`)
      .run(...entries.map(([, value]) => value as SQLInputValue), messageId);
  }
  return { messageId, uid: row.stream_uid };
}

async function expectCommunicationError(promise: Promise<unknown>, status: number, message?: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CommunicationError, `expected CommunicationError, got ${error}`);
    assert.equal(error.status, status);
    if (message) assert.match(error.message, message);
    return true;
  });
}

// 1. Upload start, replay, and closed window

test('starting an upload stores the message and video row and reserves one Stream tus upload', async () => {
  const db = fixture();
  const stream = fakeStream();
  const now = Date.now();
  const messageId = uuid(1);
  const result = await startClientVideoUpload({ db, stream, email: CLIENT, now, body: { messageId, body: 'Is my knee caving?', sizeBytes: 50_000_000, durationSeconds: 45 } });

  const reservations = stream.callsTo('createTusUpload');
  assert.equal(reservations.length, 1);
  const request = reservations[0].args[0] as Record<string, any>;
  assert.deepEqual(request.metadata, { kind: 'client_submission', conversationId: `message:${messageId}`, messageId });
  assert.equal(request.creator, CLIENT);
  assert.equal(request.maxDurationSeconds, 120);
  assert.equal(request.sizeBytes, 50_000_000);
  assert.equal(request.scheduledDeletion, new Date(now + 90 * DAY_MS).toISOString());
  assert.equal(request.expiresAt, new Date(now + 2 * 60 * 60 * 1000).toISOString());
  assert.equal(CLIENT_VIDEO_RETENTION_DAYS, 90);
  assert.equal(CLIENT_VIDEO_UPLOAD_WINDOW_MS, 2 * 60 * 60 * 1000);

  assert.deepEqual(result.upload, { url: 'https://upload.videodelivery.net/tus/upload-1', expiresAt: now + CLIENT_VIDEO_UPLOAD_WINDOW_MS });
  assert.equal(result.message.id, messageId);
  assert.equal(result.message.body, 'Is my knee caving?');
  assert.equal(result.message.video?.status, 'uploading');

  const row = videoRow(db, messageId)!;
  assert.equal(row.status, 'uploading');
  assert.equal(row.stream_uid, 'stream-uid-1');
  assert.equal(row.client_email, CLIENT);
  assert.equal(row.size_bytes, 50_000_000);
  assert.equal(row.duration_seconds, 45);
  assert.equal(row.upload_url, 'https://upload.videodelivery.net/tus/upload-1');
  assert.equal(row.upload_expires_at, now + CLIENT_VIDEO_UPLOAD_WINDOW_MS);
  assert.equal(row.scheduled_deletion_at, now + 90 * DAY_MS);
  assert.equal(row.created_at, now);
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM client_messages WHERE id = '${messageId}'`), 1);
});

test('replaying the same message returns the same upload without a second Stream reservation', async () => {
  const db = fixture();
  const stream = fakeStream();
  const now = Date.now();
  const body = { messageId: uuid(2), sizeBytes: 1_000_000, durationSeconds: 10 };
  const first = await startClientVideoUpload({ db, stream, email: CLIENT, now, body });
  const replay = await startClientVideoUpload({ db, stream, email: CLIENT, now: now + 60_000, body });
  assert.equal(stream.callsTo('createTusUpload').length, 1);
  assert.deepEqual(replay.upload, first.upload);
  assert.equal(replay.message.id, first.message.id);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_message_videos'), 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_messages'), 1);
});

test('a replay after the upload window closed is refused with 410 and no new reservation', async () => {
  const db = fixture();
  const stream = fakeStream();
  const now = Date.now();
  const body = { messageId: uuid(3), sizeBytes: 1_000_000, durationSeconds: 10 };
  await startClientVideoUpload({ db, stream, email: CLIENT, now, body });
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, now: now + CLIENT_VIDEO_UPLOAD_WINDOW_MS, body }), 410, /upload window/);
  assert.equal(stream.callsTo('createTusUpload').length, 1);
});

test('a replay once bytes are uploaded returns the message without an upload', async () => {
  const db = fixture();
  const stream = fakeStream();
  const body = { messageId: uuid(4), sizeBytes: 1_000_000, durationSeconds: 10 };
  await startClientVideoUpload({ db, stream, email: CLIENT, body });
  const marked = await markClientVideoUploaded(db, CLIENT, body.messageId);
  assert.equal(marked.video.status, 'processing');
  assert.equal(videoRow(db, body.messageId)!.upload_url, null);
  const replay = await startClientVideoUpload({ db, stream, email: CLIENT, body });
  assert.equal(replay.upload, null);
  assert.equal(replay.message.video?.status, 'processing');
  await expectCommunicationError(markClientVideoUploaded(db, OTHER, body.messageId), 403);
});

test('a recovered message id resumes only the message as first sent, even from the conversation it opened (issue #518)', async () => {
  const db = fixture();
  const stream = fakeStream();
  const original = { messageId: uuid(5), body: 'Is my knee caving?', workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', sizeBytes: 1_000_000, durationSeconds: 10 };
  const first = await startClientVideoUpload({ db, stream, email: CLIENT, body: original });
  const other = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(6), body: 'Other thread', sizeBytes: 1_000_000, durationSeconds: 10 } });

  // The same id from another conversation, or with a new note, is someone else's message: refused, nothing changes.
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { ...original, workoutDate: undefined, occurrenceId: undefined, conversationId: other.message.conversation_id, body: 'A new question' } }), 409, /different content/);
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { ...original, body: 'A new question' } }), 409, /different content/);
  assert.equal(stream.callsTo('createTusUpload').length, 2);

  // Replaying the original request after it opened its conversation resumes the same upload.
  const resumed = await startClientVideoUpload({ db, stream, email: CLIENT, body: original });
  assert.deepEqual(resumed.upload, first.upload);
  assert.equal(resumed.message.conversation_id, first.message.conversation_id);
  assert.equal(resumed.message.body, 'Is my knee caving?');
  assert.equal(stream.callsTo('createTusUpload').length, 2);
});

// 2. Limits are enforced before Stream is asked for anything

test('over-length and over-size videos are rejected before any Stream call or stored row', async () => {
  const db = fixture();
  const stream = fakeStream();
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(5), sizeBytes: 1_000_000, durationSeconds: 121 } }), 422, /up to 2 minutes/);
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(6), sizeBytes: CLIENT_VIDEO_MAX_SIZE_BYTES + 1, durationSeconds: 30 } }), 413, /up to 1 GB/);
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: 'not-a-uuid', sizeBytes: 1, durationSeconds: 1 } }), 400, /Invalid video upload/);
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(7), sizeBytes: 1, durationSeconds: 1, uploadUrl: 'https://evil.example' } }), 400);
  assert.equal(stream.calls.length, 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_messages'), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_message_videos'), 0);
});

test('an unknown duration is allowed and left for Stream to enforce', async () => {
  const db = fixture();
  const stream = fakeStream();
  const messageId = uuid(8);
  const result = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId, sizeBytes: CLIENT_VIDEO_MAX_SIZE_BYTES, durationSeconds: null } });
  assert.ok(result.upload);
  assert.equal(videoRow(db, messageId)!.duration_seconds, null);
  // Omitted entirely also means unknown.
  await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(9), sizeBytes: 10 } });
  assert.equal(videoRow(db, uuid(9))!.duration_seconds, null);
});

// 3. Where a video-only message lands

test('a video-only message starts a general conversation titled Video, listed with a Video excerpt', async () => {
  const db = fixture();
  const stream = fakeStream();
  const messageId = uuid(10);
  const result = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId, body: '', sizeBytes: 1_000_000, durationSeconds: 20 } });
  assert.equal(result.message.body, '');
  assert.equal(result.message.conversation_id, `message:${messageId}`);

  const coachList = await readCommunication(db, CLIENT, 'coach') as any;
  assert.equal(coachList.conversations.length, 1);
  assert.equal(coachList.conversations[0].title, 'Video');
  assert.equal(coachList.conversations[0].excerpt, 'Video');
  assert.equal(coachList.latestClientMessage.body, 'Video');

  const clientList = await readCommunication(db, CLIENT, 'client') as any;
  assert.equal(clientList.conversations[0].title, 'Video');
});

test('a form check from an exercise joins that exercise conversation', async () => {
  const db = fixture();
  const stream = fakeStream();
  const messageId = uuid(11);
  const result = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId, body: '', workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', sizeBytes: 1_000_000, durationSeconds: 20 } });
  const conversation = db.sqlite.prepare('SELECT * FROM client_conversations WHERE id = ?').get(result.message.conversation_id) as Record<string, unknown>;
  assert.equal(conversation.title, 'Split squat');
  assert.equal(conversation.exercise_name, 'Split squat');
  assert.equal(conversation.occurrence_id, 'occurrence:squat');
  assert.equal(conversation.workout_date, '2026-09-09');
  const request = stream.callsTo('createTusUpload')[0].args[0] as { metadata: Record<string, string> };
  assert.equal(request.metadata.conversationId, `message:${messageId}`);

  // A second clip into the now-existing conversation keeps that conversation.
  const second = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(12), conversationId: result.message.conversation_id, sizeBytes: 1_000_000, durationSeconds: 20 } });
  assert.equal(second.message.conversation_id, result.message.conversation_id);
  assert.equal((stream.callsTo('createTusUpload')[1].args[0] as { metadata: Record<string, string> }).metadata.conversationId, result.message.conversation_id);
});

test('a video cannot be attached to another client conversation', async () => {
  const db = fixture();
  const stream = fakeStream();
  const mine = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(13), sizeBytes: 1_000_000, durationSeconds: 20 } });
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: OTHER, body: { messageId: uuid(14), conversationId: mine.message.conversation_id, sizeBytes: 1_000_000, durationSeconds: 20 } }), 404);
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM client_message_videos WHERE client_email = '${OTHER}'`), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_messages'), 1);
  // Refused before anything is reserved in Stream.
  assert.equal(stream.callsTo('createTusUpload').length, 1);
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(15), workoutDate: '2030-01-01', sizeBytes: 1_000_000, durationSeconds: 20 } }), 404);
  assert.equal(stream.callsTo('createTusUpload').length, 1);
});

// 4. What each side of Communication sees

test('the client thread carries only whitelisted video fields; the coach thread adds the internals', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId, uid } = await seedVideo(db, stream, 20, { status: 'ready', preview_url: PREVIEW('stream-uid-1'), width: 1080, height: 1920, ready_at: Date.now(), upload_url: null });
  const conversationId = `message:${messageId}`;

  const client = await readCommunication(db, CLIENT, 'client', { conversationId }) as any;
  const video = client.messages[0].video;
  assert.deepEqual(Object.keys(video).sort(), ['abandoned', 'aspect', 'duration_seconds', 'expires_at', 'status']);
  assert.equal(video.status, 'ready');
  assert.equal(video.aspect, 0.5625);
  const serialized = JSON.stringify(client);
  for (const secret of ['stream_uid', 'upload_url', 'preview_url', 'client_email', uid, 'cloudflarestream.com', 'videodelivery.net']) {
    assert.equal(serialized.includes(secret), false, `client payload leaks ${secret}`);
  }

  const coach = await readCommunication(db, CLIENT, 'coach', { conversationId }) as any;
  assert.equal(coach.messages[0].video.stream_uid, uid);
  assert.ok('archived_at' in coach.messages[0].video);
  assert.ok('ready_at' in coach.messages[0].video);
  assert.ok('error_message' in coach.messages[0].video);
  assert.equal('preview_url' in coach.messages[0].video, false);
  assert.equal('upload_url' in coach.messages[0].video, false);

  const preview = await readCommunication(db, CLIENT, 'client', { conversationId, readOnly: true }) as any;
  assert.equal(preview.messages[0].video.status, 'ready');
  assert.equal(JSON.stringify(preview).includes(uid), false);
});

test('a message without a video carries no video key', async () => {
  const db = fixture();
  db.sqlite.prepare(`INSERT INTO client_conversations (id, client_email, title, updated_at) VALUES ('plain', ?, 'Plain', 1)`).run(CLIENT);
  db.sqlite.prepare(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES ('m1', 'plain', 'client', 'Hello', 1)`).run();
  const client = await readCommunication(db, CLIENT, 'client', { conversationId: 'plain' }) as any;
  assert.equal('video' in client.messages[0], false);
});

// 5. Stream webhook

test('a webhook for a uid that is not a client video returns null without building the Stream adapter', async () => {
  const db = fixture();
  let built = 0;
  const outcome = await reconcileClientVideoWebhook({ db, streamUid: 'media-asset-video', stream: () => { built += 1; return fakeStream(); } });
  assert.equal(outcome, null);
  assert.equal(built, 0);
});

test('a ready video is recorded with its facts and asks for a coach notification once', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId, uid } = await seedVideo(db, stream, 30);
  const scheduled = new Date(Date.now() + 89 * DAY_MS).toISOString();
  const webhookStream = fakeStream({ video: (id) => inspected(id, { previewUrl: PREVIEW(id), scheduledDeletionAt: scheduled, requireSignedUrls: true, width: 1080, height: 1920, durationSeconds: 61.2 }) });
  const now = Date.now();
  const outcome = await reconcileClientVideoWebhook({ db, streamUid: uid, stream: () => webhookStream, now });
  assert.deepEqual(outcome, { kind: 'client_submission', messageId, status: 'ready', notifyCoach: true });
  assert.deepEqual(webhookStream.calls.map((call) => call.method), ['inspectVideo']);

  const row = videoRow(db, messageId)!;
  assert.equal(row.status, 'ready');
  assert.equal(row.preview_url, PREVIEW(uid));
  assert.equal(row.width, 1080);
  assert.equal(row.height, 1920);
  assert.equal(row.duration_seconds, 61.2);
  assert.equal(row.ready_at, now);
  assert.equal(row.upload_url, null);
  assert.equal(row.scheduled_deletion_at, Date.parse(scheduled));
  assert.equal(clientVideoView({ ...row }, now).aspect, 0.5625);

  // Repeated delivery keeps the first ready time; once notified, no second notification.
  db.sqlite.prepare('UPDATE client_message_videos SET coach_notified_at = ? WHERE message_id = ?').run(now, messageId);
  const again = await reconcileClientVideoWebhook({ db, streamUid: uid, stream: () => webhookStream, now: now + 1000 });
  assert.equal(again?.notifyCoach, false);
  assert.equal(videoRow(db, messageId)!.ready_at, now);
});

test('a ready video Stream has not scheduled for deletion gets the 90-day deletion set', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId, uid } = await seedVideo(db, stream, 31);
  const expected = videoRow(db, messageId)!.scheduled_deletion_at;
  const webhookStream = fakeStream({ video: (id) => inspected(id, { scheduledDeletionAt: null }) });
  await reconcileClientVideoWebhook({ db, streamUid: uid, stream: () => webhookStream });
  assert.deepEqual(webhookStream.callsTo('setScheduledDeletion').map((call) => call.args), [[uid, new Date(expected).toISOString()]]);
  assert.equal(videoRow(db, messageId)!.scheduled_deletion_at, expected);
  assert.equal(videoRow(db, messageId)!.status, 'ready');
});

test('a ready video that is not private is made private', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { uid } = await seedVideo(db, stream, 32);
  const webhookStream = fakeStream({ video: (id) => inspected(id, { requireSignedUrls: false }) });
  await reconcileClientVideoWebhook({ db, streamUid: uid, stream: () => webhookStream });
  assert.deepEqual(webhookStream.callsTo('setAccessPolicy').map((call) => call.args), [[uid, 'private']]);
});

test('an errored video is recorded as error; a still-processing one moves to processing', async () => {
  const db = fixture();
  const stream = fakeStream();
  const failed = await seedVideo(db, stream, 33);
  const errored = fakeStream({ video: (id) => inspected(id, { state: 'error', readyToStream: false, errorCode: 'ERR_DURATION_EXCEED_CONSTRAINT', errorMessage: 'Video exceeds the maximum duration' }) });
  const outcome = await reconcileClientVideoWebhook({ db, streamUid: failed.uid, stream: () => errored });
  assert.equal(outcome?.status, 'error');
  assert.equal(outcome?.notifyCoach, false);
  assert.equal(videoRow(db, failed.messageId)!.status, 'error');
  assert.equal(videoRow(db, failed.messageId)!.error_message, 'Video exceeds the maximum duration');
  assert.equal(videoRow(db, failed.messageId)!.upload_url, null);

  const pending = await seedVideo(db, stream, 34);
  const processing = fakeStream({ video: (id) => inspected(id, { state: 'processing', readyToStream: false, previewUrl: null }) });
  const progress = await reconcileClientVideoWebhook({ db, streamUid: pending.uid, stream: () => processing });
  assert.equal(progress?.status, 'processing');
  assert.equal(progress?.notifyCoach, false);
  assert.equal(videoRow(db, pending.messageId)!.status, 'processing');
  assert.equal(videoRow(db, pending.messageId)!.upload_url, null);
});

test('a late error notification never demotes a ready video', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId, uid } = await seedVideo(db, stream, 35, { status: 'ready', preview_url: PREVIEW('stream-uid-1') });
  await reconcileClientVideoWebhook({ db, streamUid: uid, stream: () => fakeStream({ video: (id) => inspected(id, { state: 'error', readyToStream: false }) }) });
  assert.equal(videoRow(db, messageId)!.status, 'ready');
});

// 5b. Asking Stream directly when the webhook never comes

test('a refresh checks processing videos with Stream, records ready ones and returns those owed an email', async () => {
  const db = fixture();
  const stream = fakeStream();
  const ready = await seedVideo(db, stream, 40, { status: 'processing', upload_url: null });
  const stillProcessing = await seedVideo(db, stream, 41, { status: 'processing', upload_url: null });
  const uploading = await seedVideo(db, stream, 42);
  const refreshStream = fakeStream({ video: (id) => id === stillProcessing.uid
    ? inspected(id, { state: 'processing', readyToStream: false, previewUrl: null })
    : inspected(id) });

  const due = await refreshPendingClientVideos({ db, stream: () => refreshStream, email: CLIENT });

  assert.deepEqual(due, [ready.messageId]);
  assert.equal(videoRow(db, ready.messageId)!.status, 'ready');
  assert.equal(videoRow(db, stillProcessing.messageId)!.status, 'processing');
  // An upload still receiving bytes is never asked about, so its resumable URL survives.
  assert.deepEqual(refreshStream.callsTo('inspectVideo').map((call) => call.args[0]).sort(), [ready.uid, stillProcessing.uid].sort());
  assert.equal(videoRow(db, uploading.messageId)!.status, 'uploading');
  assert.ok(videoRow(db, uploading.messageId)!.upload_url);
});

test('a refresh recovers a finished upload whose confirmation and webhook were both lost', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId } = await seedVideo(db, stream, 46);
  const now = Date.now() + CLIENT_VIDEO_UPLOAD_WINDOW_MS + 60_000;
  assert.deepEqual(await refreshPendingClientVideos({ db, stream: () => fakeStream({ video: (id) => inspected(id) }), now }), [messageId]);
  assert.equal(videoRow(db, messageId)!.status, 'ready');
  assert.equal((await listClientVideosForArchive(db, 'unarchived', now)).length, 1);
});

test('a refresh leaves an abandoned upload unfinished and stops asking about it after a day', async () => {
  const db = fixture();
  const { messageId } = await seedVideo(db, fakeStream(), 47);
  const stream = fakeStream({ video: (id) => inspected(id, { state: 'processing', readyToStream: false, previewUrl: null }) });
  const closed = Date.now() + CLIENT_VIDEO_UPLOAD_WINDOW_MS + 60_000;
  await refreshPendingClientVideos({ db, stream: () => stream, now: closed });
  await refreshPendingClientVideos({ db, stream: () => stream, now: closed + DAY_MS });
  assert.equal(stream.callsTo('inspectVideo').length, 1);
  assert.equal(videoRow(db, messageId)!.status, 'uploading');
});

test('a refresh never asks Stream about a processing video past its scheduled deletion', async () => {
  const db = fixture();
  const stream = fakeStream();
  await seedVideo(db, stream, 45, { status: 'processing', upload_url: null, scheduled_deletion_at: Date.now() - DAY_MS });
  const refreshStream = fakeStream();
  await refreshPendingClientVideos({ db, stream: () => refreshStream, email: CLIENT });
  assert.deepEqual(refreshStream.callsTo('inspectVideo'), []);
});

test('a refresh for one client leaves other clients alone; without an email it covers everyone', async () => {
  const db = fixture();
  const stream = fakeStream();
  const mine = await seedVideo(db, stream, 43, { status: 'processing', upload_url: null });
  const theirsId = uuid(44);
  await startClientVideoUpload({ db, stream, email: OTHER, body: { messageId: theirsId, sizeBytes: 1_000_000, durationSeconds: 30 } });
  db.sqlite.prepare("UPDATE client_message_videos SET status = 'processing', upload_url = NULL WHERE message_id = ?").run(theirsId);

  const scoped = fakeStream();
  assert.deepEqual(await refreshPendingClientVideos({ db, stream: () => scoped, email: CLIENT }), [mine.messageId]);
  assert.equal(videoRow(db, theirsId)!.status, 'processing');

  const everyone = fakeStream();
  assert.deepEqual(await refreshPendingClientVideos({ db, stream: () => everyone }), [mine.messageId, theirsId]);
  assert.deepEqual(everyone.callsTo('inspectVideo').map((call) => call.args[0]), [videoRow(db, theirsId)!.stream_uid]);
});

test('a refresh keeps going when Stream fails for one video, and retries an email that never went out', async () => {
  const db = fixture();
  const stream = fakeStream();
  const failing = await seedVideo(db, stream, 45, { status: 'processing', upload_url: null });
  const unsent = await seedVideo(db, stream, 46, { status: 'ready', upload_url: null, preview_url: PREVIEW('x'), ready_at: 1 });
  const notified = await seedVideo(db, stream, 47, { status: 'ready', upload_url: null, preview_url: PREVIEW('y'), ready_at: 1, coach_notified_at: 2 });
  const broken = fakeStream({ video: () => { throw new MediaProviderRequestError('Stream is down', 'failed', 503); } });
  const logged: string[] = [];

  const due = await refreshPendingClientVideos({ db, stream: () => broken, log: (message) => logged.push(message) });

  assert.deepEqual(due, [unsent.messageId]);
  assert.equal(videoRow(db, failing.messageId)!.status, 'processing');
  assert.equal(logged.length, 1);
  assert.match(logged[0], new RegExp(failing.uid));
  assert.ok(!due.includes(notified.messageId));
});

// 6. Coach notification

test('the coach is emailed once per ready video with a per-message idempotency key', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId } = await seedVideo(db, stream, 40, { status: 'ready', preview_url: PREVIEW('stream-uid-1') }, { workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat' });
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const send = (async (url: string, init: RequestInit) => { requests.push({ url, init }); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
  const now = Date.now();
  assert.equal(await notifyCoachOfClientVideo({ db, messageId, apiKey: 'resend-key', from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send, now }), 'sent');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.resend.com/emails');
  const headers = requests[0].init.headers as Record<string, string>;
  assert.equal(headers['Idempotency-Key'], `client-video/${messageId}`);
  assert.equal(headers.Authorization, 'Bearer resend-key');
  const payload = JSON.parse(String(requests[0].init.body));
  assert.deepEqual(payload.to, [TEST_COACH_EMAIL]);
  assert.equal(payload.from, TEST_EMAIL_FROM);
  assert.match(payload.text, /Split squat/);
  assert.equal(videoRow(db, messageId)!.coach_notified_at, now);

  assert.equal(await notifyCoachOfClientVideo({ db, messageId, apiKey: 'resend-key', from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send }), 'skipped');
  assert.equal(requests.length, 1);
});

test('coach notification reports not-configured, failed, and skips videos that are not ready', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId } = await seedVideo(db, stream, 41, { status: 'ready', preview_url: PREVIEW('stream-uid-1') });
  let sends = 0;
  const failing = (async () => { sends += 1; return new Response('nope', { status: 500 }); }) as unknown as typeof fetch;
  assert.equal(await notifyCoachOfClientVideo({ db, messageId, apiKey: undefined, from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send: failing }), 'not-configured');
  assert.equal(await notifyCoachOfClientVideo({ db, messageId, apiKey: 'resend-key', send: failing }), 'not-configured');
  assert.equal(sends, 0);
  assert.equal(await notifyCoachOfClientVideo({ db, messageId, apiKey: 'resend-key', from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send: failing }), 'failed');
  assert.equal(sends, 1);
  assert.equal(videoRow(db, messageId)!.coach_notified_at, null);

  const processing = await seedVideo(db, stream, 42, { status: 'processing' });
  assert.equal(await notifyCoachOfClientVideo({ db, messageId: processing.messageId, apiKey: 'resend-key', from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send: failing }), 'skipped');
  assert.equal(await notifyCoachOfClientVideo({ db, messageId: uuid(999), apiKey: 'resend-key', from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send: failing }), 'skipped');
  assert.equal(sends, 1);
});

// 7. Playback authorization

test('only the owning client gets a signed playback link, and only for a live ready video', async () => {
  const db = fixture();
  const stream = fakeStream();
  const now = Date.now();
  const { messageId, uid } = await seedVideo(db, stream, 50, { status: 'ready', preview_url: PREVIEW('stream-uid-1') });
  const playback = await signClientVideoPlayback({ db, stream, email: CLIENT, messageId, now });
  assert.ok(playback.delivery.iframeUrl.startsWith('https://customer-x.cloudflarestream.com/'));
  assert.deepEqual(stream.callsTo('signPlayback').map((call) => call.args[0]), [{ providerAssetId: uid, previewUrl: PREVIEW(uid), expiresAt: Math.floor(now / 1000) + 4 * 60 * 60, autoplay: true }]);

  await expectCommunicationError(signClientVideoPlayback({ db, stream, email: OTHER, messageId, now }), 403, /^Forbidden$/);
  await expectCommunicationError(signClientVideoPlayback({ db, stream, email: CLIENT, messageId: uuid(998), now }), 403, /^Forbidden$/);

  const processing = await seedVideo(db, stream, 51, { status: 'processing' });
  await expectCommunicationError(signClientVideoPlayback({ db, stream, email: CLIENT, messageId: processing.messageId, now }), 409, /processing/);

  const deletion = videoRow(db, messageId)!.scheduled_deletion_at;
  await expectCommunicationError(signClientVideoPlayback({ db, stream, email: CLIENT, messageId, now: deletion }), 410, /expired/);
  assert.equal(stream.callsTo('signPlayback').length, 1);
});

test('a poster is a signed still at a time within a live ready video, for its own client only', async () => {
  const db = fixture();
  const stream = fakeStream();
  const asked: unknown[] = [];
  const stills = { signThumbnail: async (input: { expiresAt: number }) => { asked.push(input); return { url: 'https://customer-x.cloudflarestream.com/t/thumbnails/thumbnail.jpg', expiresAt: input.expiresAt }; } };
  const now = Date.now();
  const { messageId, uid } = await seedVideo(db, stream, 60, { status: 'ready', preview_url: PREVIEW('stream-uid-1'), duration_seconds: 10 });
  const poster = (options: { email?: string; timeSeconds?: number; now?: number }) => signClientVideoPoster({ db, stream: stills, email: CLIENT, messageId, timeSeconds: 6.2, now, ...options });
  assert.match((await poster({})).poster.url, /thumbnail\.jpg$/);
  assert.deepEqual(asked, [{ providerAssetId: uid, previewUrl: PREVIEW(uid), expiresAt: Math.floor(now / 1000) + 4 * 60 * 60, timeSeconds: 6.2 }]);
  await expectCommunicationError(poster({ email: OTHER }), 403, /^Forbidden$/);
  for (const timeSeconds of [-1, 10.5, Number.NaN]) await expectCommunicationError(poster({ timeSeconds }), 400, /not in this video/);
  await expectCommunicationError(poster({ now: videoRow(db, messageId)!.scheduled_deletion_at }), 410, /expired/);
  assert.equal(asked.length, 1);
});

test('client video errors become JSON responses with the right status and no provider detail', async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    for (const status of [403, 409, 410, 413, 422]) {
      const response = clientVideoErrorResponse(new CommunicationError(`status ${status}`, status));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.deepEqual(await response.json(), { error: `status ${status}` });
    }
    const unavailable = clientVideoErrorResponse(new MediaWorkflowError(503, 'Stream credentials missing'));
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).retryable, true);
    const provider = clientVideoErrorResponse(new MediaProviderRequestError('token=secret upstream body', 'indeterminate', 500));
    assert.equal(provider.status, 502);
    const providerBody = await provider.json();
    assert.equal(providerBody.retryable, true);
    assert.equal(JSON.stringify(providerBody).includes('secret'), false);
    const unknown = clientVideoErrorResponse(new Error('database exploded'));
    assert.equal(unknown.status, 500);
    assert.deepEqual(await unknown.json(), { error: 'Video request failed' });
  } finally {
    console.error = originalError;
  }
});

// 8. Views over time

test('the video view reports expired after scheduled deletion and abandoned after the upload window', () => {
  const now = 1_800_000_000_000;
  const base: ClientVideoRow = {
    message_id: uuid(60), stream_uid: 'uid', client_email: CLIENT, status: 'ready', size_bytes: 1, duration_seconds: 12, width: 1920, height: 1080,
    upload_url: null, upload_expires_at: now - 1, preview_url: PREVIEW('uid'), error_message: null, created_at: now - DAY_MS, ready_at: now - DAY_MS,
    scheduled_deletion_at: now + DAY_MS, coach_notified_at: null, archived_at: null, archive_size_bytes: null,
  };
  assert.deepEqual(clientVideoView(base, now), { status: 'ready', duration_seconds: 12, aspect: 1920 / 1080, expires_at: now + DAY_MS, abandoned: false });
  assert.equal(clientVideoView({ ...base, scheduled_deletion_at: now }, now).status, 'expired');
  assert.equal(clientVideoView({ ...base, width: null }, now).aspect, null);
  assert.equal(clientVideoView({ ...base, status: 'uploading', upload_expires_at: now }, now).abandoned, true);
  assert.equal(clientVideoView({ ...base, status: 'uploading', upload_expires_at: now + 1 }, now).abandoned, false);
  assert.equal(clientVideoView({ ...base, status: 'processing', upload_expires_at: now - 1 }, now).abandoned, false);
  assert.deepEqual(coachVideoView({ ...base, archived_at: 5 }, now), { ...clientVideoView(base, now), stream_uid: 'uid', archived_at: 5, ready_at: now - DAY_MS, error_message: null });
});

test('an expired video reads as expired in the client thread', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId } = await seedVideo(db, stream, 61, { status: 'ready', preview_url: PREVIEW('stream-uid-1'), scheduled_deletion_at: Date.now() - 1000 });
  const client = await readCommunication(db, CLIENT, 'client', { conversationId: `message:${messageId}` }) as any;
  assert.equal(client.messages[0].video.status, 'expired');
});

// 9. Archive hand-off to Coach OS

test('archive lists: unarchived is ready, unarchived and live; at-risk is unarchived with two weeks or less left', async () => {
  const db = fixture();
  const stream = fakeStream();
  const now = Date.now();
  const ready = { status: 'ready', preview_url: PREVIEW('x') } as const;
  const a = await seedVideo(db, stream, 70, { ...ready, scheduled_deletion_at: now + 60 * DAY_MS });
  const b = await seedVideo(db, stream, 71, { ...ready, scheduled_deletion_at: now + 5 * DAY_MS, archived_at: now - DAY_MS });
  const c = await seedVideo(db, stream, 72, { status: 'processing', scheduled_deletion_at: now + 5 * DAY_MS });
  const d = await seedVideo(db, stream, 73, { ...ready, scheduled_deletion_at: now - 1 });
  const e = await seedVideo(db, stream, 74, { ...ready, scheduled_deletion_at: now + 10 * DAY_MS });
  const f = await seedVideo(db, stream, 75, { ...ready, scheduled_deletion_at: now + 14 * DAY_MS });
  const g = await seedVideo(db, stream, 76, { status: 'error', scheduled_deletion_at: now + 3 * DAY_MS });
  const h = await seedVideo(db, stream, 77, { status: 'uploading', scheduled_deletion_at: now + 3 * DAY_MS });
  const i = await seedVideo(db, stream, 78, { ...ready, scheduled_deletion_at: now + 14 * DAY_MS + 1 });
  void [b, d, g, h];

  const unarchived = await listClientVideosForArchive(db, 'unarchived', now);
  assert.deepEqual(unarchived.map((item) => item.messageId), [e.messageId, f.messageId, i.messageId, a.messageId]);
  assert.equal(unarchived[0].clientEmail, CLIENT);
  assert.equal(unarchived[0].conversationTitle, 'Video');
  assert.equal(unarchived[0].status, 'ready');

  const atRisk = await listClientVideosForArchive(db, 'at-risk', now);
  assert.deepEqual(atRisk.map((item) => item.messageId), [c.messageId, e.messageId, f.messageId]);
});

test('preparing an archive copy waits for Stream, then hands back a signed one-hour MP4 link', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId, uid } = await seedVideo(db, stream, 80, { status: 'ready', preview_url: PREVIEW('stream-uid-1') });
  const now = Date.now();

  const building = fakeStream({ download: { status: 'inprogress', percentComplete: 40 } });
  const pending = await prepareClientVideoArchive({ db, stream: building, messageId, now });
  assert.deepEqual(pending, { messageId, clientEmail: CLIENT, status: 'inprogress', percentComplete: 40 });
  assert.equal('url' in pending, false);
  assert.deepEqual(building.callsTo('createDownload').map((call) => call.args), [[uid]]);
  assert.equal(building.callsTo('signDownload').length, 0);

  const done = fakeStream({ download: { status: 'ready', percentComplete: 100 } });
  const ready = await prepareClientVideoArchive({ db, stream: done, messageId, now });
  assert.equal(ready.status, 'ready');
  assert.ok('url' in ready);
  assert.equal(ready.url, 'https://customer-x.cloudflarestream.com/download-token/downloads/default.mp4');
  assert.equal(ready.expiresAt, Math.floor(now / 1000) + 60 * 60);
  assert.deepEqual(done.callsTo('signDownload').map((call) => call.args[0]), [{ providerAssetId: uid, previewUrl: PREVIEW(uid), expiresAt: Math.floor(now / 1000) + 60 * 60 }]);
});

test('preparing an archive copy refuses missing, unready and expired videos without asking Stream', async () => {
  const db = fixture();
  const stream = fakeStream();
  const processing = await seedVideo(db, stream, 81, { status: 'processing' });
  const expired = await seedVideo(db, stream, 82, { status: 'ready', preview_url: PREVIEW('x'), scheduled_deletion_at: Date.now() - 1 });
  const probe = fakeStream();
  await expectCommunicationError(prepareClientVideoArchive({ db, stream: probe, messageId: uuid(997) }), 404);
  await expectCommunicationError(prepareClientVideoArchive({ db, stream: probe, messageId: processing.messageId }), 409);
  await expectCommunicationError(prepareClientVideoArchive({ db, stream: probe, messageId: expired.messageId }), 410);
  assert.equal(probe.calls.length, 0);
});

test('recording an archive copy is idempotent, ready-only, and validates its size', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId } = await seedVideo(db, stream, 90, { status: 'ready', preview_url: PREVIEW('stream-uid-1') });
  const first = await recordClientVideoArchived({ db, messageId, body: { sizeBytes: 12_345 }, now: 1000 });
  assert.deepEqual(first, { messageId, archivedAt: 1000, archiveSizeBytes: 12_345 });
  const second = await recordClientVideoArchived({ db, messageId, body: { sizeBytes: 99_999 }, now: 2000 });
  assert.deepEqual(second, first);
  assert.equal(videoRow(db, messageId)!.archived_at, 1000);

  const processing = await seedVideo(db, stream, 91, { status: 'processing' });
  await expectCommunicationError(recordClientVideoArchived({ db, messageId: processing.messageId, body: { sizeBytes: 1 } }), 409);
  assert.equal(videoRow(db, processing.messageId)!.archived_at, null);
  await expectCommunicationError(recordClientVideoArchived({ db, messageId: uuid(996), body: { sizeBytes: 1 } }), 404);
  for (const body of [{}, { sizeBytes: 0 }, { sizeBytes: -1 }, { sizeBytes: 1.5 }, { sizeBytes: '10' }, { sizeBytes: 10, archivedAt: 1 }, null]) {
    await expectCommunicationError(recordClientVideoArchived({ db, messageId, body }), 400, /Invalid archive report/);
  }
});

// 10. "Send a form check" finds the exercise's conversation

test('communicationGet with occurrenceId returns the latest conversation for that exercise, or an empty thread', async () => {
  const db = fixture();
  const stream = fakeStream();
  const url = (query: string) => new URL(`https://coaching.example/api/communication?${query}`);
  assert.deepEqual(await communicationGet(db, CLIENT, 'client', url('occurrenceId=occurrence:squat')), { conversation: null, messages: [], hasMore: false, nextCursor: null });

  const older = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(100), workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', sizeBytes: 1_000, durationSeconds: 5 } });
  const newer = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(101), body: 'Second angle', workoutDate: '2026-09-09', occurrenceId: 'occurrence:squat', sizeBytes: 1_000, durationSeconds: 5 } });
  db.sqlite.prepare('UPDATE client_conversations SET updated_at = ? WHERE id = ?').run(1, older.message.conversation_id);
  db.sqlite.prepare('UPDATE client_conversations SET updated_at = ? WHERE id = ?').run(2, newer.message.conversation_id);

  const thread = await communicationGet(db, CLIENT, 'client', url('occurrenceId=occurrence:squat')) as any;
  assert.equal(thread.conversation.id, newer.message.conversation_id);
  assert.equal(thread.messages.length, 1);
  assert.equal(thread.messages[0].body, 'Second angle');
  assert.equal(thread.messages[0].video.status, 'uploading');

  // Scoped to the asking client, and an explicit conversationId wins.
  assert.equal((await communicationGet(db, OTHER, 'client', url('occurrenceId=occurrence:squat')) as any).conversation, null);
  const explicit = await communicationGet(db, CLIENT, 'client', url(`conversationId=${encodeURIComponent(older.message.conversation_id)}&occurrenceId=occurrence:squat`)) as any;
  assert.equal(explicit.conversation.id, older.message.conversation_id);
  assert.equal((await communicationGet(db, CLIENT, 'client', url('occurrenceId=occurrence:none')) as any).conversation, null);
});

// 11. Stream management adapter additions

function tusMetadata(key: string, value: string) {
  return `${key} ${Buffer.from(value).toString('base64')}`;
}

test('Stream tus reservation sends Upload-Creator and scheduled deletion metadata', async () => {
  const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: async (input, init) => {
      requests.push({ url: String(input), method: init?.method || 'GET', headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return new Response(null, { status: 201, headers: { Location: 'https://upload.videodelivery.net/tus/client-upload', 'stream-media-id': 'client-video-uid' } });
    },
  });
  const upload = await adapter.createTusUpload({
    filename: 'client-submission-m1',
    sizeBytes: 900_000,
    expiresAt: '2026-10-27T14:00:00.000Z',
    maxDurationSeconds: 120,
    metadata: { kind: 'client_submission', conversationId: 'message:m1', messageId: 'm1' },
    creator: CLIENT,
    scheduledDeletion: '2027-01-25T12:00:00.000Z',
  });
  assert.deepEqual(upload, { providerAssetId: 'client-video-uid', uploadUrl: 'https://upload.videodelivery.net/tus/client-upload' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream?direct_user=true');
  assert.equal(requests[0].headers['upload-creator'], CLIENT);
  assert.equal(requests[0].headers['upload-length'], '900000');
  assert.equal(requests[0].headers['upload-metadata'], [
    tusMetadata('name', 'client-submission-m1'),
    'requiresignedurls',
    tusMetadata('expiry', '2026-10-27T14:00:00.000Z'),
    tusMetadata('maxdurationseconds', '120'),
    tusMetadata('scheduleddeletion', '2027-01-25T12:00:00.000Z'),
    tusMetadata('kind', 'client_submission'),
    tusMetadata('conversationId', 'message:m1'),
    tusMetadata('messageId', 'm1'),
  ].join(','));
});

test('Stream tus reservation without a creator or deletion sends neither', async () => {
  let headers: Record<string, string> = {};
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: async (_input, init) => {
      headers = Object.fromEntries(new Headers(init?.headers).entries());
      return new Response(null, { status: 201, headers: { Location: 'https://upload.videodelivery.net/tus/x', 'stream-media-id': 'x' } });
    },
  });
  await adapter.createTusUpload({ filename: 'a.mp4', sizeBytes: 1, expiresAt: '2026-10-27T14:00:00.000Z', maxDurationSeconds: 600, metadata: {} });
  assert.equal('upload-creator' in headers, false);
  assert.equal(headers['upload-metadata'].includes('scheduleddeletion'), false);
});

test('Stream download preparation posts to the downloads endpoint and maps its status', async () => {
  const requests: Array<{ url: string; method: string }> = [];
  const answers = [
    { default: { status: 'inprogress', percentComplete: 37.5 } },
    { default: { status: 'ready', percentComplete: 100 } },
    { default: { status: 'error' } },
    {},
  ];
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: async (input, init) => {
      requests.push({ url: String(input), method: init?.method || 'GET' });
      return Response.json({ success: true, result: answers[requests.length - 1] });
    },
  });
  assert.deepEqual(await adapter.createDownload('client-video-uid'), { status: 'inprogress', percentComplete: 37.5 });
  assert.deepEqual(await adapter.createDownload('client-video-uid'), { status: 'ready', percentComplete: 100 });
  assert.deepEqual(await adapter.createDownload('client-video-uid'), { status: 'error', percentComplete: null });
  assert.deepEqual(await adapter.createDownload('client-video-uid'), { status: 'inprogress', percentComplete: null });
  assert.deepEqual(requests[0], { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/client-video-uid/downloads', method: 'POST' });
});

test('Stream download signing asks for a downloadable token and rejects a foreign host', async () => {
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: async (input, init) => {
      requests.push({ url: String(input), method: init?.method || 'GET', body: JSON.parse(String(init?.body)) });
      return Response.json({ success: true, result: { token: 'download-token' } });
    },
  });
  const signed = await adapter.signDownload({ providerAssetId: 'client-video-uid', previewUrl: 'https://customer-x.cloudflarestream.com/client-video-uid/watch', expiresAt: 1_800_000_000 });
  assert.deepEqual(signed, { url: 'https://customer-x.cloudflarestream.com/download-token/downloads/default.mp4', expiresAt: 1_800_000_000 });
  assert.deepEqual(requests, [{
    url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/client-video-uid/token',
    method: 'POST',
    body: { exp: 1_800_000_000, downloadable: true },
  }]);

  for (const previewUrl of ['https://customer-x.example.com/client-video-uid/watch', 'http://customer-x.cloudflarestream.com/client-video-uid/watch']) {
    await assert.rejects(
      adapter.signDownload({ providerAssetId: 'client-video-uid', previewUrl, expiresAt: 1_800_000_000 }),
      (error: unknown) => error instanceof MediaProviderRequestError && /download host is invalid/.test(error.message),
    );
  }
  assert.equal(requests.length, 1);
});

test('Stream scheduled deletion is posted and read back; inspection reports the creator', async () => {
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  const adapter = new CloudflareStreamManagementAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-write-token',
    fetch: async (input, init) => {
      requests.push({ url: String(input), method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
      if (init?.method === 'POST') return Response.json({ success: true, result: { uid: 'client-video-uid', scheduledDeletion: '2027-01-25T12:00:00Z' } });
      return Response.json({ success: true, result: { uid: 'client-video-uid', creator: CLIENT, meta: { kind: 'client_submission' }, status: { state: 'ready' }, readyToStream: true } });
    },
  });
  assert.deepEqual(await adapter.setScheduledDeletion('client-video-uid', '2027-01-25T12:00:00.000Z'), { scheduledDeletionAt: '2027-01-25T12:00:00Z' });
  assert.deepEqual(requests[0], { url: 'https://api.cloudflare.com/client/v4/accounts/e2e-account/stream/client-video-uid', method: 'POST', body: { scheduledDeletion: '2027-01-25T12:00:00.000Z' } });
  const video = await adapter.inspectVideo('client-video-uid');
  assert.equal(video.creator, CLIENT);
  assert.equal(video.metadata.kind, 'client_submission');
});

// 12. Discovery keeps client submissions out of the Media Catalogue

test('Stream discovery skips client submissions and keeps every other video', async () => {
  const adapter = new CloudflareStreamDiscoveryAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-read-token',
    fetch: async () => Response.json({
      success: true,
      result: {
        videos: [
          { uid: 'client-video', uploaded: '2026-10-27T10:00:00Z', meta: { kind: 'client_submission', messageId: 'm1' }, requireSignedURLs: true, readyToStream: true, status: { state: 'ready' } },
          { uid: 'library-video', uploaded: '2026-10-26T10:00:00Z', meta: { name: 'front-squat.mp4' }, requireSignedURLs: true, readyToStream: true, status: { state: 'ready' } },
          { uid: 'other-kind', uploaded: '2026-10-25T10:00:00Z', meta: { kind: 'session_recap' }, requireSignedURLs: true, readyToStream: true, status: { state: 'ready' } },
        ],
        total: 3,
        range: 3,
      },
    }),
  });
  const discovered = await adapter.discover();
  assert.deepEqual(discovered.map((asset) => asset.providerAssetId), ['library-video', 'other-kind']);
});

// 13. Cleanup never deletes a client submission

function deletionFixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE media_assets (stable_id TEXT PRIMARY KEY, provider TEXT, provider_asset_id TEXT);
    CREATE TABLE exercises (id INTEGER PRIMARY KEY, name TEXT, default_demo_url TEXT);
    CREATE TABLE exercise_media (id INTEGER PRIMARY KEY, exercise_id INTEGER, url TEXT);
    CREATE TABLE media_migration_evidence (exercise_id INTEGER, provider TEXT, provider_asset_id TEXT);
    CREATE TABLE media_upload_reservations (id TEXT PRIMARY KEY, provider TEXT, provider_asset_id TEXT, status TEXT);
  `);
  for (const table of ['client_plans', 'client_conversations', 'client_messages', 'client_message_videos', 'client_message_images']) sqlite.exec(tableDdl(table));
  sqlite.exec(`
    INSERT INTO client_conversations (id, client_email, title, updated_at) VALUES ('c1', '${CLIENT}', 'Video', 1);
    INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES ('m1', 'c1', 'client', '', 1);
    INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, upload_expires_at, created_at, scheduled_deletion_at)
      VALUES ('m1', 'client-video-uid', '${CLIENT}', 'ready', 1000, 1, 1, 9999999999999);
  `);
  const db = d1(sqlite);
  return db;
}

test('a Stream uid owned by a client message video is a client-submission reference that blocks deletion', async () => {
  const db = deletionFixture();
  const providerAdapter = () => ({
    inspectAsset: async (providerAssetId: string) => ({ providerAssetId, exists: true, private: true, ready: true, scheduledDeletionAt: null }),
    deleteAsset: async () => { throw new Error('inspection must not delete'); },
  });
  const inspection = await inspectDiscoveredAssetDeletion({ db, provider: 'cloudflare-stream', providerAssetId: 'client-video-uid', providerAdapter, parseDeliveryUrl: () => null });
  assert.deepEqual(inspection.references, [{ class: 'client-submission', count: 1, labels: [CLIENT] }]);
  assert.equal(inspection.eligibility.eligible, false);
  assert.ok(inspection.eligibility.blockers.some((blocker) => blocker.startsWith('client-submission')));

  const unrelated = await inspectDiscoveredAssetDeletion({ db, provider: 'cloudflare-stream', providerAssetId: 'library-video-uid', providerAdapter, parseDeliveryUrl: () => null });
  assert.deepEqual(unrelated.references, []);
  assert.equal(unrelated.eligibility.eligible, true);

  // Images never collide with a Stream uid, even one that happens to match.
  const image = await inspectDiscoveredAssetDeletion({ db, provider: 'cloudflare-images', providerAssetId: 'client-video-uid', providerAdapter, parseDeliveryUrl: () => null });
  assert.equal(image.references.some((reference) => reference.class === 'client-submission'), false);
});
