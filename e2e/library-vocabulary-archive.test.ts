import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { PublicationConflict, publishLibraryChanges, type LibraryPublicationOperation } from '../src/lib/libraryPublication';
import { readLibrarySnapshot, type LibrarySnapshot } from '../src/lib/librarySnapshot';
import { run } from '../scripts/library-hygiene.mjs';

// Issue #214: production refuses every decision on a canonical vocabulary term
// except one: archiving it once no active Exercise carries it. These tests drive
// the real publication rules over a migrated in-memory SQLite database behind the
// same D1 shim the Media Asset tests use, then run the hygiene script's four
// batches through them end to end.

function migratedDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  return sqlite;
}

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

function seedExercise(sqlite: DatabaseSync, id: number, name: string, { active = true, tags = [] as string[], modalities = [] as string[] } = {}) {
  sqlite.prepare(`INSERT INTO exercises (id, name, tags, modality, default_demo_url, is_active) VALUES (?, ?, '[]', NULL, NULL, ?)`).run(id, name, active ? 1 : 0);
  sqlite.prepare(`INSERT INTO exercise_identities (exercise_id, stable_id) VALUES (?, ?)`).run(id, `exercise:${id}`);
  tags.forEach((stableId, index) => sqlite.prepare(`INSERT INTO exercise_tags (exercise_id, tag_id, display_order) SELECT ?, id, ? FROM tags WHERE stable_id = ?`).run(id, index, stableId));
  modalities.forEach((stableId, index) => sqlite.prepare(`INSERT INTO exercise_modalities (exercise_id, modality_id, display_order) SELECT ?, id, ? FROM modalities WHERE stable_id = ?`).run(id, index, stableId));
}

function seedTerm(sqlite: DatabaseSync, type: 'tag' | 'modality', stableId: string, name: string, status: 'canonical' | 'provisional') {
  const table = type === 'tag' ? 'tags' : 'modalities';
  sqlite.prepare(`INSERT INTO ${table} (stable_id, name, normalized_name, governance_status) VALUES (?, ?, ?, ?)`).run(stableId, name, name.trim().toLowerCase(), status);
}

const rows = (sqlite: DatabaseSync, sql: string, ...params: Binding[]) => sqlite.prepare(sql).all(...params).map((row) => ({ ...row })) as Array<Record<string, unknown>>;
const termStatus = (sqlite: DatabaseSync, table: 'tags' | 'modalities', stableId: string) => (rows(sqlite, `SELECT governance_status AS status FROM ${table} WHERE stable_id = ?`, stableId)[0] as { status: string }).status;

function archive(snapshot: LibrarySnapshot, stableId: string): LibraryPublicationOperation {
  const term = snapshot.vocabulary.find((candidate) => candidate.stableId === stableId)!;
  return { stableId, field: 'vocabulary', baselineValue: JSON.stringify(term), proposedValue: JSON.stringify({ action: 'archive', term }), baselineVersion: snapshot.version };
}

function vocabularyDecision(snapshot: LibrarySnapshot, stableId: string, decision: Record<string, unknown>): LibraryPublicationOperation {
  const term = snapshot.vocabulary.find((candidate) => candidate.stableId === stableId)!;
  return { stableId, field: 'vocabulary', baselineValue: JSON.stringify(term), proposedValue: JSON.stringify({ term, ...decision }), baselineVersion: snapshot.version };
}

const REFUSED = (error: unknown) => error instanceof PublicationConflict && error.message === 'Only the current Provisional Term can be resolved';

function vocabularyFixture() {
  const sqlite = migratedDatabase();
  seedTerm(sqlite, 'tag', 'tag:retired', 'Retired Marker', 'canonical');
  seedTerm(sqlite, 'tag', 'tag:in-use', 'In Use', 'canonical');
  seedTerm(sqlite, 'tag', 'tag:draft', 'Draft Marker', 'provisional');
  seedTerm(sqlite, 'modality', 'modality:old', 'Old Modality', 'canonical');
  seedTerm(sqlite, 'modality', 'modality:busy', 'Busy Modality', 'canonical');
  seedExercise(sqlite, 1, 'Active Carrier', { tags: ['tag:in-use', 'tag:draft'], modalities: ['modality:busy'] });
  // Only an inactive Exercise (a merged loser, say) still carries the retired terms.
  seedExercise(sqlite, 2, 'Inactive Carrier', { active: false, tags: ['tag:retired'], modalities: ['modality:old'] });
  return { sqlite, db: d1(sqlite) };
}

test('a canonical Tag no active Exercise carries can be archived, which detaches the inactive carriers', async () => {
  const { sqlite, db } = vocabularyFixture();
  const snapshot = await readLibrarySnapshot(db);
  assert.equal(snapshot.exercises.find((exercise) => exercise.stableId === 'exercise:2')!.tags.length, 1);
  const published = await publishLibraryChanges(db, 'test', [archive(snapshot, 'tag:retired')]);
  assert.equal(termStatus(sqlite, 'tags', 'tag:retired'), 'archived');
  assert.deepEqual(rows(sqlite, `SELECT 1 FROM exercise_tags WHERE tag_id = (SELECT id FROM tags WHERE stable_id = 'tag:retired')`), []);
  assert.equal(published.snapshot.vocabulary.find((term) => term.stableId === 'tag:retired')!.governanceStatus, 'archived');
  assert.equal(rows(sqlite, 'SELECT COUNT(*) AS count FROM publication_records')[0].count, 1);
});

