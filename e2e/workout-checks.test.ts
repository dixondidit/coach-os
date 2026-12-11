import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readMigrationOrInitial } from './support/d1-migrations.mjs';
import { requiresCloudflareAccess } from '../src/lib/accessPolicy';
import { daySlots, markKey } from '../src/lib/completionMarks';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';
import {
  loadCompletionMarks,
  loadCompletionMarksForPlan,
  saveCompletionMarks,
  workoutChecksPost,
  workoutChecksRequestSchema,
  type WorkoutChecksRequest,
} from '../src/lib/workoutChecks';

/**
 * Saved Completion Marks (issue #312): the D1 table, the write that checks a
 * client's ticks against the plan they saw, and the read the dashboard renders.
 */

const CLIENT = 'client@example.com';
const DATE = '2026-10-27';
const SCHEMA = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
const MIGRATION = readMigrationOrInitial(fileURLToPath(new URL('../db/migrations', import.meta.url)), '0024_workout_checks.sql');

function tableDdl(name: string) {
  const match = new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`).exec(SCHEMA);
  assert.ok(match, `db/schema.sql defines ${name}`);
  return match[0];
}

const ex = (name: string, occurrenceId?: string): Prescription => ({
  kind: 'prescription', name, perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '', ...(occurrenceId ? { occurrenceId } : {}),
});
const group = (rounds: number, children: Group['children'], extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

const day: ProgramDay = {
  date: DATE,
  title: 'Lower A',
  nodes: [
    group(2, [ex('Goblet Squat', 'squat'), ex('Bench Press', 'bench')], { title: 'Superset A' }),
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

function fixture(plan: ProgramDay[] = [day], storedEmail = CLIENT) {
  const sqlite = new DatabaseSync(':memory:');
  for (const table of ['clients', 'client_plans', 'workout_checks']) sqlite.exec(tableDdl(table));
  sqlite.exec(MIGRATION);
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)').run(storedEmail, JSON.stringify({ name: 'Client', trainingPlan: plan }));
  const db = d1(sqlite);
  db.sqlite = sqlite;
  return db;
}

const rows = (db: any) => db.sqlite.prepare('SELECT * FROM workout_checks ORDER BY occurrence_key, round, side').all() as Array<Record<string, unknown>>;
const at = (minute: number) => `2026-10-27T18:${String(minute).padStart(2, '0')}:00.000Z`;
const request = (marks: Array<Partial<WorkoutChecksRequest['marks'][number]> & { occurrence: string }>, date = DATE): WorkoutChecksRequest => ({
  owner: CLIENT,
  date,
  marks: marks.map((mark) => ({ round: 1, side: '', checked: true, changedAt: at(0), ...mark })),
});
const save = (db: any, body: WorkoutChecksRequest, email = CLIENT) => saveCompletionMarks(db, email, body, { now: new Date('2026-10-28T00:00:00Z') });

test('migration 0024 applies on top of schema.sql, again without harm, and on its own matches the schema', () => {
  const db = fixture();
  db.sqlite.exec(MIGRATION);
  const columns = (sqlite: DatabaseSync) => (sqlite.prepare('PRAGMA table_info(workout_checks)').all() as Array<{ name: string; type: string; notnull: number; pk: number; dflt_value: unknown }>)
    .map(({ name, type, notnull, pk, dflt_value }) => ({ name, type, notnull, pk, dflt_value }));
  assert.deepEqual(columns(db.sqlite).map((column) => column.name), ['client_email', 'workout_date', 'occurrence_key', 'round', 'side', 'checked', 'exercise_name', 'changed_at']);
  assert.deepEqual(columns(db.sqlite).filter((column) => column.pk).map((column) => column.name), ['client_email', 'workout_date', 'occurrence_key', 'round', 'side']);

  // Production gets the table from the migration alone; it must be the table the schema describes.
  const migrated = new DatabaseSync(':memory:');
  migrated.exec(MIGRATION);
  assert.deepEqual(columns(migrated), columns(db.sqlite));
  const ddl = (sqlite: DatabaseSync) => (sqlite.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'workout_checks' AND sql IS NOT NULL ORDER BY name").all() as Array<{ sql: string }>).map((row) => row.sql.replace(/\s+/g, ' '));
  const fromSchema = new DatabaseSync(':memory:');
  fromSchema.exec(tableDdl('workout_checks'));
  assert.deepEqual(ddl(migrated), ddl(fromSchema));

  // The checks hold at the database, not just in the request schema.
  const insert = migrated.prepare('INSERT INTO workout_checks VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  assert.throws(() => insert.run(CLIENT, DATE, 'squat', 0, '', 1, 'Goblet Squat', at(0)));
  assert.throws(() => insert.run(CLIENT, DATE, 'squat', 1, 'both', 1, 'Goblet Squat', at(0)));
  assert.throws(() => insert.run(CLIENT, DATE, 'squat', 1, '', 2, 'Goblet Squat', at(0)));
});

test('/api/feedback/workout-checks sits behind Access', () => {
  assert.equal(requiresCloudflareAccess('/api/feedback/workout-checks'), true);
});

test('saved marks load back as date → markKeys, ticked only', async () => {
  const db = fixture();
  const result = await save(db, request([
    { occurrence: 'squat', round: 1 },
    { occurrence: 'bench', round: 2 },
    { occurrence: 'path:1.0.0', round: 2, side: 'right' },
    { occurrence: 'path:1.0.0', round: 1, side: 'left', checked: false },
  ]));
  assert.deepEqual(result, { status: 'saved', saved: 4 });
  assert.deepEqual(await loadCompletionMarks(db, CLIENT, DATE, DATE), { [DATE]: ['bench|2|', 'path:1.0.0|2|right', 'squat|1|'] });
  assert.deepEqual(await loadCompletionMarks(db, CLIENT, '2026-10-28', '2026-12-31'), {});
  assert.deepEqual(await loadCompletionMarks(db, 'other@example.com', DATE, DATE), {});
  // The page passes the email it was signed in with; the window is the plan's own dates.
  assert.deepEqual(await loadCompletionMarksForPlan(db, ' Client@Example.com ', [{ date: '2026-10-01' }, day]), { [DATE]: ['bench|2|', 'path:1.0.0|2|right', 'squat|1|'] });
  assert.deepEqual(await loadCompletionMarksForPlan(db, CLIENT, []), {});
});

test('the exercise name comes from the plan, and the email is stored lowercased', async () => {
  const db = fixture();
  await save(db, request([{ occurrence: 'path:1.0.0', round: 1, side: 'left' }]), ' Client@Example.COM ');
  assert.deepEqual(rows(db).map((row) => [row.client_email, row.exercise_name, row.checked, row.changed_at]), [[CLIENT, 'Copenhagen Plank', 1, at(0)]]);
});

test('unticking clears the mark from the load and keeps the row', async () => {
  const db = fixture();
  await save(db, request([{ occurrence: 'squat', changedAt: at(1) }]));
  await save(db, request([{ occurrence: 'squat', checked: false, changedAt: at(2) }]));
  assert.deepEqual(await loadCompletionMarks(db, CLIENT, DATE, DATE), {});
  assert.deepEqual(rows(db).map((row) => [row.checked, row.changed_at]), [[0, at(2)]]);
});

test('a delayed retry with an older changedAt does not overwrite a newer tap', async () => {
  const db = fixture();
  await save(db, request([{ occurrence: 'squat', checked: false, changedAt: at(5) }]));
  assert.deepEqual(await save(db, request([{ occurrence: 'squat', checked: true, changedAt: at(3) }])), { status: 'saved', saved: 1 });
  assert.deepEqual(rows(db).map((row) => [row.checked, row.changed_at]), [[0, at(5)]]);
  // Equal times: the later write wins, so a repeat of the same tap is harmless.
  await save(db, request([{ occurrence: 'squat', checked: true, changedAt: at(5) }]));
  assert.deepEqual(rows(db).map((row) => row.checked), [1]);
});

test('changedAt is stored as UTC and never ahead of the server clock', async () => {
  const db = fixture();
  await save(db, request([{ occurrence: 'squat', changedAt: '2026-10-27T13:00:00-05:00' }, { occurrence: 'bench', changedAt: '2027-01-01T00:00:00.000Z' }]));
  assert.deepEqual(rows(db).map((row) => [row.occurrence_key, row.changed_at]), [['bench', '2026-10-28T00:00:00.000Z'], ['squat', '2026-10-27T18:00:00.000Z']]);
});

test('a whole day over 300 marks saves in batches of 300 that share one tap time', async () => {
  // "Mark whole workout done" (#319) on a long day: 50 rounds of 4, then 40 rounds of a sided pair.
  const long: ProgramDay = {
    date: DATE,
    title: 'Long day',
    nodes: [
      group(50, [ex('Squat', 'squat'), ex('Bench', 'bench'), ex('Row', 'row'), ex('Press', 'press')]),
      group(1, [group(40, [ex('Lunge', 'lunge'), ex('Step-up', 'step')], { sideOrder: 'left-right' })]),
    ],
  };
  const slots = daySlots(long);
  assert.equal(slots.length, 360);
  const db = fixture([long]);
  // The dashboard sends one tap as requests of at most 300 marks, every mark with the tap's time.
  const marks = slots.map(({ occurrence, round, side }) => ({ occurrence, round, side, changedAt: at(9) }));
  for (let start = 0; start < marks.length; start += 300) {
    const body = request(marks.slice(start, start + 300));
    assert.ok(workoutChecksRequestSchema.safeParse(body).success);
    assert.deepEqual(await save(db, body), { status: 'saved', saved: Math.min(300, marks.length - start) });
  }
  assert.deepEqual((await loadCompletionMarks(db, CLIENT, DATE, DATE))[DATE].sort(), slots.map(markKey).sort());
  assert.deepEqual([...new Set(rows(db).map((row) => row.changed_at))], [at(9)]);
});

test('a mark the day cannot hold means the plan changed, and nothing is written', async () => {
  const db = fixture();
  const result = await save(db, request([{ occurrence: 'squat' }, { occurrence: 'squat', round: 3 }, { occurrence: 'gone' }, { occurrence: 'squat', side: 'left' }]));
  assert.deepEqual(result, { status: 'plan-changed', unknown: ['squat|3|', 'gone|1|', 'squat|1|left'] });
  assert.deepEqual(rows(db), []);
});

test('a date with no workout, an archived client, or no plan is not found', async () => {
  const db = fixture();
  assert.deepEqual(await save(db, request([{ occurrence: 'squat' }], '2026-10-28')), { status: 'not-found' });
  assert.deepEqual(await save(db, request([{ occurrence: 'squat' }]), 'other@example.com'), { status: 'not-found' });
  db.sqlite.prepare("INSERT INTO clients (email, name, status) VALUES (?, 'Client', 'archived')").run(CLIENT);
  assert.deepEqual(await save(db, request([{ occurrence: 'squat' }])), { status: 'not-found' });
  assert.deepEqual(rows(db), []);
});

test('a plan stored under a mixed-case email is still found', async () => {
  const db = fixture([day], 'Client@Example.com');
  assert.deepEqual(await save(db, request([{ occurrence: 'squat' }])), { status: 'saved', saved: 1 });
});

test('the request schema rejects bad dates, rounds, sides and sizes', () => {
  const valid = request([{ occurrence: 'squat' }]);
  assert.ok(workoutChecksRequestSchema.safeParse(valid).success);
  const bad = (change: (body: any) => void) => {
    const body = structuredClone(valid) as any;
    change(body);
    return workoutChecksRequestSchema.safeParse(body).success;
  };
  assert.equal(bad((body) => { body.date = '2026-13-01'; }), false);
  assert.equal(bad((body) => { body.date = '10/27/2026'; }), false);
  assert.equal(bad((body) => { body.marks[0].round = 0; }), false);
  assert.equal(bad((body) => { body.marks[0].round = 51; }), false);
  assert.equal(bad((body) => { body.marks[0].round = 1.5; }), false);
  assert.equal(bad((body) => { body.marks[0].side = 'both'; }), false);
  assert.equal(bad((body) => { body.marks[0].side = 'Left'; }), false);
  assert.equal(bad((body) => { body.marks[0].occurrence = ''; }), false);
  assert.equal(bad((body) => { body.marks[0].occurrence = 'x'.repeat(201); }), false);
  assert.equal(bad((body) => { body.marks[0].changedAt = 'yesterday'; }), false);
  assert.equal(bad((body) => { body.marks[0].checked = 'yes'; }), false);
  assert.equal(bad((body) => { body.marks = []; }), false);
  assert.equal(bad((body) => { body.marks = Array(301).fill(body.marks[0]); }), false);
});

// GHSA-mrhx-c7xc-m3w5 (issue #356): zod before 4.6.6 checked every element of
// an array over its max(), one issue per bad field, so a few MB of junk marks
// grew the heap past the Worker's 128 MB limit. Now the length check stops it.
test('an oversized array is refused on its length alone, without checking each mark', () => {
  const result = workoutChecksRequestSchema.safeParse({ date: DATE, marks: Array(10_000).fill({}) });
  assert.equal(result.success, false);
  // Count first: on the old zod a deepEqual diff of ~70,000 issues takes minutes.
  assert.equal(result.error?.issues.length, 1);
  assert.deepEqual(result.error?.issues.map((issue) => [issue.code, issue.path.join('.')]), [['too_big', 'marks']]);
});

test('a missing table loads as no marks', async () => {
  const sqlite = new DatabaseSync(':memory:');
  assert.deepEqual(await loadCompletionMarks(d1(sqlite), CLIENT, DATE, DATE), {});
});

// The route

const ORIGIN = 'https://coaching.example';
const URL_ = new URL(`${ORIGIN}/api/feedback/workout-checks`);
type PostOptions = { user?: { email?: string; impersonating?: boolean } | null; origin?: string | null; body?: unknown };
const post = (db: any, { user = { email: CLIENT }, origin = ORIGIN, body = request([{ occurrence: 'squat' }]) }: PostOptions = {}) =>
  workoutChecksPost({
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
  assert.deepEqual(await loadCompletionMarks(db, CLIENT, DATE, DATE), { [DATE]: ['squat|1|'] });
});

test('the route refuses no identity, another origin, impersonation and bad bodies before writing', async () => {
  const db = fixture();
  await expectResponse(await post(db, { user: null }), 401, { error: 'Unauthorized' });
  await expectResponse(await post(db, { user: { email: '  ' } }), 401, { error: 'Unauthorized' });
  await expectResponse(await post(db, { origin: null }), 403, { error: 'Forbidden: Origin mismatch' });
  await expectResponse(await post(db, { origin: 'https://evil.example' }), 403, { error: 'Forbidden: Origin mismatch' });
  await expectResponse(await post(db, { user: { email: CLIENT, impersonating: true } }), 403, { error: 'impersonating' });
  await expectResponse(await post(db, { body: '{not json' }), 400, { error: 'Invalid workout checks' });
  await expectResponse(await post(db, { body: { date: DATE, marks: [] } }), 400, { error: 'Invalid workout checks' });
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
  await expectResponse(await post(db, { body: request([{ occurrence: 'squat' }], '2026-10-28') }), 404, { error: 'workout-not-found' });
  await expectResponse(await post(db, { body: request([{ occurrence: 'gone' }]) }), 409, { error: 'plan-changed' });
  assert.deepEqual(rows(db), []);
});

test('the route answers 500 without detail when the write fails', async () => {
  const db = fixture();
  db.sqlite.exec('DROP TABLE workout_checks');
  const original = console.error;
  console.error = () => {};
  try { await expectResponse(await post(db), 500, { error: 'Workout checks could not be saved' }); }
  finally { console.error = original; }
});

test('the route answers 5xx, not 404, when the plan cannot be read (issue #371)', async () => {
  const original = console.error;
  console.error = () => {};
  try {
    for (const table of ['clients', 'client_plans']) {
      const db = fixture();
      db.sqlite.exec(`DROP TABLE ${table}`);
      const response = await workoutChecksPost({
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
