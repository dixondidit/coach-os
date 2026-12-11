import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readMigrationOrInitial } from './support/d1-migrations.mjs';
import {
  COACH_IMAGE_UPLOAD_WINDOW_MS,
  afterCoachAttachmentLanded,
  coachAttachmentErrorResponse,
  finishCoachImagesUpload,
  signCoachImagesDelivery,
  startCoachImagesUpload,
  type CoachImagesStore,
} from '../src/lib/coachReplyAttachments';
import { COACH_IMAGE_MAX_SIZE_BYTES, COACH_REPLY_MAX_IMAGES, coachImagesProblem, coachImagesRefusal } from '../src/lib/coachReplyLimits';
import { sourceTimeLabel, type CoachImageRow } from '../src/lib/coachReplyImageViews';
import { COACH_REPLY_KIND, CLIENT_SUBMISSION_KIND, isMessageAttachmentKind } from '../src/lib/clientSubmissionKind';
import { COACH_VIDEO_MAX_DURATION_SECONDS, COACH_VIDEO_MAX_SIZE_BYTES, COACH_VIDEO_LIMITS, videoProblem } from '../src/lib/clientVideoLimits';
import {
  coachVideoUploadSchema,
  listClientVideosForArchive,
  markClientVideoUploaded,
  notifyCoachOfClientVideo,
  reconcileClientVideoWebhook,
  refreshPendingClientVideos,
  startClientVideoUpload,
  startCoachVideoUpload,
  type ClientVideoStream,
} from '../src/lib/clientMessageVideos';
import type { ClientVideoRow } from '../src/lib/clientVideoViews';
import { CommunicationError, readCommunication } from '../src/lib/clientCommunication';
import type { InspectedStreamVideo } from '../src/lib/cloudflareStreamManagement';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { MediaWorkflowError } from '../src/lib/mediaImageWorkflow';
import { CloudflareImagesDiscoveryAdapter, CloudflareStreamDiscoveryAdapter, type HostedImagesBinding } from '../src/lib/mediaProviders';
import { inspectDiscoveredAssetDeletion } from '../src/lib/mediaLifecycle';
import { pushPayload } from '../src/lib/pushNotifications';

/**
 * Coach reply attachments (issue #287, ADR 0043): the server half. Coach
 * attaches up to four images, or one video, to a reply. These tests cover the
 * Images reservation and confirmation, who may see an image, the email and push
 * the composer can ask for, a coach video riding the client-video machinery,
 * and the places media code must keep its hands off message attachments.
 */

const CLIENT = 'client@example.com';
const OTHER = 'other@example.com';
const TEST_EMAIL_FROM = 'notifications@example.com';
const TEST_COACH_EMAIL = 'coach@example.com';
const DAY_MS = 24 * 60 * 60 * 1000;
const PREVIEW = (uid: string) => `https://customer-x.cloudflarestream.com/${uid}/watch`;
const DELIVERY = (id: string) => `https://imagedelivery.net/acct/${id}/public`;
const SCHEMA = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const MIGRATION = readMigrationOrInitial(fileURLToPath(new URL('../db/migrations', import.meta.url)), '0023_coach_reply_images.sql');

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
  sqlite.exec(MIGRATION);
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

/**
 * Cloudflare Images stand-in: records every call. Like the real service it
 * assigns each image's id (`image-1`, `image-2`, ...), which is listed in
 * `issued`; an id in `drafts` reports as never uploaded, one in `publics` as
 * not requiring signed URLs (making it private rotates the id, as Cloudflare
 * does), and one in `failures` throws when inspected.
 */
function fakeImages() {
  const calls: Call[] = [];
  const issued: string[] = [];
  const drafts = new Set<string>();
  const publics = new Set<string>();
  const failures = new Map<string, Error>();
  const images: CoachImagesStore & { calls: Call[]; issued: string[]; drafts: Set<string>; publics: Set<string>; failures: Map<string, Error>; callsTo: (method: string) => Call[] } = {
    calls,
    issued,
    drafts,
    publics,
    failures,
    callsTo: (method) => calls.filter((call) => call.method === method),
    async createDirectUpload(input) {
      calls.push({ method: 'createDirectUpload', args: [input] });
      const providerAssetId = `image-${issued.length + 1}`;
      issued.push(providerAssetId);
      return { providerAssetId, uploadUrl: `https://upload.imagedelivery.net/${providerAssetId}` };
    },
    async inspectDetails(id) {
      calls.push({ method: 'inspectDetails', args: [id] });
      const failure = failures.get(id);
      if (failure) throw failure;
      return { providerAssetId: id, filename: null, uploadedAt: null, requireSignedUrls: !publics.has(id), draft: drafts.has(id), metadata: {}, deliveryUrl: DELIVERY(id) };
    },
    async setAccessPolicy(id, accessPolicy) {
      calls.push({ method: 'setAccessPolicy', args: [id, accessPolicy] });
      const providerAssetId = `${id}-private`;
      return { requireSignedUrls: accessPolicy === 'private', providerAssetId, deliveryUrl: DELIVERY(providerAssetId) };
    },
  };
  return images;
}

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

function fakeStream(options: { video?: (uid: string) => InspectedStreamVideo } = {}) {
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
      return { status: 'inprogress', percentComplete: 40 };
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

/** A Resend stand-in that records each request and answers with `status`. */
function fakeResend(status = 200) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const send = (async (url: string, init: RequestInit) => { requests.push({ url, init }); return new Response('{}', { status }); }) as unknown as typeof fetch;
  return { requests, send };
}

const videoRow = (db: any, messageId: string) => db.sqlite.prepare('SELECT * FROM client_message_videos WHERE message_id = ?').get(messageId) as ClientVideoRow | undefined;
const imageRows = (db: any, messageId: string) => db.sqlite.prepare('SELECT * FROM client_message_images WHERE message_id = ? ORDER BY position').all(messageId) as unknown as CoachImageRow[];
/** The id Cloudflare gave one of a message's images, as the row now holds it. */
const imageId = (db: any, messageId: string, position: number) => imageRows(db, messageId)[position].image_id;
const imageIds = (db: any, messageId: string) => imageRows(db, messageId).map((row) => row.image_id);
const messageRow = (db: any, messageId: string) => db.sqlite.prepare('SELECT * FROM client_messages WHERE id = ?').get(messageId) as Record<string, any> | undefined;
const count = (db: any, sql: string) => (db.sqlite.prepare(sql).get() as { n: number }).n;

const IMAGE = { contentType: 'image/jpeg', sizeBytes: 2_000_000, width: 1600, height: 1200 };

/** Start an images reply with a default single image; returns what was sent and what came back. */
async function seedImages(db: any, images: CoachImagesStore, n: number, body: Record<string, unknown> = {}, options: { email?: string; now?: number } = {}) {
  const messageId = uuid(n);
  const sent = { messageId, images: [IMAGE], ...body };
  const result = await startCoachImagesUpload({ db, images, email: options.email ?? CLIENT, now: options.now, body: sent });
  return { messageId, body: sent, result };
}

async function seedCoachVideo(db: any, stream: ClientVideoStream, n: number, body: Record<string, unknown> = {}) {
  const messageId = uuid(n);
  await startCoachVideoUpload({ db, stream, email: CLIENT, body: { messageId, sizeBytes: 1_000_000, durationSeconds: 30, ...body } });
  return { messageId, uid: videoRow(db, messageId)!.stream_uid };
}

async function seedClientVideo(db: any, stream: ClientVideoStream, n: number, body: Record<string, unknown> = {}) {
  const messageId = uuid(n);
  await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId, sizeBytes: 1_000_000, durationSeconds: 30, ...body } });
  return { messageId, uid: videoRow(db, messageId)!.stream_uid };
}

async function expectCommunicationError(promise: Promise<unknown>, status: number, message?: RegExp) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CommunicationError, `expected CommunicationError, got ${error}`);
    assert.equal(error.status, status);
    if (message) assert.match(error.message, message);
    return true;
  });
}

// 1. Migration

