import assert from 'node:assert/strict';
import test from 'node:test';
import { daySlots, markKey } from '../src/lib/completionMarks';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';
import { completionWindowStart, formatSessionDate, recentCompletion, renderCompletionLines, renderLoggedLines, type LoggedSetRow, type WorkoutCheckRow } from '../tools/coach-os/src/lib/clientCompletion';

// Recent Completion (#312): the words the Coach OS client view and the client
// brief both use for how much of each recent published workout was ticked.

const ex = (name: string, occurrenceId: string): Prescription => ({
  kind: 'prescription', name, perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '', occurrenceId,
});
const group = (rounds: number, children: Group['children'], extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

const lowerA: ProgramDay = {
  date: '2026-10-27',
  title: 'Lower A',
  nodes: [
    ex('Bike', 'bike'),
    group(1, [group(3, [ex('Goblet Squat', 'squat'), ex('Bench Press', 'bench')])], { title: 'Superset A' }),
    group(1, [group(2, [ex('Copenhagen Plank', 'cope')], { sideOrder: 'left-right' })], { title: 'Finisher' }),
  ],
};
const upper: ProgramDay = { date: '2026-10-25', title: 'Upper', nodes: [ex('Row', 'row'), ex('Press', 'press')] };
const untouched: ProgramDay = { date: '2026-10-23', title: 'Mobility', nodes: [ex('CARs', 'cars')] };
const future: ProgramDay = { date: '2026-10-30', title: 'Lower B', nodes: [ex('Deadlift', 'dl')] };
const old: ProgramDay = { date: '2026-09-01', title: 'Old', nodes: [ex('Row', 'row-old')] };
const empty: ProgramDay = { date: '2026-10-26', title: 'Rest', nodes: [] };

const at = '2026-10-27T18:00:00.000Z';
const later = '2026-10-27T18:04:00.000Z';
const row = (date: string, key: string, name: string, checked = 1, changedAt = at): WorkoutCheckRow => {
  const [occurrenceKey, round, side] = key.split('|');
  return { workoutDate: date, occurrenceKey, round: Number(round), side, checked, exerciseName: name, changedAt };
};

const logRow = (date: string, key: string, name: string, values: Partial<Pick<LoggedSetRow, 'weightLb' | 'reps' | 'holdSeconds' | 'level' | 'rpm'>>): LoggedSetRow => {
  const [occurrenceKey, round, side] = key.split('|');
  return { workoutDate: date, occurrenceKey, round: Number(round), side, weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null, exerciseStableId: null, exerciseName: name, changedAt: at, ...values };
};
const rx = (name: string, occurrenceId: string, load: string, reps: string): Prescription => ({
  kind: 'prescription', name, perRound: [{ reps, load, rpe: '' }], uniform: true, notes: '', occurrenceId,
});

test('formats a workout date the way the coach reads it', () => {
  assert.equal(formatSessionDate('2026-10-27'), 'Tue 27 Oct');
  assert.equal(formatSessionDate('2026-11-01'), 'Sun 1 Nov');
  assert.equal(completionWindowStart('2026-10-29'), '2026-10-02');
});

test('one line per published workout in the last four weeks up to today, newest first', () => {
  const lines = recentCompletion([old, untouched, future, lowerA, empty, upper], [], '2026-10-29');
  assert.deepEqual(lines.map((line) => line.heading), ['Tue 27 Oct · Lower A', 'Sun 25 Oct · Upper', 'Fri 23 Oct · Mobility']);
  assert.ok(lines.every((line) => line.summary === 'Not started' && line.missing === null && !line.planChanged));
});

test('a partly ticked workout counts exercises and rounds and names what was not ticked', () => {
  const ticked = daySlots(lowerA).map(markKey).filter((key) => !['bench|3|', 'cope|2|right', 'cope|1|left'].includes(key));
  const rows = [
    ...ticked.map((key) => row(lowerA.date, key, 'whatever')),
    // An untick is saved as checked = 0 and reads the same as never ticked.
    row(lowerA.date, 'cope|1|left', 'Copenhagen Plank', 0),
  ];
  const [line] = recentCompletion([lowerA], rows, '2026-10-29');
  // Exercises: Bike, Goblet Squat done; Bench Press and Copenhagen Plank not. Rounds: Bike 1/1, Superset 2/3, Finisher 0/1.
  assert.equal(line.summary, '2 of 4 exercises · 3 of 5 rounds');
  assert.equal(line.fraction, 0.5);
  assert.equal(line.missing, 'Not ticked: Bench Press round 3, Copenhagen Plank left side round 1, Copenhagen Plank right side round 2');
  assert.equal(line.orphans, null);
  assert.equal(line.planChanged, false);
});

test('a fully ticked workout reads "All N exercises"; a long miss list is cut to four', () => {
  const [all] = recentCompletion([upper], [row(upper.date, 'row|1|', 'Row'), row(upper.date, 'press|1|', 'Press', 1, later)], '2026-10-29');
  assert.equal(all.summary, 'All 2 exercises');
  assert.equal(all.missing, null);
  assert.equal(all.fraction, 1);

  const [cut] = recentCompletion([lowerA], [row(lowerA.date, 'bike|1|', 'Bike')], '2026-10-29');
  assert.equal(cut.summary, '1 of 4 exercises · 1 of 5 rounds');
  assert.equal(cut.missing, 'Not ticked: Goblet Squat round 1, Bench Press round 1, Goblet Squat round 2, Bench Press round 2 +6 more');
});

test('a day finished in one tap reads "ticked all at once"; ticks made as the client went do not', () => {
  const slots = daySlots(lowerA).map(markKey);
  const oneTap = slots.map((key) => row(lowerA.date, key, 'whatever'));
  const [whole] = recentCompletion([lowerA], oneTap, '2026-10-29');
  assert.equal(whole.summary, 'All 4 exercises · ticked all at once');
  assert.deepEqual(renderCompletionLines([whole]), ['- Tue 27 Oct · Lower A — All 4 exercises · ticked all at once']);

  // The tap only ticked what was left after the first exercise was ticked on its own.
  const rest = slots.map((key, index) => row(lowerA.date, key, 'whatever', 1, index === 0 ? at : later));
  assert.equal(recentCompletion([lowerA], rest, '2026-10-29')[0].summary, 'All 4 exercises');
  // An earlier untick does not count against it; one tap on a part of the day is not "all".
  assert.equal(recentCompletion([lowerA], [...oneTap, row(lowerA.date, 'gone|1|', 'Gone', 0, later)], '2026-10-29')[0].summary, 'All 4 exercises · ticked all at once');
  assert.equal(recentCompletion([lowerA], oneTap.slice(1), '2026-10-29')[0].summary, '3 of 4 exercises · 4 of 5 rounds');
  // A one-exercise day ticked once says nothing about how.
  assert.equal(recentCompletion([untouched], [row(untouched.date, 'cars|1|', 'CARs')], '2026-10-29')[0].summary, 'All 1 exercise');
});

test('ticks on exercises the coach removed flag the plan as changed and are listed by name', () => {
  const rows = [
    row(upper.date, 'row|1|', 'Row'),
    row(upper.date, 'bird-dog|1|', 'Bird Dog'),
    row(upper.date, 'bird-dog|2|', 'Bird Dog'),
    row(upper.date, 'dead-bug|1|left', 'Dead Bug'),
    // An unticked mark on a removed exercise is not an orphan.
    row(upper.date, 'gone|1|', 'Gone', 0),
  ];
  const [line] = recentCompletion([upper], rows, '2026-10-29');
  assert.equal(line.planChanged, true);
  assert.equal(line.orphans, '3 ticks on exercises you removed (Bird Dog, Dead Bug)');
  assert.equal(line.summary, '1 of 2 exercises · 1 of 2 rounds');

  const [single] = recentCompletion([untouched], [row(untouched.date, 'bird-dog|1|', 'Bird Dog')], '2026-10-29');
  // Only an orphan was ticked: the client started, but nothing in today's plan is done.
  assert.equal(single.summary, '0 of 1 exercise · 0 of 1 round');
  assert.equal(single.orphans, '1 tick on an exercise you removed (Bird Dog)');
});

test('the brief renders the same words as plain lines', () => {
  const rows = [row(upper.date, 'row|1|', 'Row'), row(upper.date, 'bird-dog|1|', 'Bird Dog')];
  assert.deepEqual(renderCompletionLines(recentCompletion([upper, untouched], rows, '2026-10-29')), [
    '- Sun 25 Oct · Upper — 1 of 2 exercises · 1 of 2 rounds (plan changed after start)',
    '  Not ticked: Press',
    '  1 tick on an exercise you removed (Bird Dog)',
    '- Fri 23 Oct · Mobility — Not started',
  ]);
});

test('the loader measures the mirror\'s marks against the published plan, never a draft, and the route serves it', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const coachDir = fileURLToPath(new URL('../tools/coach-os/', import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), 'client-completion-'));
  const dbPath = join(directory, 'coach.db');
  execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], { cwd: coachDir, env: { ...process.env, COACH_OS_DB_PATH: dbPath }, stdio: 'ignore' });
  process.env.COACH_OS_DB_PATH = dbPath;
  const { db } = await import('../tools/coach-os/src/db');
  const { loadRecentCompletion, readLoggedSets, readPublishedDays, readWorkoutChecks } = await import('../tools/coach-os/src/lib/clientCompletionLoader');

  const { localDateKey } = await import('../tools/coach-os/src/lib/todayDashboard');
  const { GET } = await import('../tools/coach-os/src/pages/api/client-completion');
  const sqlite = db.$client;
  const today = localDateKey(new Date());
  const todays: ProgramDay = { date: today, title: 'Today', nodes: [ex('Row', 'row-today'), ex('Press', 'press-today')] };
  // A local draft for the same day renames it and adds an exercise; completion must ignore it.
  const draft: ProgramDay = { ...todays, title: 'Draft only', nodes: [...todays.nodes, ex('Draft Curl', 'curl')] };
  try {
    const insertPlan = sqlite.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1)');
    // Production stores whatever case the plan was published under.
    insertPlan.run('Anna@Example.com', JSON.stringify({ trainingPlan: [upper, untouched, future, old] }));
    insertPlan.run('route@example.com', JSON.stringify({ trainingPlan: [todays] }));
    insertPlan.run('broken@example.com', '{ not json');
    sqlite.prepare('INSERT INTO local_drafts (client_email, week_start, week_plan) VALUES (?, ?, ?)').run('route@example.com', today, JSON.stringify([draft]));
    sqlite.exec(`
      INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES
        ('anna@example.com', '2026-10-25', 'row', 1, '', 1, 'Row', '${at}'),
        ('anna@example.com', '2026-10-25', 'press', 1, '', 1, 'Press', '${later}'),
        ('anna@example.com', '2026-09-01', 'row-old', 1, '', 1, 'Row', '${at}'),
        ('anna@example.com', '2026-10-30', 'dl', 1, '', 1, 'Deadlift', '${at}'),
        ('bob@example.com', '2026-10-23', 'cars', 1, '', 1, 'CARs', '${at}'),
        ('route@example.com', '${today}', 'row-today', 1, '', 1, 'Row', '${at}');
      INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, exercise_stable_id, exercise_name, changed_at) VALUES
        ('route@example.com', '${today}', 'row-today', 1, '', 20, 10, NULL, 'stable-row', 'Row', '${at}'),
        ('route@example.com', '2020-01-01', 'old', 1, '', 5, 5, NULL, NULL, 'Old', '${at}'),
        ('anna@example.com', '2026-10-25', 'row', 1, '', 99, 9, NULL, NULL, 'Row', '${at}');
    `);
    assert.deepEqual(readWorkoutChecks(' Anna@Example.com ', '2026-10-02', '2026-10-29').map((mark) => mark.occurrenceKey).sort(), ['press', 'row']);
    // Logged Sets are read for the same client and window, email case folded.
    assert.deepEqual(readLoggedSets(' Route@Example.com ', completionWindowStart(today), today).map((set) => [set.occurrenceKey, set.weightLb, set.reps, set.exerciseStableId]), [['row-today', 20, 10, 'stable-row']]);
    assert.equal(readPublishedDays('anna@example.com').length, 4);
    assert.deepEqual(readPublishedDays('broken@example.com'), []);
    assert.deepEqual(readPublishedDays('nobody@example.com'), []);
    const lines = loadRecentCompletion('ANNA@example.com', '2026-10-29');
    assert.deepEqual(lines.map((line) => `${line.heading}: ${line.summary}`), ['Sun 25 Oct · Upper: All 2 exercises', 'Fri 23 Oct · Mobility: Not started']);

    const call = (query: string) => GET({ url: new URL(`http://coach.test/api/client-completion${query}`) } as Parameters<typeof GET>[0]);
    assert.equal((await call('?email=not-an-email')).status, 400);
    const response = await call('?email=Route%40Example.com');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const body = await response.json();
    assert.equal(body.today, today);
    assert.deepEqual(body.sessions.map((line: { heading: string; summary: string; missing: string | null }) => [line.heading, line.summary, line.missing]), [
      [`${formatSessionDate(today)} · Today`, '1 of 2 exercises · 1 of 2 rounds', 'Not ticked: Press'],
    ]);
    // The route carries prescribed against done; the other client's value for anna's day stays out of hers.
    assert.deepEqual(body.sessions[0].logged.map((exercise: { name: string; prescribed: string; done: string; status: string }) => [exercise.name, exercise.prescribed, exercise.done, exercise.status]), [
      ['Row', '8 reps', '20 × 10', 'logged'],
      ['Press', '8 reps', '—', 'not-done'],
    ]);
  } finally {
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('ticks on a workout the coach emptied or removed still show, as removed-exercise ticks', () => {
  const rows = [row(empty.date, 'squat|1|', 'Goblet Squat'), row('2026-10-24', 'lunge|1|left', 'Lunge'), row('2026-10-22', 'gone|1|', 'Gone', 0)];
  const lines = recentCompletion([empty, upper], rows, '2026-10-29');
  // An unticked-only removed day stays hidden; the emptied day keeps its title.
  assert.deepEqual(lines.map((line) => line.heading), ['Mon 26 Oct · Rest', 'Sun 25 Oct · Upper', 'Sat 24 Oct']);
  assert.deepEqual(lines.filter((line) => line.planChanged).map((line) => [line.summary, line.orphans]), [
    ['Workout removed', '1 tick on an exercise you removed (Goblet Squat)'],
    ['Workout removed', '1 tick on an exercise you removed (Lunge)'],
  ]);
});

test('a session with logged sets reads prescribed against done per exercise', () => {
  const ramp: Prescription = { kind: 'prescription', name: 'Deadlift', occurrenceId: 'dl', notes: '', uniform: false, perRound: [
    { reps: '5', load: '100', rpe: '' }, { reps: '5', load: '110', rpe: '' }, { reps: '5', load: '120', rpe: '' },
  ] };
  const day: ProgramDay = { date: '2026-10-27', title: 'Lower A', nodes: [
    group(3, [rx('Goblet Squat', 'squat', '25', '10'), ramp, rx('Row', 'row', '20#', '8-10')]),
    group(1, [group(2, [rx('Side Plank', 'plank', '', ':30')], { sideOrder: 'left-right' })]),
    rx('Bike', 'bike', '', '10'),
  ] };
  const ticks = [row(day.date, 'bike|1|', 'Bike')];
  const logs = [
    // Uniform prescription, one value on every set, with the last set short.
    logRow(day.date, 'squat|1|', 'Goblet Squat', { weightLb: 30, reps: 10 }),
    logRow(day.date, 'squat|2|', 'Goblet Squat', { weightLb: 30, reps: 10 }),
    logRow(day.date, 'squat|3|', 'Goblet Squat', { weightLb: 30, reps: 8 }),
    // Ramp: the prescription differs per round and the client matched it, except the last.
    logRow(day.date, 'dl|1|', 'Deadlift', { weightLb: 100, reps: 5 }),
    logRow(day.date, 'dl|2|', 'Deadlift', { weightLb: 110, reps: 5 }),
    logRow(day.date, 'dl|3|', 'Deadlift', { weightLb: 115, reps: 5 }),
    // A cleared set reads as not logged: the row is ticked-only.
    logRow(day.date, 'row|1|', 'Row', {}),
    // Sided hold, left only.
    logRow(day.date, 'plank|1|left', 'Side Plank', { holdSeconds: 35, level: null }),
    // Removed from the plan after the client logged it.
    logRow(day.date, 'curl|1|', 'Curl', { weightLb: 15, reps: 12 }),
  ];
  const [line] = recentCompletion([day], [...ticks, row(day.date, 'row|1|', 'Row'), row(day.date, 'row|2|', 'Row')], '2026-10-29', undefined, logs);
  assert.deepEqual(line.logged.map((exercise) => [exercise.name, exercise.prescribed, exercise.done, exercise.status, exercise.removed]), [
    ['Goblet Squat', '3 sets · 25 × 10', '30 × 10, 30 × 10, 30 × 8', 'logged', false],
    ['Deadlift', '100 × 5, 110 × 5, 120 × 5', '100 × 5, 110 × 5, 115 × 5', 'logged', false],
    ['Row', '3 sets · 20 × 8-10', '—, —, —', 'ticked', false],
    ['Side Plank', '4 sets · 30 s', 'L 35 s, —, —, —', 'logged', false],
    ['Bike', '10 reps', '—', 'ticked', false],
    ['Curl', '', '15 × 12', 'logged', true],
  ]);
  // Direction: heavier than plan on a uniform exercise, mixed on the ramp (only the last set differs, below).
  assert.deepEqual(line.logged[0].direction, { weight: 'up', reps: 'down' });
  assert.deepEqual(line.logged[1].direction, { weight: 'down' });
  assert.deepEqual(line.logged[3].direction, { hold: 'up' });
  assert.deepEqual(line.logged[2].direction, {});
  assert.deepEqual(renderLoggedLines([line]), [
    '- Tue 27 Oct · Lower A',
    '  Goblet Squat: 3 sets · 25 × 10 → 30 × 10, 30 × 10, 30 × 8',
    '  Deadlift: 100 × 5, 110 × 5, 120 × 5 → 100 × 5, 110 × 5, 115 × 5',
    '  Side Plank: 4 sets · 30 s → L 35 s, —, —, —',
    '  Curl: 15 × 12 (removed from plan)',
  ]);
  // Existing wording is untouched by logged values: every logged set also ticks in production, here only Bike and Row do.
  // Bike intervals with level and RPM render clearly in Coach OS completion and logged lines.
  const bikeDay: ProgramDay = { date: '2026-10-28', title: 'Cardio', nodes: [group(2, [rx('Bike Intervals', 'bike-int', '', '1:00 hard, 1:00 easy')])] };
  const bikeLogs = [
    logRow(bikeDay.date, 'bike-int|1|', 'Bike Intervals', { level: 10, rpm: 80 }),
    logRow(bikeDay.date, 'bike-int|2|', 'Bike Intervals', { level: null, rpm: 85 }),
  ];
  const [bikeLine] = recentCompletion([bikeDay], [], '2026-10-29', undefined, bikeLogs);
  assert.deepEqual(bikeLine.logged.map((exercise) => [exercise.name, exercise.done, exercise.status]), [
    ['Bike Intervals', 'L10 · 80 rpm, 85 rpm', 'logged'],
  ]);
  assert.deepEqual(renderLoggedLines([bikeLine]), [
    '- Wed 28 Oct · Cardio',
    '  Bike Intervals: 2 sets · 1:00 → L10 · 80 rpm, 85 rpm',
  ]);
  assert.equal(line.summary, recentCompletion([day], [...ticks, row(day.date, 'row|1|', 'Row'), row(day.date, 'row|2|', 'Row')], '2026-10-29')[0].summary);

  // A session with nothing logged has no table, and a cleared-only session too.
  assert.deepEqual(recentCompletion([day], ticks, '2026-10-29')[0].logged, []);
  assert.deepEqual(recentCompletion([day], ticks, '2026-10-29', undefined, [logRow(day.date, 'squat|1|', 'Goblet Squat', {})])[0].logged, []);
  assert.deepEqual(renderLoggedLines(recentCompletion([day], ticks, '2026-10-29')), []);
});
