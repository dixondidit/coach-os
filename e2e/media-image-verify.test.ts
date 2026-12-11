import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { CloudflareImagesManagementAdapter } from '../src/lib/cloudflareImagesManagement';
import {
  MediaWorkflowError,
  reserveImageUpload,
  resumeImageUpload,
  validateVerifiedImagePolicy,
  verifyImageUpload,
} from '../src/lib/mediaImageWorkflow';
import { reconcileMediaCatalogue } from '../src/lib/mediaReconciliation';
import { importRemoteMedia } from '../src/lib/mediaRemoteImportWorkflow';
import { applySchemaOrMigrations } from './support/d1-migrations.mjs';

// Upload and remote-import verification against a fake Cloudflare that answers
// `GET /images/v1/{id}/blob` the way this account does: 403 "Authentication
// error" (#332). Verification must succeed from image details alone, must never
// ask for the bytes, and must never record the reservation's client-declared
// type, size or fingerprint as observed facts of the hosted image.

const migrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));
const migrations = [
  '0004_expand_media_catalogue.sql',
  '0005_expand_image_upload_reservations.sql',
  '0006_manage_stream_caption_tracks.sql',
  '0007_import_remote_media.sql',
  '0008_migrate_and_adopt_media.sql',
  '0010_reconcile_media_catalogue.sql',
  '0011_contract_legacy_media_paths.sql',
  '0012_bound_media_reconciliation.sql',
  '0016_reservation_spoken_instruction.sql',
];

type Db = Parameters<typeof verifyImageUpload>[0]['db'];

function database() {
  const sqlite = new DatabaseSync(':memory:');
  applySchemaOrMigrations(sqlite, migrationsDir, migrations, () => {
    // Only the exercise tables the media migrations reference; nothing here reads them.
    sqlite.exec(`
      CREATE TABLE exercises (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
      CREATE TABLE exercise_media (
        id INTEGER PRIMARY KEY AUTOINCREMENT, exercise_id INTEGER NOT NULL, url TEXT NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'external', is_primary INTEGER NOT NULL DEFAULT 0,
        display_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER DEFAULT (unixepoch())
      );
    `);
  });
  return { sqlite, db: d1(sqlite) };
}

function d1(sqlite: DatabaseSync): Db {
  const plain = (row: unknown) => (row ? { ...(row as Record<string, unknown>) } : null);
  const result = (changes: number | bigint) => ({ success: true, meta: { changes: Number(changes) } });
  const wrap = (sql: string, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(sql, next),
    first: async () => plain(sqlite.prepare(sql).get(...values)),
    all: async () => ({ results: sqlite.prepare(sql).all(...values).map(plain) }),
    run: async () => result(sqlite.prepare(sql).run(...values).changes),
    runSync: () => result(sqlite.prepare(sql).run(...values).changes),
  });
  return {
    prepare: (sql: string) => wrap(sql),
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
  } as unknown as Db;
}

interface FakeImage {
  meta: Record<string, unknown>;
  requireSignedURLs: boolean;
  draft: boolean;
  variants: string[];
}

const SOURCE_URL = 'https://cdn.example.com/exercises/split-squat.png';

