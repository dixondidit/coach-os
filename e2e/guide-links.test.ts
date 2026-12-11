import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { D1Database } from '@cloudflare/workers-types';
import { INSTALL_DASHBOARD_GUIDE, anchorableGuides, getClientDashboardGuides, registerDashboardGuides, resetDashboardGuides } from '../src/lib/dashboardGuides';
import { SAMPLE_DASHBOARD_GUIDES } from './support/sample-guides';
import { publishLibraryChanges, PublicationConflict, type LibraryPublicationOperation } from '../src/lib/libraryPublication';
import { libraryPublicationRequestSchema } from '../src/lib/libraryPublicationSchema';
import { readLibrarySnapshot } from '../src/lib/librarySnapshot';
import { duplicateEvidenceFingerprint } from '../src/lib/libraryQuality';
import { libraryChangeOperationSchema, parseStoredLibraryChange } from '../tools/coach-os/src/lib/libraryChange';
import { publicationDependencyClosure } from '../tools/coach-os/src/lib/publicationBatch';
import { productionValueForChange, rebaseLibraryChange } from '../tools/coach-os/src/lib/libraryRebase';
import { parseLibraryBaselineSnapshot } from '../tools/coach-os/src/lib/libraryBaseline';

// libraryPublicationRecovery opens Coach OS's database on import; keep it in memory.
process.env.COACH_OS_DB_PATH = ':memory:';
const { productionOperation } = await import('../tools/coach-os/src/lib/libraryPublicationRecovery');

type Binding = string | number | null;

/** Production schema plus every migration on SQLite, with D1's all-or-nothing batch. */
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  sqlite.exec(`
    INSERT INTO exercises(id,name) VALUES(1,'Box Squat'),(2,'Goblet Squat'),(3,'Romanian Deadlift');
    INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:box-squat'),(2,'exercise:goblet-squat'),(3,'exercise:rdl');
  `);
  const statement = (sql: string, params: Binding[] = []) => ({
    sql,
    bind: (...values: Binding[]) => statement(sql, values),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } }),
  });
  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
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
  return { sqlite, db };
}

const guideRows = (sqlite: DatabaseSync, exerciseId: number) =>
  sqlite.prepare('SELECT guide_slug AS slug FROM exercise_guides WHERE exercise_id = ? ORDER BY display_order, guide_slug').all(exerciseId).map((row) => row.slug);

async function guidesOperation(db: D1Database, stableId: string, proposed: string[]): Promise<LibraryPublicationOperation> {
  const snapshot = await readLibrarySnapshot(db);
  const exercise = snapshot.exercises.find((candidate) => candidate.stableId === stableId)!;
  return { stableId, field: 'guides', baselineValue: JSON.stringify(exercise.guides), proposedValue: JSON.stringify(proposed), baselineVersion: snapshot.version };
}

test('Core default registry ships only the non-anchorable install guide until movement guides are configured', () => {
  resetDashboardGuides();
  assert.deepEqual(anchorableGuides(), []);
  assert.deepEqual(getClientDashboardGuides(), [INSTALL_DASHBOARD_GUIDE]);
});

test('the registry marks every configured movement Guide anchorable and Install not', (t) => {
  registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES);
  t.after(() => resetDashboardGuides());
  assert.deepEqual(anchorableGuides().map((guide) => guide.slug), ['cars', 'pails-rails', 'squat', 'hip-hinge']);
  assert.equal(getClientDashboardGuides().find((guide) => guide.slug === 'install')?.anchorable, false);
});

