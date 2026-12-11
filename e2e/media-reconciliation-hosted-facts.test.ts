import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { observeHostedImageFacts, reconcileMediaCatalogue } from '../src/lib/mediaReconciliation';
import { hostedImageFactsReader, type HostedImageFactsReader, type HostedImagesBinding } from '../src/lib/mediaProviders';
import { applySchemaOrMigrations } from './support/d1-migrations.mjs';

// A reconciliation sweep against an in-memory D1 stand-in. This account refuses
// `GET /images/v1/{id}/blob` (401), so the only source of an image's size and
// dimensions is the hosted Images binding the live catalogue already measures
// with. These tests pin that a sweep carries those observed facts into
// media_assets, and that a fact nobody observed never blanks one we have.

const migrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));
const migrations = [
  '0004_expand_media_catalogue.sql',
  '0005_expand_image_upload_reservations.sql',
  '0008_migrate_and_adopt_media.sql',
  '0010_reconcile_media_catalogue.sql',
  '0011_contract_legacy_media_paths.sql',
  '0012_bound_media_reconciliation.sql',
];

type Bind = Array<string | number | null>;

function d1(sqlite: DatabaseSync) {
  const statement = (sql: string, params: Bind = []) => ({
    bind: (...values: Bind) => statement(sql, values),
    run: async () => { sqlite.prepare(sql).run(...params); return { success: true }; },
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
  });
  return { prepare: (sql: string) => statement(sql) } as unknown as Parameters<typeof reconcileMediaCatalogue>[0]['db'];
}

function database(rows: Array<{ id: string; width?: number | null; height?: number | null; sizeBytes?: number | null }>) {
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
  for (const row of rows) {
    sqlite.prepare(`
      INSERT INTO media_assets (stable_id, provider, provider_asset_id, media_type, management_status, access_policy, title, width, height, size_bytes, adoption_review_status)
      VALUES (?, 'cloudflare-images', ?, 'image', 'managed', 'private', ?, ?, ?, ?, 'adopted')
    `).run(`media-asset:cloudflare-images:${row.id}`, row.id, row.id, row.width ?? null, row.height ?? null, row.sizeBytes ?? null);
  }
  return sqlite;
}

const refusedBlob = () => new MediaProviderRequestError('Authentication error', 'failed', 401);

// Only reads exist. Anything else — a repair, a delete — is not a method here,
// so a sweep that tried to mutate would throw and fail the test.
const imagesAdapter = {
  inspectWithBytes: async () => { throw refusedBlob(); },
  inspectDetails: async (id: string) => ({
    providerAssetId: id,
    filename: `${id}.webp`,
    uploadedAt: '2026-01-02T03:04:05Z',
    requireSignedUrls: true,
    draft: false,
    metadata: {},
    deliveryUrl: `https://imagedelivery.net/hash/${id}/public`,
  }),
} as unknown as Parameters<typeof reconcileMediaCatalogue>[0]['imagesAdapter'];

async function sweep(sqlite: DatabaseSync, imageFacts?: HostedImageFactsReader) {
  const { run } = await reconcileMediaCatalogue({
    db: d1(sqlite),
    imagesAdapter,
    streamAdapter: {} as Parameters<typeof reconcileMediaCatalogue>[0]['streamAdapter'],
    imageFacts,
    actorIdentity: 'test',
    commandKey: `command:${Math.random()}`,
    trigger: 'manual',
  });
  assert.equal(run.status, 'succeeded');
  assert.equal(run.failedItems, 0);
  return run;
}

const row = (sqlite: DatabaseSync, id: string) => ({ ...sqlite
  .prepare('SELECT width, height, size_bytes AS sizeBytes, content_type AS contentType, provider_status AS providerStatus FROM media_assets WHERE provider_asset_id = ?')
  .get(id) as { width: number | null; height: number | null; sizeBytes: number | null; contentType: string | null; providerStatus: string } });

