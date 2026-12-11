import assert from 'node:assert/strict';
import test, { after, before, beforeEach } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { APIRoute } from 'astro';

/**
 * Issue #225: Coach OS used to edit and delete a production client resource by
 * its local coach.db row ID. Local and production IDs drift apart, so an edit
 * could rewrite, and a delete could remove, another client's resource while the
 * coach saw success.
 *
 * Synthetic only. "Production" is a temporary SQLite file built from
 * db/schema.sql plus every D1 migration. It is reached either through a fake
 * `npx` on PATH (the Wrangler fallback) or a replaced `fetch` (the D1 query
 * API). No network, Wrangler, or production database is reachable.
 */

const root = mkdtempSync(join(tmpdir(), 'resource-stable-id-'));
const fakeBin = join(root, 'bin');
const localPath = join(root, 'coach.db');
const remotePath = join(root, 'production.db');

const originalPath = process.env.PATH;
const originalDbName = process.env.PRODUCTION_D1_DATABASE_NAME;
const originalDbId = process.env.PRODUCTION_D1_DATABASE_ID;
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
let routes: typeof import('../tools/coach-os/src/pages/api/client-resources');

const open = <T>(file: string, run: (db: DatabaseSync) => T) => {
  const db = new DatabaseSync(file);
  try { return run(db); } finally { db.close(); }
};

/** Runs SQL the way production would: SELECTs return rows, writes report their change count. */
function runOnProduction(sql: string, params: (string | number | null)[] = []) {
  return open(remotePath, (db) => {
    if (/^\s*SELECT/i.test(sql)) return { results: db.prepare(sql).all(...params).map((row) => ({ ...row })), changes: 0 };
    const { changes } = db.prepare(sql).run(...params);
    return { results: [], changes: Number(changes) };
  });
}

type Transport = 'wrangler' | 'api';
let productionDown = false;

function useTransport(transport: Transport) {
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;
  globalThis.fetch = (async () => { throw new Error('network is not available in this test'); }) as typeof fetch;
  if (transport === 'api') {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'synthetic-account';
    process.env.CLOUDFLARE_API_TOKEN = 'synthetic-token';
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      if (productionDown) return new Response(JSON.stringify({ success: false, errors: [{ message: 'simulated D1 outage' }] }), { status: 503 });
      const { sql, params } = JSON.parse(String(init.body));
      const { results, changes } = runOnProduction(sql, params);
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results, meta: { changes } }] }));
    }) as typeof fetch;
  }
}