test('migration 0023 applies on top of schema.sql, again without harm, and on its own matches the schema', () => {
  const db = fixture();
  const columns = (sqlite: DatabaseSync) => (sqlite.prepare('PRAGMA table_info(client_message_images)').all() as Array<{ name: string; type: string; notnull: number }>)
    .map(({ name, type, notnull }) => ({ name, type, notnull }));
  const names = columns(db.sqlite).map((column) => column.name);
  assert.ok(names.includes('source_video_message_id'));
  assert.ok(names.includes('source_time_ms'));
  assert.ok(names.includes('announced_at'));
  assert.deepEqual(names, ['message_id', 'position', 'image_id', 'client_email', 'status', 'content_type', 'size_bytes', 'width', 'height', 'upload_url', 'upload_expires_at', 'delivery_url', 'error_message', 'created_at', 'ready_at', 'announced_at', 'source_video_message_id', 'source_time_ms']);
  db.sqlite.exec(MIGRATION);

  // Production gets the table from the migration alone; it must be the table the schema describes.
  const migrated = new DatabaseSync(':memory:');
  for (const table of ['client_conversations', 'client_messages']) migrated.exec(tableDdl(table));
  migrated.exec(MIGRATION);
  assert.deepEqual(columns(migrated), columns(db.sqlite));
  const indexes = (sqlite: DatabaseSync) => (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'client_message_images' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  assert.deepEqual(indexes(migrated), indexes(db.sqlite));
  assert.deepEqual(indexes(migrated), ['client_message_images_client']);
});

// 2. Upload start

test('starting an images reply stores the coach message and one row per image and reserves one direct upload each', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const messageId = uuid(1);
  const sent = [
    { contentType: 'image/jpeg', sizeBytes: 2_000_000, width: 1600, height: 1200 },
    { contentType: 'image/png', sizeBytes: 500_000, width: 800, height: 1200 },
    { contentType: 'image/heic', sizeBytes: 3_000_000, width: null, height: null },
  ];
  const result = await startCoachImagesUpload({ db, images, email: CLIENT, now, body: { messageId, body: 'Look at your back foot', images: sent } });

  const conversationId = `message:${messageId}`;
  const reservations = images.callsTo('createDirectUpload');
  assert.equal(reservations.length, 3);
  assert.equal(COACH_IMAGE_UPLOAD_WINDOW_MS, 30 * 60 * 1000);
  reservations.forEach((call, position) => {
    const request = call.args[0] as Record<string, any>;
    // No custom id: Cloudflare refuses signed delivery for those, so the store assigns it.
    assert.equal(request.providerAssetId, undefined);
    assert.equal(request.expiresAt, new Date(now + 30 * 60 * 1000).toISOString());
    assert.deepEqual(request.metadata, { kind: 'coach_reply', conversationId, messageId, position });
  });

  // The rows hold whatever id the store returned for each reservation.
  const ids = imageIds(db, messageId);
  assert.deepEqual(ids, images.issued.slice(0, 3));
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual(result.uploads, [0, 1, 2].map((position) => ({ position, url: `https://upload.imagedelivery.net/${ids[position]}`, expiresAt: now + COACH_IMAGE_UPLOAD_WINDOW_MS })));
  assert.equal(result.message.id, messageId);
  assert.equal(result.message.sender, 'coach');
  assert.equal(result.message.body, 'Look at your back foot');
  assert.equal(result.message.conversation_id, conversationId);
  assert.deepEqual(result.message.images.map((image) => [image.position, image.status, image.image_id]), [0, 1, 2].map((position) => [position, 'uploading', ids[position]]));

  const message = messageRow(db, messageId)!;
  assert.equal(message.sender, 'coach');
  assert.equal(message.body, 'Look at your back foot');
  assert.equal(message.notification_status, 'not_requested');
  const rows = imageRows(db, messageId);
  assert.deepEqual(rows.map((row) => row.position), [0, 1, 2]);
  rows.forEach((row, position) => {
    assert.equal(row.image_id, ids[position]);
    assert.equal(row.client_email, CLIENT);
    assert.equal(row.status, 'uploading');
    assert.equal(row.content_type, sent[position].contentType);
    assert.equal(row.size_bytes, sent[position].sizeBytes);
    assert.equal(row.width, sent[position].width);
    assert.equal(row.height, sent[position].height);
    assert.equal(row.upload_url, `https://upload.imagedelivery.net/${row.image_id}`);
    assert.equal(row.upload_expires_at, now + COACH_IMAGE_UPLOAD_WINDOW_MS);
    assert.equal(row.created_at, now);
    assert.equal(row.delivery_url, null);
    assert.equal(row.ready_at, null);
    assert.equal(row.announced_at, null);
    assert.equal(row.source_video_message_id, null);
    assert.equal(row.source_time_ms, null);
  });

  // A reply with text names its conversation from the text and lists with it.
  const textless = await seedImages(db, images, 2, { body: '' });
  assert.equal(textless.result.message.body, '');
  assert.equal(textless.result.message.conversation_id, `message:${textless.messageId}`);
  const list = await readCommunication(db, CLIENT, 'coach') as any;
  assert.equal(list.conversations.length, 2);
  const withText = list.conversations.find((conversation: any) => conversation.id === conversationId);
  assert.equal(withText.title, 'Look at your back foot');
  assert.equal(withText.excerpt, 'Look at your back foot');
  // A text-less reply that opens a conversation is titled for what it carries.
  const withoutText = list.conversations.find((conversation: any) => conversation.id === `message:${textless.messageId}`);
  assert.equal(withoutText.title, 'Images');
  assert.equal(withoutText.excerpt, 'Images');

  // A reply into the existing conversation keeps it and names it in the reservation.
  const followUp = await seedImages(db, images, 3, { conversationId, body: '' });
  assert.equal(followUp.result.message.conversation_id, conversationId);
  assert.equal((images.callsTo('createDirectUpload')[4].args[0] as { metadata: Record<string, unknown> }).metadata.conversationId, conversationId);
  const after = await readCommunication(db, CLIENT, 'coach') as any;
  assert.equal(after.conversations.find((conversation: any) => conversation.id === conversationId).excerpt, 'Images');
  assert.equal(after.conversations.find((conversation: any) => conversation.id === conversationId).title, 'Look at your back foot');
});

test('replaying the same images reply returns the same uploads, refuses once the window closed, and returns none once ready', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const { messageId, body, result: first } = await seedImages(db, images, 4, { images: [IMAGE, IMAGE] }, { now });
  assert.equal(images.callsTo('createDirectUpload').length, 2);

  const replay = await startCoachImagesUpload({ db, images, email: CLIENT, now: now + 60_000, body });
  assert.equal(images.callsTo('createDirectUpload').length, 2);
  assert.deepEqual(replay.uploads, first.uploads);
  assert.equal(replay.message.id, messageId);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_message_images'), 2);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_messages'), 1);

  await expectCommunicationError(startCoachImagesUpload({ db, images, email: CLIENT, now: now + COACH_IMAGE_UPLOAD_WINDOW_MS, body }), 410, /upload window/);
  assert.equal(images.callsTo('createDirectUpload').length, 2);

  await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now: now + 1000 });
  const done = await startCoachImagesUpload({ db, images, email: CLIENT, now: now + COACH_IMAGE_UPLOAD_WINDOW_MS + 1, body });
  assert.equal(done.uploads, null);
  assert.deepEqual(done.message.images.map((image) => image.status), ['ready', 'ready']);
  assert.equal(images.callsTo('createDirectUpload').length, 2);
});

// Frame grabs (issue #289): a still records which client video and moment it came from

test('a still grabbed from a client video stores its source, the coach view returns it, and picked images store NULL', async () => {
  const db = fixture();
  const images = fakeImages();
  const stream = fakeStream();
  const video = await seedClientVideo(db, stream, 100);
  const messageId = uuid(101);
  const result = await startCoachImagesUpload({ db, images, email: CLIENT, body: {
    messageId,
    images: [
      { ...IMAGE, sourceVideoMessageId: video.messageId, sourceTimeMs: 12_345 },
      IMAGE,
      { ...IMAGE, sourceVideoMessageId: video.messageId, sourceTimeMs: 0 },
    ],
  } });

  assert.deepEqual(imageRows(db, messageId).map((row) => [row.source_video_message_id, row.source_time_ms]), [[video.messageId, 12_345], [null, null], [video.messageId, 0]]);
  assert.deepEqual(result.message.images.map((image) => image.source), [{ video_message_id: video.messageId, time_ms: 12_345 }, null, { video_message_id: video.messageId, time_ms: 0 }]);

  // A retry returns the stored rows unchanged and reserves nothing new.
  const retry = await startCoachImagesUpload({ db, images, email: CLIENT, body: { messageId, images: [IMAGE] } });
  assert.deepEqual(retry.message.images.map((image) => image.source), result.message.images.map((image) => image.source));
  assert.equal(images.callsTo('createDirectUpload').length, 3);

  // Confirming the upload keeps the source. The client sees it too, for the timestamp chip (#290), but never the row's columns or the image id.
  const finished = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now: Date.now() });
  assert.deepEqual(finished.message.images.map((image) => image.source?.time_ms ?? null), [12_345, null, 0]);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.source_time_ms), [12_345, null, 0]);
  const viewed = await readCommunication(db, CLIENT, 'client', { conversationId: (finished.message as { conversation_id: string }).conversation_id }) as { messages: { id: string; images?: { source: unknown }[] }[] };
  const reply = viewed.messages.find((message) => message.id === messageId)!;
  assert.deepEqual(reply.images!.map((image) => image.source), [{ video_message_id: video.messageId, time_ms: 12_345 }, null, { video_message_id: video.messageId, time_ms: 0 }]);
  const clientImages = JSON.stringify(viewed);
  assert.ok(!clientImages.includes('source_video_message_id') && !clientImages.includes('image_id'));
});

