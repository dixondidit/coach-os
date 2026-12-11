import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { D1Database } from '@cloudflare/workers-types';
import {
  inspectDiscoveredAssetDeletion,
  permanentlyDeleteDiscoveredAsset,
  permanentlyDeleteManagedMediaAsset,
  recoverManagedMediaAssetDeletion,
  type MediaLifecycleProviderAdapter,
} from '../src/lib/mediaLifecycle';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { publishLibraryChanges, PublicationConflict } from '../src/lib/libraryPublication';
import { readLibrarySnapshot } from '../src/lib/librarySnapshot';
import { MediaWorkflowError } from '../src/lib/mediaImageWorkflow';
import { exerciseMediaCompositionSchema } from '../src/lib/exerciseMediaComposition';

const stableId = 'media-asset:synthetic-target';
const url = 'https://synthetic.invalid/image';
type Binding = string | number | null;
type Hooks = { beforeClaim?: () => Promise<void>; beforeBatch?: () => Promise<void>; failCleanup?: boolean; failIndeterminate?: boolean };

function fixture(options: { legacyMalformedPlan?: boolean; omitFenceMigration?: boolean } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const schemaPath = fileURLToPath(new URL('../db/schema.sql', import.meta.url));
  const migrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));
  sqlite.exec(readFileSync(schemaPath, 'utf8'));
  // Apply every production migration, rather than approximating its tables.
  // The old 0009 migration itself requires valid JSON, so seed legacy invalid
  // data immediately before the new additive migration instead.
  const migrations = readdirSync(migrationsDir).filter((file) => file.endsWith('.sql')).sort();
  if (migrations.some((file) => file.startsWith('0018_'))) {
    for (const file of migrations) {
      if (options.omitFenceMigration && file.startsWith('0018_')) continue;
      if (options.legacyMalformedPlan && file.startsWith('0018')) sqlite.exec("INSERT INTO client_plans(email,data) VALUES('legacy@example.com','broken JSON')");
      sqlite.exec(readFileSync(join(migrationsDir, file), 'utf8'));
    }
  } else {
    if (options.legacyMalformedPlan) {
      sqlite.exec('DROP TRIGGER IF EXISTS fence_client_plan_insert; DROP TRIGGER IF EXISTS remember_plan_media_insert;');
      sqlite.exec("INSERT INTO client_plans(email,data) VALUES('legacy@example.com','broken JSON')");
    }
    if (options.omitFenceMigration) {
      sqlite.exec(`
        DROP TRIGGER IF EXISTS fence_deleted_media_identity_insert;
        DROP TRIGGER IF EXISTS fence_deleted_media_identity_update;
        DROP TRIGGER IF EXISTS fence_exercise_media_insert;
        DROP TRIGGER IF EXISTS fence_exercise_media_update;
        DROP TRIGGER IF EXISTS fence_media_migration_insert;
        DROP TRIGGER IF EXISTS fence_media_migration_update;
        DROP TRIGGER IF EXISTS fence_client_plan_insert;
        DROP TRIGGER IF EXISTS fence_client_plan_update;
        DROP TRIGGER IF EXISTS remember_plan_media_insert;
        DROP TRIGGER IF EXISTS remember_plan_media_update;
        DROP TRIGGER IF EXISTS remember_exercise_media_insert;
        DROP TRIGGER IF EXISTS remember_exercise_media_update;
        DROP VIEW IF EXISTS media_asset_publication_fences;
        DROP INDEX IF EXISTS idx_media_deletion_fences;
      `);
    } else {
      for (const file of migrations) sqlite.exec(readFileSync(join(migrationsDir, file), 'utf8'));
    }
  }
  sqlite.exec("INSERT INTO exercises(id,name) VALUES(1,'Synthetic Exercise'); INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:synthetic')");
  seedAsset(sqlite, stableId, url);
  const hooks: Hooks = {};
  const statement = (sql: string, params: Binding[] = []) => ({
    bind: (...values: Binding[]) => statement(sql, values),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => {
      if (/INSERT INTO media_action_records/.test(sql) && /SELECT \?, \?, asset/.test(sql)) await hooks.beforeClaim?.();
      if (hooks.failIndeterminate && /SET status = 'indeterminate'/.test(sql)) throw new Error('Synthetic D1 unavailable');
      if (hooks.failCleanup && /DELETE FROM media_assets WHERE stable_id/.test(sql)) throw new Error('Synthetic cleanup failure');
      const { changes } = sqlite.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(changes) } };
    },
  });
  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      await hooks.beforeBatch?.();
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const item of statements) results.push(await item.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (cause) {
        sqlite.exec('ROLLBACK');
        throw cause;
      }
    },
  } as unknown as D1Database;
  let deletes = 0;
  const provider: MediaLifecycleProviderAdapter = {
    inspectAsset: async () => ({ exists: true, private: true, ready: true, scheduledDeletionAt: null }),
    deleteAsset: async () => { deletes++; },
  };
  const remove = (extra: Partial<Parameters<typeof permanentlyDeleteManagedMediaAsset>[0]> = {}) => permanentlyDeleteManagedMediaAsset({
    db, stableId, commandKey: 'synthetic-delete', actorIdentity: 'coach@example.com',
    confirmedStableId: stableId, acknowledgedExternalConsumers: true, providerAdapter: () => provider, ...extra,
  });
  const status = () => sqlite.prepare("SELECT status FROM media_action_records WHERE action_type = 'delete-media-asset' ORDER BY created_at DESC LIMIT 1").get()?.status;
  return { sqlite, db, provider, hooks, remove, status, deletes: () => deletes };
}

