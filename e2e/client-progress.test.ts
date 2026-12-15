import assert from 'node:assert/strict';
import test from 'node:test';
import { consistencyGrid, exerciseProgress, recordedSets, trendSeries, weekStartOf, type DatedMark } from '../src/lib/clientProgress';
import type { LoggedSetRecord, LoggedValues } from '../src/lib/loggedSets';
import type { Prescription, ProgramDay } from '../src/lib/programGroups';

// Client Progress (#464): the consistency grid and exercise trends, derived
// from Completion Marks and Logged Sets without counting any set twice.

const mark = (date: string, key: string, name: string, checked = true): DatedMark => {
  const [occurrence, round, side] = key.split('|');
  return { date, occurrence, round: Number(round), side: side as DatedMark['side'], checked, exerciseName: name };
};

const log = (date: string, key: string, name: string, values: Partial<LoggedValues>, exerciseStableId: string | null = null): LoggedSetRecord => {
  const [occurrence, round, side] = key.split('|');
  return { date, occurrence, round: Number(round), side: side as LoggedSetRecord['side'], weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null, exerciseStableId, exerciseName: name, ...values };
};

/** A logged set and the tick the same write saves with it. */
const logged = (date: string, key: string, name: string, values: Partial<LoggedValues>, exerciseStableId: string | null = null) =>
  ({ mark: mark(date, key, name), log: log(date, key, name, values, exerciseStableId) });

const collect = (entries: Array<{ mark: DatedMark; log: LoggedSetRecord }>) =>
  ({ marks: entries.map((entry) => entry.mark), logs: entries.map((entry) => entry.log) });

test('a set that was ticked and logged is one recorded set', () => {
  const { marks, logs } = collect([logged('2026-11-02', 'squat|1|', 'Goblet Squat', { weightLb: 30, reps: 10 }, 'ex-squat')]);
  const sets = recordedSets([...marks, mark('2026-11-02', 'plank|1|', 'Plank')], logs);

  assert.equal(sets.length, 2);
  assert.deepEqual(sets.find((set) => set.occurrence === 'squat'), {
    date: '2026-11-02', occurrence: 'squat', round: 1, side: '', exerciseName: 'Goblet Squat', exerciseStableId: 'ex-squat',
    values: { weightLb: 30, reps: 10, holdSeconds: null, level: null, rpm: null },
  });
  assert.equal(sets.find((set) => set.occurrence === 'plank')?.values, null);
});

test('an untick is a row, not recorded work, unless numbers were left on the set', () => {
  const sets = recordedSets(
    [mark('2026-11-02', 'squat|1|', 'Goblet Squat', false), mark('2026-11-02', 'squat|2|', 'Goblet Squat'), mark('2026-11-02', 'plank|1|', 'Plank', false)],
    [log('2026-11-02', 'squat|1|', 'Goblet Squat', { weightLb: 30, reps: 10 }), log('2026-11-02', 'squat|2|', 'Goblet Squat', { weightLb: 30, reps: 8 })],
  );

  // The unticked plank is gone. The unticked squat set keeps its numbers (ADR 0046), so it counts, once.
  assert.deepEqual(sets.map((set) => `${set.occurrence} r${set.round} ${set.values?.reps}`), ['squat r1 10', 'squat r2 8']);
  assert.equal(consistencyGrid(sets, '2026-11-02', 1)[0].days[0].sets, 2);
});

test('a cleared Logged Set adds nothing, and a logged set with no mark row still counts', () => {
  const sets = recordedSets(
    [mark('2026-11-02', 'squat|1|', 'Goblet Squat')],
    [log('2026-11-02', 'squat|1|', 'Goblet Squat', {}), log('2026-11-02', 'row|1|', 'Row', { weightLb: 25 }), log('2026-11-02', 'press|1|', 'Press', {})],
  );

  assert.deepEqual(sets.map((set) => [set.occurrence, set.values?.weightLb ?? null]), [['row', 25], ['squat', null]]);
});