test('a still\'s chip shows its frame time in whole seconds', () => {
  assert.equal(sourceTimeLabel(34_000), '0:34');
  assert.equal(sourceTimeLabel(34_999), '0:34');
  assert.equal(sourceTimeLabel(0), '0:00');
  assert.equal(sourceTimeLabel(83), '0:00');
  assert.equal(sourceTimeLabel(65_432), '1:05');
  assert.equal(sourceTimeLabel(299_999), '4:59');
});

test('a still whose source is not this client\'s own video, or is half given, is refused before any Images call or stored row', async () => {
  const db = fixture();
  const images = fakeImages();
  const stream = fakeStream();
  const mine = await seedClientVideo(db, stream, 110);
  const theirs = uuid(111);
  await startClientVideoUpload({ db, stream, email: OTHER, body: { messageId: theirs, sizeBytes: 1_000_000, durationSeconds: 30 } });
  const coachVideo = await seedCoachVideo(db, stream, 112);
  const plain = await startCoachImagesUpload({ db, images, email: CLIENT, body: { messageId: uuid(113), images: [IMAGE] } });
  images.calls.length = 0;
  const messagesBefore = count(db, 'SELECT COUNT(*) AS n FROM client_messages');
  const imagesBefore = count(db, 'SELECT COUNT(*) AS n FROM client_message_images');
  const start = (n: number, still: Record<string, unknown>) => startCoachImagesUpload({ db, images, email: CLIENT, body: { messageId: uuid(n), images: [IMAGE, { ...IMAGE, ...still }] } });

  await expectCommunicationError(start(120, { sourceVideoMessageId: theirs, sourceTimeMs: 1000 }), 403, /Forbidden/);
  await expectCommunicationError(start(121, { sourceVideoMessageId: plain.message.id, sourceTimeMs: 1000 }), 403, /Forbidden/);
  await expectCommunicationError(start(122, { sourceVideoMessageId: coachVideo.messageId, sourceTimeMs: 1000 }), 403, /Forbidden/);
  await expectCommunicationError(start(123, { sourceVideoMessageId: uuid(999), sourceTimeMs: 1000 }), 403, /Forbidden/);
  // One good source does not carry a bad one beside it.
  await expectCommunicationError(startCoachImagesUpload({ db, images, email: CLIENT, body: { messageId: uuid(124), images: [{ ...IMAGE, sourceVideoMessageId: mine.messageId, sourceTimeMs: 5 }, { ...IMAGE, sourceVideoMessageId: theirs, sourceTimeMs: 5 }] } }), 403);
  await expectCommunicationError(start(125, { sourceVideoMessageId: mine.messageId }), 400, /Invalid image upload/);
  await expectCommunicationError(start(126, { sourceTimeMs: 1000 }), 400, /Invalid image upload/);
  await expectCommunicationError(start(127, { sourceVideoMessageId: mine.messageId, sourceTimeMs: -1 }), 400, /Invalid image upload/);
  await expectCommunicationError(start(128, { sourceVideoMessageId: mine.messageId, sourceTimeMs: 1.5 }), 400, /Invalid image upload/);
  await expectCommunicationError(start(129, { sourceVideoMessageId: 'not-a-uuid', sourceTimeMs: 1000 }), 400, /Invalid image upload/);

  assert.equal(images.calls.length, 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_messages'), messagesBefore);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_message_images'), imagesBefore);
});

// 3. Limits and ownership are enforced before Images is asked for anything

test('over-limit, wrong-type, invalid and foreign-conversation replies are refused before any Images call or stored row', async () => {
  const db = fixture();
  const images = fakeImages();
  db.sqlite.prepare("INSERT INTO client_conversations (id, client_email, title, updated_at) VALUES ('others-thread', ?, 'Theirs', 1)").run(OTHER);
  const start = (n: number, body: Record<string, unknown>) => startCoachImagesUpload({ db, images, email: CLIENT, body: { messageId: uuid(n), ...body } });

  assert.equal(COACH_REPLY_MAX_IMAGES, 4);
  await expectCommunicationError(start(10, { images: Array.from({ length: 5 }, () => IMAGE) }), 422, /up to 4 images/);
  await expectCommunicationError(start(11, { images: [{ ...IMAGE, sizeBytes: 11 * 1024 ** 2 }] }), 413, /up to 10 MB/);
  await expectCommunicationError(start(12, { images: [{ ...IMAGE, contentType: 'application/pdf' }] }), 422, /not an image/);
  await expectCommunicationError(start(13, { images: [] }), 400, /Invalid image upload/);
  await expectCommunicationError(start(14, { images: [{ ...IMAGE, uploadUrl: 'https://evil.example' }] }), 400);
  await expectCommunicationError(start(15, { images: [IMAGE], extra: true }), 400);
  await expectCommunicationError(startCoachImagesUpload({ db, images, email: CLIENT, body: { messageId: 'not-a-uuid', images: [IMAGE] } }), 400, /Invalid image upload/);
  // Only a pure size failure is a 413: anything else wrong with the pick keeps its own 422 and message.
  await expectCommunicationError(start(19, { images: [...Array.from({ length: 4 }, () => IMAGE), { ...IMAGE, sizeBytes: 11 * 1024 ** 2 }] }), 422, /up to 4 images/);
  await expectCommunicationError(start(20, { images: [{ ...IMAGE, contentType: 'application/pdf', sizeBytes: 11 * 1024 ** 2 }] }), 422, /not an image/);
  await expectCommunicationError(start(16, { images: [IMAGE], conversationId: 'others-thread' }), 404);
  await expectCommunicationError(start(17, { images: [IMAGE], workoutDate: '2030-01-01' }), 404);

  assert.equal(images.calls.length, 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_messages'), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_message_images'), 0);

  // The limits themselves are allowed: four images, the largest at exactly 10 MB.
  const edge = await start(18, { images: Array.from({ length: 4 }, () => ({ ...IMAGE, sizeBytes: COACH_IMAGE_MAX_SIZE_BYTES })) });
  assert.equal(edge.uploads?.length, 4);
  assert.equal(images.callsTo('createDirectUpload').length, 4);
});

test('image limits report their message and status together, and only a pure size failure is a 413', () => {
  const fine = { contentType: 'image/jpeg', sizeBytes: 1000 };
  const huge = { contentType: 'image/png', sizeBytes: 11 * 1024 ** 2 };
  assert.equal(coachImagesRefusal([fine, fine, fine, fine]), null);
  assert.equal(coachImagesProblem([fine]), null);
  assert.deepEqual(coachImagesRefusal([]), { problem: 'Choose at least one image.', status: 422 });

  const tooMany = coachImagesRefusal([fine, fine, fine, fine, huge]);
  assert.equal(tooMany?.status, 422);
  assert.match(tooMany!.problem, /up to 4 images/);
  const wrongType = coachImagesRefusal([{ contentType: 'application/pdf', sizeBytes: 11 * 1024 ** 2 }]);
  assert.equal(wrongType?.status, 422);
  assert.match(wrongType!.problem, /not an image/);
  const tooLarge = coachImagesRefusal([fine, huge]);
  assert.equal(tooLarge?.status, 413);
  assert.match(tooLarge!.problem, /An image is 11 MB.*up to 10 MB/);

  // The composer's string form is the same message.
  assert.equal(coachImagesProblem([fine, fine, fine, fine, huge]), tooMany!.problem);
  assert.equal(coachImagesProblem([fine, huge]), tooLarge!.problem);
  assert.equal(typeof coachImagesProblem([]), 'string');
});

// 4. Confirming the bytes arrived

test('finishing an upload records each image ready with its delivery URL, once', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const { messageId } = await seedImages(db, images, 20, { images: [IMAGE, { ...IMAGE, contentType: 'image/png' }] });

  const finished = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now });
  assert.equal(finished.landed, true);
  assert.deepEqual(images.callsTo('inspectDetails').map((call) => call.args[0]), [imageId(db, messageId, 0), imageId(db, messageId, 1)]);
  const rows = imageRows(db, messageId);
  for (const row of rows) {
    assert.equal(row.status, 'ready');
    assert.equal(row.delivery_url, DELIVERY(row.image_id));
    assert.equal(row.upload_url, null);
    assert.equal(row.ready_at, now);
    assert.equal(row.error_message, null);
    assert.equal(row.announced_at, now, 'the call that settled the reply claimed the announcement on every row');
  }
  assert.deepEqual(imageIds(db, messageId), images.issued, 'images reported private keep the id the reservation gave them');
  assert.equal(images.callsTo('setAccessPolicy').length, 0, 'images reported private are never asked to change');
  assert.deepEqual(finished.message.images.map((image) => image.status), ['ready', 'ready']);
  assert.equal(finished.message.id, messageId);

  // Telling the Worker again changes nothing and asks Images nothing, so the reply is never announced twice.
  const again = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now: now + 5000 });
  assert.equal(again.landed, false);
  assert.equal(images.callsTo('inspectDetails').length, 2);
  assert.equal(imageRows(db, messageId)[0].ready_at, now);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.announced_at), [now, now], 'the claim is never moved by a later call');
});