function seedAsset(sqlite: DatabaseSync, identity: string, deliveryUrl: string) {
  sqlite.prepare(`INSERT INTO media_assets(stable_id,provider,provider_asset_id,media_type,management_status,access_policy,lifecycle_status,title,provider_status,provider_metadata_json)
    VALUES(?,'cloudflare-images',?,'image','managed','private','active','Synthetic Asset','ready',?)`)
    .run(identity, `provider-${identity}`, JSON.stringify({ requireSignedURLs: true, deliveryUrl }));
}

function composition(identity = stableId, deliveryUrl = url, thumbnail = false) {
  return [{ stableId: 'exercise-media:synthetic', mediaAssetStableId: identity, url: deliveryUrl, mediaType: 'image' as const,
    isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null,
    thumbnail: thumbnail ? { mediaAssetStableId: stableId, timeSeconds: null } : null }];
}

async function publish(db: D1Database, items = composition()) {
  const baseline = await readLibrarySnapshot(db);
  return publishLibraryChanges(db, 'coach@example.com', [{ stableId: 'exercise:synthetic', field: 'exerciseMedia',
    baselineValue: exerciseMediaCompositionSchema.parse(baseline.exercises[0].media), proposedValue: items, baselineVersion: baseline.version }]);
}

function recursivePlan() {
  return JSON.stringify({ trainingPlan: [{ nodes: [{ kind: 'group', children: [{ kind: 'group', children: [
    { exerciseMedia: [{ mediaAssetStableId: null, thumbnail: { mediaAssetStableId: stableId } }] },
  ] }] }] }] });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function workflowStatus(status: number) {
  return (error: unknown) => error instanceof MediaWorkflowError && error.status === status;
}

test('missing fence migration fails before claiming or calling provider deletion', async () => {
  const f = fixture({ omitFenceMigration: true });
  await assert.rejects(f.remove(), /media_asset_publication_fences/);
  assert.equal(f.deletes(), 0);
  assert.equal(f.status(), undefined);
});

for (const thumbnail of [false, true]) {
  test(`publication wins before deletion claim (${thumbnail ? 'thumbnail' : 'association'}): no provider deletion`, async () => {
    const f = fixture();
    const items = thumbnail ? composition('media-asset:other', 'https://synthetic.invalid/other', true) : composition();
    if (thumbnail) seedAsset(f.sqlite, 'media-asset:other', 'https://synthetic.invalid/other');
    f.hooks.beforeClaim = async () => { f.hooks.beforeClaim = undefined; await publish(f.db, items); };
    await assert.rejects(f.remove({ acknowledgedHistoricalPublication: true }), workflowStatus(409));
    assert.equal(f.deletes(), 0);
    assert.equal(f.status(), undefined);
    assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM exercise_media_details').get()?.n, 1);
  });
}

test('claim wins while a prevalidated Library batch is queued: trigger rejects and rolls back publication', async () => {
  const f = fixture();
  const deleting = deferred();
  const release = deferred();
  f.provider.deleteAsset = async () => { deleting.resolve(); await release.promise; };
  let deletion!: ReturnType<typeof f.remove>;
  f.hooks.beforeBatch = async () => {
    f.hooks.beforeBatch = undefined;
    deletion = f.remove();
    await deleting.promise;
  };
  await assert.rejects(publish(f.db), (error: unknown) => error instanceof PublicationConflict && error.message.includes('unavailable'));
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM publication_records').get()?.n, 0);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM exercise_media').get()?.n, 0);
  release.resolve();
  assert.equal((await deletion).deleted, true);
  assert.equal(f.status(), 'succeeded');
});

