import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { D1Database } from '@cloudflare/workers-types';
import { publishLibraryChanges, PublicationConflict, type LibraryPublicationOperation } from '../src/lib/libraryPublication';
import { readLibrarySnapshot } from '../src/lib/librarySnapshot';

type Binding = string | number | null;
type Hooks = { beforeBatch?: (sql: string[]) => Promise<void> };

/** Production schema and every migration on SQLite, with D1's serialised-batch semantics. */
function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  sqlite.exec(`
    INSERT INTO exercises(id,name) VALUES(1,'Goblet Squat'),(2,'Romanian Deadlift');
    INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:squat'),(2,'exercise:rdl');
    INSERT INTO tags(id,name,normalized_name,governance_status,stable_id) VALUES(1,'Legs','legs','canonical','tag:legs'),(2,'Hinge','hinge','canonical','tag:hinge'),(3,'Core','core','canonical','tag:core');
  `);
  const hooks: Hooks = {};
  const statement = (sql: string, params: Binding[] = []) => ({
    sql,
    bind: (...values: Binding[]) => statement(sql, values),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => {
      const { changes } = sqlite.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(changes) } };
    },
  });
  // D1 executes one batch at a time; model that so a barrier cannot interleave BEGIN/COMMIT.
  let queue: Promise<unknown> = Promise.resolve();
  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<ReturnType<typeof statement>>) => {
      await hooks.beforeBatch?.(statements.map((item) => item.sql));
      const run = async () => {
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
      };
      const result = queue.then(run, run);
      queue = result.catch(() => undefined);
      return result;
    },
  } as unknown as D1Database;
  return { sqlite, db, hooks };
}

function tagsOperation(baselineVersion: string, baselineValue: string, proposed: string[]): LibraryPublicationOperation {
  return { stableId: 'exercise:squat', field: 'tags', baselineValue, proposedValue: JSON.stringify(proposed), baselineVersion };
}

async function baseline(db: D1Database) {
  const snapshot = await readLibrarySnapshot(db);
  const squat = snapshot.exercises.find((exercise) => exercise.stableId === 'exercise:squat')!;
  return { snapshot, version: snapshot.version, tags: JSON.stringify(squat.tags.map((term) => term.stableId)), name: squat.canonicalName };
}

const tagIds = (sqlite: DatabaseSync, exerciseId = 1) => sqlite.prepare('SELECT tags.stable_id AS id FROM exercise_tags JOIN tags ON tags.id = tag_id WHERE exercise_id = ? ORDER BY display_order').all(exerciseId).map((row) => row.id);
const receipts = (sqlite: DatabaseSync) => sqlite.prepare('SELECT * FROM publication_records ORDER BY rowid').all() as Array<{ id: string; before_json: string; after_json: string; baseline_version: string }>;

/**
 * Exactly one of two racing writers commits. The barrier releases both at
 * once, so which one reaches the serialised batch first is scheduling, not a
 * rule the code promises; the assertions follow the winner.
 */
function oneWinner(results: PromiseSettledResult<{ publicationId: string }>[]) {
  const statuses = results.map((result) => result.status);
  assert.deepEqual([...statuses].sort(), ['fulfilled', 'rejected'], 'exactly one writer wins');
  const winnerIndex = statuses.indexOf('fulfilled');
  const loser = results[1 - winnerIndex] as PromiseRejectedResult;
  assert.ok(loser.reason instanceof PublicationConflict, 'the losing writer must receive a conflict');
  return { winnerIndex, winner: results[winnerIndex] as PromiseFulfilledResult<{ publicationId: string }> };
}

/** Holds every writer just before its batch until `count` of them have validated a baseline. */
function barrier(hooks: Hooks, count: number) {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>((resolve) => { release = resolve; });
  hooks.beforeBatch = async () => { if (++arrived >= count) release(); await open; };
}

test('two writers validating the same baseline: the loser commits nothing and writes no receipt (first creation)', async () => {
  const f = fixture();
  const base = await baseline(f.db);
  assert.equal(receipts(f.sqlite).length, 0);
  barrier(f.hooks, 2);
  const results = await Promise.allSettled([
    publishLibraryChanges(f.db, 'a@example.com', [tagsOperation(base.version, base.tags, ['tag:legs'])]),
    publishLibraryChanges(f.db, 'b@example.com', [tagsOperation(base.version, base.tags, ['tag:hinge'])]),
  ]);
  const { winnerIndex, winner } = oneWinner(results);
  assert.deepEqual(tagIds(f.sqlite), [winnerIndex === 0 ? 'tag:legs' : 'tag:hinge']);
  const records = receipts(f.sqlite);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, winner.value.publicationId);
});

test('two writers validating the same baseline after earlier publications: exactly one wins', async () => {
  const f = fixture();
  const first = await baseline(f.db);
  await publishLibraryChanges(f.db, 'seed@example.com', [tagsOperation(first.version, first.tags, ['tag:core'])]);
  const base = await baseline(f.db);
  barrier(f.hooks, 2);
  const results = await Promise.allSettled([
    publishLibraryChanges(f.db, 'a@example.com', [tagsOperation(base.version, base.tags, ['tag:legs'])]),
    publishLibraryChanges(f.db, 'b@example.com', [tagsOperation(base.version, base.tags, ['tag:hinge'])]),
  ]);
  const { winnerIndex } = oneWinner(results);
  assert.deepEqual(tagIds(f.sqlite), [winnerIndex === 0 ? 'tag:legs' : 'tag:hinge']);
  const records = receipts(f.sqlite);
  assert.equal(records.length, 2);
  assert.equal(records[1].before_json.includes('tag:core'), true, 'receipt records the true pre-commit value');
});