before(async () => {
  mkdirSync(fakeBin);
  const fake = join(fakeBin, 'npx');
  // Applies whatever statement Wrangler would send to the synthetic production
  // database: `--file` for writes, `--command` for reads.
  writeFileSync(fake, `#!${process.execPath}
const { readFileSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const argv = process.argv.slice(2);
if (process.env.FAKE_PRODUCTION_DOWN) { console.error('simulated wrangler failure'); process.exit(1); }
const file = argv.find((a) => a.startsWith('--file='));
const command = argv.find((a) => a.startsWith('--command='));
const db = new DatabaseSync(process.env.FAKE_PRODUCTION_DB);
let results = [];
if (file) db.exec(readFileSync(file.slice(7), 'utf8'));
else if (/^\\s*SELECT/i.test(command.slice(10))) results = db.prepare(command.slice(10)).all();
else db.exec(command.slice(10));
db.close();
console.log(JSON.stringify([{ results, success: true }]));
`);
  chmodSync(fake, 0o755);
  process.env.FAKE_PRODUCTION_DB = remotePath;
  process.env.COACH_OS_DB_PATH = localPath;
  process.env.PATH = fakeBin;
  process.env.PRODUCTION_D1_DATABASE_NAME = 'synthetic-db';
  process.env.PRODUCTION_D1_DATABASE_ID = 'synthetic-db-id';
  open(localPath, (db) => db.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8')));
  open(remotePath, (db) => {
    db.exec(readFileSync('db/schema.sql', 'utf8'));
    for (const file of readdirSync('db/migrations').sort()) db.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  });
  routes = await import('../tools/coach-os/src/pages/api/client-resources');
});

beforeEach(() => {
  for (const file of [localPath, remotePath]) open(file, (db) => db.exec("DELETE FROM client_resources; DELETE FROM sqlite_sequence WHERE name = 'client_resources';"));
  productionDown = false;
  delete process.env.FAKE_PRODUCTION_DOWN;
  console.error = () => {};
});

after(() => {
  process.env.PATH = originalPath;
  if (originalDbName === undefined) delete process.env.PRODUCTION_D1_DATABASE_NAME;
  else process.env.PRODUCTION_D1_DATABASE_NAME = originalDbName;
  if (originalDbId === undefined) delete process.env.PRODUCTION_D1_DATABASE_ID;
  else process.env.PRODUCTION_D1_DATABASE_ID = originalDbId;
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
  rmSync(root, { recursive: true, force: true });
});

const ALICE = 'alice@example.test';
const BOB = 'bob@example.test';

const setProductionDown = (down: boolean) => {
  productionDown = down;
  if (down) process.env.FAKE_PRODUCTION_DOWN = '1';
  else delete process.env.FAKE_PRODUCTION_DOWN;
};

const call = (handler: APIRoute, method: string, body: unknown) =>
  handler({ request: new Request('http://coach-os.test/api/client-resources', { method, body: JSON.stringify(body) }) } as never);

type Sync = { status: string; message: string };
async function create(email: string, title: string) {
  const response = await call(routes.POST, 'POST', { email, title, type: 'link', url: `https://example.test/${encodeURIComponent(title)}` });
  assert.equal(response.status, 200);
  return await response.json() as { id: number; stableId: string; productionSync: Sync };
}
async function edit(id: number, title: string) {
  const response = await call(routes.POST, 'POST', { id, email: ALICE, title, type: 'video', url: 'https://example.test/edited' });
  return { status: response.status, body: await response.json() as { title?: string; productionSync?: Sync; error?: string } };
}
async function remove(id: number) {
  const response = await call(routes.DELETE, 'DELETE', { id });
  return { status: response.status, body: await response.json() as { productionSync?: Sync; error?: string } };
}

const production = () => runOnProduction('SELECT id, client_email, title, stable_id FROM client_resources ORDER BY id').results;
const local = () => open(localPath, (db) => db.prepare('SELECT id, client_email, title, stable_id FROM client_resources ORDER BY id').all().map((row) => ({ ...row })));

/** Another Coach OS instance (or pre-#225 code) writing straight to production: no stable_id supplied. */
const independentWrite = (email: string, title: string) =>
  runOnProduction('INSERT INTO client_resources (client_email, title, type, url) VALUES (?, ?, ?, ?)', [email, title, 'link', 'https://example.test/other-writer']);

for (const transport of ['wrangler', 'api'] as const) {
  test(`edits and deletes reach only the intended production resource after IDs drift (${transport})`, async () => {
    useTransport(transport);

    // In step: local and production agree on row 1.
    const warmUp = await create(ALICE, 'Alice warm-up');
    assert.equal(warmUp.productionSync.status, 'synced');

    // Drift 1: a production insert fails. Local takes id 2; production never sees it.
    setProductionDown(true);
    const lost = await create(ALICE, 'Alice lost');
    setProductionDown(false);
    assert.equal(lost.id, 2);
    assert.equal(lost.productionSync.status, 'failed', 'a failed production insert must be reported, not hidden');

    // Drift 2: an independent writer takes production ids 2 (another client) and 3 (same client).
    independentWrite(BOB, 'Bob mobility');
    independentWrite(ALICE, 'Alice from the VM');

    // Local id 3 is production id 4.
    const kept = await create(ALICE, 'Alice kept');
    assert.equal(kept.id, 3);
    assert.equal(kept.productionSync.status, 'synced');
    const before = production();
    assert.deepEqual(before.map(({ id, title }) => [id, title]), [[1, 'Alice warm-up'], [2, 'Bob mobility'], [3, 'Alice from the VM'], [4, 'Alice kept']]);
    assert.ok(before.every((row) => typeof row.stable_id === 'string' && row.stable_id.length > 0), 'every production row carries a stable id, even from writers that supply none');

    // Editing the resource production never received must not touch Bob's row 2.
    const editLost = await edit(lost.id, 'Alice lost, edited');
    assert.deepEqual(production(), before, "editing a never-synced resource changed someone else's production row");
    assert.equal(editLost.status, 200);
    assert.equal(editLost.body.productionSync?.status, 'missing', 'a zero-row production update must be reported');

    // Editing local 3 must change production 4, not Alice's other resource at production 3.
    const editKept = await edit(kept.id, 'Alice kept, edited');
    assert.deepEqual(production(), before.map((row) => (row.id === 4 ? { ...row, title: 'Alice kept, edited' } : row)));
    assert.equal(editKept.body.productionSync?.status, 'synced');
    const afterEdit = production();

    // Deleting the never-synced resource must not delete Bob's row 2.
    const deleteLost = await remove(lost.id);
    assert.deepEqual(production(), afterEdit, "deleting a never-synced resource removed someone else's production row");
    assert.equal(deleteLost.status, 200);
    assert.equal(deleteLost.body.productionSync?.status, 'missing', 'a zero-row production delete must be reported');

    // Deleting local 3 removes production 4 only.
    const deleteKept = await remove(kept.id);
    assert.deepEqual(production(), afterEdit.filter((row) => row.id !== 4));
    assert.equal(deleteKept.body.productionSync?.status, 'synced');
    assert.deepEqual(local().map(({ id }) => id), [1]);
  });

  test(`a production outage during an edit or delete is reported to the coach (${transport})`, async () => {
    useTransport(transport);
    const resource = await create(ALICE, 'Alice warm-up');
    const before = production();

    setProductionDown(true);
    const edited = await edit(resource.id, 'Edited while production is down');
    const deleted = await remove(resource.id);
    setProductionDown(false);

    assert.equal(edited.status, 200);
    assert.equal(edited.body.productionSync?.status, 'failed');
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.productionSync?.status, 'failed');
    assert.deepEqual(production(), before);
  });
}

