import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { D1Database } from '@cloudflare/workers-types';
import { publishLibraryChanges, PublicationConflict } from '../src/lib/libraryPublication';
import { readLibrarySnapshot } from '../src/lib/librarySnapshot';

type Binding = string | number | null;

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  sqlite.exec(`
    INSERT INTO exercises(id,name) VALUES(1,'Goblet Squat'),(2,'Romanian Deadlift');
    INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:squat'),(2,'exercise:rdl');
  `);
  const statement = (sql: string, params: Binding[] = []) => ({
    bind: (...values: Binding[]) => statement(sql, values),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } }),
  });
  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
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

async function rename(db: D1Database, stableId: string, to: string, actor = 'coach@example.com') {
  const snapshot = await readLibrarySnapshot(db);
  const exercise = snapshot.exercises.find((candidate) => candidate.stableId === stableId)!;
  return publishLibraryChanges(db, actor, [{ stableId, field: 'canonicalName', baselineValue: exercise.canonicalName, proposedValue: to, baselineVersion: snapshot.version }]);
}

const name = (sqlite: DatabaseSync, id = 1) => sqlite.prepare('SELECT name FROM exercises WHERE id = ?').get(id)?.name;
const aliases = (sqlite: DatabaseSync, id = 1) => sqlite.prepare('SELECT alias FROM exercise_aliases WHERE exercise_id = ? ORDER BY id').all(id).map((row) => row.alias);
const receiptCount = (sqlite: DatabaseSync) => sqlite.prepare('SELECT count(*) AS n FROM publication_records').get()?.n;

test('A to B, B to A, then A to B again succeeds and keeps one alias per historical name', async () => {
  const { sqlite, db } = fixture();
  await rename(db, 'exercise:squat', 'Front Squat');
  await rename(db, 'exercise:squat', 'Goblet Squat');
  await rename(db, 'exercise:squat', 'Front Squat');
  assert.equal(name(sqlite), 'Front Squat');
  assert.deepEqual(aliases(sqlite), ['Goblet Squat', 'Front Squat']);
  assert.equal(receiptCount(sqlite), 3);
});

test('A to B, B to A, then A to C succeeds', async () => {
  const { sqlite, db } = fixture();
  await rename(db, 'exercise:squat', 'Front Squat');
  await rename(db, 'exercise:squat', 'Goblet Squat');
  await rename(db, 'exercise:squat', 'Zercher Squat');
  assert.equal(name(sqlite), 'Zercher Squat');
  assert.deepEqual(aliases(sqlite), ['Goblet Squat', 'Front Squat']);
});

test('a rename whose former name already exists as a same-exercise alias in another casing reuses it', async () => {
  const { sqlite, db } = fixture();
  sqlite.prepare('INSERT INTO exercise_aliases(exercise_id, alias, normalized_alias) VALUES(1, ?, ?)').run('  GOBLET squat ', 'goblet squat');
  await rename(db, 'exercise:squat', 'Front Squat');
  assert.equal(name(sqlite), 'Front Squat');
  assert.deepEqual(aliases(sqlite), ['  GOBLET squat ']);
});

test('a rename that only changes casing keeps one alias and succeeds repeatedly', async () => {
  const { sqlite, db } = fixture();
  await rename(db, 'exercise:squat', 'GOBLET SQUAT');
  await rename(db, 'exercise:squat', 'Goblet Squat');
  await rename(db, 'exercise:squat', 'GOBLET SQUAT');
  assert.equal(name(sqlite), 'GOBLET SQUAT');
  assert.equal(aliases(sqlite).length, 1);
});

test('a former name that is another exercise\'s alias is still rejected, with nothing written', async () => {
  const { sqlite, db } = fixture();
  sqlite.prepare('INSERT INTO exercise_aliases(exercise_id, alias, normalized_alias) VALUES(2, ?, ?)').run('Goblet Squat', 'goblet squat');
  await assert.rejects(rename(db, 'exercise:squat', 'Front Squat'), PublicationConflict);
  assert.equal(name(sqlite), 'Goblet Squat');
  assert.equal(receiptCount(sqlite), 0);
  assert.deepEqual(aliases(sqlite), []);
});

test('a new name that is another exercise\'s alias is rejected, with nothing written', async () => {
  const { sqlite, db } = fixture();
  sqlite.prepare('INSERT INTO exercise_aliases(exercise_id, alias, normalized_alias) VALUES(2, ?, ?)').run('RDL', 'rdl');
  await assert.rejects(rename(db, 'exercise:squat', ' rdl '), PublicationConflict);
  assert.equal(name(sqlite), 'Goblet Squat');
  assert.equal(receiptCount(sqlite), 0);
});

test('a new name matching another exercise canonical name is still rejected', async () => {
  const { sqlite, db } = fixture();
  await assert.rejects(rename(db, 'exercise:squat', 'romanian deadlift'), PublicationConflict);
  assert.equal(name(sqlite), 'Goblet Squat');
});

test('receipts record each true before and after name and support reversal from the receipt', async () => {
  const { sqlite, db } = fixture();
  await rename(db, 'exercise:squat', 'Front Squat');
  await rename(db, 'exercise:squat', 'Goblet Squat');
  const records = sqlite.prepare('SELECT before_json, after_json FROM publication_records ORDER BY rowid').all() as { before_json: string; after_json: string }[];
  assert.deepEqual(records.map((record) => [JSON.parse(record.before_json)[0].value, JSON.parse(record.after_json)[0].value]), [['Goblet Squat', 'Front Squat'], ['Front Squat', 'Goblet Squat']]);
  // Reverse the second receipt (Front Squat is restored), then the first (Goblet Squat is restored): both reversals reuse aliases.
  await rename(db, 'exercise:squat', JSON.parse(records[1].before_json)[0].value);
  await rename(db, 'exercise:squat', JSON.parse(records[0].before_json)[0].value);
  assert.equal(name(sqlite), 'Goblet Squat');
  assert.deepEqual(aliases(sqlite), ['Goblet Squat', 'Front Squat']);
  assert.equal(receiptCount(sqlite), 4);
});

test('identity and historical prescription resolution survive repeated renames', async () => {
  const { sqlite, db } = fixture();
  await rename(db, 'exercise:squat', 'Front Squat');
  await rename(db, 'exercise:squat', 'Goblet Squat');
  const snapshot = await readLibrarySnapshot(db);
  const squat = snapshot.exercises.find((exercise) => exercise.stableId === 'exercise:squat')!;
  assert.equal(squat.sourceId, 1);
  assert.deepEqual([...squat.aliases].sort(), ['Front Squat', 'Goblet Squat']);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM exercise_aliases').get()?.n, 2);
});