test('a canonical Modality no active Exercise carries can be archived the same way', async () => {
  const { sqlite, db } = vocabularyFixture();
  await publishLibraryChanges(db, 'test', [archive(await readLibrarySnapshot(db), 'modality:old')]);
  assert.equal(termStatus(sqlite, 'modalities', 'modality:old'), 'archived');
  assert.deepEqual(rows(sqlite, `SELECT 1 FROM exercise_modalities WHERE modality_id = (SELECT id FROM modalities WHERE stable_id = 'modality:old')`), []);
});

test('a canonical term an active Exercise still carries is refused, and nothing is applied', async () => {
  const { sqlite, db } = vocabularyFixture();
  const snapshot = await readLibrarySnapshot(db);
  await assert.rejects(publishLibraryChanges(db, 'test', [archive(snapshot, 'tag:in-use')]), REFUSED);
  await assert.rejects(publishLibraryChanges(db, 'test', [archive(snapshot, 'modality:busy')]), REFUSED);
  // Not even in the same batch as the operation that clears the last carrier: the committed state decides.
  await assert.rejects(publishLibraryChanges(db, 'test', [
    { stableId: 'exercise:1', field: 'tags', baselineValue: JSON.stringify(['tag:in-use', 'tag:draft']), proposedValue: JSON.stringify(['tag:draft']), baselineVersion: snapshot.version },
    archive(snapshot, 'tag:in-use'),
  ]), REFUSED);
  assert.equal(termStatus(sqlite, 'tags', 'tag:in-use'), 'canonical');
  assert.equal(rows(sqlite, 'SELECT COUNT(*) AS count FROM exercise_tags WHERE exercise_id = 1')[0].count, 2);
  assert.equal(rows(sqlite, 'SELECT COUNT(*) AS count FROM publication_records')[0].count, 0);
});

test('every other decision on a canonical term stays refused, even with no carriers', async () => {
  const { sqlite, db } = vocabularyFixture();
  const snapshot = await readLibrarySnapshot(db);
  for (const decision of [
    { action: 'keep' },
    { action: 'rename', name: 'Renamed Marker' },
    { action: 'merge', targetStableId: 'tag:in-use' },
    { action: 'reclassify', targetType: 'modality' },
  ]) {
    await assert.rejects(publishLibraryChanges(db, 'test', [vocabularyDecision(snapshot, 'tag:retired', decision)]), REFUSED, decision.action);
  }
  assert.equal(termStatus(sqlite, 'tags', 'tag:retired'), 'canonical');
});

test('an archived term cannot be archived again, and a Provisional Term still archives while carried', async () => {
  const { sqlite, db } = vocabularyFixture();
  await publishLibraryChanges(db, 'test', [archive(await readLibrarySnapshot(db), 'tag:retired')]);
  const snapshot = await readLibrarySnapshot(db);
  await assert.rejects(publishLibraryChanges(db, 'test', [archive(snapshot, 'tag:retired')]), REFUSED);
  await publishLibraryChanges(db, 'test', [archive(snapshot, 'tag:draft')]);
  assert.equal(termStatus(sqlite, 'tags', 'tag:draft'), 'archived');
  assert.deepEqual(rows(sqlite, `SELECT tags.stable_id AS stableId FROM exercise_tags JOIN tags ON tags.id = exercise_tags.tag_id WHERE exercise_id = 1`), [{ stableId: 'tag:in-use' }]);
});

// --- the hygiene script against the real publication rules -----------------

