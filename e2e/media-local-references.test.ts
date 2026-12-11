import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, before } from 'node:test';
import type { APIContext } from 'astro';

// #507: scripts/media-cleanup.mjs must see what Coach OS's unpublished drafts
// still point at, by identity or by a raw delivery URL, before production
// deletes a Media Asset. Everything here is a disposable Coach OS database.

const root = mkdtempSync(join(tmpdir(), 'media-local-references-'));
const databasePath = join(root, 'coach.db');
const managedId = 'media-asset:managed';
const managedProviderId = 'managedproviderid0001';
const discoveredId = 'discoveredproviderid0002';
let route: typeof import('../tools/coach-os/src/pages/api/media-assets/local-references');

before(async () => {
  execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], {
    cwd: 'tools/coach-os', env: { ...process.env, COACH_OS_DB_PATH: databasePath }, stdio: 'pipe',
  });
  // Seed with node:sqlite and close it before Coach OS opens the file with better-sqlite3.
  const sqlite = new DatabaseSync(databasePath);
  sqlite.prepare("INSERT INTO media_assets (stable_id, provider, provider_asset_id, media_type) VALUES (?, 'cloudflare-images', ?, 'image')")
    .run(managedId, managedProviderId);
  sqlite.prepare("INSERT INTO library_change_fields (stable_id, field, proposed_value, proposed_media_asset_stable_id, baseline_version) VALUES ('exercise:staged', 'exerciseMedia', ?, ?, 'v1')")
    .run(JSON.stringify([{ mediaAssetStableId: managedId }]), managedId);
  sqlite.prepare("INSERT INTO library_draft_exercises (stable_id, primary_demo_url, media_json) VALUES ('exercise:draft', ?, '[]')")
    .run(`https://imagedelivery.net/account/${discoveredId}/public`);
  sqlite.prepare("INSERT INTO local_drafts (client_email, week_start, week_plan) VALUES ('client@example.com', '2026-11-30', ?)")
    .run(JSON.stringify([{ exercises: [{ demo: { video: `https://customer.cloudflarestream.com/${managedProviderId}/iframe` } }, { url: `https://imagedelivery.net/account/${discoveredId}/public` }] }]));
  sqlite.prepare("INSERT INTO local_drafts (client_email, week_start, week_plan) VALUES ('broken@example.com', '2026-11-30', ?)")
    .run(`not JSON but names ${discoveredId}`);
  sqlite.prepare("INSERT INTO local_drafts (client_email, week_start, week_plan) VALUES ('broken-identity@example.com', '2026-11-30', ?)")
    .run(`{"mediaAssetStableId":"${managedId}"`);
  sqlite.close();
  process.env.COACH_OS_DB_PATH = databasePath;
  route = await import('../tools/coach-os/src/pages/api/media-assets/local-references');
});

after(() => rmSync(root, { recursive: true, force: true }));

async function get(query: string) {
  const response = await route.GET({ url: new URL(`http://coach-os.test/api/media-assets/local-references?${query}`) } as APIContext);
  return { status: response.status, body: await response.json() };
}

test('a managed asset is referenced by identity and, through the local catalogue, by its raw delivery URL', async () => {
  const { status, body } = await get(`stableId=${encodeURIComponent(managedId)}`);
  assert.equal(status, 200);
  assert.deepEqual(body.localReferences, [
    { class: 'staged-exercise-media', count: 2, labels: ['exercise:staged:exerciseMedia'] },
    { class: 'draft-prescription', count: 2, labels: ['client@example.com', 'broken-identity@example.com'] },
  ]);
});

test('a discovered asset is referenced by raw URLs in Exercise and plan drafts, malformed drafts included', async () => {
  const { body } = await get(`providerAssetId=${discoveredId}`);
  assert.deepEqual(body.localReferences, [
    { class: 'draft-exercise-media', count: 1, labels: ['exercise:draft'] },
    { class: 'draft-prescription', count: 2, labels: ['client@example.com', 'broken@example.com'] },
  ]);
});

test('an unreferenced asset has no local references, and a request must name one plain target', async () => {
  assert.deepEqual((await get('providerAssetId=unreferenced0003')).body.localReferences, []);
  assert.equal((await get('')).status, 400);
  assert.equal((await get('providerAssetId=../secret')).status, 400);
});
