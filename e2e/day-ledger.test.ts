import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';
import type { LoggedSetRow, WorkoutCheckRow } from '../tools/coach-os/src/lib/clientCompletion';
import { buildLedgerDay, dayFacts, liveAvailability, liveCheckRows, liveLoggedRows, type LedgerExercise, type LedgerGroup } from '../tools/coach-os/src/lib/dayLedger';

// Day Ledger (#461): one published day beside what the client recorded on it.
// The pure model first, then the mirror loader and its route against a temp coach.db.

const ex = (name: string, occurrenceId: string, extra: Partial<Prescription['perRound'][number]> & { notes?: string } = {}): Prescription => {
  const { notes = '', ...round } = extra;
  return { kind: 'prescription', name, perRound: [{ reps: '8', load: '', rpe: '', ...round }], uniform: true, notes, occurrenceId };
};
const group = (rounds: number, children: Group['children'], extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

const TODAY = '2030-01-02';
const OK = { checks: 'ok', loggedSets: 'ok' } as const;
const at = '2030-01-02T18:00:00.000Z';

const tick = (date: string, key: string, name = '', checked = 1): WorkoutCheckRow => {
  const [occurrenceKey, round, side] = key.split('|');
  return { workoutDate: date, occurrenceKey: occurrenceKey!, round: Number(round), side: side!, checked, exerciseName: name, changedAt: at };
};
const logged = (date: string, key: string, name: string, values: Partial<Pick<LoggedSetRow, 'weightLb' | 'reps' | 'holdSeconds' | 'level' | 'rpm'>>): LoggedSetRow => {
  const [occurrenceKey, round, side] = key.split('|');
  return { workoutDate: date, occurrenceKey: occurrenceKey!, round: Number(round), side: side!, weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null, exerciseStableId: null, exerciseName: name, changedAt: at, ...values };
};

const exercises = (nodes: LedgerGroup['children']): LedgerExercise[] =>
  nodes.flatMap((node) => (node.kind === 'group' ? exercises(node.children) : [node]));

const upper: ProgramDay = { date: TODAY, title: 'Upper', nodes: [ex('Row', 'row'), ex('Press', 'press')] };

test('a future prescribed workout reads as prescribed, upcoming, and never as missed', () => {
  const future: ProgramDay = { date: '2030-01-05', title: 'Lower', nodes: [ex('Squat', 'squat', { notes: 'Brace' }), ex('Lunge', 'lunge')] };
  assert.equal(dayFacts(future, [], []).state, 'prescribed');
  const ledger = buildLedgerDay(future, [], [], OK, TODAY);
  assert.equal(ledger.state, 'prescribed');
  assert.equal(ledger.upcoming, true);
  const all = exercises(ledger.nodes);
  assert.equal(all.length, 2);
  assert.ok(all.every((exercise) => exercise.recorded === 'none' && exercise.did === ''));
  assert.doesNotMatch(JSON.stringify(ledger), /not done|missed|skipped/i);
  // A past day nothing was recorded on is just as neutral.
  const past = buildLedgerDay(upper, [], [], OK, '2030-02-01');
  assert.equal(past.state, 'prescribed');
  assert.equal(past.upcoming, false);
  assert.doesNotMatch(JSON.stringify(past), /not done|missed|skipped/i);
});

test('recorded states: every slot, some slots, a logged set without a tick, a cleared one', () => {
  assert.equal(dayFacts(upper, [tick(TODAY, 'row|1|'), tick(TODAY, 'press|1|')], []).state, 'recorded');
  assert.equal(dayFacts(upper, [tick(TODAY, 'row|1|')], []).state, 'some');
  assert.equal(dayFacts(upper, [tick(TODAY, 'row|1|', 'Row', 0)], []).state, 'prescribed');
  // Numbers with no tick count as recorded work.
  assert.equal(dayFacts(upper, [], [logged(TODAY, 'row|1|', 'Row', { weightLb: 20, reps: 8 })]).state, 'some');
  assert.equal(dayFacts(upper, [], [logged(TODAY, 'row|1|', 'Row', { weightLb: 20, reps: 8 }), logged(TODAY, 'press|1|', 'Press', { reps: 5 })]).state, 'recorded');
  // A cleared Logged Set (all four values null) is not work.
  assert.equal(dayFacts(upper, [], [logged(TODAY, 'row|1|', 'Row', {})]).state, 'prescribed');
  const ledger = buildLedgerDay(upper, [], [logged(TODAY, 'row|1|', 'Row', { weightLb: 20, reps: 8 })], OK, TODAY);
  assert.equal(ledger.state, 'some');
  assert.equal(ledger.ticks, '0 of 2 checked');
  assert.equal(ledger.logged, 'sets logged on 1 exercise');
  assert.deepEqual(exercises(ledger.nodes).map((exercise) => [exercise.name, exercise.recorded, exercise.did]), [['Row', 'all', '20 × 8'], ['Press', 'none', '']]);
});

test('a republished workout flags orphaned ticks by name and lists removed logged sets', () => {
  const ticks = [tick(TODAY, 'row|1|', 'Row'), tick(TODAY, 'bird-dog|1|', 'Bird Dog')];
  assert.equal(dayFacts(upper, ticks, []).planChanged, true);
  const ledger = buildLedgerDay(upper, ticks, [], OK, TODAY);
  assert.equal(ledger.planChanged, true);
  assert.match(ledger.orphans ?? '', /Bird Dog/);

  const withLog = buildLedgerDay(upper, [], [logged(TODAY, 'curl|1|', 'Curl', { weightLb: 15, reps: 12 })], OK, TODAY);
  assert.equal(withLog.planChanged, true);
  assert.deepEqual(withLog.removed, [{ name: 'Curl', done: '15 × 12' }]);
  assert.equal(dayFacts(upper, [], [logged(TODAY, 'curl|1|', 'Curl', { weightLb: 15, reps: 12 })]).planChanged, true);

  // An unticked mark on a removed exercise is not an orphan.
  assert.equal(dayFacts(upper, [tick(TODAY, 'gone|1|', 'Gone', 0)], []).planChanged, false);
  assert.equal(buildLedgerDay(upper, [tick(TODAY, 'gone|1|', 'Gone', 0)], [], OK, TODAY).orphans, null);
});

test('prescribed and did text: supersets, logged rounds in order, sided passes, cues', () => {
  const day: ProgramDay = {
    date: TODAY,
    title: 'Lower A',
    nodes: [
      group(1, [group(3, [ex('Goblet Squat', 'squat', { load: '25#', notes: 'Chest tall' }), ex('Row', 'row', { load: '25#' })])], { title: 'Superset A' }),
      group(1, [group(1, [ex('Side Plank', 'plank', { reps: ':30' })], { sideOrder: 'left-right' })], { title: 'Finisher' }),
    ],
  };
  const ledger = buildLedgerDay(day, [], [
    logged(TODAY, 'squat|1|', 'Goblet Squat', { weightLb: 25, reps: 8 }),
    logged(TODAY, 'squat|2|', 'Goblet Squat', { weightLb: 25, reps: 8 }),
    logged(TODAY, 'plank|1|left', 'Side Plank', { holdSeconds: 35 }),
  ], OK, TODAY);
  const superset = ledger.nodes[0] as LedgerGroup;
  assert.equal(superset.kind, 'group');
  assert.equal(superset.label, 'Superset · 3 rounds');
  const [squat, row] = exercises(superset.children);
  assert.equal(squat!.prescribed, '3 sets · 25 × 8');
  assert.equal(row!.prescribed, '3 sets · 25 × 8');
  assert.equal(squat!.cue, 'Chest tall');
  assert.equal(squat!.did, '25 × 8, 25 × 8, —');
  assert.equal(squat!.recorded, 'some');

  const [plank] = exercises([ledger.nodes[1]!]);
  assert.match(plank!.prescribed, /per side/);
  assert.match(plank!.did, /^L 35 s/);
  assert.match(plank!.did, /R —/);
});

test('a prescription keeps its RPE and per-rep pause, a ticked set without numbers shows as ticked, and a straight set with notes keeps its header', () => {
  const day: ProgramDay = {
    date: TODAY,
    title: 'Tempo',
    nodes: [
      group(3, [ex('Squat', 'squat', { reps: '6', load: '100#', rpe: '8', duration: ':05' })]),
      group(2, [ex('Carry', 'carry')], { notes: 'Heavy as you can hold' }),
    ],
  };
  const ledger = buildLedgerDay(day, [tick(TODAY, 'squat|2|')], [logged(TODAY, 'squat|1|', 'Squat', { weightLb: 100, reps: 6 })], OK, TODAY);
  const [squat, carry] = ledger.nodes;
  assert.equal(squat!.kind, 'exercise');
  assert.equal((squat as LedgerExercise).prescribed, '3 sets · 100 × 6 · hold :05 · RPE 8');
  assert.equal((squat as LedgerExercise).did, '100 × 6, ✓, —');
  assert.equal(carry!.kind, 'group');
  assert.equal((carry as LedgerGroup).notes, 'Heavy as you can hold');
  assert.equal((carry as LedgerGroup).label, '2 sets');
});

test('a failed tick lookup beside an empty logged-set lookup says so for each, on the same day', () => {
  const ledger = buildLedgerDay(upper, [], [], { checks: 'unavailable', loggedSets: 'ok' }, TODAY);
  assert.equal(ledger.ticks, 'ticks unavailable');
  assert.equal(ledger.logged, 'no sets recorded');
  assert.equal(buildLedgerDay(upper, [], [], OK, TODAY).ticks, 'no ticks recorded');
});

test('a Worker with no availability field reads as unknown, never as an empty answer', () => {
  assert.deepEqual(liveAvailability({ plan: [], checks: {}, loggedSets: [], roundsWrittenOut: false }), { checks: 'unknown', loggedSets: 'unknown', roundsWrittenOut: 'unknown', runs: 'unknown', videos: 'unknown' });
  assert.equal(liveAvailability({ plan: [], checks: { '2030-01-02': ['row|1|'] }, loggedSets: [] }).checks, 'ok');
  assert.equal(liveAvailability({ plan: [], checks: {}, loggedSets: [], roundsWrittenOut: true }).roundsWrittenOut, 'ok');
  assert.deepEqual(
    liveAvailability({ plan: [], checks: { '2030-01-02': ['row|1|'] }, loggedSets: [], availability: { checks: 'unavailable', loggedSets: 'ok', roundsWrittenOut: 'ok', runs: 'ok', videos: 'ok' } }),
    { checks: 'unavailable', loggedSets: 'ok', roundsWrittenOut: 'ok', runs: 'ok', videos: 'ok' },
  );
  const ledger = buildLedgerDay(upper, [], [], { checks: 'unknown', loggedSets: 'unknown' }, TODAY);
  assert.equal(ledger.ticks, 'ticks unknown');
  assert.equal(ledger.logged, 'logged sets unknown');
  assert.doesNotMatch(ledger.ticks, /no ticks recorded/);
});

test('live ticks parse into occurrence, round and side; junk is dropped', () => {
  const rows = liveCheckRows({ '2026-11-25': ['squat|1|', 'path:0.1|2|left', 'a|b|3|right', 'nobar', 5, '|1|', 'x|y|', 'x|1.5|'], '2026-11-26': 'nope' });
  assert.deepEqual(rows.map((row) => [row.workoutDate, row.occurrenceKey, row.round, row.side, row.checked]), [
    ['2026-11-25', 'squat', 1, '', true],
    ['2026-11-25', 'path:0.1', 2, 'left', true],
    ['2026-11-25', 'a|b', 3, 'right', true],
  ]);
  assert.deepEqual(liveCheckRows(null), []);
  assert.deepEqual(liveCheckRows('x'), []);
});

test('live logged sets map to rows and malformed records are dropped', () => {
  const rows = liveLoggedRows([
    { date: '2026-11-25', occurrence: 'row', round: 2, side: 'left', weightLb: 20, reps: 5, holdSeconds: null, level: null, exerciseStableId: 'stable-row', exerciseName: 'Row' },
    null,
    { date: 5, occurrence: 'x' },
    { date: '2026-11-25' },
  ]);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { workoutDate: '2026-11-25', occurrenceKey: 'row', round: 2, side: 'left', weightLb: 20, reps: 5, holdSeconds: null, level: null, rpm: null, exerciseStableId: 'stable-row', exerciseName: 'Row', changedAt: '' });
  assert.deepEqual(liveLoggedRows('nope'), []);
});