test('recursive plan publication wins before claim: deletion cannot remove its thumbnail', async () => {
  const f = fixture();
  f.hooks.beforeClaim = async () => {
    f.hooks.beforeClaim = undefined;
    f.sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run('synthetic@example.com', recursivePlan());
  };
  await assert.rejects(f.remove({ acknowledgedHistoricalPublication: true }), workflowStatus(409));
  assert.equal(f.deletes(), 0);
  assert.equal(f.status(), undefined);
});

test('publication that is removed during inspection still requires current history acknowledgement', async () => {
  const f = fixture();
  f.hooks.beforeClaim = async () => {
    f.hooks.beforeClaim = undefined;
    f.sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run('synthetic@example.com', recursivePlan());
    f.sqlite.exec('DELETE FROM client_plans');
  };
  await assert.rejects(f.remove(), workflowStatus(409));
  assert.equal(f.deletes(), 0);
  assert.equal(f.status(), undefined);
});

test('claimed, indeterminate and deleted identities reject plan inserts and updates; success replays without provider I/O', async () => {
  const f = fixture();
  f.sqlite.exec("INSERT INTO client_plans(email,data) VALUES('existing@example.com','{}')");
  f.provider.deleteAsset = async () => {
    assert.throws(() => f.sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run('new@example.com', recursivePlan()), /unavailable/);
    assert.throws(() => f.sqlite.prepare('UPDATE client_plans SET data = ?').run(recursivePlan()), /unavailable/);
    await assert.rejects(publish(f.db), PublicationConflict);
  };
  await f.remove();
  assert.equal(f.status(), 'succeeded');
  assert.throws(() => f.sqlite.prepare('UPDATE client_plans SET data = ?').run(recursivePlan()), /unavailable/);
  assert.throws(() => seedAsset(f.sqlite, stableId, url), /unavailable/);
  const replay = await f.remove();
  assert.equal(replay.recordedOutcome, true);
});

test('simultaneous deletion commands acquire only one provider deletion claim', async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.remove(), f.remove({ commandKey: 'second-delete' })]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.deletes(), 1);
  assert.equal(f.status(), 'succeeded');
});

for (const failure of ['provider', 'cleanup', 'cleanup-and-recording'] as const) {
  test(`${failure} failure conservatively fences publication and replay`, async () => {
    const f = fixture();
    if (failure === 'provider') f.provider.deleteAsset = async () => { throw new Error('Synthetic provider timeout'); };
    else f.hooks.failCleanup = true;
    if (failure === 'cleanup-and-recording') f.hooks.failIndeterminate = true;
    await assert.rejects(f.remove(), workflowStatus(503));
    assert.equal(f.status(), failure === 'cleanup-and-recording' ? 'requested' : 'indeterminate');
    assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM media_assets').get()?.n, 1);
    if (failure !== 'cleanup-and-recording') {
      const action = f.sqlite.prepare('SELECT after_json FROM media_action_records').get();
      assert.deepEqual(JSON.parse(String(action?.after_json)), { providerDeletionConfirmed: failure === 'cleanup', catalogueCleanupConfirmed: false });
    }
    await assert.rejects(publish(f.db), PublicationConflict);
    assert.throws(() => f.sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run('new@example.com', recursivePlan()), /unavailable/);
    await assert.rejects(f.remove(), workflowStatus(409));
    await assert.rejects(f.remove({ commandKey: 'new-delete' }), workflowStatus(409));
  });
}

test('live migration evidence and nested plan references block deletion during ordinary inspection', async () => {
  for (const reference of ['migration', 'plan']) {
    const f = fixture();
    if (reference === 'plan') f.sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run('synthetic@example.com', recursivePlan());
    else f.sqlite.exec(`INSERT INTO media_migration_evidence(exercise_id,media_asset_id,original_url,provider,provider_asset_id)
      SELECT 1,id,'https://synthetic.invalid/original',provider,provider_asset_id FROM media_assets`);
    await assert.rejects(f.remove({ acknowledgedHistoricalPublication: true }), workflowStatus(409));
    assert.equal(f.deletes(), 0);
  }
});

