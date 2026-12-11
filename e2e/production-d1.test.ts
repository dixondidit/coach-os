import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test from 'node:test';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';

// Coach OS's one production D1 client (#505): the transport order, each
// transport's failure handling, and that every plan transport applies the
// shared publication rules before it writes. Synthetic only: REST and the
// Worker are a stubbed fetch and Wrangler is a stub over in-memory SQLite, so
// nothing reaches Cloudflare.
process.env.DOTENV_CONFIG_PATH = '/nonexistent/.env';
const { createProductionD1, PRODUCTION_D1, ProductionD1Error, resolveProductionD1Config } = await import('../tools/coach-os/src/lib/productionD1');
const { PLAN_PUBLICATION_PRECONDITION, PlanPublicationConflict } = await import('../src/lib/planPublication');

const SYNTHETIC_D1_ENV = {
  PRODUCTION_D1_DATABASE_NAME: 'synthetic-db',
  PRODUCTION_D1_DATABASE_ID: 'synthetic-db-id',
};
const REST_ENV = { CLOUDFLARE_ACCOUNT_ID: 'account', CLOUDFLARE_API_TOKEN: 'token' };
const WORKER_ENV = { ...REST_ENV, COACH_OS_LIBRARY_API_URL: 'https://worker.invalid' };
const email = 'transport@example.test';

