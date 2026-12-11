import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { toD1Import } from '../scripts/d1-import-sql.mjs';

// The shape `wrangler d1 export` writes: one statement per line, newlines in
// strings folded into replace(..., '\n', char(10)).
const plan = JSON.stringify({ note: "Bob's plan — ünïcode 🏋️", days: 'x'.repeat(300_000) });
const message = "line one\\nit's line two";
const exportSql = [
  'PRAGMA defer_foreign_keys=TRUE;',
  'CREATE TABLE client_plans (email TEXT PRIMARY KEY, data TEXT, updated_at TEXT);',
  'CREATE TABLE feedback (id INTEGER PRIMARY KEY, message TEXT);',
  `INSERT INTO "client_plans" ("email","data","updated_at") VALUES('bob@example.com','${plan.replaceAll("'", "''")}','2026-11-16');`,
  `INSERT INTO "client_plans" ("email","data","updated_at") VALUES('ann@example.com',replace('${plan.replaceAll("'", "''")}\\n','\\n',char(10)),NULL);`,
  `INSERT INTO "feedback" ("id","message") VALUES(1,replace('${message.replaceAll("'", "''")}','\\n',char(10)));`,
  '',
].join('\n');

const load = (sql) => {
  const database = new DatabaseSync(':memory:');
  database.exec(sql);
  return database;
};

test('oversized INSERTs become D1-sized statements that restore the same rows', () => {
  const converted = toD1Import(exportSql);
  for (const line of converted.split('\n')) assert.ok(Buffer.byteLength(line) <= 90_000);

  const original = load(exportSql);
  const restored = load(converted);
  const rows = (database) => database.prepare('SELECT * FROM client_plans ORDER BY email').all();
  assert.deepEqual(rows(restored), rows(original));
  assert.equal(rows(restored)[0].data, `${plan}\n`);
  assert.deepEqual(
    restored.prepare('SELECT message FROM feedback').get(),
    original.prepare('SELECT message FROM feedback').get(),
  );
  assert.equal(restored.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = '_d1_import_chunks'").get().n, 0);
});

test('an export with no oversized statement passes through unchanged', () => {
  const small = 'CREATE TABLE t (v TEXT);\nINSERT INTO "t" ("v") VALUES(\'a\');\n';
  assert.equal(toD1Import(small), small);
});
