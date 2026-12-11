import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import {
  editManagedMediaInformation,
  listManagedMediaActions,
  restoreManagedMediaInformation,
} from '../src/lib/mediaAssetManagement';
import { matchesMediaCatalogueSearch, readMediaCatalogue, readVerifiedMediaCatalogueItem } from '../src/lib/mediaCatalogue';
import { MediaWorkflowError } from '../src/lib/mediaImageWorkflow';
import { supersedeManagedMediaAsset } from '../src/lib/mediaLifecycle';
import { AGENT_NOTES_MAX_LENGTH } from '../src/lib/mediaModel';

// Issue #211: asset-level information for agents (role, how it was recorded,
// clip notes with an origin) plus the supersession link written by the replace
// flow. These tests drive the real workflows over a migrated in-memory SQLite
// database behind a faithful D1 shim.

function migratedDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  return sqlite;
}

type Binding = string | number | null;

// The smallest D1 surface the workflows use, backed by node:sqlite. run() and
// batch() report the per-statement change count because the edit workflow
// reads meta.changes to detect a lost optimistic-lock race.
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
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      const results: unknown[] = [];
      sqlite.exec('BEGIN');
      try {
        for (const item of statements) results.push(await item.run());
        sqlite.exec('COMMIT');
      } catch (cause) {
        sqlite.exec('ROLLBACK');
        throw cause;
      }
      return results;
    },
  } as unknown as D1Database;
}

