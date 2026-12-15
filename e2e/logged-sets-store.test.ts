import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { hasMigrationFile, readMigrationOrInitial } from './support/d1-migrations.mjs';
import { requiresCloudflareAccess } from '../src/lib/accessPolicy';
import { loadCompletionMarks } from '../src/lib/workoutChecks';
import {
  loadLoggedSets,
  loadLoggedSetsForPlan,
  loggedSetsPost,
  loggedSetsRequestSchema,
  saveLoggedSets,
  type LoggedSetsRequest,
} from '../src/lib/loggedSetsStore';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';

/**
 * Saved Logged Sets (issue #330, ADR 0046): the D1 table, the write that
 * checks entries against the plan the client saw and ticks their marks, and
 * the reads the dashboard and Coach OS preview use.
 */

const CLIENT = 'client@example.com';
const DATE = '2026-11-09';
const SCHEMA = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations', import.meta.url));
const MIGRATION = readMigrationOrInitial(MIGRATIONS_DIR, '0025_logged_sets.sql');
const LEVEL_MIGRATION = hasMigrationFile(MIGRATIONS_DIR, '0035_logged_sets_level.sql')
  ? readFileSync(path.join(MIGRATIONS_DIR, '0035_logged_sets_level.sql'), 'utf8')
  : '';
const RPM_MIGRATION = readFileSync(path.join(MIGRATIONS_DIR, '0003_logged_sets_rpm.sql'), 'utf8');