test('the loader and route read the mirror, ask the Worker only on request, and fall back to the mirror', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const coachDir = fileURLToPath(new URL('../tools/coach-os/', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'day-ledger-'));
  const dbPath = join(directory, 'coach.db');
  execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], { cwd: coachDir, env: { ...process.env, COACH_OS_DB_PATH: dbPath }, stdio: 'ignore' });

  const saved = {
    dbPath: process.env.COACH_OS_DB_PATH, url: process.env.COACH_OS_LIBRARY_API_URL, id: process.env.COACH_OS_SERVICE_ID, secret: process.env.COACH_OS_SERVICE_SECRET,
    fetch: globalThis.fetch, timeout: AbortSignal.timeout, error: console.error,
  };
  const restoreEnv = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  process.env.COACH_OS_DB_PATH = dbPath;
  const { db } = await import('../tools/coach-os/src/db');
  const { addDays } = await import('../tools/coach-os/src/lib/todayDashboard');
  const { GET } = await import('../tools/coach-os/src/pages/api/day-ledger');
  const { LIVE_TIMEOUT_MS } = await import('../tools/coach-os/src/lib/dayLedgerLoader');
  const sqlite = db.$client;

  // The route names today in the coach's configured time zone.
  const today = (await import('../tools/coach-os/src/lib/dateKeys')).coachDay();
  const past = addDays(today, -3);
  const future = addDays(today, 3);
  const bare = addDays(today, -10);
  const quiet = addDays(today, -20);
  const plan = (date: string, title: string): ProgramDay => ({ date, title, nodes: [ex('Row', 'row'), ex('Press', 'press')] });
  const statusPath = join(directory, '.production-sync.json');
  const lastSucceededAt = '2030-01-01T10:00:00.000Z';
  const writeStatus = () => writeFileSync(statusPath, JSON.stringify({ state: 'succeeded', trigger: 'command', pid: process.pid, startedAt: lastSucceededAt, finishedAt: lastSucceededAt, lastSucceededAt }));

  const calls: Array<{ url: URL; init: RequestInit | undefined }> = [];
  const waits: number[] = [];
  globalThis.fetch = async (input, init) => { calls.push({ url: new URL(String(input)), init }); throw new Error('no network in this test'); };
  AbortSignal.timeout = (ms) => { waits.push(ms); return saved.timeout.call(AbortSignal, ms); };
  console.error = () => {};
  const call = (query: string) => GET({ url: new URL(`http://coach.test/api/day-ledger${query}`) } as Parameters<typeof GET>[0]);
  const read = async (query: string) => (await call(query)).json();
  const cell = (body: { week: Array<{ date: string; state: string }> }, date: string) => body.week.find((entry) => entry.date === date)!;

  try {
    sqlite.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1)')
      .run('Alex@Example.test', JSON.stringify({ trainingPlan: [plan(past, 'Past day'), plan(today, 'Mirror title'), plan(future, 'Future day')] }));
    sqlite.exec(`
      INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES
        ('alex@example.test', '${past}', 'row', 1, '', 1, 'Row', '${at}'),
        ('alex@example.test', '${today}', 'row', 1, '', 1, 'Row', '${at}'),
        ('alex@example.test', '${bare}', 'gone', 1, '', 1, 'Bird Dog', '${at}');
      INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, exercise_stable_id, exercise_name, changed_at) VALUES
        ('alex@example.test', '${past}', 'press', 1, '', 20, 8, NULL, NULL, 'Press', '${at}');
    `);
    writeStatus();
    process.env.COACH_OS_LIBRARY_API_URL = 'https://worker.example.test/base';
    process.env.COACH_OS_SERVICE_ID = 'service-id-test';
    process.env.COACH_OS_SERVICE_SECRET = 'service-secret-test';

    // Mirror read: no network, honest about what the mirror cannot know.
    const mirror = await read(`?email=Alex%40Example.test&date=${past}`);
    assert.equal(mirror.source, 'mirror');
    assert.equal(mirror.asOf, lastSucceededAt);
    assert.equal(mirror.liveNote, null);
    assert.equal(mirror.availability.roundsWrittenOut, 'unavailable');
    assert.equal(mirror.roundsWrittenOut, null);
    assert.equal(mirror.week.length, 7);
    assert.equal(cell(mirror, past).state, 'recorded');
    assert.equal(mirror.days[past].date, past);
    assert.equal(mirror.days[past].state, 'recorded');
    const todayBody = await read(`?email=alex%40example.test&date=${today}`);
    assert.equal(cell(todayBody, today).state, 'some');
    const futureBody = await read(`?email=alex%40example.test&date=${future}`);
    assert.equal(cell(futureBody, future).state, 'prescribed');
    assert.equal(futureBody.days[future].upcoming, true);
    assert.equal(calls.length, 0);

    // The Cockpit asks the Worker, and the Worker's day wins over a stale mirror.
    globalThis.fetch = async (input, init) => {
      calls.push({ url: new URL(String(input)), init });
      return Response.json({
        available: true,
        plan: [{ ...plan(today, 'Live title'), nodes: [ex('Row', 'row'), ex('Press', 'press')] }],
        checks: { [today]: ['row|1|', 'press|1|'] },
        loggedSets: [],
        roundsWrittenOut: true,
        availability: { checks: 'ok', loggedSets: 'ok', roundsWrittenOut: 'ok' },
      });
    };
    const live = await read(`?email=alex%40example.test&date=${today}&live=1`);
    assert.equal(live.source, 'live');
    assert.equal(live.liveNote, null);
    assert.equal(live.roundsWrittenOut, true);
    assert.match(live.days[today].heading, /Live title/);
    assert.doesNotMatch(live.days[today].heading, /Mirror title/);
    assert.equal(live.days[today].state, 'recorded');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url.origin, 'https://worker.example.test');
    assert.equal(calls[0]!.url.pathname, '/api/admin/client-dashboard');
    // One week-scoped read (#521), never the multi-month workout preview.
    assert.equal(calls[0]!.url.searchParams.get('resource'), 'week-ledger');
    assert.equal(calls[0]!.url.searchParams.get('email'), 'alex@example.test');
    assert.equal(calls[0]!.url.searchParams.get('from'), live.week[0].date);
    assert.equal(calls[0]!.url.searchParams.get('to'), live.week[6].date);
    assert.deepEqual(calls[0]!.init?.headers, { 'CF-Access-Client-Id': 'service-id-test', 'CF-Access-Client-Secret': 'service-secret-test' });
    assert.deepEqual(waits, [LIVE_TIMEOUT_MS]);

    // #521: the client did a workout the coach then removed. As the latest day in the plan, or as its only day,
    // the Worker still sends that date's work, and the Cockpit shows it rather than a rest day.
    // Wednesday 2030-01-09 is that workout; Monday 2030-01-07 stays in the plan.
    const done = '2030-01-09';
    const removed = (days: ProgramDay[]) => {
      globalThis.fetch = async (input) => {
        calls.push({ url: new URL(String(input)), init: undefined });
        return Response.json({
          plan: days,
          checks: { [done]: ['row|1|'] },
          loggedSets: [{ date: done, occurrence: 'press', round: 1, side: '', weightLb: 20, reps: 8, holdSeconds: null, level: null, exerciseStableId: null, exerciseName: 'Press' }],
          roundsWrittenOut: false,
          availability: { checks: 'ok', loggedSets: 'ok', roundsWrittenOut: 'ok' },
        });
      };
    };
    for (const days of [[plan('2030-01-07', 'Monday')], []]) {
      removed(days);
      const body = await read(`?email=alex%40example.test&date=${done}&live=1`);
      assert.equal(body.source, 'live');
      assert.equal(calls.at(-1)!.url.searchParams.get('from'), '2030-01-07');
      assert.equal(calls.at(-1)!.url.searchParams.get('to'), '2030-01-13');
      assert.equal(cell(body, done).state, 'some');
      assert.equal(body.days[done].state, 'some');
      assert.equal(body.days[done].planChanged, true);
      assert.deepEqual(body.days[done].removed, [{ name: 'Press', done: '20 × 8' }]);
    }

    // An unreachable Worker leaves the mirror on screen, with a note.
    globalThis.fetch = async () => { throw new Error('unreachable'); };
    const down = await read(`?email=alex%40example.test&date=${today}&live=1`);
    assert.equal(down.source, 'mirror');
    assert.equal(down.asOf, lastSucceededAt);
    assert.ok(down.liveNote);
    assert.match(down.days[today].heading, /Mirror title/);
    delete process.env.COACH_OS_LIBRARY_API_URL;
    const unset = await read(`?email=alex%40example.test&date=${today}&live=1`);
    assert.equal(unset.source, 'mirror');
    assert.match(unset.liveNote, /not set up/);

    // No recorded success: asOf is null, never invented.
    rmSync(statusPath);
    assert.equal((await read(`?email=alex%40example.test&date=${today}`)).asOf, null);

    // Rest day, bad input, and ticks on a date nothing was published for.
    assert.equal((await read(`?email=alex%40example.test&date=${quiet}`)).days[quiet], undefined);
    assert.equal((await call('?email=nope')).status, 400);
    assert.equal((await call('?date=2030-01-01')).status, 400);
    assert.equal((await call('?email=alex%40example.test&date=tomorrow')).status, 400);
    assert.equal((await call('?email=alex%40example.test&date=2030-02-31')).status, 400);
    const orphaned = await read(`?email=alex%40example.test&date=${bare}`);
    assert.equal(orphaned.days[bare].state, 'some');
    assert.equal(orphaned.days[bare].planChanged, true);
  } finally {
    globalThis.fetch = saved.fetch;
    AbortSignal.timeout = saved.timeout;
    console.error = saved.error;
    restoreEnv('COACH_OS_DB_PATH', saved.dbPath);
    restoreEnv('COACH_OS_LIBRARY_API_URL', saved.url);
    restoreEnv('COACH_OS_SERVICE_ID', saved.id);
    restoreEnv('COACH_OS_SERVICE_SECRET', saved.secret);
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
