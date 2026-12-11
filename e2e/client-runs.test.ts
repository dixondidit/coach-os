import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  clientRunCreateSchema,
  clientRunUpdateSchema,
  extractGarminActivityId,
  formatDuration,
  formatMiles,
  formatPacePerMile,
  formatRunCompact,
  formatTotalMiles,
  milesToMeters,
  normalizeRunSourceUrl,
  parseDurationInput,
  type ClientRun,
} from '../src/lib/clientRuns';
import {
  adminRunsDelete,
  adminRunsGet,
  adminRunsPatch,
  adminRunsPost,
  loadClientRuns,
} from '../src/lib/clientRunsStore';
import { clientDashboardGet } from '../src/lib/clientDashboardRoute';
import { clientProgressSummary } from '../src/lib/clientProgressSummary';
import { buildWeek, describeDay } from '../tools/coach-os/src/lib/todayDashboard';
import { summarizeRunsByDate } from '../tools/coach-os/src/lib/todayDashboardLoader';
import { liveAvailability, liveRunRows } from '../tools/coach-os/src/lib/dayLedger';
import { progressView } from '../tools/coach-os/src/lib/clientProgress';
import { fetchClientRuns } from '../tools/coach-os/src/lib/productionIngest';
import { migrationFiles } from './support/d1-migrations.mjs';

/**
 * Logged Runs (#570, ADR 0054): synthetic data only.
 */

const SERVICE_SUB = 'coach-os-service-sub';
const SERVICE_USER = { sub: SERVICE_SUB };
const CLIENT_EMAIL = 'runner@example.com';

function createD1Database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  for (const file of migrationFiles(new URL('../db/migrations', import.meta.url).pathname)) {
    sqlite.exec(readFileSync(new URL(`../db/migrations/${file}`, import.meta.url).pathname, 'utf8'));
  }
  sqlite.prepare('INSERT INTO clients (email, name, status) VALUES (?, ?, ?)').run(CLIENT_EMAIL, 'Test Runner', 'active');
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(
    CLIENT_EMAIL,
    JSON.stringify({ name: 'Test Runner', email: CLIENT_EMAIL, trainingPlan: [] }),
  );
  return sqlite;
}

function asD1(sqlite: DatabaseSync): any {
  const wrap = (sql: string, values: SQLInputValue[] = []) => {
    const run = () => {
      const statement = sqlite.prepare(sql);
      if (statement.columns().length) return { results: statement.all(...values).map((row) => ({ ...row })), meta: { changes: 0 } };
      return { results: [], meta: { changes: Number(statement.run(...values).changes) } };
    };
    return {
      bind: (...next: SQLInputValue[]) => wrap(sql, next),
      first: async () => run().results[0] ?? null,
      all: async () => run(),
      run: async () => run(),
      runSync: run,
    };
  };
  return {
    prepare: (sql: string) => wrap(sql),
    batch: async (statements: Array<{ runSync: () => unknown }>) => statements.map((statement) => statement.runSync()),
  };
}

function makeSyntheticRun(overrides: Partial<ClientRun> = {}): ClientRun {
  return {
    id: 'run-synth-1',
    clientEmail: CLIENT_EMAIL,
    runDate: '2026-12-02',
    distanceMeters: milesToMeters(4.2),
    durationSeconds: 2295, // 38:15
    avgHr: 152,
    maxHr: 168,
    avgCadence: 174,
    title: 'Easy run',
    clientNote: 'Felt relaxed on flat roads.',
    source: 'manual',
    sourceUrl: 'https://connect.garmin.com/modern/activity/12345678901',
    externalId: '12345678901',
    createdAt: 1764700000,
    updatedAt: 1764700000,
    ...overrides,
  };
}

