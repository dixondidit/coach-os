// P2-10 at the Coach OS boundary: the direct D1 and Wrangler transports never
// reach the Worker's save-plan check, so the Coach publish route refuses a ramp
// whose rows do not fit its governing rounds before any remote write. Mismatches
// already published are grandfathered (see rampRoundsPublicationError).
// Synthetic SQLite and a closed fake D1 HTTP transport only; the Wrangler
// transport is not spawned here (the check runs before transport selection).
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';

const directory = mkdtempSync(join(tmpdir(), 'audit-p2-10-coach-publish-'));
process.env.COACH_OS_DB_PATH = join(directory, 'coach.sqlite');
process.env.DOTENV_CONFIG_PATH = join(directory, 'no-env');
delete process.env.COACH_OS_LIBRARY_API_URL;
process.env.CLOUDFLARE_ACCOUNT_ID = 'synthetic';
process.env.CLOUDFLARE_API_TOKEN = 'synthetic';
process.env.PRODUCTION_D1_DATABASE_NAME = 'synthetic-db';
process.env.PRODUCTION_D1_DATABASE_ID = 'synthetic-db-id';
const local = new DatabaseSync(process.env.COACH_OS_DB_PATH);
local.exec(readFileSync('tools/coach-os/src/db/current-schema.sql', 'utf8'));
const { POST: publish } = await import('../tools/coach-os/src/pages/api/publish');
const { db } = await import('../tools/coach-os/src/db');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const email = 'ramp-transport@example.test';
const ramp = (name: string, reps: string[]): Prescription => ({ kind: 'prescription', occurrenceId: `occ-${name}`, name, perRound: reps.map((value) => ({ reps: value, load: '', rpe: '' })), uniform: false, notes: '' });
const dayOf = (date: string, rounds: number, reps: string[]): ProgramDay => ({ date, title: 'Ramp day', nodes: [{ kind: 'group', rounds: 1, title: 'Main', children: [{ kind: 'group', rounds, children: [ramp('Bench', reps)] } satisfies Group] }] });
const request = (body: unknown) => ({ request: new Request('https://coach.invalid/api/publish', { method: 'POST', body: JSON.stringify(body) }) }) as Parameters<typeof publish>[0];

function migratedRemote(trainingPlan: ProgramDay[]) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run(email, JSON.stringify({ name: 'Synthetic Client', email, joined: '2026-10-01', trainingPlan }));
  return sqlite;
}

async function publishDirect(sqlite: DatabaseSync, trainingPlan: ProgramDay[]) {
  const writes: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== 'api.cloudflare.com') throw new Error(`Unexpected transport ${url.href}`);
    const body = JSON.parse(String(init?.body)) as { sql: string; params: Array<string | number | null> };
    if (!/^\s*SELECT/i.test(body.sql)) writes.push(body.sql);
    try {
      return Response.json({ success: true, result: [{ success: true, results: sqlite.prepare(body.sql).all(...body.params) }] });
    } catch (error) {
      return Response.json({ success: false, errors: [{ message: (error as Error).message }] });
    }
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    const response = await publish(request({ email, weekStart: '2026-10-19', trainingPlan, coachNotes: '' }));
    return { response, writes };
  } finally { globalThis.fetch = originalFetch; console.error = originalError; }
}

const remoteData = (sqlite: DatabaseSync) => (sqlite.prepare('SELECT data FROM client_plans WHERE email = ?').get(email) as { data: string }).data;

test('direct D1 publication refuses a mismatched ramp with 400 before any remote write', async () => {
  const sqlite = migratedRemote([]);
  const before = remoteData(sqlite);
  const { response, writes } = await publishDirect(sqlite, [dayOf('2026-10-22', 2, ['10', '8', '6'])]);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Bench.*3 rows.*2 rounds/);
  assert.deepEqual(writes, []);
  assert.equal(remoteData(sqlite), before);
  assert.equal((local.prepare('SELECT COUNT(*) AS n FROM history').get() as { n: number }).n, 0);
  sqlite.close();
});

test('direct D1 publication of a fitted ramp proceeds, and an unchanged historical mismatch does not block it', async () => {
  const historical = dayOf('2026-10-15', 2, ['10', '8', '6']);
  const sqlite = migratedRemote([historical]);
  const { response } = await publishDirect(sqlite, [dayOf('2026-10-22', 3, ['10', '8', '6'])]);
  assert.equal(response.status, 200, await response.text());
  assert.deepEqual(JSON.parse(remoteData(sqlite)).trainingPlan.map((day: ProgramDay) => day.date), ['2026-10-15', '2026-10-22']);
  sqlite.close();
});

test('changing an already published mismatch on that day introduces a new one and is refused', async () => {
  const historical = dayOf('2026-10-15', 2, ['10', '8', '6']);
  const sqlite = migratedRemote([historical]);
  const before = remoteData(sqlite);
  const { response } = await publishDirect(sqlite, [dayOf('2026-10-15', 2, ['10', '8', '6', '4'])]);
  assert.equal(response.status, 400);
  assert.equal(remoteData(sqlite), before);
  sqlite.close();
});
