import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import ClientProgressView, { sortExercises } from '../src/components/dashboard/ClientProgressView';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import { serializeProps } from 'astro/runtime/server/serialize.js';
import { exerciseProgress, recordedSets, type DatedMark } from '../src/lib/clientProgress';
import { clientExerciseProgress, clientProgressSummary, formatDaySets, isWorkoutMilestone, leadSeries, type ClientProgressSummary, type Moment } from '../src/lib/clientProgressSummary';
import { loadClientExerciseProgress, loadClientProgress, progressExerciseGet } from '../src/lib/clientProgressData';
import type { LoggedSetRecord, LoggedValues } from '../src/lib/loggedSets';

// The client's own Progress tab (#466): totals, weekly bars and moments that
// only ever count up, from the same recorded sets Coach OS reads (#464).

const tick = (date: string, occurrence = 'squat', round = 1, side: DatedMark['side'] = ''): DatedMark =>
  ({ date, occurrence, round, side, checked: true, exerciseName: 'Goblet Squat' });

const log = (date: string, name: string, values: Partial<LoggedValues>, { round = 1, side = '' as LoggedSetRecord['side'], id = `ex-${name}` } = {}): LoggedSetRecord =>
  ({ date, occurrence: `${name}@${date}`, round, side, weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null, exerciseStableId: id, exerciseName: name, ...values });

const summaryOf = (marks: DatedMark[], logs: LoggedSetRecord[], today = '2026-11-26') => clientProgressSummary(recordedSets(marks, logs), today);
/** The first indexed exercise's days, fetched by its index key as the page does. */
const firstExercise = (summary: ClientProgressSummary, logs: LoggedSetRecord[], today = '2026-11-26') => clientExerciseProgress(recordedSets([], logs), today, summary.exercises[0].key)!;
const bests = (moments: Moment[]) => moments.filter((moment): moment is Extract<Moment, { kind: 'best' }> => moment.kind === 'best');

test('a client with nothing recorded has no totals, one empty week and no moments', () => {
  const summary = summaryOf([], []);
  assert.equal(summary.since, null);
  assert.equal(summary.workouts, 0);
  assert.deepEqual(summary.weeks, [{ weekStart: '2026-11-23', workouts: 0 }]);
  assert.deepEqual(summary.moments, []);
});