test('a value logged for the whole exercise is one day of that many sets, not that many days', () => {
  const { marks, logs } = collect([1, 2, 3].map((round) => logged('2026-11-02', `squat|${round}|`, 'Goblet Squat', { weightLb: 30, reps: 10 }, 'ex-squat')));
  const sets = recordedSets(marks, logs);
  const [day] = consistencyGrid(sets, '2026-11-02', 1)[0].days;
  const [exercise] = exerciseProgress(sets);

  assert.deepEqual({ sets: day.sets, loggedSets: day.loggedSets, exercises: day.exercises }, { sets: 3, loggedSets: 3, exercises: 1 });
  assert.equal(exercise.loggedDays, 1);
  assert.deepEqual(trendSeries(exercise).map((series) => [series.metric, series.points]), [
    ['weightLb', [{ date: '2026-11-02', value: 30, sets: [30, 30, 30] }]],
    ['reps', [{ date: '2026-11-02', value: 10, sets: [10, 10, 10] }]],
  ]);
});

test('the grid is whole Monday weeks ending with this one, and silence is not a miss', () => {
  // 2026-11-11 is a Wednesday.
  assert.equal(weekStartOf('2026-11-11'), '2026-11-09');
  assert.equal(weekStartOf('2026-11-15'), '2026-11-09');
  assert.equal(weekStartOf('2026-11-09'), '2026-11-09');

  const { marks, logs } = collect([logged('2026-11-03', 'squat|1|', 'Goblet Squat', { weightLb: 30 })]);
  const sets = recordedSets([...marks, mark('2026-11-03', 'plank|1|', 'Plank'), mark('2026-11-10', 'row|1|', 'Row'), mark('2026-11-13', 'row|1|', 'Row')], logs);
  const grid = consistencyGrid(sets, '2026-11-11', 3);

  assert.deepEqual(grid.map((week) => [week.weekStart, week.activeDays]), [['2026-10-26', 0], ['2026-11-02', 1], ['2026-11-09', 1]]);
  assert.deepEqual(grid[1].days.map((day) => day.date), ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08']);
  assert.deepEqual(grid[1].days[1], { date: '2026-11-03', sets: 2, loggedSets: 1, exercises: 2, future: false });
  // A day with nothing recorded carries no plan, miss or percentage: only zeros.
  assert.deepEqual(grid[1].days[2], { date: '2026-11-04', sets: 0, loggedSets: 0, exercises: 0, future: false });
  // Rows dated after today are not shown as done yet.
  assert.deepEqual(grid[2].days[4], { date: '2026-11-13', sets: 0, loggedSets: 0, exercises: 0, future: true });
  assert.equal(consistencyGrid(sets, '2026-11-11').length, 12);
});

test('trends keep left and right apart and never mix units', () => {
  const { marks, logs } = collect([
    logged('2026-11-02', 'cope-a|1|left', 'Copenhagen Plank', { holdSeconds: 20 }, 'ex-cope'),
    logged('2026-11-02', 'cope-a|1|right', 'Copenhagen Plank', { holdSeconds: 30 }, 'ex-cope'),
    logged('2026-11-09', 'cope-b|1|left', 'Copenhagen Plank', { holdSeconds: 25, weightLb: 5 }, 'ex-cope'),
    logged('2026-11-09', 'cope-b|1|right', 'Copenhagen Plank', { holdSeconds: 30 }, 'ex-cope'),
  ]);
  const [exercise] = exerciseProgress(recordedSets(marks, logs));

  assert.deepEqual(exercise.sides, ['left', 'right']);
  assert.deepEqual(exercise.metrics, ['weightLb', 'holdSeconds']);
  assert.deepEqual(trendSeries(exercise).map((series) => `${series.side} ${series.metric} ${series.unit}: ${series.points.map((point) => point.value).join(',')}`), [
    // The right side never logged a weight, so it has no weight series at all.
    'left weightLb lb: ,5',
    'left holdSeconds s: 20,25',
    'right holdSeconds s: 30,30',
  ]);
});

test('an exercise done on both sides at once is its own series beside left and right', () => {
  const { marks, logs } = collect([
    logged('2026-11-02', 'a|1|', 'Split Squat', { weightLb: 20, reps: 8 }, 'ex-split'),
    logged('2026-11-09', 'b|1|left', 'Split Squat', { weightLb: 25, reps: 8 }, 'ex-split'),
    logged('2026-11-09', 'b|1|right', 'Split Squat', { weightLb: 25, reps: 6 }, 'ex-split'),
  ]);
  const series = trendSeries(exerciseProgress(recordedSets(marks, logs))[0]);

  assert.deepEqual(series.filter((one) => one.metric === 'reps').map((one) => [one.side, one.points.map((point) => `${point.date}=${point.value}`)]), [
    ['left', ['2026-11-09=8']],
    ['right', ['2026-11-09=6']],
    ['', ['2026-11-02=8']],
  ]);
});

test('a day the exercise was ticked without numbers is a gap, and unrecorded days are not points', () => {
  const squat: Prescription = { kind: 'prescription', name: 'Goblet Squat', occurrenceId: 'squat-2', exerciseStableId: 'ex-squat', perRound: [{ reps: '10', load: '30#', rpe: '' }], uniform: true, notes: '' };
  const published: ProgramDay[] = [{ date: '2026-11-09', title: 'Lower A', nodes: [squat] }];
  const { marks, logs } = collect([
    logged('2026-11-02', 'squat-1|1|', 'Goblet Squat', { weightLb: 30, reps: 10 }, 'ex-squat'),
    // Weight only: the reps series has a gap here, the weight series does not.
    logged('2026-11-16', 'squat-3|1|', 'Goblet Squat', { weightLb: 35 }, 'ex-squat'),
    logged('2026-11-30', 'squat-4|1|', 'Goblet Squat', { weightLb: 35, reps: 8 }, 'ex-squat'),
  ]);
  // Ticked, never logged: the plan names its Exercise.
  const sets = recordedSets([...marks, mark('2026-11-09', 'squat-2|1|', 'Goblet Squat')], logs, published);
  const [exercise] = exerciseProgress(sets);

  assert.equal(exercise.key, 'id:ex-squat');
  assert.equal(exercise.loggedDays, 3);
  assert.deepEqual(trendSeries(exercise).map((series) => [series.metric, series.points.map((point) => `${point.date}=${point.value}`)]), [
    // Nothing was recorded on 2026-11-23, so no point stands in for it.
    ['weightLb', ['2026-11-02=30', '2026-11-09=null', '2026-11-16=35', '2026-11-30=35']],
    ['reps', ['2026-11-02=10', '2026-11-09=null', '2026-11-16=null', '2026-11-30=8']],
  ]);
});

test('a trend follows the top set, with every set kept beside it', () => {
  const { marks, logs } = collect([
    logged('2026-11-02', 'squat|1|', 'Goblet Squat', { weightLb: 20, reps: 15 }, 'ex-squat'),
    logged('2026-11-02', 'squat|2|', 'Goblet Squat', { weightLb: 35, reps: 8 }, 'ex-squat'),
    logged('2026-11-02', 'squat|3|', 'Goblet Squat', { weightLb: 35, reps: 6 }, 'ex-squat'),
  ]);
  const [weight, reps] = trendSeries(exerciseProgress(recordedSets(marks, logs))[0]);

  assert.deepEqual(weight.points, [{ date: '2026-11-02', value: 35, sets: [20, 35, 35] }]);
  // The reps of the heaviest set, not the 15 from the warm-up.
  assert.deepEqual(reps.points, [{ date: '2026-11-02', value: 8, sets: [15, 8, 6] }]);
});

test('a top set without a number leaves a gap rather than borrowing another set\'s', () => {
  const { marks, logs } = collect([
    logged('2026-11-02', 'a|1|', 'Goblet Squat', { weightLb: 25, reps: 12 }, 'ex-squat'),
    logged('2026-11-02', 'a|2|', 'Goblet Squat', { weightLb: 30 }, 'ex-squat'),
    logged('2026-11-09', 'b|1|', 'Goblet Squat', { weightLb: 30, reps: 10 }, 'ex-squat'),
  ]);
  const [weight, reps] = trendSeries(exerciseProgress(recordedSets(marks, logs))[0]);

  assert.deepEqual(weight.points.map((point) => point.value), [30, 30]);
  // 30 lb for 12 reps was never logged, so the first day has no reps point; the 12 stays among its sets.
  assert.deepEqual(reps.points, [{ date: '2026-11-02', value: null, sets: [12] }, { date: '2026-11-09', value: 10, sets: [10] }]);

  // With only that first day, the reps series still exists and still holds the 12.
  const alone = trendSeries(exerciseProgress(recordedSets(marks.slice(0, 2), logs.slice(0, 2)))[0]);
  assert.deepEqual(alone.map((series) => [series.metric, series.points]), [
    ['weightLb', [{ date: '2026-11-02', value: 30, sets: [25, 30] }]],
    ['reps', [{ date: '2026-11-02', value: null, sets: [12] }]],
  ]);
});

test('exercises group by stable id, fall back to the name, and list the latest logged first', () => {
  const { marks, logs } = collect([
    logged('2026-11-02', 'a|1|', 'Goblet Squat', { weightLb: 30 }, 'ex-squat'),
    // Renamed on the plan: same Exercise.
    logged('2026-11-09', 'b|1|', 'Heels-Elevated Goblet Squat', { weightLb: 35 }, 'ex-squat'),
    // No Exercise id, but its name was logged under one elsewhere.
    logged('2026-11-10', 'c|1|', ' goblet squat ', { weightLb: 35 }),
    // No Exercise id anywhere: grouped by name.
    logged('2026-11-04', 'd|1|', 'Sled Push', { weightLb: 90 }),
    logged('2026-11-11', 'e|1|', 'sled push', { weightLb: 110 }),
  ]);
  // Only ever ticked: nothing to graph, so it is not offered.
  const exercises = exerciseProgress(recordedSets([...marks, mark('2026-11-12', 'f|1|', 'Plank')], logs));
  // A name logged under two Exercises cannot say which one an id-less set belongs to.
  const shared = collect([logged('2026-11-02', 'a|1|', 'Row', { weightLb: 20 }, 'ex-db-row'), logged('2026-11-03', 'b|1|', 'Row', { weightLb: 60 }, 'ex-cable-row'), logged('2026-11-04', 'c|1|', 'Row', { weightLb: 25 })]);
  assert.deepEqual(exerciseProgress(recordedSets(shared.marks, shared.logs)).map((exercise) => exercise.key), ['name:row', 'id:ex-cable-row', 'id:ex-db-row']);

  assert.deepEqual(exercises.map((exercise) => [exercise.key, exercise.name, exercise.exerciseStableId, exercise.loggedDays, exercise.lastLoggedDate]), [
    ['name:sled push', 'sled push', null, 2, '2026-11-11'],
    ['id:ex-squat', 'goblet squat', 'ex-squat', 3, '2026-11-10'],
  ]);
});

test('a client with no history has an empty grid and nothing to pick', () => {
  const sets = recordedSets([], []);
  const grid = consistencyGrid(sets, '2026-11-11', 8);

  assert.deepEqual(sets, []);
  assert.equal(grid.length, 8);
  assert.ok(grid.every((week) => week.activeDays === 0 && week.days.length === 7 && week.days.every((day) => day.sets === 0)));
  assert.deepEqual(exerciseProgress(sets), []);
});
