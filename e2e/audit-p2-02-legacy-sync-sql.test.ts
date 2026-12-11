import assert from 'node:assert/strict';
import test, { after, afterEach, before, beforeEach } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { APIRoute } from 'astro';

/**
 * P2-02: the legacy client-library and client-resources routes (and the
 * client-notes route, removed in #342) wrote request fields into remote SQL text. Synthetic only: a fake `npx`
 * applies whatever SQL it receives to a temporary "remote" SQLite database
 * holding a canary row, `fetch` is replaced, and no network or real Wrangler
 * is reachable.
 */

const root = mkdtempSync(join(tmpdir(), 'audit-p2-02-'));
const fakeBin = join(root, 'bin');
const localPath = join(root, 'coach.db');
const remotePath = join(root, 'remote.db');
const logPath = join(root, 'npx.log');
const CANARY = '{"canary":true}';
const tables = `
  CREATE TABLE client_plans (email TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE exercises (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
  CREATE TABLE client_exercises (
    id INTEGER PRIMARY KEY AUTOINCREMENT, client_email TEXT NOT NULL,
    exercise_id INTEGER NOT NULL REFERENCES exercises(id), assigned_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(client_email, exercise_id)
  );
  CREATE TABLE client_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, client_email TEXT NOT NULL, note_type TEXT NOT NULL,
    content TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE client_resources (
    id INTEGER PRIMARY KEY AUTOINCREMENT, client_email TEXT NOT NULL, title TEXT NOT NULL,
    type TEXT NOT NULL, url TEXT NOT NULL, description TEXT, created_at INTEGER DEFAULT (unixepoch()),
    stable_id TEXT UNIQUE
  );`;
const seed = `
  INSERT INTO client_plans (email, data) VALUES ('canary@example.test', '${CANARY}');
  INSERT INTO exercises (id, name) VALUES (1, 'Synthetic Squat'), (2, 'Synthetic Press');`;

const originalPath = process.env.PATH;
const originalDbName = process.env.PRODUCTION_D1_DATABASE_NAME;
const originalDbId = process.env.PRODUCTION_D1_DATABASE_ID;
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
let library: typeof import('../tools/coach-os/src/pages/api/client-library');
let resources: typeof import('../tools/coach-os/src/pages/api/client-resources');

const withDb = <T>(file: string, run: (db: DatabaseSync) => T) => {
  const db = new DatabaseSync(file);
  try { return run(db); } finally { db.close(); }
};
const all = (file: string, sql: string, ...params: (string | number)[]) =>
  withDb(file, (db) => db.prepare(sql).all(...params).map((row) => ({ ...row })));

before(async () => {
  mkdirSync(fakeBin);
  const fake = join(fakeBin, 'npx');
  writeFileSync(fake, `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_NPX_LOG, JSON.stringify(argv) + '\\n');
if (process.env.FAKE_NPX_FAIL) { console.error('simulated wrangler failure'); process.exit(1); }
const sql = argv.map((a) => a.startsWith('--file=') ? readFileSync(a.slice(7), 'utf8') : a.startsWith('--command=') ? a.slice(10) : null).find((s) => s !== null);
const db = new DatabaseSync(process.env.FAKE_REMOTE_DB);
const results = /^\\s*SELECT/i.test(sql) ? db.prepare(sql).all() : (db.exec(sql), []);
db.close();
console.log(JSON.stringify([{ results, success: true }]));
`);
  chmodSync(fake, 0o755);
  process.env.COACH_OS_DB_PATH = localPath;
  process.env.FAKE_REMOTE_DB = remotePath;
  process.env.FAKE_NPX_LOG = logPath;
  process.env.PATH = fakeBin;
  process.env.PRODUCTION_D1_DATABASE_NAME = 'synthetic-db';
  process.env.PRODUCTION_D1_DATABASE_ID = 'synthetic-db-id';
  withDb(localPath, (db) => db.exec(tables));
  library = await import('../tools/coach-os/src/pages/api/client-library');
  resources = await import('../tools/coach-os/src/pages/api/client-resources');
});

