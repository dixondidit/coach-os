// #350 at the Coach OS boundary: Build publishes only days with content, so a
// published day the coach clears, moves to an empty date, or swaps with an
// empty date must travel as `clearedDates`, and the publish route must remove
// it from the client's plan and from local prescribed history. The week edits
// here are Build's own pure ops, and the cleared dates come from the helper
// Build calls. Same synthetic SQLite and closed fake D1 transport as the #314
// route test.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Prescription, ProgramDay } from '../src/lib/programGroups';
import { prescriptionLeaves } from '../src/lib/programGroups';
import { clearDay, moveDayOnto, swapDays } from '../tools/coach-os/src/lib/programWeek';
import { clearedPublishedDates } from '../tools/coach-os/src/lib/planBuilderPublication';

const directory = mkdtempSync(join(tmpdir(), 'cleared-day-publish-'));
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
const { publishedPlanHash } = await import('../tools/coach-os/src/lib/clientWorkspaceLoader');
test.after(() => { db.$client.close(); local.close(); rmSync(directory, { recursive: true, force: true }); });

const email = 'cleared-day@example.test';
const WEEK = ['2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25'];
const MON = WEEK[0], TUE = WEEK[1], WED = WEEK[2], THU = WEEK[3];
const LAST_WEEK = '2026-10-14';
const NEXT_WEEK = '2026-10-28';

const move = (name: string): Prescription => ({ kind: 'prescription', occurrenceId: `occ-${name}`, name, perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '' });
const workout = (date: string, title: string): ProgramDay => ({ date, title, nodes: [{ kind: 'group', rounds: 2, title: 'Main', children: [move('Goblet Squat')] }] });
// A local exercise, so a republished day materializes its history again.
local.prepare("INSERT INTO exercises(name) VALUES('Goblet Squat')").run();
const hasContent = (day: ProgramDay) => prescriptionLeaves(day).length > 0;

/** Production holds a workout last week, Mon and Wed of this week, and next week. */
const productionPlan = () => [workout(LAST_WEEK, 'Last week'), workout(MON, 'Monday lift'), workout(WED, 'Wednesday lift'), workout(NEXT_WEEK, 'Next week')];

function migratedRemote(trainingPlan: ProgramDay[]) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  sqlite.prepare('INSERT INTO client_plans(email,data) VALUES(?,?)').run(email, JSON.stringify({ name: 'Synthetic Client', email, joined: '2026-10-01', trainingPlan }));
  return sqlite;
}

/** Local prescribed history for every published date, as sync:pull leaves it. */
function seedHistory(dates: string[]) {
  local.prepare('DELETE FROM history').run();
  for (const date of dates) local.prepare('INSERT INTO history(client_email,date,sets,reps) VALUES(?,?,?,?)').run(email, date, '2', '10');
}
const historyDates = () => (local.prepare('SELECT DISTINCT date FROM history WHERE client_email = ? ORDER BY date').all(email) as Array<{ date: string }>).map((row) => row.date);

/** Build's week as loaded: the production days, empty placeholders elsewhere. */
function loadedWeek(plan: ProgramDay[]): ProgramDay[] {
  return WEEK.map((date, index) => structuredClone(plan.find((day) => day.date === date)) ?? { date, title: `Day ${index + 1} Workout`, nodes: [] });
}

/** What Build's publish sends for an edited week: content days, plus the published days now empty. */
function publication(week: ProgramDay[], publishedDates: string[]) {
  const published = new Set(publishedDates);
  return {
    trainingPlan: week.filter(hasContent),
    clearedDates: clearedPublishedDates(week, (date) => published.has(date), hasContent),
  };
}

async function publishDirect(sqlite: DatabaseSync, body: Record<string, unknown>) {
  const writes: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== 'api.cloudflare.com') throw new Error(`Unexpected transport ${url.href}`);
    const request = JSON.parse(String(init?.body)) as { sql: string; params: Array<string | number | null> };
    if (!/^\s*SELECT/i.test(request.sql)) writes.push(request.sql);
    try {
      return Response.json({ success: true, result: [{ success: true, results: sqlite.prepare(request.sql).all(...request.params) }] });
    } catch (error) {
      return Response.json({ success: false, errors: [{ message: (error as Error).message }] });
    }
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    const response = await publish({ request: new Request('https://coach.invalid/api/publish', { method: 'POST', body: JSON.stringify({ email, weekStart: MON, coachNotes: '', ...body }) }) } as Parameters<typeof publish>[0]);
    return { response, writes };
  } finally { globalThis.fetch = originalFetch; console.error = originalError; }
}

const remotePlan = (sqlite: DatabaseSync) => JSON.parse((sqlite.prepare('SELECT data FROM client_plans WHERE email = ?').get(email) as { data: string }).data).trainingPlan as ProgramDay[];
const titlesByDate = (plan: ProgramDay[]) => Object.fromEntries(plan.map((day) => [day.date, day.title]));

async function publishEdit(edit: (week: ProgramDay[]) => ProgramDay[]) {
  const plan = productionPlan();
  const sqlite = migratedRemote(plan);
  seedHistory(plan.map((day) => day.date));
  const body = publication(edit(loadedWeek(plan)), plan.map((day) => day.date));
  const { response } = await publishDirect(sqlite, body);
  assert.equal(response.status, 200, await response.clone().text());
  return { sqlite, body, result: await response.json() as { removedDates: string[] }, published: remotePlan(sqlite) };
}