test('a resource without a production identity is refused before anything changes', async () => {
  useTransport('wrangler');
  // A row pulled before production had stable ids, edited before the next pull.
  open(localPath, (db) => db.exec(`INSERT INTO client_resources (id, client_email, title, type, url) VALUES (1, '${BOB}', 'Bob mobility', 'link', 'https://example.test/bob')`));
  independentWrite(ALICE, 'Alice warm-up');
  const before = { local: local(), production: production() };

  const edited = await edit(1, 'Should not land');
  const deleted = await remove(1);

  assert.equal(edited.status, 409);
  assert.match(edited.body.error ?? '', /sync/i);
  assert.equal(deleted.status, 409);
  assert.deepEqual({ local: local(), production: production() }, before);
});

test('migration 0020 gives every existing production resource a distinct stable id', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const schemaPath = fileURLToPath(new URL('../db/schema.sql', import.meta.url));
    const migrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));
    db.exec(readFileSync(schemaPath, 'utf8'));
    const migrations = readdirSync(migrationsDir).sort();
    const target = migrations.indexOf('0020_client_resource_stable_id.sql');
    if (target >= 0) {
      for (const file of migrations.slice(0, target)) db.exec(readFileSync(join(migrationsDir, file), 'utf8'));
      const insert = db.prepare('INSERT INTO client_resources (client_email, title, type, url) VALUES (?, ?, ?, ?)');
      for (let index = 0; index < 50; index += 1) insert.run(index % 2 ? ALICE : BOB, `Resource ${index}`, 'link', 'https://example.test');

      db.exec(readFileSync(join(migrationsDir, migrations[target]), 'utf8'));

      const ids = db.prepare('SELECT stable_id FROM client_resources').all().map((row) => row.stable_id as string);
      assert.equal(ids.length, 50);
      assert.equal(new Set(ids).size, 50);
      for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const first = db.prepare('SELECT stable_id FROM client_resources WHERE id = 1').get()!.stable_id as string;
      assert.throws(() => db.prepare('UPDATE client_resources SET stable_id = ? WHERE id = 2').run(first), /UNIQUE/);
    } else {
      // Squashed OSS initial migration includes stable_id + client_resources_stable_id unique index.
      db.exec(readFileSync(join(migrationsDir, '0001_initial.sql'), 'utf8'));
      const insert = db.prepare('INSERT INTO client_resources (client_email, title, type, url, stable_id) VALUES (?, ?, ?, ?, ?)');
      insert.run(ALICE, 'Resource 0', 'link', 'https://example.test', '11111111-1111-4111-8111-111111111111');
      insert.run(BOB, 'Resource 1', 'link', 'https://example.test', '22222222-2222-4222-8222-222222222222');
      assert.throws(() => db.prepare('UPDATE client_resources SET stable_id = ? WHERE id = 2').run('11111111-1111-4111-8111-111111111111'), /UNIQUE/);
    }
  } finally {
    db.close();
  }
});