test('two back-to-back finish calls on a reply announce it to exactly one of them', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const { messageId } = await seedImages(db, images, 29, { images: [IMAGE, IMAGE, IMAGE] });
  const first = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now });
  const second = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now: now + 1 });
  assert.deepEqual([first.landed, second.landed], [true, false]);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.announced_at), [now, now, now]);

  // Overlapping calls race on the same claim: one UPDATE, one winner.
  const raced = await seedImages(db, images, 31, { images: [IMAGE, IMAGE] });
  const results = await Promise.all([
    finishCoachImagesUpload({ db, images, email: CLIENT, messageId: raced.messageId, now }),
    finishCoachImagesUpload({ db, images, email: CLIENT, messageId: raced.messageId, now: now + 1 }),
  ]);
  assert.equal(results.filter((result) => result.landed).length, 1);
  assert.deepEqual(imageRows(db, raced.messageId).map((row) => row.status), ['ready', 'ready']);
  assert.equal(new Set(imageRows(db, raced.messageId).map((row) => row.announced_at)).size, 1);
  assert.notEqual(imageRows(db, raced.messageId)[0].announced_at, null);
});

test('an image Cloudflare reports as public is made private and recorded under the rotated id', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const { messageId } = await seedImages(db, images, 32, { images: [IMAGE, IMAGE] });
  const [kept, exposed] = imageIds(db, messageId);
  images.publics.add(exposed);

  const finished = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now });
  assert.equal(finished.landed, true);
  // Only the public image is asked to change, once, and the answer replaces what the row held.
  assert.deepEqual(images.callsTo('setAccessPolicy').map((call) => call.args), [[exposed, 'private']]);
  const rotated = `${exposed}-private`;
  const rows = imageRows(db, messageId);
  assert.deepEqual(rows.map((row) => row.image_id), [kept, rotated]);
  assert.deepEqual(rows.map((row) => row.delivery_url), [DELIVERY(kept), DELIVERY(rotated)]);
  assert.deepEqual(rows.map((row) => row.status), ['ready', 'ready']);
  assert.deepEqual(finished.message.images.map((image) => image.image_id), [kept, rotated]);

  // Delivery is signed from the new URL, never the old id's.
  const signed = await signCoachImagesDelivery({ db, email: CLIENT, messageId, signingKey: 'signing-key', now });
  assert.ok(signed.images[1].full.url.startsWith(`${DELIVERY(rotated)}?`));
  assert.equal(signed.images[1].full.url.includes(`/${exposed}/`), false);

  // Telling the Worker again does not ask Cloudflare again.
  await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now: now + 1000 });
  assert.equal(images.callsTo('setAccessPolicy').length, 1);
});

test('an image Images still reports as a draft becomes an error and does not land the reply by itself', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const only = await seedImages(db, images, 21, { images: [IMAGE] });
  images.drafts.add(imageId(db, only.messageId, 0));
  const failed = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId: only.messageId, now });
  assert.equal(failed.landed, false);
  const [row] = imageRows(db, only.messageId);
  assert.equal(row.status, 'error');
  assert.equal(row.error_message, 'The image did not finish uploading.');
  assert.equal(row.upload_url, null);
  assert.equal(row.delivery_url, null);
  assert.equal(row.ready_at, null);
  assert.equal(failed.message.images[0].status, 'error');
  assert.equal(failed.message.images[0].error_message, 'The image did not finish uploading.');
  assert.equal(row.announced_at, null, 'a reply with nothing ready is not announced');
  // An errored image is settled: it is not asked about again.
  await finishCoachImagesUpload({ db, images, email: CLIENT, messageId: only.messageId, now });
  assert.equal(images.callsTo('inspectDetails').length, 1);

  // With another image that did arrive, the reply has landed and the draft stays an error.
  const mixed = await seedImages(db, images, 22, { images: [IMAGE, IMAGE] });
  images.drafts.add(imageId(db, mixed.messageId, 1));
  const partial = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId: mixed.messageId, now });
  assert.equal(partial.landed, true);
  assert.deepEqual(imageRows(db, mixed.messageId).map((image) => image.status), ['ready', 'error']);
  assert.deepEqual(imageRows(db, mixed.messageId).map((image) => image.announced_at), [now, now]);
});

test('finishing an upload is refused like delivery for another client and for a message that does not exist', async () => {
  const db = fixture();
  const images = fakeImages();
  const { messageId } = await seedImages(db, images, 23);
  await expectCommunicationError(finishCoachImagesUpload({ db, images, email: OTHER, messageId }), 403, /^Forbidden$/);
  await expectCommunicationError(finishCoachImagesUpload({ db, images, email: CLIENT, messageId: uuid(999) }), 403, /^Forbidden$/);
  assert.equal(images.callsTo('inspectDetails').length, 0);
  assert.equal(imageRows(db, messageId)[0].status, 'uploading');
});

test('a retry after a half-finished call lands the reply once', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const { messageId } = await seedImages(db, images, 24, { images: [IMAGE, IMAGE] });
  const second = imageId(db, messageId, 1);

  // Images cannot answer for the second image: the call fails, the first image stays recorded ready.
  images.failures.set(second, new MediaProviderRequestError('boom', 'indeterminate', 500));
  await assert.rejects(finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now }), (error: unknown) => error instanceof MediaProviderRequestError && error.status === 500);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.status), ['ready', 'uploading']);
  assert.equal(imageRows(db, messageId)[0].ready_at, now);
  assert.ok(imageRows(db, messageId)[1].upload_url, 'the unsettled image keeps its upload');
  assert.deepEqual(imageRows(db, messageId).map((row) => row.announced_at), [null, null], 'nothing is claimed while an image is still uploading');

  // The retry settles the last outstanding image (now a draft) and so announces the reply, once.
  images.failures.delete(second);
  images.drafts.add(second);
  const retry = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now: now + 1000 });
  assert.equal(retry.landed, true);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.status), ['ready', 'error']);
  assert.deepEqual(retry.message.images.map((image) => image.status), ['ready', 'error']);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.announced_at), [now + 1000, now + 1000], 'the retry claimed every row, the errored one too');

  const third = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now: now + 2000 });
  assert.equal(third.landed, false);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.announced_at), [now + 1000, now + 1000]);
  // The first call asked about both images, the retry only about the one still open, the third about none.
  assert.deepEqual(images.callsTo('inspectDetails').map((call) => call.args[0]), [imageId(db, messageId, 0), second, second]);
});

test('a reply whose images are all drafts settles every image as an error and never lands', async () => {
  const db = fixture();
  const images = fakeImages();
  const { messageId } = await seedImages(db, images, 25, { images: [IMAGE, IMAGE, IMAGE] });
  for (const position of [0, 1, 2]) images.drafts.add(imageId(db, messageId, position));
  const finished = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId });
  assert.equal(finished.landed, false);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.status), ['error', 'error', 'error']);
  assert.ok(imageRows(db, messageId).every((row) => row.error_message === 'The image did not finish uploading.' && row.upload_url === null && row.delivery_url === null));
  assert.ok(imageRows(db, messageId).every((row) => row.announced_at === null), 'a reply with nothing ready is never announced');
  assert.equal((await finishCoachImagesUpload({ db, images, email: CLIENT, messageId })).landed, false);
  assert.equal(images.callsTo('inspectDetails').length, 3);
});

test('an image Images has no delivery variant for yet is a draft, not a failed request', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const alone = await seedImages(db, images, 26, { images: [IMAGE] });
  images.failures.set(imageId(db, alone.messageId, 0), new MediaProviderRequestError('Cloudflare Images did not return a delivery variant', 'failed', 422));
  const settled = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId: alone.messageId, now });
  assert.equal(settled.landed, false);
  const [row] = imageRows(db, alone.messageId);
  assert.equal(row.status, 'error');
  assert.equal(row.error_message, 'The image did not finish uploading.');
  assert.equal(row.upload_url, null);
  assert.equal(settled.message.images[0].status, 'error');
  assert.equal(row.announced_at, null);

  // Beside an image that did arrive, the reply lands with the one that is there.
  const pair = await seedImages(db, images, 27, { images: [IMAGE, IMAGE] });
  images.failures.set(imageId(db, pair.messageId, 1), new MediaProviderRequestError('Cloudflare Images did not return a delivery variant', 'failed', 422));
  const partial = await finishCoachImagesUpload({ db, images, email: CLIENT, messageId: pair.messageId, now });
  assert.equal(partial.landed, true);
  assert.deepEqual(imageRows(db, pair.messageId).map((image) => image.status), ['ready', 'error']);
  assert.deepEqual(imageRows(db, pair.messageId).map((image) => image.announced_at), [now, now]);

  // Any other provider failure is still a failed request, and settles nothing.
  const other = await seedImages(db, images, 28, { images: [IMAGE] });
  images.failures.set(imageId(db, other.messageId, 0), new MediaProviderRequestError('Cloudflare Images is unavailable', 'indeterminate', 503));
  await assert.rejects(finishCoachImagesUpload({ db, images, email: CLIENT, messageId: other.messageId, now }), (error: unknown) => error instanceof MediaProviderRequestError && error.status === 503);
  assert.equal(imageRows(db, other.messageId)[0].status, 'uploading');
  assert.equal(imageRows(db, other.messageId)[0].announced_at, null);
});