test('a multi-operation batch loses atomically to a competing writer', async () => {
  const f = fixture();
  const base = await baseline(f.db);
  barrier(f.hooks, 2);
  const results = await Promise.allSettled([
    publishLibraryChanges(f.db, 'a@example.com', [tagsOperation(base.version, base.tags, ['tag:legs'])]),
    publishLibraryChanges(f.db, 'b@example.com', [
      { stableId: 'exercise:rdl', field: 'lifecycle', baselineValue: true, proposedValue: false, baselineVersion: base.version },
      tagsOperation(base.version, base.tags, ['tag:hinge']),
    ]),
  ]);
  const { winnerIndex } = oneWinner(results);
  const rdlActive = f.sqlite.prepare('SELECT is_active FROM exercises WHERE id = 2').get()?.is_active;
  if (winnerIndex === 1) {
    assert.equal(rdlActive, 0, 'a winning batch applies every operation');
    assert.deepEqual(tagIds(f.sqlite), ['tag:hinge']);
  } else {
    assert.equal(rdlActive, 1, 'losing batch must not deactivate the other exercise');
    assert.deepEqual(tagIds(f.sqlite), ['tag:legs']);
  }
  assert.equal(receipts(f.sqlite).length, 1);
});

test('receipt provenance chains actual before-values across fresh baselines; reversal restores them', async () => {
  const f = fixture();
  const one = await baseline(f.db);
  const published = await publishLibraryChanges(f.db, 'a@example.com', [tagsOperation(one.version, one.tags, ['tag:legs'])]);
  const two = await baseline(f.db);
  assert.equal(two.tags, JSON.stringify(['tag:legs']));
  await publishLibraryChanges(f.db, 'b@example.com', [tagsOperation(two.version, two.tags, ['tag:hinge'])]);
  const [first, second] = receipts(f.sqlite);
  assert.equal(JSON.parse(first.before_json)[0].value, one.tags);
  assert.equal(JSON.parse(second.before_json)[0].value, JSON.stringify(['tag:legs']));
  assert.equal(first.id, published.publicationId);
  // Reverse the latest publication from its receipt using the current baseline.
  const three = await baseline(f.db);
  const before = JSON.parse(second.before_json)[0].value as string;
  await publishLibraryChanges(f.db, 'b@example.com', [tagsOperation(three.version, three.tags, JSON.parse(before))]);
  assert.deepEqual(tagIds(f.sqlite), ['tag:legs']);
  assert.equal(receipts(f.sqlite).length, 3);
});

test('a later local edit survives a publication staged before it, which conflicts without a receipt', async () => {
  const f = fixture();
  const base = await baseline(f.db);
  f.sqlite.exec("UPDATE exercises SET name = 'Goblet Squat (local edit)' WHERE id = 1");
  await assert.rejects(
    publishLibraryChanges(f.db, 'a@example.com', [tagsOperation(base.version, base.tags, ['tag:legs'])]),
    PublicationConflict,
  );
  assert.equal(f.sqlite.prepare('SELECT name FROM exercises WHERE id = 1').get()?.name, 'Goblet Squat (local edit)');
  assert.deepEqual(tagIds(f.sqlite), []);
  assert.equal(receipts(f.sqlite).length, 0);
});

test('a direct writer racing in after validation cannot be overwritten by a rename or lifecycle change', async () => {
  for (const mutate of [
    { sql: "UPDATE exercises SET name = 'Raced Name' WHERE id = 1", op: (v: string): LibraryPublicationOperation => ({ stableId: 'exercise:squat', field: 'canonicalName', baselineValue: 'Goblet Squat', proposedValue: 'Front Squat', baselineVersion: v }), check: "SELECT name AS v FROM exercises WHERE id = 1", expected: 'Raced Name' },
    { sql: 'UPDATE exercises SET is_active = 0 WHERE id = 1', op: (v: string): LibraryPublicationOperation => ({ stableId: 'exercise:squat', field: 'lifecycle', baselineValue: true, proposedValue: false, baselineVersion: v }), check: 'SELECT is_active AS v FROM exercises WHERE id = 1', expected: 0 },
  ]) {
    const f = fixture();
    const base = await baseline(f.db);
    f.hooks.beforeBatch = async () => { f.hooks.beforeBatch = undefined; f.sqlite.exec(mutate.sql); };
    await assert.rejects(publishLibraryChanges(f.db, 'a@example.com', [mutate.op(base.version)]), PublicationConflict);
    assert.equal(f.sqlite.prepare(mutate.check).get()?.v, mutate.expected);
    assert.equal(receipts(f.sqlite).length, 0);
    assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM exercise_aliases').get()?.n, 0);
  }
});

test('a lone writer is unaffected by the guard', async () => {
  const f = fixture();
  const base = await baseline(f.db);
  const result = await publishLibraryChanges(f.db, 'a@example.com', [tagsOperation(base.version, base.tags, ['tag:legs', 'tag:core'])]);
  assert.deepEqual(tagIds(f.sqlite), ['tag:legs', 'tag:core']);
  assert.equal(result.snapshot.exercises.find((exercise) => exercise.stableId === 'exercise:squat')!.tags.length, 2);
});