beforeEach(() => {
  for (const file of [localPath, remotePath]) {
    withDb(file, (db) => {
      if (file === remotePath) db.exec(tables.replace(/CREATE TABLE/g, 'CREATE TABLE IF NOT EXISTS'));
      db.exec('DELETE FROM client_exercises; DELETE FROM client_notes; DELETE FROM client_resources; DELETE FROM client_plans; DELETE FROM exercises; DELETE FROM sqlite_sequence;');
      db.exec(seed);
    });
  }
  rmSync(logPath, { force: true });
  process.env.PATH = fakeBin;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.FAKE_NPX_FAIL;
  console.error = () => {};
  globalThis.fetch = (async () => { throw new Error('network is not available in this test'); }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

after(() => {
  process.env.PATH = originalPath;
  if (originalDbName === undefined) delete process.env.PRODUCTION_D1_DATABASE_NAME;
  else process.env.PRODUCTION_D1_DATABASE_NAME = originalDbName;
  if (originalDbId === undefined) delete process.env.PRODUCTION_D1_DATABASE_ID;
  else process.env.PRODUCTION_D1_DATABASE_ID = originalDbId;
  rmSync(root, { recursive: true, force: true });
});

const call = (handler: APIRoute, method: string, body: unknown) =>
  handler({ request: new Request('http://coach-os.test/api/x', { method, body: JSON.stringify(body) }) } as never);
const launches = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').length : 0);
const canaryIntact = () => {
  assert.deepEqual(all(remotePath, 'SELECT email, data FROM client_plans'), [{ email: 'canary@example.test', data: CANARY }], 'a smuggled remote statement changed other data');
  assert.deepEqual(all(localPath, 'SELECT email, data FROM client_plans'), [{ email: 'canary@example.test', data: CANARY }]);
};
const tableCounts = (file: string) => ({
  assigned: all(file, 'SELECT * FROM client_exercises').length,
  notes: all(file, 'SELECT * FROM client_notes').length,
  resources: all(file, 'SELECT * FROM client_resources').length,
});

const smuggled = "1; UPDATE client_plans SET data = 'pwned'; --";
const badIds: unknown[] = [smuggled, '1 OR 1=1', '1abc', '1.5', '01', '0', 0, -1, 1.5, 1e300, true, [1], { valueOf: 1 }, ' 1', '1 ', '+1', '0x1'];

test('assigning an exercise rejects a smuggled statement instead of parsing its numeric prefix', async () => {
  const response = await call(library.POST, 'POST', { email: 'a@example.test', exerciseId: smuggled });
  assert.equal(response.status, 400);
  canaryIntact();
  assert.deepEqual(tableCounts(localPath), { assigned: 0, notes: 0, resources: 0 }, 'nothing may be written locally either');
  assert.equal(launches(), 0, 'the remote must not be contacted');
});

for (const route of ['library POST', 'library DELETE'] as const) {
  test(`${route} rejects every non-canonical exerciseId before touching either database`, async () => {
    for (const exerciseId of badIds) {
      const response = await call(route.endsWith('POST') ? library.POST : library.DELETE, route.split(' ')[1], { email: 'a@example.test', exerciseId });
      assert.equal(response.status, 400, `exerciseId ${JSON.stringify(exerciseId)}`);
    }
    canaryIntact();
    assert.equal(launches(), 0);
  });
}

test('library assignment: quoted email and numeric-string id are written literally to both databases, then removed', async () => {
  const email = "o'brien\"; $(touch x)@example.test";
  for (const exerciseId of [2, '2']) {
    assert.equal((await call(library.POST, 'POST', { email, exerciseId })).status, 200);
  }
  const expected = [{ client_email: email, exercise_id: 2 }];
  assert.deepEqual(all(localPath, 'SELECT client_email, exercise_id FROM client_exercises'), expected);
  assert.deepEqual(all(remotePath, 'SELECT client_email, exercise_id FROM client_exercises'), expected);
  assert.equal((await call(library.DELETE, 'DELETE', { email, exerciseId: '2' })).status, 200);
  assert.equal(tableCounts(localPath).assigned, 0);
  assert.equal(tableCounts(remotePath).assigned, 0);
  canaryIntact();
});

test('library: a remote failure reports 500 and leaves the local assignment unchanged for assign and remove', async () => {
  process.env.FAKE_NPX_FAIL = '1';
  assert.equal((await call(library.POST, 'POST', { email: 'a@example.test', exerciseId: 1 })).status, 500);
  assert.equal(tableCounts(localPath).assigned, 0);
  withDb(localPath, (db) => db.exec("INSERT INTO client_exercises (client_email, exercise_id) VALUES ('a@example.test', 2)"));
  assert.equal((await call(library.DELETE, 'DELETE', { email: 'a@example.test', exerciseId: 2 })).status, 500);
  assert.equal(tableCounts(localPath).assigned, 1);
});

test('resources: malicious ids, types, and fields never reach remote SQL', async () => {
  const base = { email: 'a@example.test', title: 't', type: 'link', url: 'https://example.test', description: 'd' };
  for (const id of badIds.filter((value) => value)) {
    assert.equal((await call(resources.POST, 'POST', { ...base, id })).status, 400, `update id ${JSON.stringify(id)}`);
    assert.equal((await call(resources.DELETE, 'DELETE', { id })).status, 400, `delete id ${JSON.stringify(id)}`);
  }
  for (const type of ["link', 'x', 'y'); UPDATE client_plans SET data='pwned'; --", 'other', 5, null, undefined]) {
    assert.equal((await call(resources.POST, 'POST', { ...base, type })).status, 400, `type ${JSON.stringify(type)}`);
  }
  for (const body of [{ ...base, title: '' }, { ...base, url: 7 }, { ...base, email: undefined }, { ...base, description: { a: 1 } }]) {
    assert.equal((await call(resources.POST, 'POST', body)).status, 400);
  }
  canaryIntact();
  assert.deepEqual(tableCounts(localPath), { assigned: 0, notes: 0, resources: 0 });
  assert.equal(launches(), 0);
});

test('resources: quoted metadata round-trips literally through insert, update, and delete with a numeric-string id', async () => {
  const email = "o'brien@example.test";
  const sample = { title: "'); UPDATE client_plans SET data='pwned'; --", url: "https://example.test/?a='b'&c=\"d\"", description: "it's\nmulti-line" };
  const created = await (await call(resources.POST, 'POST', { email, type: 'video', ...sample })).json() as { id: number };
  const dump = (file: string) => all(file, 'SELECT id, client_email, title, type, url, description FROM client_resources');
  assert.deepEqual(dump(localPath), [{ id: created.id, client_email: email, type: 'video', ...sample }]);
  assert.deepEqual(dump(remotePath), dump(localPath));
  const edited = { title: "x' --", url: "https://example.test/'", description: "'" };
  assert.equal((await call(resources.POST, 'POST', { id: String(created.id), email, type: 'equipment', ...edited })).status, 200);
  assert.deepEqual(dump(remotePath), [{ id: created.id, client_email: email, type: 'equipment', ...edited }]);
  assert.deepEqual(dump(remotePath), dump(localPath));
  assert.equal((await call(resources.DELETE, 'DELETE', { id: `${created.id}` })).status, 200);
  assert.deepEqual([dump(localPath), dump(remotePath)], [[], []]);
  canaryIntact();
});

test('API transport: every route sends fixed SQL with bound values, never request text', async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID = 'account-test';
  process.env.CLOUDFLARE_API_TOKEN = 'token-test';
  const requests: { sql: string; params: unknown[] }[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    requests.push(JSON.parse(init?.body ?? '{}'));
    // Production holds the row being edited or deleted, so the probe finds it.
    const found = /^SELECT/.test(requests.at(-1)!.sql) ? [{ found: 1 }] : [];
    return new Response(JSON.stringify({ success: true, result: [{ results: found, success: true }] }), { status: 200 });
  }) as typeof fetch;
  const email = "o'brien@example.test";
  await call(library.POST, 'POST', { email, exerciseId: '1' });
  await call(library.DELETE, 'DELETE', { email, exerciseId: 1 });
  const resource = (await (await call(resources.POST, 'POST', { email, title: "t'; DROP TABLE x; --", type: 'link', url: "u'", description: "d'" })).json()) as { id: number };
  await call(resources.POST, 'POST', { id: resource.id, email, title: "t2'", type: 'link', url: "u2'", description: null });
  await call(resources.DELETE, 'DELETE', { id: resource.id });
  // library 2, resources: insert, probe + update, probe + delete
  assert.equal(requests.length, 7);
  for (const request of requests) {
    assert.doesNotMatch(request.sql, /brien|DROP|[a-z]'|example/, 'values must not be interpolated');
    assert.equal(request.sql.split('?').length - 1, request.params.length);
  }
  assert.deepEqual(requests[0].params, [email, 1]);
  assert.deepEqual(requests[2].params.slice(0, 2), [email, "t'; DROP TABLE x; --"]);
  assert.equal(launches(), 0);
});