test('clientRuns formatting, parsing, and Garmin URL helpers work with canonical units', () => {
  const meters = milesToMeters(4.25);
  assert.equal(formatMiles(meters), '4.25 mi');
  assert.equal(formatMiles(milesToMeters(3)), '3 mi');

  assert.equal(parseDurationInput('38:15'), 2295);
  assert.equal(parseDurationInput('1:05:12'), 3912);
  assert.equal(parseDurationInput('42'), 2520);
  assert.equal(parseDurationInput('38.5'), 2310);
  assert.equal(parseDurationInput('12:60'), null);
  assert.equal(parseDurationInput('0'), null);
  assert.equal(parseDurationInput('abc'), null);

  assert.equal(formatDuration(2295), '38:15');
  assert.equal(formatDuration(3912), '1:05:12');
  assert.equal(formatPacePerMile(milesToMeters(5), 2700), '9:00/mi');

  assert.equal(extractGarminActivityId('https://connect.garmin.com/modern/activity/19876543210'), '19876543210');
  assert.equal(extractGarminActivityId('https://connect.garmin.com/app/activity/19876543210?foo=1'), '19876543210');
  assert.equal(extractGarminActivityId('https://example.com/activity/19876543210'), null);
  assert.equal(normalizeRunSourceUrl('javascript:alert(1)'), null);
  assert.equal(normalizeRunSourceUrl('http://connect.garmin.com/modern/activity/19876543210'), null);

  const run = makeSyntheticRun();
  assert.equal(formatRunCompact(run), '4.2 mi · 38:15 · 9:06/mi · HR 152 avg / 168 max · 174 spm');
  assert.equal(formatTotalMiles([run, makeSyntheticRun({ distanceMeters: milesToMeters(6.3) })]), '10.5 mi');
});

test('clientRuns Zod schemas reject invalid heart rate and URL payloads', () => {
  const badHr = clientRunCreateSchema.safeParse({
    runDate: '2026-12-02',
    distanceMeters: 5000,
    durationSeconds: 1500,
    avgHr: 170,
    maxHr: 160,
  });
  assert.equal(badHr.success, false);

  const badUrl = clientRunUpdateSchema.safeParse({
    id: 'run-1',
    runDate: '2026-12-02',
    distanceMeters: 5000,
    durationSeconds: 1500,
    sourceUrl: 'javascript:alert(1)',
  });
  assert.equal(badUrl.success, false);
});

test('admin runs API enforces auth, CRUD, duplicate Garmin link detection, and dashboard reads', async () => {
  const sqlite = createD1Database();
  const db = asD1(sqlite);

  // Unauthenticated request is rejected.
  const unauth = await adminRunsGet({
    db,
    identity: { email: CLIENT_EMAIL },
    serviceSub: SERVICE_SUB,
    url: new URL(`https://coaching.example/api/admin/runs?email=${CLIENT_EMAIL}`),
  });
  assert.equal(unauth.status, 401);

  // Create a run via POST.
  const createRes = await adminRunsPost({
    db,
    identity: SERVICE_USER,
    serviceSub: SERVICE_SUB,
    url: new URL(`https://coaching.example/api/admin/runs?email=${CLIENT_EMAIL}`),
    request: new Request('https://coaching.example/api/admin/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runDate: '2026-12-02',
        distanceMeters: milesToMeters(5),
        durationSeconds: 2700,
        avgHr: 154,
        maxHr: 171,
        avgCadence: 176,
        title: 'Midweek aerobic',
        clientNote: 'Calf felt fine after mile 2.',
        sourceUrl: 'https://connect.garmin.com/modern/activity/55544433322',
      }),
    }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { run: ClientRun };
  assert.equal(created.run.externalId, '55544433322');
  assert.equal(created.run.avgCadence, 176);

  // Duplicate Garmin activity link returns 409.
  const dupRes = await adminRunsPost({
    db,
    identity: SERVICE_USER,
    serviceSub: SERVICE_SUB,
    url: new URL(`https://coaching.example/api/admin/runs?email=${CLIENT_EMAIL}`),
    request: new Request('https://coaching.example/api/admin/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runDate: '2026-12-02',
        distanceMeters: milesToMeters(5),
        durationSeconds: 2700,
        sourceUrl: 'https://connect.garmin.com/modern/activity/55544433322',
      }),
    }),
  });
  assert.equal(dupRes.status, 409);

  // Dashboard admin route serves the run in workout, week-ledger, and progress resources.
  const workoutRes = await clientDashboardGet({
    db,
    identity: SERVICE_USER,
    serviceSub: SERVICE_SUB,
    url: new URL(`https://coaching.example/api/admin/client-dashboard?email=${CLIENT_EMAIL}&resource=workout`),
  });
  assert.equal(workoutRes.status, 200);
  const workoutBody = (await workoutRes.json()) as { runs: ClientRun[]; availability: { runs: string } };
  assert.equal(workoutBody.availability.runs, 'ok');
  assert.equal(workoutBody.runs.length, 1);
  assert.equal(workoutBody.runs[0].id, created.run.id);

  const ledgerRes = await clientDashboardGet({
    db,
    identity: SERVICE_USER,
    serviceSub: SERVICE_SUB,
    url: new URL(`https://coaching.example/api/admin/client-dashboard?email=${CLIENT_EMAIL}&resource=week-ledger&from=2026-11-30&to=2026-12-06`),
  });
  assert.equal(ledgerRes.status, 200);
  const ledgerBody = (await ledgerRes.json()) as { runs: ClientRun[] };
  assert.equal(ledgerBody.runs.length, 1);

  const progressRes = await clientDashboardGet({
    db,
    identity: SERVICE_USER,
    serviceSub: SERVICE_SUB,
    url: new URL(`https://coaching.example/api/admin/client-dashboard?email=${CLIENT_EMAIL}&resource=progress`),
  });
  assert.equal(progressRes.status, 200);
  const progressBody = (await progressRes.json()) as { summary: { runs?: ClientRun[] } };
  assert.equal(progressBody.summary.runs?.length, 1);

  // Patch updates fields.
  const patchRes = await adminRunsPatch({
    db,
    identity: SERVICE_USER,
    serviceSub: SERVICE_SUB,
    url: new URL(`https://coaching.example/api/admin/runs?email=${CLIENT_EMAIL}`),
    request: new Request('https://coaching.example/api/admin/runs', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: created.run.id,
        runDate: '2026-12-02',
        distanceMeters: milesToMeters(5.5),
        durationSeconds: 2970,
        avgHr: 156,
        maxHr: 172,
        avgCadence: 178,
        title: 'Updated aerobic',
        clientNote: 'Longer finish.',
        source: 'manual',
        sourceUrl: created.run.sourceUrl,
      }),
    }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { run: ClientRun };
  assert.equal(patched.run.title, 'Updated aerobic');
  assert.equal(formatMiles(patched.run.distanceMeters), '5.5 mi');

  // Delete removes the row.
  const deleteRes = await adminRunsDelete({
    db,
    identity: SERVICE_USER,
    serviceSub: SERVICE_SUB,
    url: new URL(`https://coaching.example/api/admin/runs?email=${CLIENT_EMAIL}&id=${created.run.id}`),
    request: new Request('https://coaching.example/api/admin/runs', { method: 'DELETE' }),
  });
  assert.equal(deleteRes.status, 200);
  assert.deepEqual(await loadClientRuns(db, CLIENT_EMAIL), []);
});