// 5. After the attachment landed

test('an email asked for by the composer goes out once the reply lands, and not when it was not asked for', async () => {
  const db = fixture();
  const images = fakeImages();
  const asked = await seedImages(db, images, 30, { notify: true });
  assert.equal(asked.result.message.notification_status, 'pending');
  assert.equal(messageRow(db, asked.messageId)!.notification_status, 'pending');

  const resend = fakeResend();
  const emailOptions = { from: 'notifications@coaching.example', coachName: 'Coach', publicOrigin: 'https://coaching.example' };
  const sent = await afterCoachAttachmentLanded({ db, email: CLIENT, message: asked.result.message, resendApiKey: 'resend-key', emailOptions, send: resend.send });
  assert.equal(sent.notification_status, 'sent');
  assert.equal(sent.id, asked.messageId);
  assert.equal(resend.requests.length, 1);
  assert.equal(resend.requests[0].url, 'https://api.resend.com/emails');
  const headers = resend.requests[0].init.headers as Record<string, string>;
  assert.equal(headers['Idempotency-Key'], `coach-message/${asked.messageId}`);
  assert.equal(headers.Authorization, 'Bearer resend-key');
  assert.deepEqual(JSON.parse(String(resend.requests[0].init.body)).to, [CLIENT]);
  assert.equal(messageRow(db, asked.messageId)!.notification_status, 'sent');

  // Landing twice (a retried request holding the stale pending message) never sends a second email.
  const repeat = await afterCoachAttachmentLanded({ db, email: CLIENT, message: asked.result.message, resendApiKey: 'resend-key', emailOptions, send: resend.send });
  assert.equal(repeat.notification_status, 'sent');
  assert.equal(resend.requests.length, 1);

  const quiet = await seedImages(db, images, 31, { notify: false });
  assert.equal(quiet.result.message.notification_status, 'not_requested');
  const unchanged = await afterCoachAttachmentLanded({ db, email: CLIENT, message: quiet.result.message, resendApiKey: 'resend-key', emailOptions, send: resend.send });
  assert.deepEqual(unchanged, quiet.result.message);
  assert.equal(resend.requests.length, 1);
  assert.equal(messageRow(db, quiet.messageId)!.notification_status, 'not_requested');
});

test('a failed or unconfigured email is reported on the message and never throws', async () => {
  const emailOptions = { from: 'notifications@coaching.example', coachName: 'Coach', publicOrigin: 'https://coaching.example' };
  const db = fixture();
  const images = fakeImages();
  const down = await seedImages(db, images, 32, { notify: true });
  const resend = fakeResend(500);
  const failed = await afterCoachAttachmentLanded({ db, email: CLIENT, message: down.result.message, resendApiKey: 'resend-key', emailOptions, send: resend.send });
  assert.equal(failed.notification_status, 'failed');
  assert.equal(resend.requests.length, 1);
  assert.equal(messageRow(db, down.messageId)!.notification_status, 'failed');

  const unconfigured = await seedImages(db, images, 33, { notify: true });
  const silent = fakeResend();
  const missingKey = await afterCoachAttachmentLanded({ db, email: CLIENT, message: unconfigured.result.message, resendApiKey: undefined, emailOptions, send: silent.send });
  assert.equal(missingKey.notification_status, 'failed');
  assert.equal(silent.requests.length, 0);
});

// 6. Delivery

test('delivery signs a full and a still link for each ready image in order, and omits images that are not ready', async () => {
  const db = fixture();
  const images = fakeImages();
  const now = Date.now();
  const nowSeconds = Math.floor(now / 1000);
  const { messageId } = await seedImages(db, images, 40, { images: [IMAGE, IMAGE, IMAGE, IMAGE] });
  images.drafts.add(imageId(db, messageId, 1));
  await finishCoachImagesUpload({ db, images, email: CLIENT, messageId, now });
  db.sqlite.prepare("UPDATE client_message_images SET status = 'uploading', upload_url = 'https://upload.imagedelivery.net/x' WHERE message_id = ? AND position = 2").run(messageId);
  assert.deepEqual(imageRows(db, messageId).map((row) => row.status), ['ready', 'error', 'uploading', 'ready']);

  const signed = await signCoachImagesDelivery({ db, email: CLIENT, messageId, signingKey: 'signing-key', now });
  assert.deepEqual(signed.images.map((image) => image.position), [0, 3]);
  for (const image of signed.images) {
    const delivery = DELIVERY(imageId(db, messageId, image.position));
    assert.ok(image.full.url.startsWith(`${delivery}?`), 'full link is the signed upload');
    assert.ok(image.still.url.startsWith(`${delivery}?`), 'without a transform origin the still is the signed upload');
    const full = new URL(image.full.url);
    assert.equal(full.searchParams.get('exp'), String(nowSeconds + 4 * 60 * 60));
    assert.equal(image.full.expiresAt, nowSeconds + 4 * 60 * 60);
    assert.match(full.searchParams.get('sig') || '', /^[0-9a-f]{64}$/);
    const still = new URL(image.still.url);
    assert.ok(image.still.expiresAt > nowSeconds);
    assert.equal(image.still.expiresAt % (2 * 60 * 60), 0);
    assert.equal(still.searchParams.get('exp'), String(image.still.expiresAt));
    assert.match(still.searchParams.get('sig') || '', /^[0-9a-f]{64}$/);
  }
  // The signature covers the expiry: a different key signs differently.
  const other = await signCoachImagesDelivery({ db, email: CLIENT, messageId, signingKey: 'another-key', now });
  assert.notEqual(new URL(other.images[0].full.url).searchParams.get('sig'), new URL(signed.images[0].full.url).searchParams.get('sig'));

  const transformed = await signCoachImagesDelivery({ db, email: CLIENT, messageId, signingKey: 'signing-key', stillTransformOrigin: 'https://coaching.example', now });
  for (const image of transformed.images) {
    assert.ok(image.still.url.startsWith('https://coaching.example/cdn-cgi/image/'));
    assert.ok(image.full.url.startsWith('https://imagedelivery.net/'));
  }
});

test('delivery is refused for another client, for a missing message, and when signing is not configured', async () => {
  const db = fixture();
  const images = fakeImages();
  const { messageId } = await seedImages(db, images, 41);
  await finishCoachImagesUpload({ db, images, email: CLIENT, messageId });
  await expectCommunicationError(signCoachImagesDelivery({ db, email: OTHER, messageId, signingKey: 'signing-key' }), 403, /^Forbidden$/);
  await expectCommunicationError(signCoachImagesDelivery({ db, email: CLIENT, messageId: uuid(998), signingKey: 'signing-key' }), 403, /^Forbidden$/);
  await expectCommunicationError(signCoachImagesDelivery({ db, email: CLIENT, messageId, signingKey: undefined }), 503, /not available/);
  // Not being the owner is reported before the key is looked at, so a missing key never confirms a message exists.
  await expectCommunicationError(signCoachImagesDelivery({ db, email: OTHER, messageId, signingKey: undefined }), 403);
});

// 7. What each side of Communication sees

