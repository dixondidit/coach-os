import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { editManagedMediaInformation } from '../src/lib/mediaAssetManagement';
import { MediaWorkflowError } from '../src/lib/mediaImageWorkflow';

// An asset adopted as Public because a historical prescription still holds its
// raw URL must not be switched to Private through the edit form either: that
// unsigned URL would start answering 403 for the client. Private adoption
// refuses this case; editing has to refuse it the same way.

type Binding = string | number | null;

function d1(sqlite: DatabaseSync): D1Database {
  const statement = (sql: string, params: Binding[] = []) => ({
    bind: (...values: Binding[]) => statement(sql, values),
    first: async () => (sqlite.prepare(sql).get(...params) as unknown) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => {
      const { changes } = sqlite.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(changes) } };
    },
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => Promise.all(statements.map((item) => item.run())),
  } as unknown as D1Database;
}

const rawUrl = 'https://imagedelivery.net/acct/img-a/public';

function adoptedPublicAsset(planData: unknown) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  sqlite.prepare("INSERT INTO exercises (id, name) VALUES (1, 'Squat')").run();
  sqlite.prepare(`
    INSERT INTO media_assets (id, stable_id, provider, provider_asset_id, media_type, management_status, access_policy,
                              adoption_review_status, lifecycle_status, title, provider_status)
    VALUES (1, 'media-asset:a', 'cloudflare-images', 'img-a', 'image', 'managed', 'public', 'adopted', 'active', 'Squat', 'ready')
  `).run();
  sqlite.prepare(`
    INSERT INTO media_migration_evidence (exercise_id, media_asset_id, original_url, provider, provider_asset_id)
    VALUES (1, 1, ?, 'cloudflare-images', 'img-a')
  `).run(rawUrl);
  sqlite.prepare("INSERT INTO client_plans (email, data) VALUES ('client@example.com', ?)").run(JSON.stringify(planData));
  return sqlite;
}

async function makePrivate(sqlite: DatabaseSync) {
  const providerCalls: string[] = [];
  const outcome = await editManagedMediaInformation({
    db: d1(sqlite),
    actorIdentity: 'coach@example.com',
    stableId: 'media-asset:a',
    commandKey: `command:${Math.random()}`,
    title: 'Squat',
    accessPolicy: 'private',
    lifecycleStatus: 'active',
    expectedCatalogueVersion: 1,
    signedDeliveryEnabled: true,
    providerSigningAvailable: () => true,
    accessPolicyAdapter: () => ({
      setAccessPolicy: async (id, policy) => { providerCalls.push(`${id}:${policy}`); return { requireSignedUrls: policy === 'private' }; },
    }),
    now: () => 1000,
    uuid: () => 'uuid',
  }).catch((cause: unknown) => cause);
  const { accessPolicy } = sqlite.prepare("SELECT access_policy AS accessPolicy FROM media_assets WHERE id = 1").get() as { accessPolicy: string };
  return { outcome, providerCalls, accessPolicy };
}

test('an edit to Private is refused while a client plan holds only the raw URL', async () => {
  const { outcome, providerCalls, accessPolicy } = await makePrivate(adoptedPublicAsset({ days: [{ exercises: [{ name: 'Squat', demo: rawUrl }] }] }));
  assert.ok(outcome instanceof MediaWorkflowError);
  assert.equal(outcome.status, 409);
  assert.match(outcome.message, /only the original URL/);
  assert.deepEqual(providerCalls, []);
  assert.equal(accessPolicy, 'public');
});
