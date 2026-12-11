// #349 A60: library baselines and Media Catalogue snapshots are append-only caches that
// readers only ever read the newest row of. Each write keeps the newest few and deletes
// the rest. Synthetic SQLite and a fake Worker only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'coach-snapshot-pruning-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.invalid';
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
const { db } = await import('../tools/coach-os/src/db');
const { saveLibraryBaseline } = await import('../tools/coach-os/src/lib/libraryBaselineStore');
const { readCachedMediaCatalogue, refreshMediaCatalogue } = await import('../tools/coach-os/src/lib/mediaCatalogueCache');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const rows = (table: string) => local.prepare(`SELECT version FROM ${table} ORDER BY id`).all().map((row) => row.version);

test('saving a library baseline keeps only the newest three', () => {
  for (let pulledAt = 1; pulledAt <= 5; pulledAt += 1) {
    db.transaction((transaction: Parameters<typeof saveLibraryBaseline>[0]) => saveLibraryBaseline(transaction, { version: `v${pulledAt}`, exercises: [], vocabulary: [], resolutions: [], unresolvedPrescriptions: [], mediaAssetTypes: {} }, pulledAt));
  }
  assert.deepEqual(rows('library_baselines'), ['v3', 'v4', 'v5']);
});

test('refreshing the Media Catalogue keeps only the newest three snapshots', async () => {
  const originalFetch = globalThis.fetch;
  let refreshedAt = 0;
  globalThis.fetch = async () => Response.json({ assets: [], nextCursor: null, refreshedAt, reconciliation: { latestRun: null, lastSuccessfulAt: null, stale: false, staleAfterSeconds: 86400 } });
  try {
    for (refreshedAt = 1; refreshedAt <= 5; refreshedAt += 1) await refreshMediaCatalogue();
  } finally { globalThis.fetch = originalFetch; }
  assert.deepEqual(rows('media_catalogue_cache'), ['media-catalogue:3', 'media-catalogue:4', 'media-catalogue:5']);
  assert.equal((await readCachedMediaCatalogue())?.refreshedAt, 5);
});