test('the client thread carries only whitelisted image fields; the coach thread adds the identifiers', async () => {
  const db = fixture();
  const images = fakeImages();
  const { messageId } = await seedImages(db, images, 50, { body: 'Compare these', images: [IMAGE, { ...IMAGE, width: 800, height: 1200 }, { ...IMAGE, width: null, height: null }] });
  await finishCoachImagesUpload({ db, images, email: CLIENT, messageId });
  const conversationId = `message:${messageId}`;

  const client = await readCommunication(db, CLIENT, 'client', { conversationId }) as any;
  const shown = client.messages[0];
  assert.equal(shown.sender, 'coach');
  assert.equal(shown.body, 'Compare these');
  assert.deepEqual(shown.images.map((image: any) => Object.keys(image).sort()), [0, 1, 2].map(() => ['abandoned', 'aspect', 'position', 'source', 'status']));
  assert.deepEqual(shown.images.map((image: any) => [image.position, image.status, image.aspect, image.abandoned]), [[0, 'ready', 1600 / 1200, false], [1, 'ready', 800 / 1200, false], [2, 'ready', null, false]]);
  const serialized = JSON.stringify(client);
  for (const secret of ['image_id', ...imageIds(db, messageId), 'imagedelivery.net', 'upload_url', 'delivery_url', 'client_email', 'error_message', 'source_video']) {
    assert.equal(serialized.includes(secret), false, `client payload leaks ${secret}`);
  }

  const coach = await readCommunication(db, CLIENT, 'coach', { conversationId }) as any;
  assert.deepEqual(coach.messages[0].images.map((image: any) => Object.keys(image).sort()), [0, 1, 2].map(() => ['abandoned', 'aspect', 'error_message', 'image_id', 'position', 'source', 'status']));
  assert.deepEqual(coach.messages[0].images.map((image: any) => image.image_id), [0, 1, 2].map((position) => imageId(db, messageId, position)));
  assert.equal(coach.messages[0].images[0].error_message, null);
  assert.equal(JSON.stringify(coach).includes('imagedelivery.net'), false, 'the coach read does not carry delivery URLs either');

  // The preview a coach sees "as the client" is the client's shape.
  const preview = await readCommunication(db, CLIENT, 'client', { conversationId, readOnly: true }) as any;
  assert.deepEqual(Object.keys(preview.messages[0].images[0]).sort(), ['abandoned', 'aspect', 'position', 'source', 'status']);
});

test('an image that never finished uploading reads as abandoned once its window closed, and a plain message has no images key', async () => {
  const db = fixture();
  const images = fakeImages();
  const { messageId } = await seedImages(db, images, 51, { body: 'Stalled' }, { now: Date.now() - 2 * COACH_IMAGE_UPLOAD_WINDOW_MS });
  const client = await readCommunication(db, CLIENT, 'client', { conversationId: `message:${messageId}` }) as any;
  assert.equal(client.messages[0].images[0].status, 'uploading');
  assert.equal(client.messages[0].images[0].abandoned, true);

  db.sqlite.prepare(`INSERT INTO client_conversations (id, client_email, title, updated_at) VALUES ('plain', ?, 'Plain', 1)`).run(CLIENT);
  db.sqlite.prepare(`INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES ('m1', 'plain', 'coach', 'Hello', 1)`).run();
  for (const role of ['client', 'coach'] as const) {
    const read = await readCommunication(db, CLIENT, role, { conversationId: 'plain' }) as any;
    assert.equal('images' in read.messages[0], false);
    assert.equal('video' in read.messages[0], false);
  }
});

// 8. A coach reply video

test('a coach video reply reserves a five-minute tus upload as the coach and is kept for 90 days', async () => {
  const db = fixture();
  const stream = fakeStream();
  const now = Date.now();
  const messageId = uuid(60);
  const result = await startCoachVideoUpload({ db, stream, email: CLIENT, now, body: { messageId, body: 'Here is the fix', notify: true, sizeBytes: 80_000_000, durationSeconds: 240 } });

  const reservations = stream.callsTo('createTusUpload');
  assert.equal(reservations.length, 1);
  const request = reservations[0].args[0] as Record<string, any>;
  assert.deepEqual(request.metadata, { kind: 'coach_reply', conversationId: `message:${messageId}`, messageId });
  assert.equal(request.creator, 'coach');
  assert.equal(request.maxDurationSeconds, 300);
  assert.equal(request.sizeBytes, 80_000_000);
  assert.ok(String(request.filename).startsWith('coach-reply-'));
  assert.equal(request.scheduledDeletion, new Date(now + 90 * DAY_MS).toISOString());
  assert.equal(request.expiresAt, new Date(now + 2 * 60 * 60 * 1000).toISOString());

  const message = result.message as any;
  assert.equal(message.sender, 'coach');
  assert.equal(message.body, 'Here is the fix');
  assert.equal(message.notification_status, 'pending');
  assert.equal(message.video.status, 'uploading');
  assert.ok(result.upload);
  assert.equal(messageRow(db, messageId)!.sender, 'coach');
  assert.equal(messageRow(db, messageId)!.notification_status, 'pending');
  const row = videoRow(db, messageId)!;
  assert.equal(row.client_email, CLIENT);
  assert.equal(row.scheduled_deletion_at, now + 90 * DAY_MS);

  // The client sees the coach's video with the client's whitelist, not the Stream uid.
  const client = await readCommunication(db, CLIENT, 'client', { conversationId: `message:${messageId}` }) as any;
  assert.equal(client.messages[0].sender, 'coach');
  assert.deepEqual(Object.keys(client.messages[0].video).sort(), ['abandoned', 'aspect', 'duration_seconds', 'expires_at', 'status']);
  assert.equal(JSON.stringify(client).includes(row.stream_uid), false);

  // A reply that does not ask for an email is stored as not requested.
  const quiet = await seedCoachVideo(db, stream, 61);
  assert.equal(messageRow(db, quiet.messageId)!.notification_status, 'not_requested');
});

test('a coach video is limited to five minutes and two gigabytes, refused before Stream is asked', async () => {
  const db = fixture();
  const stream = fakeStream();
  assert.equal(COACH_VIDEO_MAX_DURATION_SECONDS, 300);
  assert.equal(COACH_VIDEO_MAX_SIZE_BYTES, 2 * 1024 ** 3);
  assert.equal(videoProblem({ sizeBytes: COACH_VIDEO_MAX_SIZE_BYTES, durationSeconds: 300 }, COACH_VIDEO_LIMITS), null);

  await expectCommunicationError(startCoachVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(62), sizeBytes: 1_000_000, durationSeconds: 301 } }), 422, /up to 5 minutes/);
  await expectCommunicationError(startCoachVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(63), sizeBytes: COACH_VIDEO_MAX_SIZE_BYTES + 1, durationSeconds: 60 } }), 413, /up to 2 GB/);
  await expectCommunicationError(startCoachVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(64), sizeBytes: 1, durationSeconds: 1, notify: 'yes' } }), 400, /Invalid video upload/);
  assert.equal(stream.calls.length, 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_messages'), 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_message_videos'), 0);

  const edge = await startCoachVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(65), sizeBytes: COACH_VIDEO_MAX_SIZE_BYTES, durationSeconds: 300 } });
  assert.ok(edge.upload);
  assert.equal(coachVideoUploadSchema.safeParse({ messageId: uuid(66), sizeBytes: 1, notify: true }).success, true);
});

test('a client video keeps its own limits and cannot ask for an email', async () => {
  const db = fixture();
  const stream = fakeStream();
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(67), sizeBytes: 1_000_000, durationSeconds: 30, notify: true } }), 400, /Invalid video upload/);
  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(68), sizeBytes: 1_000_000, durationSeconds: 121 } }), 422, /up to 2 minutes/);
  assert.equal(stream.calls.length, 0);
  const accepted = await startClientVideoUpload({ db, stream, email: CLIENT, body: { messageId: uuid(69), sizeBytes: 1_000_000, durationSeconds: 120 } });
  assert.ok(accepted.upload);
  const request = stream.callsTo('createTusUpload')[0].args[0] as Record<string, any>;
  assert.equal(request.maxDurationSeconds, 120);
  assert.equal(request.creator, CLIENT);
  assert.equal(request.metadata.kind, 'client_submission');
  assert.ok(String(request.filename).startsWith('client-submission-'));
  assert.equal(messageRow(db, uuid(69))!.sender, 'client');
});

test('marking a video uploaded lands it the first time only, for a coach video and a client video alike', async () => {
  for (const [kind, seed] of [['coach', seedCoachVideo], ['client', seedClientVideo]] as const) {
    const db = fixture();
    const stream = fakeStream();
    const { messageId } = await seed(db, stream, 70);
    const first = await markClientVideoUploaded(db, CLIENT, messageId, kind);
    assert.equal(first.landed, true, `${kind} video lands`);
    assert.equal(first.video.status, 'processing');
    assert.equal(videoRow(db, messageId)!.upload_url, null);
    // A coach video's call claims the announcement; a client video's leaves Coach's email marker alone.
    if (kind === 'coach') assert.notEqual(videoRow(db, messageId)!.coach_notified_at, null);
    else assert.equal(videoRow(db, messageId)!.coach_notified_at, null);
    const repeat = await markClientVideoUploaded(db, CLIENT, messageId, kind);
    assert.equal(repeat.landed, false, `${kind} video does not land twice`);
    assert.equal(repeat.video.status, 'processing');
    if (kind === 'client') assert.equal(videoRow(db, messageId)!.coach_notified_at, null);
    await expectCommunicationError(markClientVideoUploaded(db, OTHER, messageId, kind), 403);
    await expectCommunicationError(markClientVideoUploaded(db, CLIENT, uuid(997), kind), 403);
  }
});