test('the publish schema accepts anchorable Guide Links and refuses anything else', (t) => {
  registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES);
  t.after(() => resetDashboardGuides());
  const operation = (proposedValue: string, baselineValue = '[]') => ({ stableId: 'exercise:box-squat', field: 'guides', baselineValue, proposedValue, baselineVersion: 'v1' });
  assert.ok(libraryPublicationRequestSchema.safeParse(operation('["squat","cars"]')).success);
  assert.ok(libraryPublicationRequestSchema.safeParse(operation('[]', '["squat"]')).success, 'removing every Guide Link');
  assert.ok(libraryPublicationRequestSchema.safeParse({ operations: [operation('["squat"]')] }).success, 'inside a Publication Batch');
  // A baseline is production's value, so a slug since retired from the registry still reads.
  assert.ok(libraryPublicationRequestSchema.safeParse(operation('["squat"]', '["retired-guide"]')).success);
  assert.equal(libraryPublicationRequestSchema.safeParse(operation('["install"]')).success, false, 'Install is not anchorable');
  assert.equal(libraryPublicationRequestSchema.safeParse(operation('["deadlift"]')).success, false, 'unknown slug');
  assert.equal(libraryPublicationRequestSchema.safeParse(operation('["squat","squat"]')).success, false, 'duplicate slug');
  assert.equal(libraryPublicationRequestSchema.safeParse(operation('"squat"')).success, false, 'not an array');
  assert.equal(libraryPublicationRequestSchema.safeParse({ ...operation('["squat"]'), extra: true }).success, false, 'strict');
});

test('publishing Guide Links writes exercise_guides in order and shows them in the snapshot', async (t) => {
  registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES);
  t.after(() => resetDashboardGuides());
  const { sqlite, db } = fixture();
  const before = await readLibrarySnapshot(db);
  assert.deepEqual(before.exercises.map((exercise) => exercise.guides), [[], [], []]);

  await publishLibraryChanges(db, 'test', [await guidesOperation(db, 'exercise:box-squat', ['squat', 'cars'])]);
  assert.deepEqual(guideRows(sqlite, 1), ['squat', 'cars']);
  const after = await readLibrarySnapshot(db);
  assert.deepEqual(after.exercises.find((exercise) => exercise.stableId === 'exercise:box-squat')?.guides, ['squat', 'cars']);
  assert.notEqual(after.version, before.version, 'a Guide Link is published Library state');

  const receipt = sqlite.prepare('SELECT before_json, after_json FROM publication_records').get() as { before_json: string; after_json: string };
  assert.deepEqual(JSON.parse(receipt.before_json)[0], { stableId: 'exercise:box-squat', field: 'guides', value: '[]' });
  assert.deepEqual(JSON.parse(receipt.after_json)[0], { stableId: 'exercise:box-squat', field: 'guides', value: '["squat","cars"]' });

  await publishLibraryChanges(db, 'test', [await guidesOperation(db, 'exercise:box-squat', [])]);
  assert.deepEqual(guideRows(sqlite, 1), []);
  assert.equal((await readLibrarySnapshot(db)).version, before.version, 'an Exercise with no Guide Links hashes as it did before Guide Links existed');
});

test('a stale Guide Link baseline is a Publication Conflict and writes nothing', async (t) => {
  registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES);
  t.after(() => resetDashboardGuides());
  const { sqlite, db } = fixture();
  const stale = await guidesOperation(db, 'exercise:box-squat', ['squat']);
  await publishLibraryChanges(db, 'test', [await guidesOperation(db, 'exercise:box-squat', ['cars'])]);
  const fresh = await readLibrarySnapshot(db);
  await assert.rejects(
    publishLibraryChanges(db, 'test', [{ ...stale, baselineVersion: fresh.version }]),
    (error) => error instanceof PublicationConflict && /production value changed/.test(error.message),
  );
  assert.deepEqual(guideRows(sqlite, 1), ['cars']);
});

test('publication refuses a Guide that cannot be linked even past the route schema', async (t) => {
  registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES);
  t.after(() => resetDashboardGuides());
  const { sqlite, db } = fixture();
  await assert.rejects(
    publishLibraryChanges(db, 'test', [await guidesOperation(db, 'exercise:box-squat', ['install'])]),
    (error) => error instanceof PublicationConflict && /Guide Links/.test(error.message),
  );
  assert.deepEqual(guideRows(sqlite, 1), []);
});