test('failed pre-provider actions release the identity; prior publication still requires explicit acknowledgement', async () => {
  const f = fixture();
  f.sqlite.prepare(`INSERT INTO media_action_records(id,command_key,media_asset_stable_id,action_type,actor_identity,status)
    VALUES('failed','failed',?,'delete-media-asset','synthetic','failed')`).run(stableId);
  await publish(f.db);
  f.sqlite.exec('DELETE FROM exercise_media_details; DELETE FROM exercise_media');
  await assert.rejects(f.remove(), workflowStatus(400));
  assert.equal(f.deletes(), 0);
  assert.equal((await f.remove({ acknowledgedHistoricalPublication: true })).deleted, true);
});

test('empty legacy identities and empty trees are allowed; missing/non-string identities and malformed plans fail', () => {
  const f = fixture();
  const write = (data: string) => f.sqlite.prepare("INSERT OR REPLACE INTO client_plans(email,data) VALUES('synthetic@example.com',?)").run(data);
  for (const data of ['{}', '[]', 'null', JSON.stringify({ mediaAssetStableId: null, thumbnail: { mediaAssetStableId: '' } })]) write(data);
  for (const identity of ['media-asset:missing', 10, false]) assert.throws(() => write(JSON.stringify({ mediaAssetStableId: identity })), /unavailable/);
  for (const data of ['', '{broken']) assert.throws(() => write(data), /valid JSON/);
});

test('preexisting malformed legacy plan is preserved by migration and blocks a destructive claim', async () => {
  const f = fixture({ legacyMalformedPlan: true });
  await assert.rejects(f.remove(), workflowStatus(409));
  assert.equal(f.deletes(), 0);
  assert.equal(f.sqlite.prepare('SELECT data FROM client_plans').get()?.data, 'broken JSON');
});

const refusal = (status: number) => new MediaProviderRequestError(`Cloudflare Images could not delete the asset (${status})`, 'failed', status);
const assetCount = (f: ReturnType<typeof fixture>) => f.sqlite.prepare('SELECT count(*) AS n FROM media_assets').get()?.n;

test('a definitive provider refusal records failed and releases the identity for publication and a new delete', async () => {
  const f = fixture();
  f.provider.deleteAsset = async () => { throw refusal(403); };
  await assert.rejects(f.remove(), workflowStatus(502));
  assert.equal(f.status(), 'failed');
  await publish(f.db);
  f.sqlite.exec('DELETE FROM exercise_media_details; DELETE FROM exercise_media');
  f.provider.deleteAsset = async () => {};
  assert.equal((await f.remove({ commandKey: 'second-delete', acknowledgedHistoricalPublication: true })).deleted, true);
  assert.equal(assetCount(f), 0);
});

test('a provider 404 on delete counts as already gone and finishes catalogue cleanup', async () => {
  const f = fixture();
  f.provider.deleteAsset = async () => { throw refusal(404); };
  assert.equal((await f.remove()).deleted, true);
  assert.equal(f.status(), 'succeeded');
  assert.equal(assetCount(f), 0);
});

test('a provider 404 during inspection is a blocker, not a crash', async () => {
  const f = fixture();
  f.provider.inspectAsset = async () => { throw refusal(404); };
  await assert.rejects(f.remove(), workflowStatus(409));
  assert.equal(f.deletes(), 0);
});

for (const providerStillHasAsset of [true, false]) {
  test(`recovery of an indeterminate deletion ${providerStillHasAsset ? 'releases the fence when the provider still has the asset' : 'finishes cleanup when the provider no longer has it'}`, async () => {
    const f = fixture();
    f.provider.deleteAsset = async () => { throw new Error('Synthetic provider timeout'); };
    await assert.rejects(f.remove(), workflowStatus(503));
    if (!providerStillHasAsset) f.provider.inspectAsset = async () => { throw refusal(404); };
    const recovery = await recoverManagedMediaAssetDeletion({ db: f.db, stableId, providerAdapter: () => f.provider });
    assert.equal(recovery.outcome, providerStillHasAsset ? 'failed' : 'succeeded');
    assert.equal(f.status(), recovery.outcome);
    if (providerStillHasAsset) await publish(f.db);
    else assert.equal(assetCount(f), 0);
  });
}