function seedAsset(sqlite: DatabaseSync, stableId: string, extra: Record<string, Binding> = {}) {
  const row: Record<string, Binding> = {
    stable_id: stableId,
    provider: 'cloudflare-images',
    provider_asset_id: `img-${stableId}`,
    media_type: 'image',
    management_status: 'managed',
    access_policy: 'private',
    lifecycle_status: 'active',
    title: `Title ${stableId}`,
    provider_status: 'ready',
    provider_metadata_json: JSON.stringify({
      requireSignedURLs: true,
      deliveryUrl: `https://imagedelivery.net/acct/img-${stableId}/public`,
    }),
    ...extra,
  };
  const columns = Object.keys(row);
  sqlite
    .prepare(`INSERT INTO media_assets (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...Object.values(row));
}

function assetRow(sqlite: DatabaseSync, stableId: string) {
  return sqlite.prepare(`
    SELECT id, media_role AS mediaRole, recorded_with AS recordedWith, agent_notes AS agentNotes,
           agent_notes_origin AS agentNotesOrigin, superseded_by_media_asset_id AS supersededById,
           catalogue_version AS catalogueVersion
    FROM media_assets WHERE stable_id = ?
  `).get(stableId) as {
    id: number;
    mediaRole: string | null;
    recordedWith: string | null;
    agentNotes: string | null;
    agentNotesOrigin: string | null;
    supersededById: number | null;
    catalogueVersion: number;
  };
}

const accessPolicyAdapter = () => ({
  setAccessPolicy: async () => { throw new Error('No test changes access policy'); },
});

// Deterministic clock and ids; each command gets a later created_at so the
// newest-first action history is stable.
function workflowHarness(sqlite: DatabaseSync, stableId: string) {
  const db = d1(sqlite);
  let tick = 1000;
  let sequence = 0;
  const clock = { now: () => ++tick, uuid: () => `uuid-${++sequence}` };
  const base = (expectedCatalogueVersion: number) => ({
    db,
    actorIdentity: 'coach@example.com',
    stableId,
    commandKey: `command:${stableId}:${++sequence}`,
    expectedCatalogueVersion,
    accessPolicyAdapter,
    signedDeliveryEnabled: true,
    providerSigningAvailable: () => true,
    ...clock,
  });
  return {
    db,
    edit: (expectedCatalogueVersion: number, fields: Partial<Parameters<typeof editManagedMediaInformation>[0]> = {}) =>
      editManagedMediaInformation({
        ...base(expectedCatalogueVersion),
        title: 'Squat side view',
        accessPolicy: 'private',
        lifecycleStatus: 'active',
        ...fields,
      }),
    restore: (expectedCatalogueVersion: number, sourceActionId: string) =>
      restoreManagedMediaInformation({ ...base(expectedCatalogueVersion), sourceActionId }),
    actions: () => listManagedMediaActions(db, stableId).then((history) => history.actions),
  };
}

const AGENT_FIELDS = ['mediaRole', 'recordedWith', 'agentNotes', 'agentNotesOrigin'] as const;

function pickAgentFields(source: object) {
  const record = source as Record<string, unknown>;
  return Object.fromEntries(AGENT_FIELDS.map((field) => [field, record[field]]));
}

const firstEdit = {
  mediaRole: 'demonstration',
  recordedWith: 'coach',
  agentNotes: '  Front then side at 0:40  ',
  agentNotesOrigin: 'generated',
} as const;

const firstEditResult = {
  mediaRole: 'demonstration',
  recordedWith: 'coach',
  agentNotes: 'Front then side at 0:40',
  agentNotesOrigin: 'generated',
};

function statusError(status: number) {
  return (error: unknown) => {
    assert.ok(error instanceof MediaWorkflowError, `expected MediaWorkflowError, got ${String(error)}`);
    assert.equal(error.status, status, error.message);
    return true;
  };
}

test('migration adds the five columns and enforces their checks', () => {
  const sqlite = migratedDatabase();
  const columns = (sqlite.prepare('PRAGMA table_info(media_assets)').all() as Array<{ name: string }>).map((column) => column.name);
  for (const column of ['media_role', 'recorded_with', 'agent_notes', 'agent_notes_origin', 'superseded_by_media_asset_id']) {
    assert.ok(columns.includes(column), `missing column ${column}`);
  }
  seedAsset(sqlite, 'asset-a');

  assert.throws(() => sqlite.exec(`UPDATE media_assets SET media_role = 'selfie' WHERE stable_id = 'asset-a'`), /CHECK constraint failed/);
  assert.throws(() => sqlite.exec(`UPDATE media_assets SET agent_notes = 'Notes without origin' WHERE stable_id = 'asset-a'`), /CHECK constraint failed/);
  assert.throws(() => sqlite.exec(`UPDATE media_assets SET superseded_by_media_asset_id = id WHERE stable_id = 'asset-a'`), /CHECK constraint failed/);

  // Controls: the same columns accept valid values, so the throws above are the checks, not a broken fixture.
  sqlite.exec(`UPDATE media_assets SET media_role = 'reference', recorded_with = 'stock', agent_notes = 'Notes', agent_notes_origin = 'generated' WHERE stable_id = 'asset-a'`);
  assert.deepEqual(pickAgentFields(assetRow(sqlite, 'asset-a')), {
    mediaRole: 'reference', recordedWith: 'stock', agentNotes: 'Notes', agentNotesOrigin: 'generated',
  });
});

test('migration clears the supersession link when the successor is deleted', () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'old');
  seedAsset(sqlite, 'new');
  sqlite.exec(`UPDATE media_assets SET superseded_by_media_asset_id = (SELECT id FROM media_assets WHERE stable_id = 'new') WHERE stable_id = 'old'`);
  assert.notEqual(assetRow(sqlite, 'old').supersededById, null);
  sqlite.exec(`DELETE FROM media_assets WHERE stable_id = 'new'`);
  assert.equal(assetRow(sqlite, 'old').supersededById, null);
});

test('edit round trip stores trimmed notes and records before and after', async () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'asset-a');
  const workflow = workflowHarness(sqlite, 'asset-a');

  const { asset, recordedOutcome } = await workflow.edit(1, firstEdit);
  assert.equal(recordedOutcome, false);
  assert.deepEqual(pickAgentFields(asset), firstEditResult);
  assert.equal(asset.catalogueVersion, 2);
  assert.deepEqual(pickAgentFields(assetRow(sqlite, 'asset-a')), firstEditResult);

  const actions = await workflow.actions();
  assert.equal(actions.length, 1);
  assert.equal(actions[0].actionType, 'edit-media-information');
  assert.equal(actions[0].status, 'succeeded');
  assert.deepEqual(pickAgentFields(actions[0].before), { mediaRole: null, recordedWith: null, agentNotes: null, agentNotesOrigin: null });
  assert.deepEqual(pickAgentFields(actions[0].after), firstEditResult);
});

test('an edit that omits the fields keeps them', async () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'asset-a');
  const workflow = workflowHarness(sqlite, 'asset-a');
  await workflow.edit(1, firstEdit);

  const { asset } = await workflow.edit(2, { title: 'Renamed squat' });
  assert.equal(asset.title, 'Renamed squat');
  assert.deepEqual(pickAgentFields(asset), firstEditResult);
  assert.equal(asset.catalogueVersion, 3);
  assert.deepEqual(pickAgentFields(assetRow(sqlite, 'asset-a')), firstEditResult);
});

test('marking reviewed flips the origin and keeps the notes', async () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'asset-a');
  const workflow = workflowHarness(sqlite, 'asset-a');
  await workflow.edit(1, firstEdit);

  const { asset } = await workflow.edit(2, { agentNotesOrigin: 'reviewed' });
  assert.deepEqual(pickAgentFields(asset), { ...firstEditResult, agentNotesOrigin: 'reviewed' });
  assert.equal(asset.catalogueVersion, 3);
});

test('clearing notes clears the origin, for null and for blank text', async () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'asset-a');
  const workflow = workflowHarness(sqlite, 'asset-a');
  await workflow.edit(1, firstEdit);

  const cleared = await workflow.edit(2, { agentNotes: null });
  assert.equal(cleared.asset.agentNotes, null);
  assert.equal(cleared.asset.agentNotesOrigin, null);
  // The two other fields are not part of the clear.
  assert.equal(cleared.asset.mediaRole, 'demonstration');
  assert.equal(cleared.asset.recordedWith, 'coach');
  assert.equal(assetRow(sqlite, 'asset-a').agentNotes, null);
  assert.equal(assetRow(sqlite, 'asset-a').agentNotesOrigin, null);

  await workflow.edit(3, { agentNotes: 'Second take', agentNotesOrigin: 'reviewed' });
  const blanked = await workflow.edit(4, { agentNotes: '   ' });
  assert.equal(blanked.asset.agentNotes, null);
  assert.equal(blanked.asset.agentNotesOrigin, null);
  assert.equal(blanked.asset.catalogueVersion, 5);
  assert.equal(assetRow(sqlite, 'asset-a').agentNotes, null);
  assert.equal(assetRow(sqlite, 'asset-a').agentNotesOrigin, null);
});

test('notes need an origin and a bounded length', async () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'asset-a');
  const workflow = workflowHarness(sqlite, 'asset-a');

  await assert.rejects(workflow.edit(1, { agentNotes: 'Notes without an origin' }), statusError(400));
  await assert.rejects(
    workflow.edit(1, { agentNotes: 'x'.repeat(AGENT_NOTES_MAX_LENGTH + 1), agentNotesOrigin: 'generated' }),
    statusError(400),
  );

  // Rejected edits change nothing and record nothing.
  assert.equal(assetRow(sqlite, 'asset-a').catalogueVersion, 1);
  assert.equal(assetRow(sqlite, 'asset-a').agentNotes, null);
  assert.equal((await workflow.actions()).length, 0);

  // Exactly the maximum is accepted.
  const { asset } = await workflow.edit(1, { agentNotes: 'x'.repeat(AGENT_NOTES_MAX_LENGTH), agentNotesOrigin: 'generated' });
  assert.equal(asset.agentNotes?.length, AGENT_NOTES_MAX_LENGTH);
});

test('restore returns the four fields to the earlier state', async () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'asset-a');
  const workflow = workflowHarness(sqlite, 'asset-a');
  await workflow.edit(1, firstEdit);
  await workflow.edit(2, { agentNotesOrigin: 'reviewed' });

  const [reviewedAction] = await workflow.actions();
  assert.equal(reviewedAction.after.agentNotesOrigin, 'reviewed');
  assert.equal(reviewedAction.before.agentNotesOrigin, 'generated');
  assert.equal(reviewedAction.restorable, true);

  const { asset, recordedOutcome } = await workflow.restore(3, reviewedAction.id);
  assert.equal(recordedOutcome, false);
  assert.deepEqual(pickAgentFields(asset), firstEditResult);
  assert.equal(asset.catalogueVersion, 4);

  const [restoreAction] = await workflow.actions();
  assert.equal(restoreAction.actionType, 'restore-media-information');
  assert.equal(restoreAction.status, 'succeeded');
  assert.deepEqual(pickAgentFields(restoreAction.before), { ...firstEditResult, agentNotesOrigin: 'reviewed' });
  assert.deepEqual(pickAgentFields(restoreAction.after), firstEditResult);
});

test('supersede links the asset, records the action, and guards its inputs', async () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'old');
  seedAsset(sqlite, 'new');
  seedAsset(sqlite, 'third');
  const db = d1(sqlite);
  const supersede = (stableId: string, supersededByStableId: string, expectedCatalogueVersion: number, commandKey: string) =>
    supersedeManagedMediaAsset({ db, stableId, supersededByStableId, expectedCatalogueVersion, commandKey, actorIdentity: 'coach@example.com' });

  const result = await supersede('old', 'new', 1, 'command:supersede');
  assert.equal(result.recordedOutcome, false);
  assert.equal(result.asset.supersededByStableId, 'new');
  assert.equal(result.asset.catalogueVersion, 2);
  assert.equal(assetRow(sqlite, 'old').supersededById, assetRow(sqlite, 'new').id);
  assert.equal(assetRow(sqlite, 'new').supersededById, null);
  assert.equal(assetRow(sqlite, 'new').catalogueVersion, 1);

  const records = sqlite.prepare(`
    SELECT action_type AS actionType, status, actor_identity AS actor, before_json AS beforeJson, after_json AS afterJson
    FROM media_action_records WHERE media_asset_stable_id = 'old'
  `).all() as Array<{ actionType: string; status: string; actor: string; beforeJson: string; afterJson: string }>;
  assert.equal(records.length, 1);
  assert.equal(records[0].actionType, 'supersede-media-asset');
  assert.equal(records[0].status, 'succeeded');
  assert.equal(records[0].actor, 'coach@example.com');
  assert.deepEqual(JSON.parse(records[0].beforeJson), { supersededByStableId: null, catalogueVersion: 1 });
  assert.deepEqual(JSON.parse(records[0].afterJson), { supersededByStableId: 'new', catalogueVersion: 2 });

  // Replaying the same command returns the recorded outcome without a second bump.
  const replay = await supersede('old', 'new', 1, 'command:supersede');
  assert.equal(replay.recordedOutcome, true);
  assert.equal(replay.asset.supersededByStableId, 'new');
  assert.equal(replay.asset.catalogueVersion, 2);
  assert.equal(assetRow(sqlite, 'old').catalogueVersion, 2);
  assert.equal((sqlite.prepare(`SELECT COUNT(*) AS count FROM media_action_records WHERE media_asset_stable_id = 'old'`).get() as { count: number }).count, 1);

  // Guards.
  await assert.rejects(supersede('third', 'third', 1, 'command:self'), statusError(400));
  await assert.rejects(supersede('old', 'third', 1, 'command:stale'), statusError(409));
  await assert.rejects(supersede('new', 'old', 1, 'command:cycle'), statusError(400));
  await assert.rejects(supersede('third', 'does-not-exist', 1, 'command:missing'), statusError(404));
  assert.equal(assetRow(sqlite, 'old').supersededById, assetRow(sqlite, 'new').id);
  assert.equal(assetRow(sqlite, 'new').supersededById, null);
  assert.equal(assetRow(sqlite, 'third').supersededById, null);
  assert.equal(assetRow(sqlite, 'third').catalogueVersion, 1);
});

test('catalogue projects supersession and the agent fields', async () => {
  const sqlite = migratedDatabase();
  seedAsset(sqlite, 'old', {
    agent_notes: 'Front then side at 0:40',
    agent_notes_origin: 'generated',
    recorded_with: 'client-session',
    media_role: 'session-recap',
  });
  seedAsset(sqlite, 'new');
  const db = d1(sqlite);
  await supersedeManagedMediaAsset({
    db, stableId: 'old', supersededByStableId: 'new', expectedCatalogueVersion: 1, commandKey: 'command:supersede', actorIdentity: 'coach@example.com',
  });

  const read = (search: string) => readMediaCatalogue({ db, adapters: [], search, pageSize: 50, cursor: null });
  const page = await read('');
  const old = page.assets.find((asset) => asset.stableId === 'old');
  const successor = page.assets.find((asset) => asset.stableId === 'new');
  assert.ok(old && successor);
  assert.equal(old.supersededByStableId, 'new');
  assert.ok(old.cleanupStates.includes('superseded'));
  assert.equal(successor.supersededByStableId, null);
  assert.ok(!successor.cleanupStates.includes('superseded'));
  assert.deepEqual(pickAgentFields(old), {
    mediaRole: 'session-recap', recordedWith: 'client-session', agentNotes: 'Front then side at 0:40', agentNotesOrigin: 'generated',
  });
  assert.deepEqual(pickAgentFields(successor), { mediaRole: null, recordedWith: null, agentNotes: null, agentNotesOrigin: null });

  // Search covers the notes and the recorded-with label, and ignores unrelated roles.
  for (const [search, expected] of [['front then side', true], ['client session', true], ['reference', false]] as const) {
    const matches = (await read(search)).assets.filter((asset) => asset.stableId === 'old');
    assert.equal(matches.length, expected ? 1 : 0, `search "${search}"`);
    assert.equal(matchesMediaCatalogueSearch(old, search), expected, `matchesMediaCatalogueSearch "${search}"`);
  }
  assert.equal(matchesMediaCatalogueSearch(old, 'session recap'), true);
  assert.equal(matchesMediaCatalogueSearch(old, 'superseded'), true);
  assert.equal(matchesMediaCatalogueSearch(successor, 'superseded'), false);

  const verified = await readVerifiedMediaCatalogueItem(db, 'old');
  assert.ok(verified);
  assert.deepEqual(pickAgentFields(verified), pickAgentFields(old));
  assert.equal(verified.supersededByStableId, 'new');
  const verifiedSuccessor = await readVerifiedMediaCatalogueItem(db, 'new');
  assert.equal(verifiedSuccessor?.supersededByStableId, null);
});