test('missing client_runs table degrades cleanly in D1 reads and sync:pull', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const db = asD1(sqlite);
  assert.deepEqual(await loadClientRuns(db, CLIENT_EMAIL), []);

  const pulled = fetchClientRuns(() => {
    throw new Error('no such table: client_runs');
  });
  assert.deepEqual(pulled, []);
});

test('Coach OS Today, Day Ledger, and Progress include synthetic runs', () => {
  const runInWindow = makeSyntheticRun({ id: 'r1', runDate: '2026-12-02' });
  const runBeforeWindow = makeSyntheticRun({ id: 'r0', runDate: '2026-10-01', title: 'Old run', clientNote: null });
  const futureRun = makeSyntheticRun({ id: 'r2', runDate: '2026-12-10', title: 'Future run' });

  // Client Progress Summary filters out future runs.
  const summary = clientProgressSummary([], '2026-12-05', 8, [runInWindow, futureRun]);
  assert.equal(summary.runs?.length, 1);
  assert.equal(summary.runs?.[0].id, 'r1');

  // Coach OS Today week strip marks run days and formats labels.
  const week = buildWeek('2026-12-03', new Map(), new Set(), '2026-12-03', summarizeRunsByDate([runInWindow]));
  const wed = week.find((cell) => cell.date === '2026-12-02');
  assert.equal(wed?.runCount, 1);
  assert.equal(wed?.runLabel, '4.2 mi run');
  assert.equal(describeDay(wed!), '4.2 mi run');

  // Coach OS Day Ledger liveRunRows and availability.
  assert.equal(liveRunRows([runInWindow, { bad: true }]).length, 1);
  assert.equal(liveAvailability({ runs: [runInWindow], availability: { runs: 'ok' } }).runs, 'ok');

  // Coach OS Progress view filters to window.
  const view = progressView({ today: '2026-12-05', recorded: [], sessionDates: [], runs: [runInWindow, runBeforeWindow, futureRun] }, 8);
  assert.equal(view.runs.length, 1);
  assert.equal(view.runs[0].id, 'r1');
});