function remote() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE client_plans (email TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER);
    CREATE TABLE media_assets (stable_id TEXT PRIMARY KEY, ever_published_at INTEGER);
    CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);`);
  return sqlite;
}

/** A client whose every outside call is recorded, over one SQLite "production". */
function harness(env: Record<string, string>, options: { worker?: (url: URL, init?: RequestInit) => Response | Promise<Response>; failRest?: string; failWrangler?: string } = {}) {
  const effectiveEnv = { ...SYNTHETIC_D1_ENV, ...env };
  const sqlite = remote();
  const calls: string[] = [];
  const io = {
    env: effectiveEnv,
    async fetch(input: string | URL | Request, init?: RequestInit) {
      const url = new URL(String(input));
      if (url.hostname === 'api.cloudflare.com') {
        assert.equal(url.pathname, `/client/v4/accounts/account/d1/database/${effectiveEnv.PRODUCTION_D1_DATABASE_ID}/query`);
        const { sql, params } = JSON.parse(String(init?.body)) as { sql: string; params: SQLInputValue[] };
        calls.push(`rest ${sql.trim().split(/\s+/).slice(0, 2).join(' ')}`);
        if (options.failRest && sql.includes(options.failRest)) return Response.json({ success: false, errors: [{ message: 'D1_ERROR: stubbed failure' }] }, { status: 400 });
        return Response.json({ success: true, result: [{ success: true, results: sqlite.prepare(sql).all(...params) }] });
      }
      calls.push(`worker ${init?.method ?? 'GET'} ${url.pathname}`);
      if (!options.worker) throw new Error(`Unexpected request ${url.href}`);
      return options.worker(url, init);
    },
    wrangler(args: string[]) {
      assert.deepEqual(args.slice(0, 4), ['d1', 'execute', effectiveEnv.PRODUCTION_D1_DATABASE_NAME, '--remote']);
      const command = args.find((arg) => arg.startsWith('--command='))?.slice('--command='.length);
      const file = args.find((arg) => arg.startsWith('--file='))?.slice('--file='.length);
      const sql = command ?? readFileSync(file!, 'utf8');
      calls.push(`wrangler ${command ? 'command' : 'file'} ${sql.trim().split(/\s+/).slice(0, 2).join(' ')}`);
      if (options.failWrangler && sql.includes(options.failWrangler)) throw new Error('wrangler exited 1');
      if (command) return JSON.stringify([{ success: true, results: sqlite.prepare(command).all() }]);
      sqlite.exec(sql);
      return JSON.stringify([{ success: true, results: [] }]);
    },
  };
  return { client: createProductionD1(io), sqlite, calls };
}

const move = (name: string): Prescription => ({ kind: 'prescription', occurrenceId: `occ-${name}`, name, perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '' });
const sidedDay = (innerRounds: number): ProgramDay => ({ date: '2026-10-22', title: 'Sided day', nodes: [{ kind: 'group', rounds: 3, children: [
  { kind: 'group', rounds: innerRounds, sideOrder: 'left-right', children: [move('Rotations'), move('Hovers')] } satisfies Group,
] } satisfies Group] });
const planData = (trainingPlan: unknown[]) => JSON.stringify({ name: 'Synthetic Client', email, joined: '2026-10-01', trainingPlan });

test('database identity comes from PRODUCTION_D1_DATABASE_* env vars first, then host wrangler.toml', async () => {
  assert.deepEqual(
    resolveProductionD1Config({ PRODUCTION_D1_DATABASE_NAME: 'custom-db', PRODUCTION_D1_DATABASE_ID: 'custom-id' }, '/nonexistent/wrangler.toml'),
    { databaseName: 'custom-db', databaseId: 'custom-id' },
  );
  assert.deepEqual(resolveProductionD1Config({}, '/nonexistent/wrangler.toml'), { databaseName: '', databaseId: '' });
  const tomlPath = existsSync('wrangler.toml') ? 'wrangler.toml' : 'wrangler.example.toml';
  const toml = readFileSync(tomlPath, 'utf8');
  if (tomlPath === 'wrangler.toml') {
    assert.match(toml, new RegExp(`database_name = "${PRODUCTION_D1.databaseName}"\\s*\\ndatabase_id = "${PRODUCTION_D1.databaseId}"`));
  } else {
    assert.deepEqual(resolveProductionD1Config({}, tomlPath), {
      databaseName: 'coach-os-db',
      databaseId: '00000000-0000-0000-0000-000000000000',
    });
    assert.match(toml, /database_name = "coach-os-db"/);
  }

  // Missing config fails closed without calling fetch or wrangler.
  const emptyClient = createProductionD1({
    env: {},
    tomlPath: '/nonexistent/wrangler.toml',
    fetch: async () => { throw new Error('must not fetch'); },
    wrangler: () => { throw new Error('must not invoke wrangler'); },
  });
  await assert.rejects(emptyClient.query('SELECT 1'), /PRODUCTION_D1_DATABASE_NAME/);
});

test('transport order: Worker for plans when configured, then REST with both credentials, then Wrangler', () => {
  const order = (env: Record<string, string>) => { const { client } = harness(env); return [client.planTransport(), client.sqlTransport()]; };
  assert.deepEqual(order(WORKER_ENV), ['worker', 'rest']);
  assert.deepEqual(order({ COACH_OS_LIBRARY_API_URL: 'https://worker.invalid' }), ['worker', 'wrangler']);
  assert.deepEqual(order(REST_ENV), ['rest', 'rest']);
  assert.deepEqual(order({ CLOUDFLARE_ACCOUNT_ID: 'account' }), ['wrangler', 'wrangler']);
  assert.deepEqual(order({ CLOUDFLARE_API_TOKEN: 'token' }), ['wrangler', 'wrangler']);
  assert.deepEqual(order({}), ['wrangler', 'wrangler']);
});

for (const [name, env] of [['REST', REST_ENV], ['Wrangler', {}]] as const) {
  test(`${name}: query binds parameters and execute runs statements in order`, async () => {
    const { client, sqlite } = harness(env);
    await client.execute([
      { sql: 'INSERT INTO notes (id, body) VALUES (?, ?)', params: [1, "it's quoted; -- not a comment"] },
      { sql: 'INSERT INTO notes (id, body) VALUES (?, ?)', params: [2, 'second'] },
    ]);
    assert.deepEqual(await client.query('SELECT body FROM notes WHERE id = ?', [1]), [{ body: "it's quoted; -- not a comment" }]);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM notes').get() as { n: number }).n, 2);
  });
}

test('REST: a failed statement rejects with D1\'s message and stops the statements after it', async () => {
  const { client, calls } = harness(REST_ENV, { failRest: 'DELETE' });
  await assert.rejects(client.execute([{ sql: 'DELETE FROM notes' }, { sql: "INSERT INTO notes (body) VALUES ('after')" }]), /stubbed failure/);
  assert.deepEqual(calls, ['rest DELETE FROM']);
});

test('Wrangler: execute sends its writes as one file, off the command line, and a failure rejects', async () => {
  const { client, calls } = harness({}, { failWrangler: 'DELETE' });
  await assert.rejects(client.execute([{ sql: 'DELETE FROM notes' }, { sql: "INSERT INTO notes (body) VALUES ('after')" }]), /wrangler exited 1/);
  await assert.rejects(client.query('DELETE FROM notes'), /wrangler exited 1/);
  assert.deepEqual(calls, ['wrangler file DELETE FROM', 'wrangler command DELETE FROM']);
  await assert.rejects(harness({}).client.query('SELECT ?', []), /parameter count/);
});

test('REST: a failed result inside a successful response rejects', async () => {
  const client = createProductionD1({ env: { ...REST_ENV, ...SYNTHETIC_D1_ENV }, fetch: async () => Response.json({ success: true, result: [{ success: false, results: [] }] }), wrangler: () => { throw new Error('unused'); } });
  await assert.rejects(client.query('SELECT 1'), /D1 request failed/);
});

test('Wrangler: an unsuccessful result set rejects rather than reading as no rows', async () => {
  const { client } = harness({});
  const failing = createProductionD1({ env: SYNTHETIC_D1_ENV, fetch, wrangler: () => JSON.stringify([{ success: false, error: 'no such table: client_plans' }]) });
  await assert.rejects(failing.loadPlan(email), /no such table/);
  // Fractional numbers render as literals, as REST binds them.
  assert.deepEqual(await client.query('SELECT ? AS n', [1.5]), [{ n: 1.5 }]);
});

test('loadPlan reads through the Worker, which must advertise compare-and-swap before a publication', async () => {
  const advertised = harness(WORKER_ENV, { worker: (url) => Response.json({ data: url.searchParams.get('email'), publicationPrecondition: PLAN_PUBLICATION_PRECONDITION }) });
  assert.equal(await advertised.client.loadPlan(email, { forPublication: true }), email);

  const old = harness(WORKER_ENV, { worker: () => Response.json({ data: 'plan' }) });
  assert.equal(await old.client.loadPlan(email), 'plan');
  await assert.rejects(old.client.loadPlan(email, { forPublication: true }), (error) => error instanceof ProductionD1Error && error.status === 503);

  const refused = harness(WORKER_ENV, { worker: () => Response.json({ error: 'Unauthorized' }, { status: 401 }) });
  await assert.rejects(refused.client.loadPlan(email), (error) => error instanceof ProductionD1Error && error.status === 401 && /Unauthorized/.test(error.message));
});

test('loadPlan falls back to SQL, and a missing plan is null', async () => {
  for (const env of [REST_ENV, {}]) {
    const { client, sqlite } = harness(env);
    assert.equal(await client.loadPlan(email), null);
    sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(email, 'stored');
    assert.equal(await client.loadPlan(email), 'stored');
  }
});

for (const [name, env] of [['Worker', WORKER_ENV], ['REST', REST_ENV], ['Wrangler', {}]] as const) {
  test(`${name}: publishPlan refuses what save-plan refuses, before any remote call`, async () => {
    const { client, calls, sqlite } = harness(env);
    for (const data of [planData([sidedDay(2)]), planData([{ date: '2026-10-22', nodes: [] }]), 'not json']) {
      await assert.rejects(client.publishPlan({ email, data, expectedData: null }), (error) => error instanceof ProductionD1Error && error.status === 400);
    }
    assert.deepEqual(calls, []);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM client_plans').get()!.n, 0);
  });
}

test('Worker: publishPlan PUTs to save-plan and passes on its refusals', async () => {
  const bodies: unknown[] = [];
  const ok = harness(WORKER_ENV, { worker: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ success: true }); } });
  const data = planData([sidedDay(1)]);
  assert.equal(await ok.client.publishPlan({ email, data, expectedData: null }), 'worker');
  assert.deepEqual(ok.calls, ['worker PUT /api/admin/save-plan']);
  assert.deepEqual(bodies, [{ email, data, expectedData: null }]);

  const conflict = harness(WORKER_ENV, { worker: () => Response.json({ error: 'The published plan changed' }, { status: 409 }) });
  await assert.rejects(conflict.client.publishPlan({ email, data, expectedData: null }), (error) => error instanceof ProductionD1Error && error.status === 409);
  const rolledBack = harness(WORKER_ENV, { worker: () => new Response(null, { status: 405 }) });
  await assert.rejects(rolledBack.client.publishPlan({ email, data, expectedData: null }), (error) => error instanceof ProductionD1Error && error.status === 503);
});

for (const [name, env] of [['REST', REST_ENV], ['Wrangler', {}]] as const) {
  test(`${name}: publishPlan writes only over the plan it expected`, async () => {
    const { client, sqlite } = harness(env);
    const first = planData([sidedDay(1)]);
    assert.equal(await client.publishPlan({ email, data: first, expectedData: null }), name === 'REST' ? 'rest' : 'wrangler');
    const stored = () => (sqlite.prepare('SELECT data FROM client_plans WHERE email = ?').get(email) as { data: string }).data;
    assert.equal(stored(), first);

    const second = planData([]);
    await assert.rejects(client.publishPlan({ email, data: second, expectedData: null }), PlanPublicationConflict);
    await client.publishPlan({ email, data: second, expectedData: first });
    assert.equal(stored(), second);
  });
}

test('productionD1 disables HTTP redirects on all REST and Worker credentialed requests', async () => {
  const redirects: Array<RequestRedirect | undefined> = [];
  const data = planData([sidedDay(1)]);
  const restClient = createProductionD1({
    env: { ...REST_ENV, ...SYNTHETIC_D1_ENV },
    wrangler: () => { throw new Error('unused'); },
    fetch: async (_input, init) => {
      redirects.push(init?.redirect);
      return Response.json({ success: true, result: [{ success: true, results: [] }] });
    },
  });
  await restClient.query('SELECT 1');

  const workerClient = createProductionD1({
    env: WORKER_ENV,
    wrangler: () => { throw new Error('unused'); },
    fetch: async (_input, init) => {
      redirects.push(init?.redirect);
      if ((init?.method ?? 'GET') === 'PUT') return Response.json({ success: true });
      return Response.json({ data: null });
    },
  });
  await workerClient.loadPlan(email);
  await workerClient.publishPlan({ email, data, expectedData: null });
  assert.deepEqual(redirects, ['error', 'error', 'error']);
});

test('Wrangler D1 commands pass --config when tomlPath exists and omit it otherwise', async () => {
  const existingToml = existsSync('wrangler.toml') ? 'wrangler.toml' : 'wrangler.example.toml';
  const wranglerCalls: string[][] = [];
  const withToml = createProductionD1({
    env: { PRODUCTION_D1_DATABASE_NAME: 'release-db' },
    tomlPath: existingToml,
    fetch: async () => { throw new Error('unused'); },
    wrangler: (args) => {
      wranglerCalls.push(args);
      return JSON.stringify([{ success: true, results: [] }]);
    },
  });
  await withToml.query('SELECT 1');
  await withToml.execute([{ sql: 'INSERT INTO notes (body) VALUES (?)', params: ['ok'] }]);
  assert.deepEqual(wranglerCalls[0]?.slice(0, 6), ['d1', 'execute', 'release-db', '--remote', '--config', existingToml]);
  assert.deepEqual(wranglerCalls[1]?.slice(0, 6), ['d1', 'execute', 'release-db', '--remote', '--config', existingToml]);

  const withoutTomlCalls: string[][] = [];
  const withoutToml = createProductionD1({
    env: { PRODUCTION_D1_DATABASE_NAME: 'env-only-db' },
    tomlPath: '/nonexistent/wrangler.toml',
    fetch: async () => { throw new Error('unused'); },
    wrangler: (args) => {
      withoutTomlCalls.push(args);
      return JSON.stringify([{ success: true, results: [] }]);
    },
  });
  await withoutToml.query('SELECT 1');
  assert.equal(withoutTomlCalls[0]?.includes('--config'), false);
});