test('clearing a published day removes it from the client plan and from local history', async () => {
  const { sqlite, body, result, published } = await publishEdit((week) => clearDay(week, WED, 'Wednesday Workout'));
  assert.deepEqual(body.clearedDates, [WED]);
  assert.deepEqual(result.removedDates, [WED]);
  assert.deepEqual(titlesByDate(published), { [LAST_WEEK]: 'Last week', [MON]: 'Monday lift', [NEXT_WEEK]: 'Next week' });
  assert.deepEqual(historyDates(), [LAST_WEEK, MON, NEXT_WEEK].sort(), 'only the cleared day loses its history; Monday is republished');
  sqlite.close();
});

test('moving a published day onto an empty date leaves exactly one copy, on the new date', async () => {
  const { sqlite, body, published } = await publishEdit((week) => moveDayOnto(week, WED, THU, 'Wednesday Workout'));
  assert.deepEqual(body.clearedDates, [WED]);
  assert.deepEqual(titlesByDate(published), { [LAST_WEEK]: 'Last week', [MON]: 'Monday lift', [THU]: 'Wednesday lift', [NEXT_WEEK]: 'Next week' });
  assert.equal(published.filter((day) => day.title === 'Wednesday lift').length, 1);
  assert.ok(!historyDates().includes(WED), 'the old date keeps no history');
  sqlite.close();
});

test('swapping a published day with an empty date leaves exactly one copy, on the new date', async () => {
  const { sqlite, body, published } = await publishEdit((week) => swapDays(week, WED, THU));
  assert.deepEqual(body.clearedDates, [WED]);
  assert.deepEqual(titlesByDate(published), { [LAST_WEEK]: 'Last week', [MON]: 'Monday lift', [THU]: 'Wednesday lift', [NEXT_WEEK]: 'Next week' });
  assert.equal(published.filter((day) => day.title === 'Wednesday lift').length, 1);
  assert.ok(!historyDates().includes(WED), 'the old date keeps no history');
  sqlite.close();
});

test('days in other weeks, and empty days never published, are untouched', async () => {
  // Tuesday was never published, so emptying it is not a clear. Last week and
  // next week are outside the loaded week, so Build cannot send them.
  const { sqlite, body, result, published } = await publishEdit((week) => week);
  assert.deepEqual(body.clearedDates, []);
  assert.deepEqual(result.removedDates, []);
  assert.deepEqual(titlesByDate(published), titlesByDate(productionPlan()));
  assert.deepEqual(historyDates(), [LAST_WEEK, MON, WED, NEXT_WEEK].sort());
  assert.ok(!body.trainingPlan.some((day) => day.date === TUE));
  sqlite.close();
});

test('the route refuses a cleared date that is also published, or a malformed list, before any remote write', async () => {
  for (const body of [
    { trainingPlan: [workout(WED, 'Wednesday lift')], clearedDates: [WED] },
    { trainingPlan: [], clearedDates: ['Wednesday'] },
    { trainingPlan: [], clearedDates: WED },
  ]) {
    const sqlite = migratedRemote(productionPlan());
    const before = remotePlan(sqlite);
    const { response, writes } = await publishDirect(sqlite, body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.deepEqual(writes, []);
    assert.deepEqual(remotePlan(sqlite), before);
    sqlite.close();
  }
});

test('an older Build that sends no clearedDates publishes exactly as before', async () => {
  const plan = productionPlan();
  const sqlite = migratedRemote(plan);
  const { response } = await publishDirect(sqlite, { trainingPlan: [workout(THU, 'Thursday lift')] });
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(Object.keys(titlesByDate(remotePlan(sqlite))), [LAST_WEEK, MON, WED, THU, NEXT_WEEK]);
  sqlite.close();
});

test('a Build opened before Wednesday was republished elsewhere is refused instead of reverting it', async () => {
  const plan = productionPlan();
  const sqlite = migratedRemote(plan);
  const rawPlan = () => (sqlite.prepare('SELECT data FROM client_plans WHERE email = ?').get(email) as { data: string }).data;
  const loadedHash = publishedPlanHash(rawPlan());

  // Another tab publishes a new Wednesday.
  const other = await publishDirect(sqlite, { trainingPlan: [workout(WED, 'Wednesday changed elsewhere')] });
  assert.equal(other.response.status, 200, await other.response.clone().text());

  // The stale editor edits Monday and publishes its load-time week.
  const edited = loadedWeek(plan).map((day) => day.date === MON ? { ...day, title: 'Monday edited' } : day);
  const { response, writes } = await publishDirect(sqlite, { ...publication(edited, plan.map((day) => day.date)), basePlanHash: loadedHash });
  assert.equal(response.status, 409, await response.clone().text());
  assert.deepEqual(writes, []);
  assert.equal(titlesByDate(remotePlan(sqlite))[WED], 'Wednesday changed elsewhere');

  // The hash a publication returns is the baseline for the next one.
  const { planHash } = await other.response.json() as { planHash: string };
  assert.equal(planHash, publishedPlanHash(rawPlan()));
  sqlite.close();
});

test('a publication refreshes the local mirror Today reads, without waiting for a sync', async () => {
  // A stale mirror row under different casing, as sync:pull left it before this publication.
  local.prepare('INSERT INTO published_client_plans(email,data,updated_at) VALUES(?,?,1)').run(email.toUpperCase(), JSON.stringify({ trainingPlan: productionPlan() }));
  const { sqlite } = await publishEdit((week) => clearDay(week, WED, 'Wednesday Workout'));
  const rows = local.prepare('SELECT data FROM published_client_plans WHERE lower(email) = ?').all(email) as Array<{ data: string }>;
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].data), JSON.parse((sqlite.prepare('SELECT data FROM client_plans WHERE email = ?').get(email) as { data: string }).data));
  sqlite.close();
});