test('the hygiene script publishes merges, renames, tag changes and the archive through the real publication rules', async (t) => {
  const sqlite = migratedDatabase();
  for (const [stableId, name] of [['tag:instructional', 'Instructional'], ['tag:core', 'Core'], ['tag:shoulders', 'Shoulders']]) seedTerm(sqlite, 'tag', stableId, name, 'canonical');
  seedExercise(sqlite, 12, 'Sumo Wall Sit to Hip Thrust', { tags: ['tag:core'] });
  seedExercise(sqlite, 1617, 'Sumo Wall Sit To Hip Thrust', { tags: ['tag:instructional', 'tag:shoulders'] });
  seedExercise(sqlite, 1625, 'Db Swing Lock Offs', { tags: ['tag:instructional', 'tag:core'] });
  // These two share no name, demo or stem; only their identical Tag and Modality classification ties them together, which is evidence enough.
  seedTerm(sqlite, 'modality', 'modality:bodyweight', 'Bodyweight', 'canonical');
  seedExercise(sqlite, 1651, 'Hamstring Curls (Instruct)', { tags: ['tag:instructional'], modalities: ['modality:bodyweight'] });
  seedExercise(sqlite, 1700, 'Hamstring Curls Captioneds (Instruct)', { tags: ['tag:instructional'], modalities: ['modality:bodyweight'] });
  const db = d1(sqlite);

  const directory = mkdtempSync(path.join(os.tmpdir(), 'library-hygiene-server-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const decisionsPath = path.join(directory, 'decisions.json');
  writeFileSync(decisionsPath, JSON.stringify({
    label: 'server',
    merges: [
      { survivor: 'exercise:12', survivorName: 'Sumo Wall Sit to Hip Thrust', loser: 'exercise:1617', loserName: 'Sumo Wall Sit To Hip Thrust', primaryDemoSource: '' },
      { survivor: 'exercise:1651', survivorName: 'Hamstring Curls (Instruct)', loser: 'exercise:1700', loserName: 'Hamstring Curls Captioneds (Instruct)', primaryDemoSource: '' },
    ],
    renames: [
      { stableId: 'exercise:1625', from: 'Db Swing Lock Offs', to: 'DB Swing Lock Offs' },
      { stableId: 'exercise:1651', from: 'Hamstring Curls (Instruct)', to: 'Hamstring Curls' },
    ],
    tags: [{ stableId: 'exercise:1625', add: ['Shoulders'] }],
    dropTagFromAllCarriers: ['Instructional'],
    archiveTags: ['Instructional'],
  }));

  const posts: string[] = [];
  const fetchImplementation = async (_url: string, init: { method?: string; body?: string } = {}) => {
    if (!init.method || init.method === 'GET') return Response.json(await readLibrarySnapshot(db));
    const { operations } = JSON.parse(init.body!) as { operations: LibraryPublicationOperation[] };
    posts.push([...new Set(operations.map((operation) => operation.field))].join(','));
    try {
      return Response.json({ status: 'published', ...(await publishLibraryChanges(db, 'test', operations)) });
    } catch (error) {
      if (error instanceof PublicationConflict) return Response.json({ error: error.message, code: 'publication_conflict' }, { status: 409 });
      throw error;
    }
  };
  const output: string[] = [];
  const previousExitCode = process.exitCode;
  await run(['--decisions', decisionsPath, '--execute'], {
    environment: { COACH_OS_LIBRARY_API_URL: 'https://library.example.com', COACH_OS_SERVICE_ID: 'id', COACH_OS_SERVICE_SECRET: 'secret' },
    fetchImplementation: fetchImplementation as unknown as typeof fetch,
    backupRoot: path.join(directory, 'backups'), outputRoot: path.join(directory, 'out'), stdout: (text: string) => output.push(text),
  });
  assert.equal(process.exitCode, previousExitCode, output.join(''));

  assert.deepEqual(posts, ['exerciseMerge', 'canonicalName', 'tags', 'vocabulary']);
  const snapshot = await readLibrarySnapshot(db);
  const byId = (stableId: string) => snapshot.exercises.find((exercise) => exercise.stableId === stableId)!;
  assert.deepEqual([byId('exercise:1617').isActive, byId('exercise:1700').isActive], [false, false]);
  assert.deepEqual(byId('exercise:12').aliases, ['Sumo Wall Sit To Hip Thrust']);
  assert.equal(byId('exercise:1651').canonicalName, 'Hamstring Curls');
  assert.deepEqual(byId('exercise:1651').aliases.sort(), ['Hamstring Curls (Instruct)', 'Hamstring Curls Captioneds (Instruct)']);
  assert.equal(byId('exercise:1625').canonicalName, 'DB Swing Lock Offs');
  assert.deepEqual(byId('exercise:1625').aliases, ['Db Swing Lock Offs']);
  assert.deepEqual(byId('exercise:1625').tags.map((term) => term.name), ['Core', 'Shoulders']);
  assert.deepEqual(byId('exercise:12').tags.map((term) => term.name), ['Core', 'Shoulders']);
  assert.deepEqual(byId('exercise:1651').tags, []);
  assert.equal(snapshot.vocabulary.find((term) => term.name === 'Instructional')!.governanceStatus, 'archived');
  assert.deepEqual(rows(sqlite, `SELECT 1 FROM exercise_tags WHERE tag_id = (SELECT id FROM tags WHERE stable_id = 'tag:instructional')`), []);

  // A second run finds nothing left to do: every decision is skipped as already applied, none is forced.
  const again: string[] = [];
  await run(['--decisions', decisionsPath, '--execute'], {
    environment: { COACH_OS_LIBRARY_API_URL: 'https://library.example.com', COACH_OS_SERVICE_ID: 'id', COACH_OS_SERVICE_SECRET: 'secret' },
    fetchImplementation: fetchImplementation as unknown as typeof fetch,
    backupRoot: path.join(directory, 'backups'), outputRoot: path.join(directory, 'out'), stdout: (text: string) => again.push(text),
  });
  assert.deepEqual(posts, ['exerciseMerge', 'canonicalName', 'tags', 'vocabulary'], again.join(''));
});