/** Cloudflare Images as this account behaves, plus the remote source an import copies. */
function fakeCloudflare(options: { sourceBytes?: Uint8Array } = {}) {
  const images = new Map<string, FakeImage>();
  const requested: string[] = [];
  const outage = { details: false };
  let next = 0;
  const sourceBytes = options.sourceBytes || fakePng(640, 480, 2048);
  const create = (form: FormData, draft: boolean) => {
    const id = `cloudflare-image-${++next}`;
    images.set(id, {
      meta: JSON.parse(String(form.get('metadata') || '{}')),
      requireSignedURLs: form.get('requireSignedURLs') === 'true',
      draft,
      variants: [`https://imagedelivery.net/account-hash/${id}/public`],
    });
    return id;
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method || 'GET';
    requested.push(`${method} ${url.pathname}`);
    if (url.hostname === 'cdn.example.com') {
      return new Response(method === 'HEAD' ? null : sourceBytes.slice(), {
        headers: { 'Content-Type': 'image/png', 'Content-Length': String(sourceBytes.byteLength) },
      });
    }
    if (url.pathname.endsWith('/blob')) {
      return Response.json({ success: false, errors: [{ message: 'Authentication error' }] }, { status: 403 });
    }
    if (url.pathname.endsWith('/images/v2/direct_upload') && method === 'POST') {
      const id = create(init?.body as FormData, true);
      return Response.json({ success: true, result: { id, uploadURL: `https://upload.imagedelivery.net/${id}` } });
    }
    if (url.pathname.endsWith('/images/v1') && method === 'POST') {
      return Response.json({ success: true, result: { id: create(init?.body as FormData, false) } });
    }
    const details = url.pathname.match(/\/images\/v1\/([^/]+)$/);
    if (details && method === 'GET') {
      if (outage.details) return Response.json({ success: false, errors: [{ message: 'Upstream unavailable' }] }, { status: 503 });
      const id = decodeURIComponent(details[1]);
      const image = images.get(id);
      if (!image) return Response.json({ success: false, errors: [{ message: 'Image not found' }] }, { status: 404 });
      return Response.json({
        success: true,
        result: {
          id,
          filename: 'uploaded.png',
          uploaded: '2026-11-09T12:00:00Z',
          requireSignedURLs: image.requireSignedURLs,
          ...(image.draft ? { draft: true } : {}),
          meta: image.meta,
          variants: image.variants,
        },
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  const adapter = new CloudflareImagesManagementAdapter({ accountId: 'acct', apiToken: 'token', signingKey: 'signing-key', fetch });
  return {
    adapter,
    fetch,
    images,
    requested,
    /** While true, the details call answers 503, as an unreachable provider would. */
    outage,
    /** The browser finished sending bytes to the one-time upload URL. */
    complete: (id: string) => { images.get(id)!.draft = false; },
    blobRequests: () => requested.filter((entry) => entry.endsWith('/blob')),
  };
}

const NOW = 1_800_000_000;
let ids = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;

async function reserve(db: Db, provider: ReturnType<typeof fakeCloudflare>, input: Partial<{ filename: string; contentType: string; contentFingerprint: string }> = {}) {
  const reserved = await reserveImageUpload({
    db,
    adapter: provider.adapter,
    actorIdentity: 'coach@test',
    input: {
      commandKey: `command:reserve:${uuid()}`,
      filename: input.filename || 'lunge.png',
      contentType: input.contentType || 'image/png',
      sizeBytes: 2048,
      title: 'Lunge setup',
      contentFingerprint: input.contentFingerprint,
    },
    now: () => NOW,
    uuid,
  });
  return reserved.reservation;
}

function verify(db: Db, provider: ReturnType<typeof fakeCloudflare>, reservationId: string, extra: Partial<Parameters<typeof verifyImageUpload>[0]> = {}) {
  return verifyImageUpload({
    db,
    adapter: provider.adapter,
    actorIdentity: 'coach@test',
    reservationId,
    commandKey: `command:verify:${uuid()}`,
    now: () => NOW,
    uuid,
    ...extra,
  });
}

function assetRow(sqlite: DatabaseSync, stableId: string) {
  return sqlite.prepare(`
    SELECT media_type AS mediaType, management_status AS managementStatus, access_policy AS accessPolicy,
           lifecycle_status AS lifecycleStatus, provider_status AS providerStatus, provider_asset_id AS providerAssetId,
           content_type AS contentType, width, height, size_bytes AS sizeBytes, content_fingerprint AS contentFingerprint,
           provider_metadata_json AS providerMetadataJson, original_filename AS originalFilename,
           provider_created_at AS providerCreatedAt
    FROM media_assets WHERE stable_id = ?
  `).get(stableId) as Record<string, unknown> | undefined;
}

function verifyAction(sqlite: DatabaseSync, stableId: string, actionType = 'verify-image-upload') {
  return sqlite.prepare(`
    SELECT status, after_json AS afterJson, error_json AS errorJson FROM media_action_records
    WHERE media_asset_stable_id = ? AND action_type = ? ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(stableId, actionType) as { status: string; afterJson: string; errorJson: string | null };
}

function reservationRow(sqlite: DatabaseSync, id: string) {
  return sqlite.prepare(`SELECT status, content_fingerprint AS contentFingerprint, error_json AS errorJson FROM media_upload_reservations WHERE id = ?`)
    .get(id) as { status: string; contentFingerprint: string | null; errorJson: string | null };
}

const BYTE_FACTS = ['contentType', 'width', 'height', 'sizeBytes', 'contentFingerprint'];

test('upload verification succeeds from image details alone and never asks for the bytes', async () => {
  const { sqlite, db } = database();
  const provider = fakeCloudflare();
  const declaredFingerprint = `sha256:${'a'.repeat(64)}`;
  const reservation = await reserve(db, provider, { contentFingerprint: declaredFingerprint });
  provider.complete(reservation.providerAssetId!);

  const result = await verify(db, provider, reservation.id);

  assert.deepEqual(provider.blobRequests(), [], 'upload verification must not download the original bytes');
  assert.equal(result.recordedOutcome, false);
  assert.match(result.preview.url, /^https:\/\/imagedelivery\.net\/account-hash\/cloudflare-image-1\/public\?exp=\d+&sig=[a-f0-9]{64}$/);
  assert.equal(result.asset.contentType, null);
  assert.equal(result.asset.sizeBytes, null);

  const asset = assetRow(sqlite, reservation.stableId)!;
  assert.deepEqual({ ...asset, providerMetadataJson: JSON.parse(String(asset.providerMetadataJson)) }, {
    mediaType: 'image',
    managementStatus: 'managed',
    accessPolicy: 'private',
    lifecycleStatus: 'active',
    providerStatus: 'ready',
    providerAssetId: reservation.providerAssetId,
    // Not observed — and in particular not copied from what the client declared.
    contentType: null,
    width: null,
    height: null,
    sizeBytes: null,
    contentFingerprint: null,
    providerMetadataJson: {
      metadata: { coachOsStableId: reservation.stableId, managed: true, reservationId: reservation.id },
      requireSignedURLs: true,
      deliveryUrl: `https://imagedelivery.net/account-hash/${reservation.providerAssetId}/public`,
    },
    originalFilename: 'uploaded.png',
    providerCreatedAt: '2026-11-09T12:00:00Z',
  });
  const action = verifyAction(sqlite, reservation.stableId);
  assert.equal(action.status, 'succeeded');
  assert.deepEqual(JSON.parse(action.afterJson).unobservedFacts, BYTE_FACTS);
  const recorded = reservationRow(sqlite, reservation.id);
  assert.equal(recorded.status, 'verified');
  assert.equal(recorded.contentFingerprint, declaredFingerprint, 'the declared fingerprint stays on the reservation, where it belongs');
});

test('upload verification records what the hosted Images binding measures, and survives it failing', async () => {
  const { sqlite, db } = database();
  const provider = fakeCloudflare();
  const measured = await reserve(db, provider, { filename: 'loop.gif', contentType: 'image/gif' });
  provider.complete(measured.providerAssetId!);
  await verify(db, provider, measured.id, {
    imageFacts: async () => ({ width: 320, height: 240, sizeBytes: 4096, contentType: 'image/gif' }),
  });
  assert.deepEqual(
    (({ mediaType, contentType, width, height, sizeBytes, contentFingerprint }) => ({ mediaType, contentType, width, height, sizeBytes, contentFingerprint }))(assetRow(sqlite, measured.stableId)!),
    { mediaType: 'animation', contentType: 'image/gif', width: 320, height: 240, sizeBytes: 4096, contentFingerprint: null },
  );
  assert.deepEqual(JSON.parse(verifyAction(sqlite, measured.stableId).afterJson).unobservedFacts, ['contentFingerprint']);

  const unmeasured = await reserve(db, provider, { filename: 'loop.gif', contentType: 'image/gif' });
  provider.complete(unmeasured.providerAssetId!);
  await verify(db, provider, unmeasured.id, { imageFacts: async () => { throw new Error('binding unavailable'); } });
  const row = assetRow(sqlite, unmeasured.stableId)!;
  // The reserved GIF type classifies the asset; it is not recorded as a fact.
  assert.equal(row.mediaType, 'animation');
  assert.equal(row.contentType, null);
  assert.equal(row.sizeBytes, null);
  assert.deepEqual(provider.blobRequests(), []);
});

const definiteUploadFailures: Array<{ name: string; tamper: (image: FakeImage, stableId: string) => void; status: number; message: string }> = [
  { name: 'is still a draft', tamper: (image) => { image.draft = true; }, status: 409, message: 'Cloudflare Images upload is not complete' },
  { name: 'is not private', tamper: (image) => { image.requireSignedURLs = false; }, status: 422, message: 'Uploaded image is not private' },
  { name: 'belongs to another stable id', tamper: (image) => { image.meta.coachOsStableId = 'media-asset:someone-else'; }, status: 422, message: 'Uploaded image identity does not match its reservation' },
  { name: 'is not marked managed', tamper: (image) => { delete image.meta.managed; }, status: 422, message: 'Uploaded image identity does not match its reservation' },
  { name: 'has no delivery variant', tamper: (image) => { image.variants = []; }, status: 422, message: 'Cloudflare Images did not return a delivery variant' },
];

for (const failure of definiteUploadFailures) {
  test(`upload verification refuses an image that ${failure.name}, from details alone`, async () => {
    const { sqlite, db } = database();
    const provider = fakeCloudflare();
    const reservation = await reserve(db, provider);
    provider.complete(reservation.providerAssetId!);
    failure.tamper(provider.images.get(reservation.providerAssetId!)!, reservation.stableId);

    await assert.rejects(
      verify(db, provider, reservation.id),
      (error: unknown) => error instanceof MediaWorkflowError && error.status === failure.status && error.message === failure.message,
    );
    assert.deepEqual(provider.blobRequests(), []);
    assert.equal(assetRow(sqlite, reservation.stableId), undefined);
    assert.equal(reservationRow(sqlite, reservation.id).status, 'failed');
    assert.equal(verifyAction(sqlite, reservation.stableId).status, 'failed');
  });
}

test('a refused verification resumes onto a new upload attempt that then verifies', async () => {
  const { sqlite, db } = database();
  const provider = fakeCloudflare();
  const reservation = await reserve(db, provider);
  provider.complete(reservation.providerAssetId!);
  provider.images.get(reservation.providerAssetId!)!.meta.coachOsStableId = 'media-asset:someone-else';
  await assert.rejects(verify(db, provider, reservation.id), /identity does not match/);

  const resumed = await resumeImageUpload({
    db,
    adapter: provider.adapter,
    actorIdentity: 'coach@test',
    reservationId: reservation.id,
    commandKey: 'command:resume',
    now: () => NOW + 60,
    uuid,
  });
  assert.equal(resumed.reservation.status, 'uploading');
  assert.notEqual(resumed.reservation.providerAssetId, reservation.providerAssetId);
  provider.complete(resumed.reservation.providerAssetId!);

  const verified = await verify(db, provider, reservation.id);
  assert.equal(verified.asset.stableId, reservation.stableId);
  assert.equal(verified.asset.providerAssetId, resumed.reservation.providerAssetId);
  assert.equal(reservationRow(sqlite, reservation.id).status, 'verified');
  assert.deepEqual(provider.blobRequests(), []);
});

test('an unreachable provider leaves upload verification indeterminate, so the same command can be replayed', async () => {
  const { sqlite, db } = database();
  const provider = fakeCloudflare();
  const reservation = await reserve(db, provider);
  provider.complete(reservation.providerAssetId!);
  const adapter = new CloudflareImagesManagementAdapter({
    accountId: 'acct',
    apiToken: 'token',
    signingKey: 'signing-key',
    fetch: async () => Response.json({ success: false, errors: [{ message: 'Upstream unavailable' }] }, { status: 503 }),
  });

  await assert.rejects(
    verifyImageUpload({ db, adapter, actorIdentity: 'coach@test', reservationId: reservation.id, commandKey: 'command:verify:uncertain', now: () => NOW, uuid }),
    (error: unknown) => error instanceof MediaWorkflowError && error.status === 503,
  );
  assert.equal(reservationRow(sqlite, reservation.id).status, 'indeterminate');
});

function importInput(commandKey: string) {
  return {
    commandKey,
    sourceUrl: SOURCE_URL,
    permissionConfirmed: true,
    confirmedSeparateCopy: false,
    title: 'Remote split squat',
  };
}

function runImport(db: Db, provider: ReturnType<typeof fakeCloudflare>, commandKey: string, extra: Partial<Parameters<typeof importRemoteMedia>[0]> = {}) {
  return importRemoteMedia({
    db,
    imagesAdapter: provider.adapter,
    streamAdapter: {} as Parameters<typeof importRemoteMedia>[0]['streamAdapter'],
    actorIdentity: 'coach@test',
    input: importInput(commandKey),
    fetch: provider.fetch,
    now: () => NOW,
    uuid,
    ...extra,
  });
}

test('remote image import verifies from details alone and keeps the source fingerprint the Worker observed', async () => {
  const { sqlite, db } = database();
  const source = fakePng(640, 480, 2048);
  const provider = fakeCloudflare({ sourceBytes: source });

  const result = await runImport(db, provider, 'command:import');

  assert.deepEqual(provider.blobRequests(), [], 'import verification must not download the hosted bytes');
  assert.ok('asset' in result && result.asset);
  const stableId = String(result.asset.stableId);
  const expectedFingerprint = `sha256:${Buffer.from(await crypto.subtle.digest('SHA-256', source)).toString('hex')}`;
  const asset = assetRow(sqlite, stableId)!;
  assert.equal(asset.mediaType, 'image');
  assert.equal(asset.accessPolicy, 'private');
  assert.equal(asset.providerStatus, 'ready');
  assert.equal(asset.contentFingerprint, expectedFingerprint);
  assert.equal(asset.sizeBytes, 2048);
  assert.equal(asset.contentType, null);
  assert.equal(asset.width, null);
  assert.equal(JSON.parse(String(asset.providerMetadataJson)).requireSignedURLs, true);
  assert.match(JSON.parse(String(asset.providerMetadataJson)).deliveryUrl, /^https:\/\/imagedelivery\.net\//);
  assert.equal(reservationRow(sqlite, result.reservation.id as string).contentFingerprint, expectedFingerprint);
  assert.deepEqual(JSON.parse(verifyAction(sqlite, stableId, 'import-remote-image').afterJson).unobservedFacts, ['contentType', 'width', 'height']);
});

const definiteImportFailures: Array<{ name: string; tamper: (image: FakeImage) => void; message: string }> = [
  { name: 'is still a draft', tamper: (image) => { image.draft = true; }, message: 'Cloudflare Images has not finished importing the remote image' },
  { name: 'is not private', tamper: (image) => { image.requireSignedURLs = false; }, message: 'Imported image is not private' },
  { name: 'belongs to another stable id', tamper: (image) => { image.meta.coachOsStableId = 'media-asset:someone-else'; }, message: 'Imported image identity does not match its reservation' },
  { name: 'is not marked managed', tamper: (image) => { image.meta.managed = 'yes'; }, message: 'Imported image identity does not match its reservation' },
  { name: 'has no delivery variant', tamper: (image) => { image.variants = ['https://example.com/elsewhere'] ; }, message: 'Cloudflare Images did not return a delivery variant' },
];

for (const failure of definiteImportFailures) {
  test(`remote image import refuses an image that ${failure.name}, from details alone`, async () => {
    const { sqlite, db } = database();
    const provider = fakeCloudflare();
    // Cloudflare imports synchronously; tamper with what it reports as soon as it exists.
    const originalSet = provider.images.set.bind(provider.images);
    provider.images.set = (id, image) => { failure.tamper(image); return originalSet(id, image); };

    await assert.rejects(
      runImport(db, provider, `command:import:${failure.name}`),
      (error: unknown) => error instanceof MediaWorkflowError && error.status === 422 && error.message === failure.message,
    );
    assert.deepEqual(provider.blobRequests(), []);
    const action = sqlite.prepare(`SELECT status FROM media_action_records WHERE command_key = ?`).get(`command:import:${failure.name}`) as { status: string };
    assert.equal(action.status, 'failed');
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS count FROM media_assets').get() as { count: number }).count, 0);
  });
}

const measuredPolicyFailures: Array<{ name: string; facts: { width?: number; height?: number; sizeBytes?: number; contentType?: string }; status: number; message: RegExp }> = [
  { name: 'wider than 12,000 pixels', facts: { width: 12_500, height: 400, sizeBytes: 4096, contentType: 'image/png' }, status: 422, message: /image exceeds the 12,000 pixel dimension limit/ },
  { name: 'over 100 megapixels', facts: { width: 11_000, height: 10_000, sizeBytes: 4096, contentType: 'image/webp' }, status: 422, message: /image exceeds the 100 megapixel limit/ },
  { name: 'over 10 MB', facts: { width: 640, height: 480, sizeBytes: 10 * 1024 * 1024 + 1, contentType: 'image/png' }, status: 413, message: /Images must be 10 MB or smaller/ },
];

for (const failure of measuredPolicyFailures) {
  test(`upload verification refuses an image the hosted binding measures as ${failure.name}`, async () => {
    const { sqlite, db } = database();
    const provider = fakeCloudflare();
    const reservation = await reserve(db, provider);
    provider.complete(reservation.providerAssetId!);

    await assert.rejects(
      verify(db, provider, reservation.id, { imageFacts: async () => failure.facts }),
      (error: unknown) => error instanceof MediaWorkflowError && error.status === failure.status && failure.message.test(error.message),
    );
    assert.equal(assetRow(sqlite, reservation.stableId), undefined);
    assert.equal(reservationRow(sqlite, reservation.id).status, 'failed');
    assert.deepEqual(provider.blobRequests(), []);
  });

  test(`remote image import refuses an image the hosted binding measures as ${failure.name}`, async () => {
    const { sqlite, db } = database();
    const provider = fakeCloudflare();
    await assert.rejects(
      runImport(db, provider, `command:import:measured:${failure.name}`, { imageFacts: async () => failure.facts }),
      (error: unknown) => error instanceof MediaWorkflowError && error.status === failure.status && failure.message.test(error.message),
    );
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS count FROM media_assets').get() as { count: number }).count, 0);
    assert.deepEqual(provider.blobRequests(), []);
  });
}

test('reconciliation recovers a stuck remote import with the same source facts an inline import keeps', async () => {
  const { sqlite, db } = database();
  const source = fakePng(640, 480, 2048);
  const provider = fakeCloudflare({ sourceBytes: source });
  // Cloudflare imports the image, then the details call fails: the import is left indeterminate.
  const originalSet = provider.images.set.bind(provider.images);
  provider.images.set = (id, image) => { provider.outage.details = true; return originalSet(id, image); };
  await assert.rejects(
    runImport(db, provider, 'command:import:stuck'),
    (error: unknown) => error instanceof MediaWorkflowError && error.status === 503,
  );
  const reservation = sqlite.prepare(`SELECT id, intended_media_asset_stable_id AS stableId, status FROM media_upload_reservations WHERE command_key = ?`)
    .get('command:import:stuck') as { id: string; stableId: string; status: string };
  assert.equal(reservation.status, 'indeterminate');
  assert.equal(assetRow(sqlite, reservation.stableId), undefined);

  provider.outage.details = false;
  const { run } = await reconcileMediaCatalogue({
    db: db as Parameters<typeof reconcileMediaCatalogue>[0]['db'],
    imagesAdapter: provider.adapter,
    streamAdapter: {} as Parameters<typeof reconcileMediaCatalogue>[0]['streamAdapter'],
    actorIdentity: 'coach@test',
    commandKey: 'command:reconcile',
    trigger: 'manual',
    now: () => NOW + 60,
    uuid,
  });
  assert.equal(run.recoveredReservations, 1);

  const expectedFingerprint = `sha256:${Buffer.from(await crypto.subtle.digest('SHA-256', source)).toString('hex')}`;
  const asset = assetRow(sqlite, reservation.stableId)!;
  assert.equal(asset.contentFingerprint, expectedFingerprint, 'recovery keeps the fingerprint the Worker observed of the source');
  assert.equal(asset.sizeBytes, 2048);
  assert.equal(asset.contentType, null);
  assert.equal(asset.originalFilename, 'uploaded.png');
  assert.equal(reservationRow(sqlite, reservation.id).status, 'verified');
  const recovered = verifyAction(sqlite, reservation.stableId);
  assert.equal(recovered.status, 'succeeded');
  assert.deepEqual(JSON.parse(recovered.afterJson).unobservedFacts, ['contentType', 'width', 'height']);
});

test('the image policy checks size and dimensions only when they were observed', () => {
  assert.doesNotThrow(() => validateVerifiedImagePolicy({ requireSignedUrls: true }, 'Uploaded'));
  assert.doesNotThrow(() => validateVerifiedImagePolicy({ requireSignedUrls: true, sizeBytes: null, width: null, height: null, contentType: null }, 'Imported'));
  assert.throws(() => validateVerifiedImagePolicy({ requireSignedUrls: true, sizeBytes: 0 }, 'Uploaded'), /Uploaded image is empty/);
  assert.throws(() => validateVerifiedImagePolicy({ requireSignedUrls: false }, 'Uploaded'), /Uploaded image is not private/);
});

function fakePng(width: number, height: number, size: number) {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

// #507: ADR 0037 cleanup may delete a closed reservation's image, so
// verification must never catalogue one, even when the closure lands mid-check.
test('a dismissed or abandoned reservation is never verified, even when it closes during verification', async () => {
  for (const closed of ['dismissed', 'abandoned']) {
    const before = database();
    const provider = fakeCloudflare();
    const early = await reserve(before.db, provider);
    provider.complete(early.providerAssetId!);
    before.sqlite.prepare('UPDATE media_upload_reservations SET status = ? WHERE id = ?').run(closed, early.id);
    await assert.rejects(verify(before.db, provider, early.id), (error) => error instanceof MediaWorkflowError && error.status === 409, closed);
    assert.equal(assetRow(before.sqlite, early.stableId), undefined, closed);

    const during = database();
    const racing = await reserve(during.db, provider);
    provider.complete(racing.providerAssetId!);
    const closeNow = async () => {
      during.sqlite.prepare('UPDATE media_upload_reservations SET status = ? WHERE id = ?').run(closed, racing.id);
      return {};
    };
    await assert.rejects(verify(during.db, provider, racing.id, { imageFacts: closeNow }), (error) => error instanceof MediaWorkflowError && error.status === 409, closed);
    assert.equal(assetRow(during.sqlite, racing.stableId), undefined, closed);
    assert.equal(reservationRow(during.sqlite, racing.id).status, closed);
  }
});

test('a remote image import dismissed while it is being checked is neither catalogued nor reopened', async () => {
  const { sqlite, db } = database();
  const provider = fakeCloudflare();
  const dismissNow = async () => {
    sqlite.prepare("UPDATE media_upload_reservations SET status = 'dismissed'").run();
    return {};
  };
  await assert.rejects(runImport(db, provider, 'command:import:dismissed', { imageFacts: dismissNow }), (error) => error instanceof MediaWorkflowError && error.status === 409);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM media_assets').get()?.n, 0);
  assert.equal(sqlite.prepare('SELECT status FROM media_upload_reservations').get()?.status, 'dismissed');
});