test('a coach video the webhook already moved on still lands once when the coach marks it uploaded', async () => {
  const db = fixture();
  const stream = fakeStream();
  const { messageId, uid } = await seedCoachVideo(db, stream, 75);
  // A short clip: Stream finished and told the Worker before the browser's own call arrived.
  const outcome = await reconcileClientVideoWebhook({ db, streamUid: uid, stream: () => fakeStream() });
  assert.equal(outcome?.status, 'ready');
  assert.equal(videoRow(db, messageId)!.status, 'ready');
  assert.equal(videoRow(db, messageId)!.coach_notified_at, null);

  const now = Date.now();
  const first = await markClientVideoUploaded(db, CLIENT, messageId, 'coach', now);
  assert.equal(first.landed, true);
  assert.equal(first.video.status, 'ready');
  assert.equal(videoRow(db, messageId)!.status, 'ready');
  assert.equal(videoRow(db, messageId)!.coach_notified_at, now);
  assert.equal(videoRow(db, messageId)!.upload_url, null);

  const second = await markClientVideoUploaded(db, CLIENT, messageId, 'coach', now + 1000);
  assert.equal(second.landed, false);
  assert.equal(videoRow(db, messageId)!.coach_notified_at, now, 'the claim keeps its first time');

  // A client video in the same position is unchanged: it landed with the webhook, so this call announces nothing.
  const client = await seedClientVideo(db, stream, 76);
  await reconcileClientVideoWebhook({ db, streamUid: client.uid, stream: () => fakeStream() });
  const clientCall = await markClientVideoUploaded(db, CLIENT, client.messageId, 'client', now);
  assert.equal(clientCall.landed, false);
  assert.equal(clientCall.video.status, 'ready');
  assert.equal(videoRow(db, client.messageId)!.coach_notified_at, null, "Coach's email marker is the webhook's to set, not this call's");
});

test('only the side that sent a video may mark it uploaded', async () => {
  const db = fixture();
  const stream = fakeStream();
  const coach = await seedCoachVideo(db, stream, 71);
  const client = await seedClientVideo(db, stream, 72);

  // The client's thread shows a coach video's message id, but it is not the client's to flip.
  await expectCommunicationError(markClientVideoUploaded(db, CLIENT, coach.messageId), 403, /^Forbidden$/);
  await expectCommunicationError(markClientVideoUploaded(db, CLIENT, coach.messageId, 'client'), 403, /^Forbidden$/);
  assert.equal(videoRow(db, coach.messageId)!.status, 'uploading');
  assert.ok(videoRow(db, coach.messageId)!.upload_url, 'the coach upload is still resumable');
  // And the coach cannot flip a client's video.
  await expectCommunicationError(markClientVideoUploaded(db, CLIENT, client.messageId, 'coach'), 403, /^Forbidden$/);
  assert.equal(videoRow(db, client.messageId)!.status, 'uploading');
  assert.ok(videoRow(db, client.messageId)!.upload_url);

  // The sending side still can, and the refusals did not use up its one landing.
  assert.equal((await markClientVideoUploaded(db, CLIENT, coach.messageId, 'coach')).landed, true);
  assert.equal((await markClientVideoUploaded(db, CLIENT, client.messageId)).landed, true);
  assert.equal(videoRow(db, coach.messageId)!.status, 'processing');
  assert.equal(videoRow(db, client.messageId)!.status, 'processing');
});

test('a message id that already holds one side\'s video is refused for the other side without a Stream reservation', async () => {
  const db = fixture();
  const stream = fakeStream();
  const upload = (messageId: string) => ({ messageId, sizeBytes: 1_000_000, durationSeconds: 30 });
  const coach = await seedCoachVideo(db, stream, 73);
  assert.equal(stream.callsTo('createTusUpload').length, 1);

  await expectCommunicationError(startClientVideoUpload({ db, stream, email: CLIENT, body: upload(coach.messageId) }), 409, /already used/);
  assert.equal(stream.callsTo('createTusUpload').length, 1);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_message_videos'), 1);
  assert.equal(messageRow(db, coach.messageId)!.sender, 'coach');

  const client = await seedClientVideo(db, stream, 74);
  assert.equal(stream.callsTo('createTusUpload').length, 2);
  await expectCommunicationError(startCoachVideoUpload({ db, stream, email: CLIENT, body: upload(client.messageId) }), 409, /already used/);
  assert.equal(stream.callsTo('createTusUpload').length, 2);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM client_message_videos'), 2);
  assert.equal(messageRow(db, client.messageId)!.sender, 'client');

  // Each side's own replay still gets its own upload back.
  const replay = await startCoachVideoUpload({ db, stream, email: CLIENT, body: upload(coach.messageId) });
  assert.equal(replay.upload?.url, videoRow(db, coach.messageId)!.upload_url);
  assert.equal((await startClientVideoUpload({ db, stream, email: CLIENT, body: upload(client.messageId) })).upload?.url, videoRow(db, client.messageId)!.upload_url);
  assert.equal(stream.callsTo('createTusUpload').length, 2);
});

// 9. A coach video never emails the coach

test('a ready coach video never asks for a coach email, while a ready client video still does', async () => {
  const db = fixture();
  const stream = fakeStream();
  const coachA = await seedCoachVideo(db, stream, 80);
  const toldClientAt = Date.now();
  await markClientVideoUploaded(db, CLIENT, coachA.messageId, 'coach', toldClientAt);
  const outcome = await reconcileClientVideoWebhook({ db, streamUid: coachA.uid, stream: () => fakeStream() });
  assert.equal(outcome?.status, 'ready');
  assert.equal(outcome?.notifyCoach, false);
  assert.equal(videoRow(db, coachA.messageId)!.status, 'ready');
  // On a coach video the column records when the client was told, and becoming ready leaves it alone.
  assert.equal(videoRow(db, coachA.messageId)!.coach_notified_at, toldClientAt);

  // The same client video would have: the contrast proves the sender decides.
  const clientC = await seedClientVideo(db, stream, 81);
  await markClientVideoUploaded(db, CLIENT, clientC.messageId);
  const clientOutcome = await reconcileClientVideoWebhook({ db, streamUid: clientC.uid, stream: () => fakeStream() });
  assert.equal(clientOutcome?.notifyCoach, true);

  // A refresh finds the client's video due and never the coach's.
  const coachB = await seedCoachVideo(db, stream, 82);
  const clientD = await seedClientVideo(db, stream, 83);
  for (const id of [coachB.messageId, clientD.messageId]) db.sqlite.prepare("UPDATE client_message_videos SET status = 'processing', upload_url = NULL WHERE message_id = ?").run(id);
  const due = await refreshPendingClientVideos({ db, stream: () => fakeStream() });
  assert.equal(videoRow(db, coachB.messageId)!.status, 'ready');
  assert.equal(videoRow(db, clientD.messageId)!.status, 'ready');
  assert.deepEqual(due.sort(), [clientC.messageId, clientD.messageId].sort());
  assert.equal(due.includes(coachA.messageId), false);
  assert.equal(due.includes(coachB.messageId), false);

  const resend = fakeResend();
  assert.equal(await notifyCoachOfClientVideo({ db, messageId: coachA.messageId, apiKey: 'resend-key', from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send: resend.send }), 'skipped');
  assert.equal(await notifyCoachOfClientVideo({ db, messageId: coachB.messageId, apiKey: 'resend-key', from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send: resend.send }), 'skipped');
  assert.equal(resend.requests.length, 0);
  assert.equal(await notifyCoachOfClientVideo({ db, messageId: clientD.messageId, apiKey: 'resend-key', from: TEST_EMAIL_FROM, to: TEST_COACH_EMAIL, send: resend.send }), 'sent');
  assert.equal(resend.requests.length, 1);
  assert.deepEqual(JSON.parse(String(resend.requests[0].init.body)).to, [TEST_COACH_EMAIL]);
});

// 10. Archive hand-off

test('the archive list carries the sender, so coach replies are listed beside client videos', async () => {
  const db = fixture();
  const stream = fakeStream();
  const clientVideo = await seedClientVideo(db, stream, 90);
  const coachVideo = await seedCoachVideo(db, stream, 91);
  for (const id of [clientVideo.messageId, coachVideo.messageId]) {
    db.sqlite.prepare("UPDATE client_message_videos SET status = 'ready', preview_url = ?, ready_at = ? WHERE message_id = ?").run(PREVIEW('x'), Date.now(), id);
  }
  const unarchived = await listClientVideosForArchive(db, 'unarchived');
  assert.deepEqual(Object.fromEntries(unarchived.map((item) => [item.messageId, item.sender])), { [clientVideo.messageId]: 'client', [coachVideo.messageId]: 'coach' });
  assert.ok(unarchived.every((item) => item.clientEmail === CLIENT && item.status === 'ready'));

  db.sqlite.prepare('UPDATE client_message_videos SET scheduled_deletion_at = ? WHERE message_id = ?').run(Date.now() + 3 * DAY_MS, coachVideo.messageId);
  const atRisk = await listClientVideosForArchive(db, 'at-risk');
  assert.deepEqual(atRisk.map((item) => [item.messageId, item.sender]), [[coachVideo.messageId, 'coach']]);
});

