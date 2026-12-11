// #314 at the Coach OS boundary: a side-ordered group inside a repeating block
// is one pass of both sides per round of that block (ADR 0044), so the publish
// route refuses a new one that says more, before any remote write. Ones already
// published are grandfathered (see sidedPassRoundsPublicationError). Same
// synthetic SQLite and closed fake D1 transport as the P2-10 ramp test.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';

const directory = mkdtempSync(join(tmpdir(), 'nested-sided-publish-'));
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

const email = 'sided-transport@example.test';
const move = (name: string): Prescription => ({ kind: 'prescription', occurrenceId: `occ-${name}`, name, perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '' });
/** A 3-round superset whose sided pair carries its own `rounds`. */
const dayOf = (date: string, innerRounds: number): ProgramDay => ({ date, title: 'Sided day', nodes: [{ kind: 'group', rounds: 1, title: 'Shoulder', children: [{ kind: 'group', rounds: 3, children: [
  { kind: 'group', rounds: innerRounds, sideOrder: 'left-right', children: [move('Rotations'), move('Hovers')] } satisfies Group,
  move('Abductions'),
] } satisfies Group] }] });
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

test('publication refuses a new sided pair above one pass with 400 before any remote write', async () => {
  const sqlite = migratedRemote([]);
  const before = remoteData(sqlite);
  const { response, writes } = await publishDirect(sqlite, [dayOf('2026-10-22', 2)]);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /one pass of both sides per round of the block.*2026-10-22 · Shoulder · Rotations and Hovers \(×2\)/);
  assert.deepEqual(writes, []);
  assert.equal(remoteData(sqlite), before);
  sqlite.close();
});

test('publication of one pass proceeds, and a published ×2 pair does not block it', async () => {
  const historical = dayOf('2026-10-15', 2);
  const sqlite = migratedRemote([historical]);
  const { response } = await publishDirect(sqlite, [dayOf('2026-10-22', 1)]);
  assert.equal(response.status, 200, await response.text());
  const plan = JSON.parse(remoteData(sqlite)).trainingPlan as ProgramDay[];
  assert.deepEqual(plan.map((day) => day.date), ['2026-10-15', '2026-10-22']);
  assert.equal(((plan[0].nodes[0] as Group).children[0] as Group).children[0].kind === 'group' && (((plan[0].nodes[0] as Group).children[0] as Group).children[0] as Group).rounds, 2, 'the published pair is untouched');
  sqlite.close();
});