function tableDdl(name: string) {
  const match = new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`).exec(SCHEMA);
  assert.ok(match, `db/schema.sql defines ${name}`);
  return match[0];
}

const ex = (name: string, occurrenceId?: string, stable?: string): Prescription => ({
  kind: 'prescription', name, perRound: [{ reps: '8', load: '20#', rpe: '' }], uniform: true, notes: '',
  ...(occurrenceId ? { occurrenceId } : {}), ...(stable ? { exerciseStableId: stable } : {}),
});
const group = (rounds: number, children: Group['children'], extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

const day: ProgramDay = {
  date: DATE,
  title: 'Lower A',
  nodes: [
    group(2, [ex('Goblet Squat', 'squat', 'stable-squat'), ex('Bench Press', 'bench')], { title: 'Superset A' }),
    group(1, [group(2, [ex('Copenhagen Plank')], { sideOrder: 'left-right' })], { title: 'Finisher' }),
  ],
};

function d1(sqlite: DatabaseSync): any {
  const plain = (row: unknown) => (row ? { ...(row as Record<string, unknown>) } : null);
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => plain(statement.get(...values)),
    all: async () => ({ results: statement.all(...values).map(plain) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
    runSync: () => statement.run(...values),
  });
  return {
    prepare: (sql: string) => wrap(sqlite.prepare(sql)),
    // D1 runs a batch as one transaction.
    batch: async (statements: Array<{ runSync: () => unknown }>) => {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.runSync());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function fixture(plan: ProgramDay[] = [day]) {
  const sqlite = new DatabaseSync(':memory:');
  for (const table of ['clients', 'client_plans', 'workout_checks', 'logged_sets']) sqlite.exec(tableDdl(table));
  sqlite.exec(MIGRATION);
  if (LEVEL_MIGRATION) sqlite.exec(LEVEL_MIGRATION);
  sqlite.exec(RPM_MIGRATION);
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(CLIENT, JSON.stringify({ name: 'Client', trainingPlan: plan }));
  const db = d1(sqlite);
  db.sqlite = sqlite;
  return db;
}
const republish = (db: any, plan: ProgramDay[]) =>
  db.sqlite.prepare('UPDATE client_plans SET data = ? WHERE email = ?').run(JSON.stringify({ name: 'Client', trainingPlan: plan }), CLIENT);

const rows = (db: any) => db.sqlite.prepare('SELECT * FROM logged_sets ORDER BY occurrence_key, round, side').all() as Array<Record<string, any>>;
const checkRows = (db: any) => db.sqlite.prepare('SELECT * FROM workout_checks ORDER BY occurrence_key, round, side').all() as Array<Record<string, any>>;
const at = (minute: number) => `2026-11-09T18:${String(minute).padStart(2, '0')}:00.000Z`;
type SetInput = Partial<LoggedSetsRequest['sets'][number]> & { occurrence: string };
const request = (sets: SetInput[], date = DATE): LoggedSetsRequest => ({
  owner: CLIENT,
  date,
  sets: sets.map((set) => ({ round: 1, side: '', weightLb: 20, reps: 8, holdSeconds: null, level: null, rpm: null, changedAt: at(0), ...set })),
});
const save = (db: any, body: LoggedSetsRequest, email = CLIENT) =>
  saveLoggedSets(db, email, body, { now: new Date('2026-11-10T00:00:00Z') });

test('migrations 0025 and 0035 apply on top of schema.sql, 0025 again without harm, and on their own match it', () => {
  const db = fixture();
  db.sqlite.exec(MIGRATION);
  const columns = (sqlite: DatabaseSync) => (sqlite.prepare('PRAGMA table_info(logged_sets)').all() as Array<{ name: string; type: string; notnull: number; pk: number }>)
    .map(({ name, type, notnull, pk }) => ({ name, type, notnull, pk }));
  assert.deepEqual(columns(db.sqlite).map((column) => column.name), [
    'client_email', 'workout_date', 'occurrence_key', 'round', 'side', 'weight_lb', 'reps', 'hold_seconds', 'exercise_stable_id', 'exercise_name', 'changed_at', 'level', 'rpm',
  ]);
  const migrated = new DatabaseSync(':memory:');
  migrated.exec(MIGRATION);
  if (LEVEL_MIGRATION) migrated.exec(LEVEL_MIGRATION);
  migrated.exec(RPM_MIGRATION);
  assert.deepEqual(columns(migrated), columns(db.sqlite));
  const ddl = (sqlite: DatabaseSync) => (sqlite.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'logged_sets' AND sql IS NOT NULL ORDER BY name").all() as Array<{ sql: string }>).map((row) => row.sql.replace(/\s+/g, ' '));
  const fromSchema = new DatabaseSync(':memory:');
  for (const statement of SCHEMA.split(/;\s*\n/).filter((text) => /logged_sets/.test(text))) fromSchema.exec(`${statement};`);
  // schema.sql is the base the ALTER migrations build on (as for every added column), so only the indexes' DDL is compared.
  assert.deepEqual(ddl(migrated).filter((sql) => /INDEX/.test(sql)), ddl(fromSchema).filter((sql) => /INDEX/.test(sql)));
  const insert = migrated.prepare('INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, exercise_name, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  assert.throws(() => insert.run(CLIENT, DATE, 'squat', 0, '', 'Squat', at(0)));
  assert.throws(() => insert.run(CLIENT, DATE, 'squat', 1, 'both', 'Squat', at(0)));
});

test('/api/feedback/logged-sets sits behind Access', () => {
  assert.equal(requiresCloudflareAccess('/api/feedback/logged-sets'), true);
});

test('saved Logged Sets load back with the plan facts, non-empty only', async () => {
  const db = fixture();
  const result = await save(db, request([
    { occurrence: 'squat', round: 1, weightLb: 25, reps: 10 },
    { occurrence: 'bench', round: 2, weightLb: null, reps: 6 },
    { occurrence: 'path:1.0.0', round: 1, side: 'left', weightLb: null, reps: null, holdSeconds: 30 },
    { occurrence: 'path:1.0.0', round: 1, side: 'right', weightLb: null, reps: null, holdSeconds: null },
  ]));
  assert.deepEqual(result, { status: 'saved', saved: 4 });
  const loaded = await loadLoggedSets(db, CLIENT, DATE, DATE);
  assert.deepEqual(loaded, [
    { date: DATE, occurrence: 'bench', round: 2, side: '', weightLb: null, reps: 6, holdSeconds: null, level: null, rpm: null, exerciseStableId: null, exerciseName: 'Bench Press' },
    { date: DATE, occurrence: 'path:1.0.0', round: 1, side: 'left', weightLb: null, reps: null, holdSeconds: 30, level: null, rpm: null, exerciseStableId: null, exerciseName: 'Copenhagen Plank' },
    { date: DATE, occurrence: 'squat', round: 1, side: '', weightLb: 25, reps: 10, holdSeconds: null, level: null, rpm: null, exerciseStableId: 'stable-squat', exerciseName: 'Goblet Squat' },
  ]);
  assert.equal(rows(db).length, 4, 'the cleared set is kept as a row');
  assert.deepEqual(await loadLoggedSets(db, 'other@example.com', DATE, DATE), []);
});

test('level round-trips, and a request without level saves it as none', async () => {
  const db = fixture();
  await save(db, request([{ occurrence: 'squat', round: 1, weightLb: null, reps: null, level: 12 }]));
  const { level: _omitted, ...older } = request([{ occurrence: 'squat', round: 2 }]).sets[0];
  const parsed = loggedSetsRequestSchema.parse({ date: DATE, sets: [older] });
  assert.equal(parsed.sets[0].level, null);
  await save(db, parsed);
  assert.deepEqual((await loadLoggedSets(db, CLIENT, DATE, DATE)).map((set) => [set.round, set.level]), [[1, 12], [2, null]]);
  assert.deepEqual(rows(db).map((row) => row.level), [12, null]);
  // A level alone is a logged set: it ticks the mark and is not read as cleared.
  assert.deepEqual(await loadCompletionMarks(db, CLIENT, DATE, DATE), { [DATE]: ['squat|1|', 'squat|2|'] });
});

test('weight is rounded to one decimal and the email is stored lowercased', async () => {
  const db = fixture();
  await save(db, request([{ occurrence: 'squat', weightLb: 12.46 }]), ' Client@Example.COM ');
  assert.deepEqual(rows(db).map((row) => [row.client_email, row.weight_lb]), [[CLIENT, 12.5]]);
});

test('a whole-exercise value written to every slot loads as one row per slot', async () => {
  const db = fixture();
  await save(db, request([{ occurrence: 'squat', round: 1, weightLb: 30, reps: 10 }, { occurrence: 'squat', round: 2, weightLb: 30, reps: 10 }]));
  assert.deepEqual((await loadLoggedSets(db, CLIENT, DATE, DATE)).map((set) => [set.round, set.weightLb, set.reps]), [[1, 30, 10], [2, 30, 10]]);
});

test('a value ticks the matching Completion Mark; clearing neither ticks nor unticks', async () => {
  const db = fixture();
  await save(db, request([
    { occurrence: 'squat', round: 1 },
    { occurrence: 'bench', round: 1, weightLb: null, reps: null, holdSeconds: null },
  ]));
  assert.deepEqual(await loadCompletionMarks(db, CLIENT, DATE, DATE), { [DATE]: ['squat|1|'] });
  assert.deepEqual(checkRows(db).map((row) => [row.occurrence_key, row.checked, row.exercise_name, row.changed_at]), [['squat', 1, 'Goblet Squat', at(0)]]);
  // Clear the squat values later: the tick stays.
  await save(db, request([{ occurrence: 'squat', round: 1, weightLb: null, reps: null, changedAt: at(2) }]));
  assert.deepEqual(await loadCompletionMarks(db, CLIENT, DATE, DATE), { [DATE]: ['squat|1|'] });
  assert.deepEqual(await loadLoggedSets(db, CLIENT, DATE, DATE), []);
  // A mark the client unticked is ticked again by a new value, and the tick never beats a newer untick.
  db.sqlite.prepare("UPDATE workout_checks SET checked = 0, changed_at = ? WHERE occurrence_key = 'squat'").run(at(5));
  await save(db, request([{ occurrence: 'squat', round: 1, weightLb: 20, changedAt: at(3) }]));
  assert.deepEqual(checkRows(db).map((row) => [row.checked, row.changed_at]), [[0, at(5)]]);
  await save(db, request([{ occurrence: 'squat', round: 1, weightLb: 20, changedAt: at(6) }]));
  assert.deepEqual(checkRows(db).map((row) => [row.checked, row.changed_at]), [[1, at(6)]]);
  // Logging again on a set already ticked keeps the time it was ticked.
  await save(db, request([{ occurrence: 'squat', round: 1, weightLb: 25, changedAt: at(8) }]));
  assert.deepEqual(checkRows(db).map((row) => [row.checked, row.changed_at]), [[1, at(6)]]);
});

test('latest wins, and changedAt is clamped to the server clock as UTC', async () => {
  const db = fixture();
  await save(db, request([{ occurrence: 'squat', weightLb: 30, changedAt: at(5) }]));
  await save(db, request([{ occurrence: 'squat', weightLb: 10, changedAt: at(3) }]));
  assert.deepEqual(rows(db).map((row) => [row.weight_lb, row.changed_at]), [[30, at(5)]]);
  await save(db, request([{ occurrence: 'squat', weightLb: 35, changedAt: at(5) }]));
  assert.deepEqual(rows(db).map((row) => row.weight_lb), [35]);
  await save(db, request([{ occurrence: 'bench', changedAt: '2026-11-09T13:00:00-05:00' }, { occurrence: 'squat', round: 2, changedAt: '2027-01-01T00:00:00.000Z' }]));
  assert.deepEqual(rows(db).map((row) => [row.occurrence_key, row.round, row.changed_at]), [
    ['bench', 1, '2026-11-09T18:00:00.000Z'], ['squat', 1, at(5)], ['squat', 2, '2026-11-10T00:00:00.000Z'],
  ]);
});

test('a set the day cannot hold means the plan changed, and nothing is written', async () => {
  const db = fixture();
  const result = await save(db, request([{ occurrence: 'squat' }, { occurrence: 'squat', round: 3 }, { occurrence: 'gone' }]));
  assert.deepEqual(result, { status: 'plan-changed', unknown: ['squat|3|', 'gone|1|'] });
  assert.deepEqual(rows(db), []);
  assert.deepEqual(checkRows(db), []);
});

test('a failing batch writes neither the sets nor the marks', async () => {
  const db = fixture();
  db.sqlite.exec('DROP TABLE workout_checks');
  await assert.rejects(() => save(db, request([{ occurrence: 'squat' }])));
  assert.deepEqual(rows(db), []);
});

test('a date with no workout, or an unknown or archived client, is not found', async () => {
  const db = fixture();
  assert.deepEqual(await save(db, request([{ occurrence: 'squat' }], '2026-11-10')), { status: 'not-found' });
  assert.deepEqual(await save(db, request([{ occurrence: 'squat' }]), 'other@example.com'), { status: 'not-found' });
  db.sqlite.prepare("INSERT INTO clients (email, name, status) VALUES (?, 'Client', 'archived')").run(CLIENT);
  assert.deepEqual(await save(db, request([{ occurrence: 'squat' }])), { status: 'not-found' });
  assert.deepEqual(rows(db), []);
});

test('a republish keeps logged values on exercises that still exist', async () => {
  const db = fixture();
  await save(db, request([
    { occurrence: 'squat', round: 1, weightLb: 25, reps: 10 },
    { occurrence: 'bench', round: 1, weightLb: 40, reps: 5 },
  ]));
  // Coach moves the squat into another section, renames it, and removes the bench press.
  const republished: ProgramDay = {
    date: DATE,
    title: 'Lower A',
    nodes: [
      group(2, [ex('Front Squat', 'squat', 'stable-squat')], { title: 'Moved' }),
      group(1, [ex('Plank', 'plank')], { title: 'Finisher' }),
    ],
  };
  republish(db, [republished]);
  const loaded = await loadLoggedSets(db, CLIENT, DATE, DATE);
  assert.deepEqual(loaded.map((set) => [set.occurrence, set.exerciseName, set.weightLb]), [['bench', 'Bench Press', 40], ['squat', 'Goblet Squat', 25]]);
  // Saving to the kept exercise still works and takes the new name; the removed one is a 409.
  assert.deepEqual(await save(db, request([{ occurrence: 'squat', round: 2, weightLb: 27.5, changedAt: at(4) }])), { status: 'saved', saved: 1 });
  assert.equal(rows(db).find((row) => row.occurrence_key === 'squat' && row.round === 2)?.exercise_name, 'Front Squat');
  assert.deepEqual(await save(db, request([{ occurrence: 'bench', round: 1, weightLb: 45 }])), { status: 'plan-changed', unknown: ['bench|1|'] });
  assert.equal(rows(db).find((row) => row.occurrence_key === 'bench')?.weight_lb, 40);
});

test('loadLoggedSetsForPlan covers the plan window plus 367 days before it', async () => {
  const db = fixture();
  const insert = db.sqlite.prepare("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, reps, exercise_name, changed_at) VALUES (?, ?, 'a', 1, '', 5, 'Squat', ?)");
  // 2026-11-02 minus 367 days is 2025-10-31.
  for (const date of ['2025-10-30', '2025-10-31', '2026-10-01', '2026-11-09', '2026-11-10']) insert.run(CLIENT, date, at(0));
  insert.run('other@example.com', '2026-10-01', at(0));
  const plan = [{ date: '2026-11-09' }, { date: '2026-11-02' }];
  assert.deepEqual((await loadLoggedSetsForPlan(db, ` ${CLIENT.toUpperCase()} `, plan)).map((set) => set.date), ['2025-10-31', '2026-10-01', '2026-11-09']);
  assert.deepEqual(await loadLoggedSetsForPlan(db, CLIENT, []), []);
});

test('a missing table loads as no Logged Sets', async () => {
  assert.deepEqual(await loadLoggedSets(d1(new DatabaseSync(':memory:')), CLIENT, DATE, DATE), []);
});

test('the request schema rejects bad dates, rounds, sides, numbers and sizes', () => {
  const valid = request([{ occurrence: 'squat' }]);
  assert.ok(loggedSetsRequestSchema.safeParse(valid).success);
  assert.ok(loggedSetsRequestSchema.safeParse(request([{ occurrence: 'squat', weightLb: null, reps: null, holdSeconds: null }])).success);
  const bad = (change: (body: any) => void) => {
    const body = structuredClone(valid) as any;
    change(body);
    return loggedSetsRequestSchema.safeParse(body).success;
  };
  assert.equal(bad((body) => { body.date = '2026-13-01'; }), false);
  assert.equal(bad((body) => { body.sets[0].round = 0; }), false);
  assert.equal(bad((body) => { body.sets[0].side = 'both'; }), false);
  assert.equal(bad((body) => { body.sets[0].weightLb = -1; }), false);
  assert.equal(bad((body) => { body.sets[0].weightLb = 2001; }), false);
  assert.equal(bad((body) => { body.sets[0].reps = 1.5; }), false);
  assert.equal(bad((body) => { body.sets[0].reps = 1001; }), false);
  assert.equal(bad((body) => { body.sets[0].holdSeconds = 3601; }), false);
  assert.equal(bad((body) => { body.sets[0].holdSeconds = '30'; }), false);
  assert.equal(bad((body) => { body.sets[0].level = 101; }), false);
  assert.equal(bad((body) => { body.sets[0].level = 1.5; }), false);
  assert.equal(bad((body) => { delete body.sets[0].reps; }), false);
  assert.equal(bad((body) => { body.sets[0].changedAt = 'yesterday'; }), false);
  assert.equal(bad((body) => { body.sets = []; }), false);
  assert.equal(bad((body) => { body.sets = Array(301).fill(body.sets[0]); }), false);
});

// GHSA-mrhx-c7xc-m3w5 (issue #356): zod before 4.6.6 checked every element of
// an array over its max(), one issue per bad field, so a few MB of junk sets
// grew the heap past the Worker's 128 MB limit. Now the length check stops it.
test('an oversized array is refused on its length alone, without checking each set', () => {
  const result = loggedSetsRequestSchema.safeParse({ date: DATE, sets: Array(10_000).fill({}) });
  assert.equal(result.success, false);
  // Count first: on the old zod a deepEqual diff of ~70,000 issues takes minutes.
  assert.equal(result.error?.issues.length, 1);
  assert.deepEqual(result.error?.issues.map((issue) => [issue.code, issue.path.join('.')]), [['too_big', 'sets']]);
});

// The route

const ORIGIN = 'https://coaching.example';
const URL_ = new URL(`${ORIGIN}/api/feedback/logged-sets`);
type PostOptions = { user?: { email?: string; impersonating?: boolean } | null; origin?: string | null; body?: unknown };
const post = (db: any, { user = { email: CLIENT }, origin = ORIGIN, body = request([{ occurrence: 'squat' }]) }: PostOptions = {}) =>
  loggedSetsPost({
    db,
    locals: { user: user ?? undefined },
    url: URL_,
    request: new Request(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });

async function expectResponse(response: Response, status: number, body: unknown) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), body);
}

test('the route saves for the signed-in client', async () => {
  const db = fixture();
  await expectResponse(await post(db), 200, { saved: 1 });
  assert.equal((await loadLoggedSets(db, CLIENT, DATE, DATE)).length, 1);
});

test('the route refuses no identity, another origin, impersonation and bad bodies before writing', async () => {
  const db = fixture();
  await expectResponse(await post(db, { user: null }), 401, { error: 'Unauthorized' });
  await expectResponse(await post(db, { user: { email: '  ' } }), 401, { error: 'Unauthorized' });
  await expectResponse(await post(db, { origin: null }), 403, { error: 'Forbidden: Origin mismatch' });
  await expectResponse(await post(db, { origin: 'https://evil.example' }), 403, { error: 'Forbidden: Origin mismatch' });
  await expectResponse(await post(db, { user: { email: CLIENT, impersonating: true } }), 403, { error: 'impersonating' });
  await expectResponse(await post(db, { body: '{not json' }), 400, { error: 'Invalid logged sets' });
  await expectResponse(await post(db, { body: { date: DATE, sets: [] } }), 400, { error: 'Invalid logged sets' });
  assert.deepEqual(rows(db), []);
});

test('the route keeps another owner\'s queued write out of the signed-in account (issue #516)', async () => {
  const db = fixture();
  const owned = (owner: string) => ({ ...request([{ occurrence: 'squat' }]), owner });
  await expectResponse(await post(db, { body: owned('someone-else@example.com') }), 401, { error: 'owner-mismatch' });
  assert.deepEqual(rows(db), []);
  // Before the plan is read: a 404 or 409 would make the dashboard drop the entry for good.
  await expectResponse(await post(db, { body: { ...request([{ occurrence: 'gone' }]), owner: 'someone-else@example.com' } }), 401, { error: 'owner-mismatch' });
  await expectResponse(await post(db, { body: { ...request([{ occurrence: 'squat' }], '2026-10-28'), owner: 'someone-else@example.com' } }), 401, { error: 'owner-mismatch' });
  // The owner is matched the way the session email is: trimmed, any case.
  await expectResponse(await post(db, { body: owned(` ${CLIENT.toUpperCase()} `) }), 200, { saved: 1 });
  // A bundle from before #516 names no owner, so its queue could be anyone's: it is held, not saved or dropped.
  const { owner: _owner, ...ownerless } = request([{ occurrence: 'squat', changedAt: at(1) }]);
  await expectResponse(await post(db, { body: ownerless }), 401, { error: 'owner-mismatch' });
});

test('the route answers 404 for a day not in the plan and 409 when the plan changed', async () => {
  const db = fixture();
  await expectResponse(await post(db, { body: request([{ occurrence: 'squat' }], '2026-11-10') }), 404, { error: 'workout-not-found' });
  await expectResponse(await post(db, { body: request([{ occurrence: 'gone' }]) }), 409, { error: 'plan-changed' });
  assert.deepEqual(rows(db), []);
});

test('the route answers 500 without detail when the write fails', async () => {
  const db = fixture();
  db.sqlite.exec('DROP TABLE logged_sets');
  const original = console.error;
  console.error = () => {};
  try { await expectResponse(await post(db), 500, { error: 'Logged sets could not be saved' }); }
  finally { console.error = original; }
});

test('the route answers 5xx, not 404, when the plan cannot be read (issue #371)', async () => {
  const original = console.error;
  console.error = () => {};
  try {
    for (const table of ['clients', 'client_plans']) {
      const db = fixture();
      db.sqlite.exec(`DROP TABLE ${table}`);
      const response = await loggedSetsPost({
        db, locals: { user: { email: CLIENT } }, url: URL_,
        request: new Request(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify(request([{ occurrence: 'squat' }])) }),
      });
      assert.equal(response.status, 500, `${table} unreadable`);
      assert.deepEqual(rows(db), []);
    }
    const corrupt = fixture();
    corrupt.sqlite.exec('DROP TRIGGER IF EXISTS fence_client_plan_update; DROP TRIGGER IF EXISTS remember_plan_media_update;');
    corrupt.sqlite.prepare('UPDATE client_plans SET data = ?').run('{not json');
    assert.equal((await post(corrupt)).status, 500, 'an unreadable plan');
  } finally {
    console.error = original;
  }
});

test('rpm saves, loads, validates integer 0..300 bounds, and stays backward-compatible when omitted', async () => {
  const db = fixture();
  // Omitting `rpm` (as an older cached dashboard bundle would) parses as null and saves cleanly.
  const legacyPayload = {
    owner: CLIENT,
    date: DATE,
    sets: [{ occurrence: 'squat', round: 1, side: '' as const, weightLb: null, reps: null, holdSeconds: null, level: 10, changedAt: at(0) }],
  };
  const parsedLegacy = loggedSetsRequestSchema.safeParse(legacyPayload);
  assert.equal(parsedLegacy.success, true);
  assert.equal(parsedLegacy.data?.sets[0].rpm, null);

  // Valid whole-number rpm alongside level and rpm-only (including 0) persist and load back.
  await save(db, request([
    { occurrence: 'squat', round: 1, weightLb: null, reps: null, holdSeconds: null, level: 10, rpm: 80, changedAt: at(1) },
    { occurrence: 'squat', round: 2, weightLb: null, reps: null, holdSeconds: null, level: null, rpm: 0, changedAt: at(1) },
  ]));
  const loaded = await loadLoggedSets(db, CLIENT, DATE, DATE);
  assert.deepEqual(loaded.map((set) => [set.round, set.level, set.rpm]), [
    [1, 10, 80],
    [2, null, 0],
  ]);

  // Out-of-bounds or non-integer rpm values are rejected by schema validation.
  for (const badRpm of [-1, 301, 80.5]) {
    const parsed = loggedSetsRequestSchema.safeParse(request([
      { occurrence: 'squat', round: 1, weightLb: null, reps: null, holdSeconds: null, level: 10, rpm: badRpm, changedAt: at(2) },
    ]));
    assert.equal(parsed.success, false, `rpm=${badRpm} should be rejected`);
  }
});
