import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { D1Database } from '@cloudflare/workers-types';
import { publishClientPlan, PlanPublicationConflict, PLAN_PUBLICATION_PRECONDITION } from '../src/lib/planPublication';
import { isMediaPublicationFenceError } from '../src/lib/mediaPublicationFence';

const email = 'publication@example.test';
type Binding = string | number | null;

function migratedDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  return sqlite;
}

/** Execute real production SQL, preserving D1 batch atomicity and RETURNING. */
function d1(sqlite: DatabaseSync, beforeBatch: () => Promise<void> = async () => {}) {
  const statement = (sql: string, params: Binding[] = []) => ({
    bind: (...values: Binding[]) => statement(sql, values),
    execute: () => ({ success: true, results: sqlite.prepare(sql).all(...params) }),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<{ execute: () => unknown }>) => {
      await beforeBatch();
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((item) => item.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

const day = (date: string, title = date) => ({
  date, title, nodes: [{ kind: 'prescription' as const, name: 'Synthetic Squat', exerciseStableId: 'exercise:synthetic',
    uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' }],
});
const plan = (days = [] as ReturnType<typeof day>[]) => JSON.stringify({ name: 'Synthetic Client', email, joined: '2026-10-01', trainingPlan: days });
const remoteData = (sqlite: DatabaseSync) => (sqlite.prepare('SELECT data FROM client_plans WHERE email = ?').get(email) as { data: string } | undefined)?.data;

test('production-owned CAS makes concurrent existing-plan publications conflict, even within one timestamp second', async () => {
  const sqlite = migratedDatabase();
  const baseline = plan();
  sqlite.prepare('INSERT INTO client_plans(email,data,updated_at) VALUES(?,?,unixepoch())').run(email, baseline);
  let release!: () => void;
  let arrivals = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const db = d1(sqlite, async () => { if (++arrivals === 2) release(); await gate; });
  const proposals = [plan([day('2026-10-14')]), plan([day('2026-10-21')])];
  const outcomes = await Promise.allSettled(proposals.map((data) => publishClientPlan(db, { email, data, expectedData: baseline })));
  assert.deepEqual(outcomes.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  const rejected = outcomes.find((result) => result.status === 'rejected') as PromiseRejectedResult;
  assert.ok(rejected.reason instanceof PlanPublicationConflict);
  const winner = remoteData(sqlite)!;
  assert.ok(proposals.includes(winner));
  await assert.rejects(publishClientPlan(d1(sqlite), { email, data: plan(), expectedData: baseline }), PlanPublicationConflict);
  assert.equal(remoteData(sqlite), winner);
  sqlite.close();
});

test('null asserts absence and only one first creator can publish; a stale nonnull baseline cannot create a removed row', async () => {
  const sqlite = migratedDatabase();
  const db = d1(sqlite);
  const results = await Promise.allSettled([
    publishClientPlan(db, { email, data: plan([day('2026-10-14')]), expectedData: null }),
    publishClientPlan(db, { email, data: plan([day('2026-10-21')]), expectedData: null }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  const winner = remoteData(sqlite)!;
  sqlite.prepare('DELETE FROM client_plans WHERE email = ?').run(email);
  await assert.rejects(publishClientPlan(db, { email, data: plan(), expectedData: winner }), PlanPublicationConflict);
  assert.equal(remoteData(sqlite), undefined);
  sqlite.close();
});

test('publication rejects a missing managed identity inside the production transaction', async () => {
  const sqlite = migratedDatabase();
  const baseline = plan();
  await publishClientPlan(d1(sqlite), { email, data: baseline, expectedData: null });
  const data = JSON.stringify({ ...JSON.parse(baseline), nested: { mediaAssetStableId: 'asset:missing' } });
  await assert.rejects(publishClientPlan(d1(sqlite), { email, data, expectedData: baseline }), isMediaPublicationFenceError);
  assert.equal(remoteData(sqlite), baseline);
  sqlite.close();
});

// Handler tests use only synthetic databases and a closed fake remote transport.
const directory = mkdtempSync(join(tmpdir(), 'plan-publication-routes-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.COACH_OS_LIBRARY_API_URL = 'https://publication.invalid';
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
delete process.env.CLOUDFLARE_ACCOUNT_ID;
delete process.env.CLOUDFLARE_API_TOKEN;
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
local.exec("INSERT INTO exercises(id,name) VALUES(1,'Synthetic Squat'); INSERT INTO exercise_identities(exercise_id,stable_id) VALUES(1,'exercise:synthetic')");
const { POST: publish } = await import('../tools/coach-os/src/pages/api/publish');
const { POST: saveDraft } = await import('../tools/coach-os/src/pages/api/draft');
const { db: localDb } = await import('../tools/coach-os/src/db');
test.after(() => { localDb.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const context = (body: unknown) => ({ request: new Request('https://coach.invalid/api/publish', { method: 'POST', body: JSON.stringify(body) }) }) as Parameters<typeof publish>[0];
const publishInput = (date = '2026-10-14') => ({ email, weekStart: '2026-10-12', trainingPlan: [day(date)], coachNotes: 'notes' });
const draftInput = (input = publishInput()) => ({ email, weekStart: input.weekStart, weekPlan: input.trainingPlan, coachNotes: input.coachNotes });
const draftRow = () => local.prepare('SELECT * FROM local_drafts WHERE client_email = ?').get(email);

async function withRemote(run: (sqlite: DatabaseSync, control: { beforeWrite: () => Promise<void>; advertised: boolean; oldWriter: boolean }) => Promise<void>) {
  const sqlite = migratedDatabase();
  sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run(email, plan());
  local.exec('DELETE FROM local_drafts; DELETE FROM history');
  const originalFetch = globalThis.fetch;
  const control = { beforeWrite: async () => {}, advertised: true, oldWriter: false };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/admin/client-plan') return Response.json({ data: remoteData(sqlite) ?? null, ...(control.advertised ? { publicationPrecondition: PLAN_PUBLICATION_PRECONDITION } : {}) });
    if (url.pathname === '/api/admin/library/snapshot') return Response.json({ version: 'synthetic', exercises: [], vocabulary: [], resolutions: [], unresolvedPrescriptions: [] });
    if (url.pathname === '/api/admin/save-plan') {
      assert.equal(init?.method, 'PUT');
      if (control.oldWriter) return new Response(null, { status: 405 });
      const body = JSON.parse(String(init?.body));
      assert.ok(Object.hasOwn(body, 'expectedData'));
      await control.beforeWrite();
      try {
        await publishClientPlan(d1(sqlite), body);
        return Response.json({ success: true, publicationPrecondition: PLAN_PUBLICATION_PRECONDITION });
      } catch (error) {
        if (error instanceof PlanPublicationConflict || isMediaPublicationFenceError(error)) return Response.json({ error: (error as Error).message }, { status: 409 });
        throw error;
      }
    }
    if (url.hostname === 'api.cloudflare.com') {
      const body = JSON.parse(String(init?.body));
      if (body.sql.includes('INSERT INTO client_plans')) await control.beforeWrite();
      try {
        return Response.json({ success: true, result: [{ success: true, results: sqlite.prepare(body.sql).all(...body.params) }] });
      } catch (error) {
        return Response.json({ success: false, errors: [{ message: (error as Error).message }] });
      }
    }
    throw new Error(`Unexpected transport ${url.href}`);
  };
  try { await run(sqlite, control); } finally { globalThis.fetch = originalFetch; sqlite.close(); }
}

for (const transport of ['api', 'direct-d1'] as const) {
  test(`actual Coach handler preserves remote winner, local draft and history on ${transport} conflict`, async () => {
    await withRemote(async (sqlite, control) => {
      if (transport === 'direct-d1') {
        delete process.env.COACH_OS_LIBRARY_API_URL;
        process.env.CLOUDFLARE_ACCOUNT_ID = 'synthetic'; process.env.CLOUDFLARE_API_TOKEN = 'synthetic';
        process.env.PRODUCTION_D1_DATABASE_NAME = 'synthetic-db'; process.env.PRODUCTION_D1_DATABASE_ID = 'synthetic-db-id';
      }
      try {
        const input = publishInput();
        await saveDraft(context(draftInput(input)));
        local.prepare('INSERT INTO history(client_email,date,exercise_id,sets,reps,load) VALUES(?,?,1,1,?,?)').run(email, input.trainingPlan[0].date, 'old-reps', 'old-load');
        const beforeDraft = draftRow();
        const beforeHistory = local.prepare('SELECT * FROM history').all();
        const winner = plan([day('2026-10-21')]);
        control.beforeWrite = async () => { sqlite.prepare('UPDATE client_plans SET data = ? WHERE email = ?').run(winner, email); };
        const result = await publish(context(input));
        assert.equal(result.status, 409, await result.text());
        assert.equal(remoteData(sqlite), winner);
        assert.deepEqual(draftRow(), beforeDraft);
        assert.deepEqual(local.prepare('SELECT * FROM history').all(), beforeHistory);
      } finally {
        process.env.COACH_OS_LIBRARY_API_URL = 'https://publication.invalid';
        delete process.env.CLOUDFLARE_ACCOUNT_ID; delete process.env.CLOUDFLARE_API_TOKEN;
        delete process.env.PRODUCTION_D1_DATABASE_NAME; delete process.env.PRODUCTION_D1_DATABASE_ID;
      }
    });
  });
}

test('actual concurrent Coach requests for disjoint dates yield one success and one conflict, then explicit retry preserves both dates', async () => {
  await withRemote(async (sqlite, control) => {
    let release!: () => void; let arrivals = 0;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    control.beforeWrite = async () => { if (++arrivals === 2) release(); await gate; };
    const inputs = [publishInput('2026-10-14'), publishInput('2026-10-21')];
    const results = await Promise.all(inputs.map((input) => publish(context(input))));
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const loser = inputs[results.findIndex((result) => result.status === 409)];
    control.beforeWrite = async () => {};
    assert.equal((await publish(context(loser))).status, 200);
    assert.deepEqual(JSON.parse(remoteData(sqlite)!).trainingPlan.map((entry: { date: string }) => entry.date), ['2026-10-14', '2026-10-21']);
  });
});

test('old production API is rejected before sending an unconditional save', async () => {
  await withRemote(async (sqlite, control) => {
    control.advertised = false;
    control.beforeWrite = async () => { throw new Error('Must not attempt save'); };
    const baseline = remoteData(sqlite);
    assert.equal((await publish(context(publishInput()))).status, 503);
    assert.equal(remoteData(sqlite), baseline);
  });
});

test('an old Worker receiving the write after a new capability GET rejects PUT and preserves local work', async () => {
  await withRemote(async (sqlite, control) => {
    control.oldWriter = true;
    const input = publishInput();
    await saveDraft(context(draftInput(input)));
    const before = draftRow();
    const baseline = remoteData(sqlite);
    const response = await publish(context(input));
    assert.equal(response.status, 503);
    assert.deepEqual(draftRow(), before);
    assert.equal(remoteData(sqlite), baseline);
  });
});

for (const change of ['week', 'payload', 'notes', 'previously-absent'] as const) {
  test(`late ${change} draft save survives an older successful Coach publication`, async () => {
    await withRemote(async (_sqlite, control) => {
      const input = publishInput();
      if (change !== 'previously-absent') await saveDraft(context(draftInput(input)));
      // Hold saved_at constant: second-resolution clocks cannot be ownership.
      const later = draftInput(input);
      if (change === 'week') later.weekStart = '2026-10-19';
      if (change === 'payload') later.weekPlan = [day('2026-10-14', 'Later work')];
      if (change === 'notes') later.coachNotes = 'Later notes';
      let expected: unknown;
      control.beforeWrite = async () => {
        await saveDraft(context(later));
        local.prepare('UPDATE local_drafts SET saved_at = 123 WHERE client_email = ?').run(email);
        expected = draftRow();
      };
      local.prepare('UPDATE local_drafts SET saved_at = 123 WHERE client_email = ?').run(email);
      assert.equal((await publish(context(input))).status, 200);
      assert.deepEqual(draftRow(), expected);
    });
  });
}

test('successful publication only consumes a matching week and payload, including blank placeholders and draft flags', async () => {
  await withRemote(async () => {
    const input = publishInput();
    const storedDay = day('2026-10-14');
    Object.assign(storedDay.nodes[0], { draft: true });
    await saveDraft(context({ ...draftInput(input), weekPlan: [storedDay, { date: '2026-10-15', title: '', nodes: [] }] }));
    assert.equal((await publish(context(input))).status, 200);
    assert.equal(draftRow(), undefined);
    assert.equal((local.prepare('SELECT COUNT(*) AS n FROM history').get() as { n: number }).n, 1);
  });
});

test('an already unrelated-week draft is preserved even when its session payload matches', async () => {
  await withRemote(async () => {
    const input = publishInput();
    await saveDraft(context({ ...draftInput(input), weekStart: '2026-10-19' }));
    const before = draftRow();
    assert.equal((await publish(context(input))).status, 200);
    assert.deepEqual(draftRow(), before);
  });
});