test('a sweep fills size and dimensions the catalogue is missing, from what the listing observed', async () => {
  const sqlite = database([{ id: 'a' }]);
  await sweep(sqlite, async () => ({ width: 1200, height: 800, sizeBytes: 5_726_928, contentType: 'image/webp' }));
  assert.deepEqual(row(sqlite, 'a'), { width: 1200, height: 800, sizeBytes: 5_726_928, contentType: 'image/webp', providerStatus: 'ready' });
});

test('an image the provider reported nothing for keeps the values it already had', async () => {
  const sqlite = database([{ id: 'a', width: 640, height: 480, sizeBytes: null }, { id: 'b' }]);
  await sweep(sqlite, async () => ({}));
  assert.deepEqual(row(sqlite, 'a'), { width: 640, height: 480, sizeBytes: null, contentType: null, providerStatus: 'ready' });
  assert.deepEqual(row(sqlite, 'b'), { width: null, height: null, sizeBytes: null, contentType: null, providerStatus: 'ready' });
});

test('a partly observed image writes only what was seen and leaves the rest', async () => {
  const sqlite = database([{ id: 'a', sizeBytes: 111 }]);
  await sweep(sqlite, async () => ({ width: 300, height: 200 }));
  assert.deepEqual(row(sqlite, 'a'), { width: 300, height: 200, sizeBytes: 111, contentType: null, providerStatus: 'ready' });
});

test('an image whose facts are already complete is not read again', async () => {
  const sqlite = database([{ id: 'a', width: 10, height: 20, sizeBytes: 30 }]);
  let reads = 0;
  await sweep(sqlite, async () => { reads += 1; return { width: 99, height: 99, sizeBytes: 99 }; });
  assert.equal(reads, 0);
  assert.deepEqual(row(sqlite, 'a'), { width: 10, height: 20, sizeBytes: 30, contentType: null, providerStatus: 'ready' });
});

test('a failed fact read does not fail an image whose details inspected cleanly', async () => {
  const sqlite = database([{ id: 'a' }]);
  await sweep(sqlite, async () => { throw new Error('binding unavailable'); });
  assert.deepEqual(row(sqlite, 'a'), { width: null, height: null, sizeBytes: null, contentType: null, providerStatus: 'ready' });
});

test('without a hosted Images binding the sweep leaves facts alone', async () => {
  const sqlite = database([{ id: 'a', width: 5, height: 6, sizeBytes: null }]);
  await sweep(sqlite);
  assert.deepEqual(row(sqlite, 'a'), { width: 5, height: 6, sizeBytes: null, contentType: null, providerStatus: 'ready' });
});

test('observeHostedImageFacts reads only for an image missing a fact', async () => {
  const read: HostedImageFactsReader = async () => ({ width: 1 });
  const base = { providerAssetId: 'a', width: 1, height: 1, sizeBytes: 1 };
  assert.deepEqual(await observeHostedImageFacts(base, read), {});
  assert.deepEqual(await observeHostedImageFacts({ ...base, height: null }, read), { width: 1 });
  assert.deepEqual(await observeHostedImageFacts({ ...base, height: null }, undefined), {});
});

test('the binding reader reports only keys the binding observed', async () => {
  const binding = (info: Awaited<ReturnType<HostedImagesBinding['info']>>, bytes: ReadableStream<Uint8Array> | null = new ReadableStream()) => ({
    info: async () => info,
    hosted: { list: async () => ({ images: [], listComplete: true }), image: () => ({ bytes: async () => bytes }) },
  }) as unknown as HostedImagesBinding;
  assert.deepEqual(
    await hostedImageFactsReader(binding({ width: 1200, height: 800, fileSize: 5_726_928, format: 'image/webp' }))('a'),
    { width: 1200, height: 800, sizeBytes: 5_726_928, contentType: 'image/webp' },
  );
  // SVG has no pixel dimensions; a zero or missing one is not a fact.
  assert.deepEqual(await hostedImageFactsReader(binding({ format: 'image/svg+xml', width: 0 }))('a'), { contentType: 'image/svg+xml' });
  assert.deepEqual(await hostedImageFactsReader(binding({}, null))('a'), {});
});
