import assert from 'node:assert/strict';
import test from 'node:test';
import type { TrendPoint, TrendSeries } from '../src/lib/clientProgress';
import type { LoggedSetRow, WorkoutCheckRow } from '../tools/coach-os/src/lib/clientCompletion';
import { describeActivity, progressView, progressWindowStart, recordedFromRows } from '../tools/coach-os/src/lib/clientProgress';
import { dayBucket, niceAxis, plotSeries, timeScale, valueY } from '../src/lib/progressChart';

// The Coach OS Progress mode (#464): the window it shows and the geometry its
// graphs draw with. The counting itself is covered by client-progress.test.ts.

const check = (workoutDate: string, occurrenceKey: string, checked = 1): WorkoutCheckRow =>
  ({ workoutDate, occurrenceKey, round: 1, side: '', checked, exerciseName: 'Goblet Squat', changedAt: `${workoutDate}T18:00:00.000Z` });
const logRow = (workoutDate: string, occurrenceKey: string, weightLb: number): LoggedSetRow =>
  ({ workoutDate, occurrenceKey, round: 1, side: '', weightLb, reps: 10, holdSeconds: null, level: null, rpm: null, exerciseStableId: 'ex-squat', exerciseName: 'Goblet Squat', changedAt: `${workoutDate}T18:00:00.000Z` });
const point = (date: string, value: number | null, sets: number[] = value === null ? [] : [value]): TrendPoint => ({ date, value, sets });
const weight = (points: TrendPoint[], side: TrendSeries['side'] = ''): TrendSeries => ({ metric: 'weightLb', unit: 'lb', side, points });

test('the window is whole Monday weeks ending with this one', () => {
  // 2026-11-24 is a Tuesday.
  assert.equal(progressWindowStart('2026-11-24'), '2026-09-07');
  assert.equal(progressWindowStart('2026-11-24', 8), '2026-10-05');
  assert.equal(progressWindowStart('2026-11-23', 1), '2026-11-23');
});

test('one answer draws eight or twelve weeks, and a shorter window forgets what came before it', () => {
  const recorded = recordedFromRows(
    [check('2026-09-08', 'a'), check('2026-11-10', 'b'), check('2026-11-17', 'c'), check('2026-11-18', 'd', 0)],
    [logRow('2026-09-08', 'a', 30), logRow('2026-11-17', 'c', 40)],
    [],
  );
  const payload = { today: '2026-11-24', recorded, sessionDates: ['2026-09-10', '2026-11-19'] };

  const twelve = progressView(payload, 12);
  assert.equal(twelve.start, '2026-09-07');
  assert.equal(twelve.weeks.length, 12);
  assert.deepEqual([twelve.activeDays, twelve.activeWeeks], [3, 3]);
  assert.equal(twelve.exercises[0]!.loggedDays, 2);
  assert.deepEqual(twelve.sessionDates, ['2026-09-10', '2026-11-19']);
  assert.equal(describeActivity(twelve), '3 days with work recorded, in 3 of the last 12 weeks');

  const eight = progressView(payload, 8);
  assert.equal(eight.weeks.length, 8);
  assert.deepEqual([eight.activeDays, eight.activeWeeks], [2, 2]);
  assert.equal(eight.exercises[0]!.loggedDays, 1);
  assert.deepEqual(eight.sessionDates, ['2026-11-19']);

  assert.equal(describeActivity(progressView({ ...payload, recorded: [] }, 12)), 'No work recorded in the last 12 weeks');
});

test('a week column and its days share one horizontal scale', () => {
  const scale = timeScale('2026-09-07', 12, 34, 840);
  assert.equal(scale.weekWidth, 70);
  assert.equal(scale.edge('2026-09-07'), 34);
  assert.equal(scale.edge('2026-09-14'), 104);
  // Wednesday's point sits inside its own week's column.
  assert.equal(scale.x('2026-09-09'), 34 + 2.5 * 10);
  assert.ok(scale.x('2026-11-29') < 34 + 840);
});

test('days fill by the sets recorded, and nothing recorded is its own state', () => {
  assert.deepEqual([0, 1, 11, 12, 23, 24, 90].map(dayBucket), [0, 1, 1, 2, 2, 3, 3]);
});

test('an axis holds every value on round numbers', () => {
  assert.deepEqual(niceAxis([20, 35]), { low: 20, high: 35, ticks: [20, 25, 30, 35] });
  assert.deepEqual(niceAxis([95, 155]), { low: 80, high: 160, ticks: [80, 100, 120, 140, 160] });
  // One value still gets room either side, and never an axis below zero.
  assert.deepEqual(niceAxis([8]), { low: 7, high: 9, ticks: [7, 8, 9] });
  assert.deepEqual(niceAxis([0]), { low: 0, high: 1, ticks: [0, 1] });
  assert.equal(valueY({ low: 20, high: 40, ticks: [] }, 30, 10, 100), 60);
});

test('a line breaks at a day without the number and never joins across it', () => {
  const { series } = plotSeries([weight([point('2026-11-02', 30), point('2026-11-09', 30), point('2026-11-16', null), point('2026-11-23', 35)])]);
  assert.deepEqual(series[0]!.runs.map((run) => run.map((one) => one.date)), [['2026-11-02', '2026-11-09'], ['2026-11-23']]);
});

test('a value at the most the log accepts is pinned, off the line and off the axis', () => {
  const { axis, series } = plotSeries([weight([point('2026-11-09', 125), point('2026-11-16', 2000), point('2026-11-23', 130)])]);
  assert.deepEqual([axis.low, axis.high], [124, 130]);
  assert.deepEqual(series[0]!.points.map((one) => one.pinned), [false, true, false]);
  assert.deepEqual(series[0]!.runs.map((run) => run.map((one) => one.value)), [[125], [130]]);

  // With nothing else logged it is still pinned, on an axis with no numbers to mislead.
  const alone = plotSeries([weight([point('2026-11-16', 2000)])]);
  assert.equal(alone.series[0]!.points[0]!.pinned, true);
  assert.deepEqual([alone.axis.ticks, alone.series[0]!.runs], [[], []]);

  // Reps have their own cap; 2000 lb is not a rep count and 30 reps is not near it.
  const reps = plotSeries([{ metric: 'reps', unit: 'reps', side: '', points: [point('2026-11-09', 30), point('2026-11-16', 1000)] }]);
  assert.deepEqual(reps.series[0]!.points.map((one) => one.pinned), [false, true]);
});