test('an Exercise Merge carries Guide Links to the survivor after its own', async (t) => {
  registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES);
  t.after(() => resetDashboardGuides());
  const { sqlite, db } = fixture();
  await publishLibraryChanges(db, 'test', [
    await guidesOperation(db, 'exercise:box-squat', ['squat']),
  ]);
  await publishLibraryChanges(db, 'test', [
    await guidesOperation(db, 'exercise:goblet-squat', ['cars', 'squat']),
  ]);
  const snapshot = await readLibrarySnapshot(db);
  const survivor = snapshot.exercises.find((exercise) => exercise.stableId === 'exercise:box-squat')!;
  const losing = snapshot.exercises.find((exercise) => exercise.stableId === 'exercise:goblet-squat')!;
  await publishLibraryChanges(db, 'test', [{
    stableId: survivor.stableId,
    field: 'exerciseMerge',
    baselineValue: duplicateEvidenceFingerprint(survivor, losing)!,
    proposedValue: { survivorStableId: survivor.stableId, losingStableId: losing.stableId, primaryDemoSourceStableId: '' },
    baselineVersion: snapshot.version,
  }]);
  assert.deepEqual(guideRows(sqlite, 1), ['squat', 'cars']);
  assert.deepEqual(guideRows(sqlite, 2), ['cars', 'squat'], 'the merged-away Exercise keeps its own, as it keeps its Modalities');
});

test('Coach OS stages, batches and translates a guides change for the publish route', (t) => {
  registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES);
  t.after(() => resetDashboardGuides());
  const staged = parseStoredLibraryChange({ stableId: 'exercise:box-squat', field: 'guides', baselineValue: '[]', proposedValue: '["squat"]', baselineVersion: 'v1' });
  assert.equal(libraryChangeOperationSchema.safeParse({ ...staged, proposedValue: '["install"]' }).success, false);
  const lifecycle = libraryChangeOperationSchema.parse({ stableId: 'exercise:box-squat', field: 'lifecycle', baselineValue: 'false', proposedValue: 'true', baselineVersion: 'v1' });
  const { operations, automaticallyIncluded } = publicationDependencyClosure([staged, lifecycle], [lifecycle]);
  assert.deepEqual(operations.map((operation) => operation.field).sort(), ['guides', 'lifecycle'], 'restoring an Exercise publishes its staged Guide Links with it');
  assert.ok(automaticallyIncluded.has('exercise:box-squat:guides'));
  const translated = productionOperation(staged);
  assert.deepEqual(translated, staged, 'a guides change crosses to production unchanged');
  assert.ok(libraryPublicationRequestSchema.safeParse({ operations: operations.map(productionOperation) }).success, 'and the publish route accepts the batch');
});

test('Coach OS rebases a guides change and flags a conflicting production change', (t) => {
  registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES);
  t.after(() => resetDashboardGuides());
  const exercise = { sourceId: 1, stableId: 'exercise:box-squat', canonicalName: 'Box Squat', isActive: true, primaryDemo: null, media: [], tags: [], modalities: [], aliases: [], historicalPrescriptionCount: 0, directAssignmentCount: 0, malformedLegacyFields: [] };
  const snapshot = (guides?: string[]) => parseLibraryBaselineSnapshot({ version: 'v2', exercises: [guides ? { ...exercise, guides } : exercise], vocabulary: [], resolutions: [], unresolvedPrescriptions: [] });
  const change = parseStoredLibraryChange({ stableId: 'exercise:box-squat', field: 'guides', baselineValue: '[]', proposedValue: '["squat"]', baselineVersion: 'v1' });

  assert.equal(productionValueForChange(snapshot(), change), '[]', 'a deployment older than Guide Links reads as none');
  assert.deepEqual(rebaseLibraryChange(snapshot([]), change), { conflict: false, baselineValue: '[]', baselineMediaAssetStableId: undefined, baselineThumbnailTimeSeconds: undefined, baselineVersion: 'v2' });
  const conflicted = rebaseLibraryChange(snapshot(['cars']), change);
  assert.equal(conflicted.conflict, true);
  assert.equal(conflicted.baselineVersion, 'v1');
});

test('parseStoredLibraryChange tolerates retired guide slugs while live staging rejects them', (t) => {
  resetDashboardGuides();
  t.after(() => resetDashboardGuides());
  const retired = {
    stableId: 'exercise:box-squat',
    field: 'guides' as const,
    baselineValue: '[]',
    proposedValue: '["retired-guide"]',
    baselineVersion: 'v1',
  };
  assert.equal(parseStoredLibraryChange(retired).proposedValue, '["retired-guide"]');
  assert.equal(libraryChangeOperationSchema.safeParse(retired).success, false);
});