test('raw delivery URLs for a managed asset block deletion at inspection and again at the claim', async () => {
  const rawUrl = `https://imagedelivery.net/synthetic/provider-${stableId}/public`;
  for (const where of ['plan', 'exercise-media'] as const) {
    for (const when of ['inspection', 'claim'] as const) {
      const f = fixture();
      const seed = () => where === 'plan'
        ? f.sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run('synthetic@example.com', JSON.stringify({ trainingPlan: [{ demo: { video: rawUrl } }] }))
        : f.sqlite.prepare("INSERT INTO exercise_media(exercise_id,url,media_type) VALUES(1,?,'external')").run(rawUrl);
      if (when === 'inspection') seed();
      else f.hooks.beforeClaim = async () => { f.hooks.beforeClaim = undefined; seed(); };
      const message = when === 'inspection' ? /not eligible/ : /references or deletion state changed/;
      await assert.rejects(f.remove(), (error) => workflowStatus(409)(error) && message.test((error as Error).message), `${where} at ${when}`);
      assert.equal(f.deletes(), 0);
      assert.equal(f.status(), undefined);
    }
  }
});

test('a raw URL published while a discovered asset is being inspected stops the delete before the provider call', async () => {
  const f = fixture();
  const providerAssetId = 'discovered-synthetic';
  // The reference queries have already run when the provider round trip starts.
  f.provider.inspectAsset = async () => {
    f.sqlite.prepare("INSERT INTO exercise_media(exercise_id,url,media_type) VALUES(1,?,'external')").run(`https://imagedelivery.net/synthetic/${providerAssetId}/public`);
    return { exists: true, private: false, ready: true, scheduledDeletionAt: null };
  };
  await assert.rejects(permanentlyDeleteDiscoveredAsset({
    db: f.db, provider: 'cloudflare-images', providerAssetId, commandKey: 'discovered-delete', actorIdentity: 'coach@example.com',
    confirmedProviderAssetId: providerAssetId, acknowledgedExternalConsumers: true, providerAdapter: () => f.provider, parseDeliveryUrl: () => null,
  }), workflowStatus(409));
  assert.equal(f.deletes(), 0);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM media_action_records').get()?.n, 0);
});

test('only unfinished upload reservations block a discovered deletion, at inspection and again at the claim (#507)', async () => {
  const providerAssetId = 'discovered-reserved';
  const reserve = (f: ReturnType<typeof fixture>, status: string) => f.sqlite.prepare(`
    INSERT INTO media_upload_reservations (id, intended_media_asset_stable_id, provider, provider_asset_id, status, command_key, abandon_after)
    VALUES (?, ?, 'cloudflare-images', ?, ?, ?, 0)
  `).run(`reservation-${status}`, `media-asset:reserved-${status}`, providerAssetId, status, `reserve-${status}`);
  const remove = (f: ReturnType<typeof fixture>) => permanentlyDeleteDiscoveredAsset({
    db: f.db, provider: 'cloudflare-images', providerAssetId, commandKey: 'discovered-reserved-delete', actorIdentity: 'coach@example.com',
    confirmedProviderAssetId: providerAssetId, acknowledgedExternalConsumers: true, providerAdapter: () => f.provider, parseDeliveryUrl: () => null,
  });
  for (const status of ['verified', 'abandoned', 'dismissed']) {
    const f = fixture();
    reserve(f, status);
    const inspection = await inspectDiscoveredAssetDeletion({ db: f.db, provider: 'cloudflare-images', providerAssetId, providerAdapter: () => f.provider, parseDeliveryUrl: () => null });
    assert.equal(inspection.eligibility.eligible, true, status);
    assert.equal((await remove(f)).deleted, true, status);
    assert.equal(f.deletes(), 1, status);
  }
  // Media Reconciliation retries failed and indeterminate reservations and can still finalize them.
  for (const status of ['awaiting-upload', 'uploading', 'processing', 'failed', 'indeterminate']) {
    const atInspection = fixture();
    reserve(atInspection, status);
    const inspection = await inspectDiscoveredAssetDeletion({ db: atInspection.db, provider: 'cloudflare-images', providerAssetId, providerAdapter: () => atInspection.provider, parseDeliveryUrl: () => null });
    assert.deepEqual(inspection.references.map((reference) => reference.class), ['upload-reservation'], status);
    await assert.rejects(remove(atInspection), workflowStatus(409), status);
    assert.equal(atInspection.deletes(), 0, status);

    // A reservation that starts while the provider is being inspected stops the claim.
    const atClaim = fixture();
    atClaim.provider.inspectAsset = async () => {
      reserve(atClaim, status);
      return { exists: true, private: true, ready: true, scheduledDeletionAt: null };
    };
    await assert.rejects(remove(atClaim), (error) => workflowStatus(409)(error) && /references changed/.test((error as Error).message), status);
    assert.equal(atClaim.deletes(), 0, status);
  }
});
