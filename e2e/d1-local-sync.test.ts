import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildSyncSql, insertStatements, isSyncedTable, sqlLiteral, type Trigger } from '../src/scripts/d1-sync-sql';

/** `npm run db:pull` SQL, applied to the real local schema the way D1 applies a file. */

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationsDir = path.join(rootDir, 'db/migrations');

function localSchema() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = on;');
  db.exec(readFileSync(path.join(rootDir, 'db/schema.sql'), 'utf-8'));
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(path.join(migrationsDir, file), 'utf-8'));
  }
  return db;
}

const triggersOf = (db: DatabaseSync) =>
  db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Trigger[];

test('sqlLiteral escapes quotes and keeps nulls and numbers', () => {
  assert.equal(sqlLiteral(null), 'NULL');
  assert.equal(sqlLiteral(undefined), 'NULL');
  assert.equal(sqlLiteral(0), '0');
  assert.equal(sqlLiteral(1.5), '1.5');
  assert.equal(sqlLiteral("O'Brien's"), "'O''Brien''s'");
  assert.equal(sqlLiteral('NULL'), "'NULL'");
  assert.throws(() => sqlLiteral({ nested: true }));
});

test('insertStatements copies every column the row has', () => {
  assert.deepEqual(
    insertStatements('client_resources', { id: 7, stable_id: 'abc', description: null }, () => 1),
    [`INSERT INTO "client_resources" ("id", "stable_id", "description") VALUES (7, 'abc', NULL);`],
  );
});

test('internal and excluded tables are not synced', () => {
  for (const name of ['d1_migrations', 'sqlite_sequence', '_cf_KV', 'push_subscriptions', 'intake_links']) {
    assert.equal(isSyncedTable(name), false, name);
  }
  assert.equal(isSyncedTable('client_resources'), true);
});

test('the sync replaces local rows verbatim, keeps stable_id, and restores triggers', () => {
  const db = localSchema();
  db.exec(`INSERT INTO client_resources (id, client_email, title, type, url) VALUES (1, 'stale@example.com', 'Stale', 'link', 'https://stale')`);
  const triggers = triggersOf(db);

  const resource = {
    id: 42,
    client_email: 'client@example.com',
    title: "Coach's \"best\" drill; part 1",
    type: 'video',
    url: "https://example.com/?q='x'",
    description: null,
    created_at: 1_700_000_000,
    stable_id: '0f8fad5b-d9cb-469f-a165-70867728950e',
  };
  const exercise = { id: 5, name: "Farmer's carry", tags: '[]', modality: null, default_demo_url: null, is_active: 1, updated_at: 1_700_000_000 };
  const media = { id: 9, exercise_id: 5, media_type: 'external', url: 'https://example.com/a.jpg' };
  const details = { exercise_media_id: 9, stable_id: 'exercise-media:production-9' };
  const sql = buildSyncSql(
    [
      { name: 'client_resources', rows: [resource] },
      // Children before parents: foreign keys are checked at commit.
      { name: 'exercise_media_details', rows: [details] },
      { name: 'exercise_media', rows: [media] },
      { name: 'exercises', rows: [exercise] },
    ],
    triggers,
  );

  // D1 applies a --file in one transaction.
  db.exec('BEGIN');
  db.exec(sql);
  db.exec('COMMIT');

  assert.deepEqual({ ...db.prepare('SELECT * FROM client_resources').get() }, resource);
  // No trigger fired: exercise_media did not get a generated details row.
  assert.deepEqual(
    db.prepare('SELECT exercise_media_id, stable_id FROM exercise_media_details').all().map((row) => ({ ...row })),
    [details],
  );
  assert.deepEqual(triggersOf(db), triggers);

  db.exec(`INSERT INTO client_resources (id, client_email, title, type, url) VALUES (43, 'new@example.com', 'New', 'link', 'https://new')`);
  const generated = db.prepare('SELECT stable_id FROM client_resources WHERE id = 43').get();
  assert.match(String(generated?.stable_id), /^[0-9a-f-]{36}$/, 'restored trigger still assigns stable_id');
});

test('a failed sync leaves local D1 and its triggers as they were', () => {
  const db = localSchema();
  const triggers = triggersOf(db);
  const sql = buildSyncSql([{ name: 'exercise_aliases', rows: [{ exercise_id: 999, alias: 'x', normalized_alias: 'x' }] }], triggers);
  db.exec('BEGIN');
  db.exec(sql);
  assert.throws(() => db.exec('COMMIT'), /FOREIGN KEY/);
  db.exec('ROLLBACK');
  assert.deepEqual(triggersOf(db), triggers);
});

test('values too long for one D1 statement are copied whole', () => {
  const db = localSchema();
  // Quotes and astral characters across every piece boundary.
  const data = JSON.stringify({ weeks: Array.from({ length: 4_000 }, (_, i) => ({ note: `Coach's 💪 week ${i}` })) });
  const before = JSON.stringify({ text: "it's".repeat(5_000) });
  const sql = buildSyncSql(
    [
      { name: 'client_plans', rows: [{ email: 'client@example.com', data, updated_at: 1 }] },
      // CHECK (json_valid(...)) columns must see the whole value at insert.
      { name: 'publication_records', rows: [{ id: 'p1', actor_identity: 'coach', baseline_version: 'v1', operations_json: '[]', before_json: before, after_json: '{}', created_at: 1 }] },
    ],
    triggersOf(db),
  );
  assert.ok(data.length > 100_000);
  for (const line of sql.split('\n')) assert.ok(Buffer.byteLength(line) < 100_000, `statement of ${Buffer.byteLength(line)} bytes`);

  db.exec('BEGIN');
  db.exec(sql);
  db.exec('COMMIT');

  assert.equal(db.prepare('SELECT data FROM client_plans').get()?.data, data);
  assert.equal(db.prepare('SELECT before_json FROM publication_records').get()?.before_json, before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'db_pull_values'").get()?.n, 0);
});
