import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { reconcileMediaCatalogue } from '../src/lib/mediaReconciliation';
import { applySchemaOrMigrations } from './support/d1-migrations.mjs';

// A sweep reads a page of assets and then spends seconds on provider calls.
// These tests make the coach switch the asset to Public while its provider
// inspection is in flight, and pin that the sweep acts on the row as it is
// now rather than on the page it read.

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
type Options = Parameters<typeof reconcileMediaCatalogue>[0];

function d1(sqlite: DatabaseSync) {
  const statement = (sql: string, params: Bind = []) => ({
    bind: (...values: Bind) => statement(sql, values),
    run: async () => { sqlite.prepare(sql).run(...params); return { success: true }; },
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
  });
  return { prepare: (sql: string) => statement(sql) } as unknown as Options['db'];
}

function database() {
  const sqlite = new DatabaseSync(':memory:');
  applySchemaOrMigrations(sqlite, migrationsDir, migrations, () => {
    sqlite.exec(`
      CREATE TABLE exercises (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
      CREATE TABLE exercise_media (
        id INTEGER PRIMARY KEY AUTOINCREMENT, exercise_id INTEGER NOT NULL, url TEXT NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'external', is_primary INTEGER NOT NULL DEFAULT 0,
        display_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER DEFAULT (unixepoch())
      );
    `);
  });
  sqlite.prepare(`
    INSERT INTO media_assets (stable_id, provider, provider_asset_id, media_type, management_status, access_policy, title, width, height, size_bytes, adoption_review_status, provider_metadata_json)
    VALUES ('media-asset:cloudflare-images:a', 'cloudflare-images', 'a', 'image', 'managed', 'private', 'a', 10, 10, 10, 'adopted', '{"requireSignedURLs":true}')
  `).run();
  return sqlite;
}

// What a committed edit to Public leaves in D1.
function coachMakesPublic(sqlite: DatabaseSync) {
  sqlite.prepare(`
    UPDATE media_assets
    SET access_policy = 'public', catalogue_version = catalogue_version + 1,
        provider_metadata_json = json_set(provider_metadata_json, '$.requireSignedURLs', json('false'))
    WHERE provider_asset_id = 'a'
  `).run();
}

async function sweep(sqlite: DatabaseSync, providerPrivate: boolean) {
  const privacyRepairs: string[] = [];
  const imagesAdapter = {
    inspectWithBytes: async () => { throw new MediaProviderRequestError('Authentication error', 'failed', 401); },
    inspectDetails: async (id: string) => {
      coachMakesPublic(sqlite);
      return { providerAssetId: id, filename: `${id}.webp`, uploadedAt: null, requireSignedUrls: providerPrivate, draft: false, metadata: {}, deliveryUrl: `https://imagedelivery.net/hash/${id}/public` };
    },
    setAccessPolicy: async (id: string, policy: string) => { privacyRepairs.push(`${id}:${policy}`); return { requireSignedUrls: true }; },
  } as unknown as Options['imagesAdapter'];
  await reconcileMediaCatalogue({
    db: d1(sqlite),
    imagesAdapter,
    streamAdapter: {} as Options['streamAdapter'],
    actorIdentity: 'test',
    commandKey: `command:${Math.random()}`,
    trigger: 'manual',
  });
  const row = sqlite.prepare("SELECT access_policy AS accessPolicy, provider_metadata_json AS metadata FROM media_assets WHERE provider_asset_id = 'a'")
    .get() as { accessPolicy: string; metadata: string };
  return { privacyRepairs, accessPolicy: row.accessPolicy, requireSignedURLs: JSON.parse(row.metadata).requireSignedURLs };
}

test('an asset the coach made public mid-sweep is not forced back to private', async () => {
  const result = await sweep(database(), false);
  assert.deepEqual(result, { privacyRepairs: [], accessPolicy: 'public', requireSignedURLs: false });
});

test('an edit that lands mid-sweep is not overwritten with the provider state the sweep saw before it', async () => {
  const result = await sweep(database(), true);
  assert.deepEqual(result, { privacyRepairs: [], accessPolicy: 'public', requireSignedURLs: false });
});