test('ticks alone count workouts from the first recorded week, with round-number moments and nothing after today', () => {
  const days = ['2026-11-04', '2026-11-05', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-25', '2026-11-27'];
  const summary = summaryOf(days.flatMap((date) => [tick(date, 'a'), tick(date, 'b')]), []);
  assert.equal(summary.since, '2026-11-04');
  assert.equal(summary.workouts, 6);
  assert.equal(summary.sets, 12);
  // Weeks start where the client started; a quiet week is a zero, not a gap that is called out.
  assert.deepEqual(summary.weeks.map((week) => [week.weekStart, week.workouts]), [['2026-11-02', 2], ['2026-11-09', 3], ['2026-11-16', 0], ['2026-11-23', 1]]);
  assert.deepEqual(summary.moments, [
    { kind: 'workout-count', date: '2026-11-12', count: 5 },
    { kind: 'first-workout', date: '2026-11-04' },
  ]);
  assert.deepEqual(summary.exercises, []);
});

test('workout milestones are 5, 10, 25, 50, 100 and every 50 after', () => {
  assert.deepEqual(Array.from({ length: 300 }, (_, index) => index + 1).filter(isWorkoutMilestone), [5, 10, 25, 50, 100, 150, 200, 250, 300]);
});

test('first numbers group by day and the earliest is the first ever', () => {
  const summary = summaryOf([], [
    log('2026-11-16', 'Seated Row', { weightLb: 150, reps: 10 }),
    log('2026-11-16', 'Bike', { level: 5 }),
    log('2026-11-20', 'Plank', { holdSeconds: 30 }),
    log('2026-11-23', 'Seated Row', { weightLb: 150, reps: 10 }),
  ]);
  const firsts = summary.moments.filter((moment) => moment.kind === 'first-numbers');
  assert.deepEqual(firsts.map((moment) => moment.kind === 'first-numbers' && [moment.date, moment.firstEver, moment.exercises.map((one) => one.name)]), [
    ['2026-11-20', false, ['Plank']],
    ['2026-11-16', true, ['Bike', 'Seated Row']],
  ]);
  assert.deepEqual(bests(summary.moments), [], 'the same weight again is not a best');
});

test('a heavier day is a best with its gain and reps; a value at the Log sheet cap never is', () => {
  const summary = summaryOf([], [
    log('2026-11-16', 'Seated Row', { weightLb: 150, reps: 10 }),
    log('2026-11-23', 'Seated Row', { weightLb: 180, reps: 8 }),
    log('2026-11-16', 'Chest Press', { weightLb: 125, reps: 10 }),
    log('2026-11-23', 'Chest Press', { weightLb: 2000, reps: 10 }),
    log('2026-11-30', 'Chest Press', { weightLb: 130, reps: 10 }),
  ], '2026-12-01');
  assert.deepEqual(bests(summary.moments).map((moment) => [moment.date, moment.exercise.name, moment.value, moment.gain, moment.set.reps]), [
    ['2026-11-30', 'Chest Press', 130, 5, 10],
    ['2026-11-23', 'Seated Row', 180, 30, 8],
  ]);
});

test('left and right reaching the same best together read as one moment; different bests stay apart', () => {
  const sided = (date: string, side: 'left' | 'right', weightLb: number) => log(date, 'Leg Press', { weightLb, reps: 10 }, { side });
  const together = summaryOf([], [sided('2026-11-16', 'left', 120), sided('2026-11-16', 'right', 120), sided('2026-11-23', 'left', 130), sided('2026-11-23', 'right', 130)]);
  assert.deepEqual(bests(together.moments).map((moment) => moment.sides), [['left', 'right']]);
  const apart = summaryOf([], [sided('2026-11-16', 'left', 120), sided('2026-11-16', 'right', 120), sided('2026-11-23', 'left', 130), sided('2026-11-23', 'right', 125)]);
  assert.deepEqual(bests(apart.moments).map((moment) => [moment.sides, moment.value]), [[['left'], 130], [['right'], 125]]);
});

test('a one-sided best never merges with a both-sides best into "each side"', () => {
  const summary = summaryOf([], [
    log('2026-11-16', 'Carry', { weightLb: 20 }, { side: 'left' }), log('2026-11-23', 'Carry', { weightLb: 25 }, { side: 'left' }),
    log('2026-11-16', 'Carry', { weightLb: 20 }, { round: 2 }), log('2026-11-23', 'Carry', { weightLb: 25 }, { round: 2 }),
  ]);
  assert.deepEqual(bests(summary.moments).map((moment) => moment.sides).sort(), [[''], ['left']]);
});

test('the line and the best set read each day below the cap, so a typo neither tops a day nor hides the line', () => {
  const logs = [
    log('2026-11-09', 'Row', { weightLb: 100, reps: 10 }),
    log('2026-11-16', 'Row', { weightLb: 110, reps: 10 }), log('2026-11-16', 'Row', { weightLb: 2000, reps: 10 }, { round: 2 }),
    log('2026-11-23', 'Row', { weightLb: 120, reps: 10 }),
  ];
  const [series] = leadSeries(firstExercise(summaryOf([], logs), logs));
  assert.deepEqual(series.points.map((point) => point.value), [100, 110, 120]);
  assert.deepEqual(series.points[1].sets, [110, 2000], 'every logged number is still there');
});

test('a weight logged only at the cap does not take the lead from reps', () => {
  const logs = [log('2026-11-09', 'Push-up', { reps: 8 }), log('2026-11-16', 'Push-up', { reps: 10, weightLb: 2000 }), log('2026-11-23', 'Push-up', { reps: 12 })];
  const summary = summaryOf([], logs);
  assert.deepEqual(leadSeries(firstExercise(summary, logs)).map((series) => [series.metric, series.points.map((point) => point.value)]), [['reps', [8, 10, 12]]]);
  assert.deepEqual(bests(summary.moments).map((moment) => [moment.metric, moment.value]), [['reps', 12], ['reps', 10]]);
});

test('one day with a weight does not turn a reps exercise into a weight one', () => {
  const summary = summaryOf([], [
    log('2026-11-02', 'Push-up', { reps: 10 }), log('2026-11-09', 'Push-up', { reps: 15 }), log('2026-11-16', 'Push-up', { reps: 20 }),
    log('2026-11-23', 'Push-up', { reps: 12, weightLb: 10 }),
  ]);
  assert.deepEqual(bests(summary.moments).map((moment) => [moment.metric, moment.value]), [['reps', 20], ['reps', 15]]);
  const short = summaryOf([], [log('2026-11-02', 'Squat', { reps: 8 }), log('2026-11-09', 'Squat', { reps: 10 }), log('2026-11-16', 'Squat', { weightLb: 20 })]);
  assert.deepEqual(bests(short.moments).map((moment) => [moment.metric, moment.value]), [['reps', 10]], 'one weight day never outranks two rep days');
});

test('a date outside this year carries its year, and a level gain reads as a plain number', () => {
  const html = text(renderToStaticMarkup(<ClientProgressView summary={summaryOf([], [log('2025-12-29', 'Bike', { level: 5 }), log('2026-01-05', 'Bike', { level: 7 })], '2026-01-06')} />));
  assert.match(html, /since Dec 29, 2025/);
  assert.match(html, /level 7 \+2 /);
  assert.match(html, /Jan 5 /);
});

test('reps at the cap never print beside a best', () => {
  const html = text(renderToStaticMarkup(<ClientProgressView summary={summaryOf([], [log('2026-11-16', 'Row', { weightLb: 100, reps: 10 }), log('2026-11-23', 'Row', { weightLb: 110, reps: 1000 })])} />));
  assert.match(html, /Row 110 lb \+10 lb/);
  assert.doesNotMatch(html, /1000/);
});

test('an exercise without weight is measured by reps, then hold, then level', () => {
  const summary = summaryOf([], [
    log('2026-11-16', 'Side Bend', { reps: 10 }), log('2026-11-23', 'Side Bend', { reps: 12 }),
    log('2026-11-16', 'Plank', { holdSeconds: 30 }), log('2026-11-23', 'Plank', { holdSeconds: 45 }),
  ]);
  assert.deepEqual(bests(summary.moments).map((moment) => [moment.exercise.name, moment.metric, moment.gain]).sort(), [['Plank', 'holdSeconds', 15], ['Side Bend', 'reps', 2]]);
});

// No words that judge: these would turn an honest count into a scorecard.
const JUDGING = /miss|skipp|behind|overdue|late|streak|%|\bof \d|fail|incomplete|0 workouts|0 sets/i;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

test('the page says nothing negative for a new client, a client who only ticks, or one with a few numbers', () => {
  const empty = text(renderToStaticMarkup(<ClientProgressView summary={summaryOf([], [])} />));
  assert.match(empty, /Your first workout goes here/);

  const ticksOnly = text(renderToStaticMarkup(<ClientProgressView summary={summaryOf(['2026-11-02', '2026-11-20'].map((date) => tick(date)), [])} />));
  assert.match(ticksOnly, /2 days logged · 2 sets since Nov 2/);
  assert.match(ticksOnly, /Want to see your lifts add up\?/);

  const sparse = text(renderToStaticMarkup(<ClientProgressView summary={summaryOf([tick('2026-11-04')], [log('2026-11-16', 'Seated Row', { weightLb: 150, reps: 10 }), log('2026-11-23', 'Seated Row', { weightLb: 180, reps: 8 })])} />));
  assert.match(sparse, /Seated Row 180 lb × 8 \+30 lb/);
  assert.match(sparse, /Highlights Exercises \(1\)/);

  for (const page of [empty, ticksOnly, sparse]) assert.doesNotMatch(page, JUDGING);
});

test('the loader binds every read to the one client, so another client\'s rows never reach the summary', async () => {
  const rows = {
    workout_checks: [
      { client_email: 'alex@example.com', workout_date: '2026-11-16', occurrence_key: 'row', round: 1, side: '', exercise_name: 'Seated Row' },
      { client_email: 'alex@example.com', workout_date: '2026-11-27', occurrence_key: 'row', round: 1, side: '', exercise_name: 'Seated Row' },
      { client_email: 'sam@example.com', workout_date: '2026-11-17', occurrence_key: 'row', round: 1, side: '', exercise_name: 'Seated Row' },
    ],
    logged_sets: [
      { client_email: 'alex@example.com', workout_date: '2026-11-16', occurrence_key: 'row', round: 1, side: '', weight_lb: 150, reps: 10, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
      { client_email: 'sam@example.com', workout_date: '2026-11-17', occurrence_key: 'row', round: 1, side: '', weight_lb: 900, reps: 1, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
    ],
    client_runs: [
      { id: 'run-alex', client_email: 'alex@example.com', run_date: '2026-11-20', distance_meters: 5000, duration_seconds: 1500, avg_hr: 150, max_hr: 165, avg_cadence: 174, title: null, client_note: null, source: 'manual', source_url: null, external_id: null, created_at: 1, updated_at: 1 },
      { id: 'run-sam', client_email: 'sam@example.com', run_date: '2026-11-21', distance_meters: 10000, duration_seconds: 3000, avg_hr: null, max_hr: null, avg_cadence: null, title: null, client_note: null, source: 'manual', source_url: null, external_id: null, created_at: 1, updated_at: 1 },
    ],
  };
  const bound: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      const table = sql.includes('workout_checks') ? 'workout_checks' : sql.includes('logged_sets') ? 'logged_sets' : sql.includes('client_runs') ? 'client_runs' : 'clients';
      return { bind(...args: unknown[]) {
        bound.push(args);
        return {
          async all() { return { results: rows[table as 'workout_checks' | 'logged_sets' | 'client_runs'].filter((row) => row.client_email === args[0]) }; },
          // The client's zone: London is already on Nov 27 at 01:00 UTC, while Chicago is still on Nov 26.
          async first() { return args[0] === 'alex@example.com' ? { time_zone: 'Europe/London' } : null; },
        };
      } };
    },
  };
  const summary = await loadClientProgress(db as never, ' Alex@Example.com ', [], new Date('2026-11-27T01:00:00Z'));
  assert.deepEqual(bound, [['alex@example.com'], ['alex@example.com'], ['alex@example.com'], ['alex@example.com']]);
  assert.equal(summary.today, '2026-11-27');
  assert.equal(summary.workouts, 2);
  assert.equal(summary.runs?.length, 1);
  assert.equal(summary.runs?.[0].id, 'run-alex');
  assert.deepEqual(summary.exercises, [{ key: 'id:ex-row', name: 'Seated Row', loggedDays: 1, lastLoggedDate: '2026-11-16', bestLabel: '150 × 10' }], 'the index carries no days');
  const row = await loadClientExerciseProgress(db as never, ' Alex@Example.com ', [], 'id:ex-row', new Date('2026-11-27T01:00:00Z'));
  assert.deepEqual(bound.slice(4), [['alex@example.com'], ['alex@example.com'], ['alex@example.com']]);
  assert.deepEqual(row?.sessions.map((session) => [session.date, session.top?.weightLb ?? null]), [['2026-11-16', 150], ['2026-11-27', null]]);
});

test('a cleared Logged Set still names the Exercise of a tick under an old name', async () => {
  const rows: Record<string, object[]> = {
    workout_checks: [
      { workout_date: '2026-11-16', occurrence_key: 'row-a', round: 1, side: '', exercise_name: 'Seated Row' },
      { workout_date: '2026-11-23', occurrence_key: 'row-b', round: 1, side: '', exercise_name: 'Old Row Name' },
    ],
    logged_sets: [
      { workout_date: '2026-11-16', occurrence_key: 'row-a', round: 1, side: '', weight_lb: 150, reps: 10, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
      // Cleared: no numbers, but it carries the Exercise for the tick on row-b.
      { workout_date: '2026-11-23', occurrence_key: 'row-b', round: 1, side: '', weight_lb: null, reps: null, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Old Row Name' },
    ],
  };
  const db = { prepare(sql: string) { return { bind() { return {
    async all() { return { results: rows[sql.includes('workout_checks') ? 'workout_checks' : sql.includes('logged_sets') ? 'logged_sets' : 'client_runs'] ?? [] }; },
    async first() { return null; },
  }; } }; } };
  const summary = await loadClientProgress(db as never, 'alex@example.com', [], new Date('2026-11-26T18:00:00Z'));
  assert.equal(summary.sets, 2, 'the cleared row adds no set');
  assert.deepEqual(summary.exercises.map((exercise) => exercise.key), ['id:ex-row']);
  const row = await loadClientExerciseProgress(db as never, 'alex@example.com', [], 'id:ex-row', new Date('2026-11-26T18:00:00Z'));
  assert.deepEqual(row?.sessions.map((session) => session.date), ['2026-11-16', '2026-11-23']);
});

/** How `/dashboard/progress` hydrates the island; the serializer only reads it for error messages. */
const island: Parameters<typeof serializeProps>[1] = { displayName: 'ClientProgressView', hydrate: 'load', astroStaticSlot: true };

// Issue #524 L9: the page renders with an index of exercises, and fetches one's days when the client opens it.

/** A client's marks and sets in D1 shape, for `alex@example.com` and for another client; `failing` makes every read throw. */
function progressDb({ status = 'active', failing = false } = {}) {
  const logged = [
    { client_email: 'alex@example.com', workout_date: '2026-11-16', occurrence_key: 'row', round: 1, side: '', weight_lb: 150, reps: 10, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
    { client_email: 'alex@example.com', workout_date: '2026-11-23', occurrence_key: 'row', round: 1, side: '', weight_lb: 160, reps: 8, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
    { client_email: 'sam@example.com', workout_date: '2026-11-17', occurrence_key: 'row', round: 1, side: '', weight_lb: 900, reps: 1, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
  ];
  const bound: unknown[][] = [];
  const db = { prepare(sql: string) { return { bind(...args: unknown[]) {
    bound.push(args);
    return {
      async all() {
        if (failing) throw new Error('D1 is down');
        return { results: sql.includes('logged_sets') ? logged.filter((row) => row.client_email === args[0]) : [] };
      },
      async first() {
        if (failing) throw new Error('D1 is down');
        return sql.includes('FROM clients') && args[0] === 'alex@example.com' ? { email: 'alex@example.com', name: 'Alex', status, time_zone: null } : null;
      },
    };
  } }; } };
  return { db: db as never, bound };
}

test('GET progress-exercise answers one exercise\'s days to the client the page would show it to, and no one else', async () => {
  const get = (query: string, db = progressDb().db, user: { email?: string } | undefined = { email: 'Alex@Example.com' }) =>
    progressExerciseGet({ db, locals: { user }, url: new URL(`https://dashboard.test/api/feedback/progress-exercise?${query}`) });

  const { db, bound } = progressDb();
  const response = await get('exercise=id%3Aex-row', db);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  const { exercise } = await response.json() as { exercise: { key: string; sessions: Array<{ date: string; top: { weightLb: number } }> } };
  assert.equal(exercise.key, 'id:ex-row');
  assert.deepEqual(exercise.sessions.map((session) => [session.date, session.top.weightLb]), [['2026-11-16', 150], ['2026-11-23', 160]], 'another client\'s 900 lb never shows');
  assert.ok(bound.every((args) => args.every((arg) => arg === 'alex@example.com')), 'every read is bound to the signed-in client');

  assert.equal((await get('exercise=id%3Aex-row', progressDb().db, {})).status, 401);
  for (const query of ['', 'exercise=', 'exercise=row', 'exercise=id%3A']) assert.equal((await get(query)).status, 400, query);
  assert.equal((await get('exercise=id%3Aex-squat')).status, 404, 'an exercise the client never logged');
  assert.equal((await get(`exercise=name%3A${'long '.repeat(1000)}`)).status, 404, 'a long published name is still a key');
  assert.equal((await get('exercise=id%3Aex-row', progressDb({ status: 'archived' }).db)).status, 404, 'an archived client has no Progress page');
  assert.equal((await get('exercise=id%3Aex-row', progressDb().db, { email: 'nobody@example.com' })).status, 404, 'nor does someone who is not a client');
  assert.equal((await get('exercise=id%3Aex-row', progressDb({ failing: true }).db)).status, 503);
});

test('a 156-workout history renders with totals, moments and an index, not every exercise\'s days', () => {
  // A year of Monday, Wednesday and Friday workouts: six exercises, three logged rounds each, one of them per side.
  const today = '2026-11-30';
  const logs: LoggedSetRecord[] = [];
  const names = ['Goblet Squat', 'Seated Row', 'Romanian Deadlift', 'Push-up', 'Split Squat', 'Farmer Carry'];
  let workouts = 0;
  for (let offset = 364; offset >= 0 && workouts < 156; offset -= 1) {
    const date = new Date(Date.parse(`${today}T00:00:00Z`) - offset * 86_400_000).toISOString().slice(0, 10);
    if (![1, 3, 5].includes(new Date(`${date}T00:00:00Z`).getUTCDay())) continue;
    workouts += 1;
    names.forEach((name, index) => {
      for (const side of (name === 'Split Squat' ? ['left', 'right'] : ['']) as LoggedSetRecord['side'][]) {
        for (let round = 1; round <= 3; round += 1) {
          logs.push(log(date, name, name === 'Push-up' ? { reps: 8 + (workouts % 7) } : { weightLb: 20 + index * 10 + Math.floor(workouts / 4) * 5, reps: 8 + round }, { round, side }));
        }
      }
    });
  }
  assert.equal(workouts, 156);
  const recorded = recordedSets([], logs);
  const summary = clientProgressSummary(recorded, today);
  assert.equal(summary.workouts, 156);
  // Before #524 L9 the summary carried every exercise's days.
  const before = serializeProps({ summary: { ...summary, exercises: exerciseProgress(recorded.filter((set) => set.date <= today)) } }, island);
  const after = serializeProps({ summary }, island);
  const sizes = (props: string) => `${props.length} decoded, ${gzipSync(props).length} gzip, ${brotliCompressSync(props).length} brotli`;
  console.log(`ClientProgressView props for 156 workouts: before ${sizes(before)}; after ${sizes(after)}`);
  assert.deepEqual(summary.exercises.map((exercise) => Object.keys(exercise).sort()), names.map(() => ['bestLabel', 'key', 'lastLoggedDate', 'loggedDays', 'name']));
  assert.ok(after.length < before.length / 5, `${after.length} should be under a fifth of ${before.length}`);
});

test('formatDaySets groups same-weight sets and keeps mixed weights separate', () => {
  assert.equal(formatDaySets([
    { weightLb: 170, reps: 10, holdSeconds: null, level: null, rpm: null },
    { weightLb: 170, reps: 10, holdSeconds: null, level: null, rpm: null },
    { weightLb: 170, reps: 9, holdSeconds: null, level: null, rpm: null },
  ]), '170 × 10, 10, 9');
  assert.equal(formatDaySets([
    { weightLb: 100, reps: 15, holdSeconds: null, level: null, rpm: null },
    { weightLb: 120, reps: 12, holdSeconds: null, level: null, rpm: null },
  ]), '100 × 15, 120 × 12');
  assert.equal(formatDaySets([
    { weightLb: null, reps: null, holdSeconds: 30, level: null, rpm: null },
    { weightLb: null, reps: null, holdSeconds: 45, level: null, rpm: null },
  ]), '30 s, 45 s');
});

test('sortExercises orders by most recently logged or A–Z cleanly', () => {
  const entries = [
    { key: 'a', name: 'Bench Press', loggedDays: 4, lastLoggedDate: '2026-11-20', bestLabel: '140 × 8' },
    { key: 'b', name: 'Row', loggedDays: 3, lastLoggedDate: '2026-11-26', bestLabel: '170 × 10' },
    { key: 'c', name: 'Carry', loggedDays: 2, lastLoggedDate: '2026-11-26', bestLabel: '40 lb' },
  ];
  assert.deepEqual(sortExercises(entries, 'recent').map((entry) => entry.name), ['Carry', 'Row', 'Bench Press']);
  assert.deepEqual(sortExercises(entries, 'alpha').map((entry) => entry.name), ['Bench Press', 'Carry', 'Row']);
});

test('progressExerciseGet honors passed defaultTimeZone when process.env and client time_zone are unset', async (t) => {
  const prevTz = process.env.COACH_DEFAULT_TIME_ZONE;
  delete process.env.COACH_DEFAULT_TIME_ZONE;
  t.after(() => {
    if (prevTz === undefined) delete process.env.COACH_DEFAULT_TIME_ZONE;
    else process.env.COACH_DEFAULT_TIME_ZONE = prevTz;
  });

  const logged = [
    { client_email: 'alex@example.com', workout_date: '2026-11-16', occurrence_key: 'row', round: 1, side: '', weight_lb: 150, reps: 10, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
    { client_email: 'alex@example.com', workout_date: '2026-11-27', occurrence_key: 'row', round: 1, side: '', weight_lb: 165, reps: 8, hold_seconds: null, level: null, exercise_stable_id: 'ex-row', exercise_name: 'Seated Row' },
  ];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async all() { return { results: sql.includes('logged_sets') ? logged.filter((row) => row.client_email === args[0]) : [] }; },
            async first() { return sql.includes('FROM clients') && args[0] === 'alex@example.com' ? { email: 'alex@example.com', name: 'Alex', status: 'active', time_zone: null } : null; },
          };
        },
      };
    },
  } as never;

  const now = new Date('2026-11-27T01:00:00Z');
  const chicagoSummary = await loadClientProgress(db, 'alex@example.com', [], now, 'America/Chicago');
  assert.equal(chicagoSummary.today, '2026-11-26');
  assert.equal(chicagoSummary.exercises[0]?.lastLoggedDate, '2026-11-16');

  const chicagoResponse = await progressExerciseGet({
    db,
    locals: { user: { email: 'alex@example.com' } },
    url: new URL('https://dashboard.test/api/feedback/progress-exercise?exercise=id%3Aex-row'),
    now,
    defaultTimeZone: 'America/Chicago',
  });
  assert.equal(chicagoResponse.status, 200);
  const chicagoPayload = await chicagoResponse.json() as { exercise: { sessions: Array<{ date: string }> } };
  assert.deepEqual(chicagoPayload.exercise.sessions.map((session) => session.date), ['2026-11-16']);

  const utcResponse = await progressExerciseGet({
    db,
    locals: { user: { email: 'alex@example.com' } },
    url: new URL('https://dashboard.test/api/feedback/progress-exercise?exercise=id%3Aex-row'),
    now,
  });
  assert.equal(utcResponse.status, 200);
  const utcPayload = await utcResponse.json() as { exercise: { sessions: Array<{ date: string }> } };
  assert.deepEqual(utcPayload.exercise.sessions.map((session) => session.date), ['2026-11-16', '2026-11-27']);
});