// 11. Discovery keeps message attachments out of the Media Catalogue

test('Images discovery skips a coach reply image and keeps every other image', async () => {
  const requests: string[] = [];
  const adapter = new CloudflareImagesDiscoveryAdapter({
    accountId: 'e2e-account',
    apiToken: 'images-read-token',
    fetch: async (input) => {
      requests.push(String(input));
      return Response.json({
        success: true,
        result: {
          images: [
            { id: 'c4b1f6a2-3d7e-4b19-9a52-0e8d6f1c7a30', uploaded: '2026-10-28T10:00:00Z', meta: { kind: 'coach_reply', messageId: 'm1', position: 0 }, requireSignedURLs: true, variants: [DELIVERY('c4b1f6a2-3d7e-4b19-9a52-0e8d6f1c7a30')] },
            { id: 'library-image', uploaded: '2026-10-26T10:00:00Z', meta: {}, requireSignedURLs: true, variants: [DELIVERY('library-image')] },
            { id: 'other-kind', uploaded: '2026-10-25T10:00:00Z', meta: { kind: 'other' }, requireSignedURLs: true, variants: [DELIVERY('other-kind')] },
          ],
        },
      });
    },
  });
  const discovered = await adapter.discover();
  assert.deepEqual(discovered.map((asset) => asset.providerAssetId), ['library-image', 'other-kind']);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /\/accounts\/e2e-account\/images\/v2\?/);

  // The hosted Images binding path filters the same way and never reads a skipped image's bytes.
  const read: string[] = [];
  const binding: HostedImagesBinding = {
    info: async () => ({ width: 10, height: 10, fileSize: 100, format: 'image/jpeg' }),
    hosted: {
      list: async () => ({
        images: [
          { id: '9e2a7d15-6c48-4f03-b8d1-5a3c0e9f2b64', requireSignedURLs: true, meta: { kind: 'coach_reply' }, variants: [] },
          { id: 'library-image', requireSignedURLs: true, meta: {}, variants: [] },
        ],
        listComplete: true,
      }),
      image: (id) => ({ bytes: async () => { read.push(id); return new ReadableStream<Uint8Array>(); } }),
    },
  };
  const viaBinding = await new CloudflareImagesDiscoveryAdapter({ binding }).discover();
  assert.deepEqual(viaBinding.map((asset) => asset.providerAssetId), ['library-image']);
  assert.deepEqual(read, ['library-image']);
});

test('Stream discovery skips coach replies and client submissions and keeps every other video', async () => {
  const video = (uid: string, meta: Record<string, unknown>) => ({ uid, uploaded: '2026-10-27T10:00:00Z', meta, requireSignedURLs: true, readyToStream: true, status: { state: 'ready' } });
  const adapter = new CloudflareStreamDiscoveryAdapter({
    accountId: 'e2e-account',
    apiToken: 'stream-read-token',
    fetch: async () => Response.json({
      success: true,
      result: {
        videos: [
          video('coach-video', { kind: 'coach_reply', messageId: 'm1' }),
          video('client-video', { kind: 'client_submission', messageId: 'm2' }),
          video('library-video', { name: 'front-squat.mp4' }),
          video('other-kind', { kind: 'session_recap' }),
        ],
        total: 4,
        range: 4,
      },
    }),
  });
  const discovered = await adapter.discover();
  assert.deepEqual(discovered.map((asset) => asset.providerAssetId), ['library-video', 'other-kind']);
  assert.equal(isMessageAttachmentKind(COACH_REPLY_KIND), true);
  assert.equal(isMessageAttachmentKind(CLIENT_SUBMISSION_KIND), true);
  assert.equal(isMessageAttachmentKind('session_recap'), false);
  assert.equal(isMessageAttachmentKind(undefined), false);
  assert.equal(COACH_REPLY_KIND, 'coach_reply');
});

// 12. Cleanup never deletes a message attachment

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
    INSERT INTO client_conversations (id, client_email, title, updated_at) VALUES ('c1', '${CLIENT}', 'Reply', 1);
    INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES
      ('m-coach-images', 'c1', 'coach', '', 1),
      ('m-coach-video', 'c1', 'coach', '', 2),
      ('m-client-video', 'c1', 'client', '', 3);
    INSERT INTO client_message_images (message_id, position, image_id, client_email, status, content_type, size_bytes, upload_expires_at, delivery_url, created_at, ready_at)
      VALUES ('m-coach-images', 0, '7f3d9b21-0a4c-4e68-8c15-2b6e1d0a9f47', '${CLIENT}', 'ready', 'image/jpeg', 1000, 1, '${DELIVERY('7f3d9b21-0a4c-4e68-8c15-2b6e1d0a9f47')}', 1, 1);
    INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, upload_expires_at, created_at, scheduled_deletion_at)
      VALUES ('m-coach-video', 'coach-video-uid', '${CLIENT}', 'ready', 1000, 1, 1, 9999999999999),
             ('m-client-video', 'client-video-uid', '${CLIENT}', 'ready', 1000, 1, 1, 9999999999999);
  `);
  return d1(sqlite);
}

test('a coach reply image or video is a coach-reply reference that blocks deletion; a client video stays a client-submission', async () => {
  const db = deletionFixture();
  const providerAdapter = () => ({
    inspectAsset: async (providerAssetId: string) => ({ providerAssetId, exists: true, private: true, ready: true, scheduledDeletionAt: null }),
    deleteAsset: async () => { throw new Error('inspection must not delete'); },
  });
  const inspect = (provider: 'cloudflare-images' | 'cloudflare-stream', providerAssetId: string) => inspectDiscoveredAssetDeletion({ db, provider, providerAssetId, providerAdapter, parseDeliveryUrl: () => null });

  const image = await inspect('cloudflare-images', '7f3d9b21-0a4c-4e68-8c15-2b6e1d0a9f47');
  assert.deepEqual(image.references, [{ class: 'coach-reply', count: 1, labels: [CLIENT] }]);
  assert.equal(image.eligibility.eligible, false);
  assert.ok(image.eligibility.blockers.some((blocker) => blocker.startsWith('coach-reply')));

  const coachVideo = await inspect('cloudflare-stream', 'coach-video-uid');
  assert.deepEqual(coachVideo.references, [{ class: 'coach-reply', count: 1, labels: [CLIENT] }]);
  assert.equal(coachVideo.eligibility.eligible, false);

  const clientVideo = await inspect('cloudflare-stream', 'client-video-uid');
  assert.deepEqual(clientVideo.references, [{ class: 'client-submission', count: 1, labels: [CLIENT] }]);
  assert.equal(clientVideo.eligibility.eligible, false);

  // An unrelated asset is still deletable, and a coach image id never matches a Stream uid.
  const unrelated = await inspect('cloudflare-images', 'library-image');
  assert.deepEqual(unrelated.references, []);
  assert.equal(unrelated.eligibility.eligible, true);
  const wrongProvider = await inspect('cloudflare-stream', '7f3d9b21-0a4c-4e68-8c15-2b6e1d0a9f47');
  assert.deepEqual(wrongProvider.references, []);
});

// 13. Push

test('a coach message with an attachment pushes feedback title and defaults cleanly to Coach', () => {
  assert.deepEqual(pushPayload('feedback'), { title: 'Coach sent you feedback', url: '/dashboard/messages' });
  assert.deepEqual(pushPayload('feedback', 'Coach'), { title: 'Coach sent you feedback', url: '/dashboard/messages' });
  assert.deepEqual(pushPayload('message', 'Coach'), { title: 'New message from Coach', url: '/dashboard/messages' });
  assert.deepEqual(pushPayload('plan', 'Coach'), { title: 'Coach updated your plan', url: '/dashboard' });
  assert.deepEqual(pushPayload('recap'), { title: 'Your session recap is ready', url: '/dashboard/sessions' });
});

// 14. Error responses

test('coach attachment errors become JSON responses with the right status and no provider detail', async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    for (const status of [403, 404, 409, 410, 413, 422]) {
      const response = coachAttachmentErrorResponse(new CommunicationError('x', status));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.deepEqual(await response.json(), { error: 'x' });
    }
    const unavailable = coachAttachmentErrorResponse(new MediaWorkflowError(503, 'Images credentials missing'));
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).retryable, true);
    const provider = coachAttachmentErrorResponse(new MediaProviderRequestError('token=secret upstream body', 'indeterminate', 500));
    assert.equal(provider.status, 502);
    assert.equal(provider.headers.get('Cache-Control'), 'private, no-store');
    const providerBody = await provider.json();
    assert.equal(providerBody.retryable, true);
    assert.equal(JSON.stringify(providerBody).includes('secret'), false);
    const unknown = coachAttachmentErrorResponse(new Error('database exploded'));
    assert.equal(unknown.status, 500);
    assert.equal(unknown.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual(await unknown.json(), { error: 'Attachment request failed' });
  } finally {
    console.error = originalError;
  }
});
