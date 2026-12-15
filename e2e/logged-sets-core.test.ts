import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareToPlan, formatLastTimeShort, formatLoggedSet, formatPlannedSet, isBikeExercise, isCardioMachine, isEmptyValues, lastTimeFor, logFieldsFor, parseHoldSeconds, parseReps,
  parseWeightLb, prescribedValues, topSet, type LoggedSetRecord,
} from '../src/lib/loggedSets';
import type { RoundDetail } from '../src/lib/programGroups';

/** The pure Logged Set core (issue #330, ADR 0046): reading prescriptions, last time, wording. */

const detail = (reps: string, load = '', duration?: string): RoundDetail => ({ reps, load, rpe: '', ...(duration !== undefined ? { duration } : {}) });
const record = (extra: Partial<LoggedSetRecord> & { date: string }): LoggedSetRecord => ({
  occurrence: 'a', round: 1, side: '', weightLb: 20, reps: 10, holdSeconds: null, level: null, rpm: null, exerciseStableId: 'ex-1', exerciseName: 'Goblet Squat', ...extra,
});

test('parseWeightLb reads pounds and refuses anything ambiguous', () => {
  assert.equal(parseWeightLb('20#'), 20);
  assert.equal(parseWeightLb('12.5#'), 12.5);
  assert.equal(parseWeightLb('25 lb'), 25);
  assert.equal(parseWeightLb('60'), 60);
  assert.equal(parseWeightLb('20# dumbbells'), 20);
  for (const text of ['5-10#', '45# | 55#', '20kg', '3 sec', '2:00', 'medium band', '', undefined]) assert.equal(parseWeightLb(text), null, String(text));
});

test('parseReps reads a whole count only', () => {
  assert.equal(parseReps('10'), 10);
  assert.equal(parseReps('8 per side'), 8);
  assert.equal(parseReps('10/side'), 10);
  for (const text of ['8-10', ':30', 'AMRAP', '', undefined]) assert.equal(parseReps(text), null, String(text));
});

test('parseHoldSeconds reads clocks and units, not ranges', () => {
  assert.equal(parseHoldSeconds(':05'), 5);
  assert.equal(parseHoldSeconds('1:00'), 60);
  assert.equal(parseHoldSeconds('90 seconds/side'), 90);
  assert.equal(parseHoldSeconds('2 min'), 120);
  assert.equal(parseHoldSeconds('1-2 mins'), null);
  assert.equal(parseHoldSeconds('10'), null);
});

test('prescribedValues: a duration beside reps is a pause, a time as reps or alone is a hold', () => {
  assert.deepEqual(prescribedValues(detail('10', '20#', ':05')), { weightLb: 20, reps: 10, holdSeconds: null, level: null, rpm: null });
  assert.deepEqual(prescribedValues(detail('1:00')), { weightLb: null, reps: null, holdSeconds: 60, level: null, rpm: null });
  assert.deepEqual(prescribedValues(detail('', '', ':30')), { weightLb: null, reps: null, holdSeconds: 30, level: null, rpm: null });
  // A bare number in the duration field is seconds (the Ledger shows it as "Hold 30"); in reps it stays a count.
  assert.deepEqual(prescribedValues(detail('', '', '30')), { weightLb: null, reps: null, holdSeconds: 30, level: null, rpm: null });
  assert.deepEqual(logFieldsFor('Goblet Squat', [detail('', '', '30')]), { weight: 'optional', reps: false, hold: true, level: 'optional', rpm: false });
  assert.deepEqual(prescribedValues(detail('10', '', '30')), { weightLb: null, reps: 10, holdSeconds: null, level: null, rpm: null });
  assert.deepEqual(prescribedValues(undefined), { weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null });
});

test('logFieldsFor picks inputs from the prescription', () => {
  assert.deepEqual(logFieldsFor('Goblet Squat', [detail('10', '20#', ':05')]), { weight: 'shown', reps: true, hold: false, level: 'optional', rpm: false });
  assert.deepEqual(logFieldsFor('Goblet Squat', [detail('1:00')]), { weight: 'optional', reps: false, hold: true, level: 'optional', rpm: false });
  assert.deepEqual(logFieldsFor('Goblet Squat', [detail('', '', ':30')]), { weight: 'optional', reps: false, hold: true, level: 'optional', rpm: false });
  assert.deepEqual(logFieldsFor('Goblet Squat', [detail('8', 'medium band')]), { weight: 'optional', reps: true, hold: false, level: 'optional', rpm: false });
  assert.deepEqual(logFieldsFor('Goblet Squat', []), { weight: 'optional', reps: true, hold: false, level: 'optional', rpm: false });
});

test('lastTimeFor keys by stable id with a name fallback, skipping same, later and cleared days', () => {
  const records = [
    record({ date: '2026-10-01', weightLb: 15 }),
    record({ date: '2026-10-08', weightLb: 20 }),
    record({ date: '2026-10-08', round: 2, weightLb: 25 }),
    record({ date: '2026-10-08', occurrence: 'b', weightLb: 99 }),
    record({ date: '2026-10-15', weightLb: 30, reps: null, holdSeconds: null, level: null }),
    record({ date: '2026-10-15', weightLb: null, reps: null, holdSeconds: null, level: null }),
    record({ date: '2026-10-22', weightLb: 40 }),
    record({ date: '2026-10-09', exerciseStableId: 'ex-2', exerciseName: 'Row', weightLb: 50 }),
  ];
  const squat = { exerciseStableId: 'ex-1', name: 'Goblet Squat' };
  // Latest strictly before the date; the cleared row on the 15th does not count as a day.
  const last = lastTimeFor(records, squat, '2026-10-22');
  assert.equal(last?.date, '2026-10-15');
  assert.deepEqual(last?.sets.map((set) => set.weightLb), [30]);
  const first = lastTimeFor(records, squat, '2026-10-15');
  assert.equal(first?.date, '2026-10-08');
  // First occurrence only ('a' sorts before 'b'), in round order.
  assert.deepEqual(first?.sets.map((set) => [set.occurrence, set.round, set.weightLb]), [['a', 1, 20], ['a', 2, 25]]);
  assert.equal(lastTimeFor(records, squat, '2026-10-01'), null);
  // Different stable id with the same name is a different Exercise.
  assert.equal(lastTimeFor(records, { exerciseStableId: 'ex-9', name: 'Goblet Squat' }, '2026-12-01'), null);
});

test('lastTimeFor falls back to the name when either side has no stable id', () => {
  const records = [record({ date: '2026-10-08', exerciseStableId: null, exerciseName: ' goblet squat ' })];
  assert.equal(lastTimeFor(records, { exerciseStableId: 'ex-1', name: 'Goblet Squat' }, '2026-10-15')?.date, '2026-10-08');
  assert.equal(lastTimeFor(records, { name: 'Goblet Squat' }, '2026-10-15')?.date, '2026-10-08');
  assert.equal(lastTimeFor(records, { name: 'Row' }, '2026-10-15'), null);
});

test('cardio machines are found by name and log a level instead of reps or a hold; bikes also log RPM', () => {
  for (const name of ['Bike Intervals', 'Assault Bike', 'Airbike', 'Indoor Cycling', 'Rowing', 'Rower', 'Cross-Trainer', 'Elliptical', 'Ski Erg']) assert.equal(isCardioMachine(name), true, name);
  for (const name of ['Goblet Squat', 'Bikini Pose', 'Motorcycle Carry', '']) assert.equal(isCardioMachine(name), false, name);
  for (const name of ['Bike Intervals', 'Assault Bike', 'Airbike', 'Cycle', 'Indoor Cycling']) assert.equal(isBikeExercise(name), true, name);
  for (const name of ['Rowing', 'Rower', 'Elliptical', 'Ski Erg', 'Goblet Squat', 'Bikini Pose', 'Motorcycle Carry', '']) assert.equal(isBikeExercise(name), false, name);
  const intervals = detail('1:00 hard, 1:00 easy');
  assert.deepEqual(logFieldsFor('Bike Intervals', [intervals]), { weight: 'optional', reps: false, hold: false, level: 'shown', rpm: true });
  assert.deepEqual(logFieldsFor('Rower', [intervals]), { weight: 'optional', reps: false, hold: false, level: 'shown', rpm: false });
  assert.deepEqual(logFieldsFor('Goblet Squat', [intervals]), { weight: 'optional', reps: false, hold: true, level: 'optional', rpm: false });
});

test('a level and rpm count as logged numbers, rank after weight, and lead the wording', () => {
  const none = { weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null };
  assert.equal(isEmptyValues({ ...none, level: 0 }), false);
  assert.equal(isEmptyValues({ ...none, rpm: 0 }), false);
  assert.equal(isEmptyValues(none), true);
  assert.deepEqual(topSet([{ ...none, level: 8 }, { ...none, level: 12 }, { ...none, level: 10, reps: 99 }]), { ...none, level: 12 });
  assert.deepEqual(topSet([{ ...none, level: 10, rpm: 75 }, { ...none, level: 10, rpm: 85 }]), { ...none, level: 10, rpm: 85 });
  assert.deepEqual(topSet([{ ...none, level: 10, rpm: 95 }, { ...none, level: 12, rpm: 70 }]), { ...none, level: 12, rpm: 70 });
  assert.deepEqual(topSet([{ ...none, level: 12 }, { ...none, weightLb: 5 }]), { ...none, weightLb: 5 });
  assert.equal(formatLoggedSet({ ...none, level: 12 }), 'L12');
  assert.equal(formatLoggedSet({ ...none, rpm: 80 }), '80 rpm');
  assert.equal(formatLoggedSet({ ...none, level: 10, rpm: 80 }), 'L10 · 80 rpm');
  assert.equal(formatLoggedSet({ ...none, level: 12, holdSeconds: 30 }), 'L12 · 30 s');
  assert.equal(formatLoggedSet({ ...none, level: 12, weightLb: 30, reps: 10 }), 'L12 · 30 × 10');
  assert.equal(formatLastTimeShort({ date: '2026-10-08', sets: [record({ date: '2026-10-08', ...none, level: 12 })] }), 'last L12');
  assert.equal(formatLastTimeShort({ date: '2026-10-08', sets: [record({ date: '2026-10-08', ...none, level: 10, rpm: 80 })] }), 'last L10 · 80 rpm');
});

test('topSet takes the most weight, then the most reps', () => {
  const none = { weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null };
  assert.deepEqual(topSet([{ weightLb: 20, reps: 10, holdSeconds: null, level: null, rpm: null }, { weightLb: 25, reps: 6, holdSeconds: null, level: null, rpm: null }, { weightLb: 25, reps: 8, holdSeconds: null, level: null, rpm: null }, none]),
    { weightLb: 25, reps: 8, holdSeconds: null, level: null, rpm: null });
  assert.equal(topSet([none]), null);
  assert.equal(topSet([]), null);
});

test('formatLoggedSet and formatPlannedSet are compact', () => {
  assert.equal(formatLoggedSet({ weightLb: 30, reps: 10, holdSeconds: null, level: null, rpm: null }), '30 × 10');
  assert.equal(formatLoggedSet({ weightLb: 30, reps: null, holdSeconds: null, level: null, rpm: null }), '30 lb');
  assert.equal(formatLoggedSet({ weightLb: null, reps: 10, holdSeconds: null, level: null, rpm: null }), '10 reps');
  assert.equal(formatLoggedSet({ weightLb: null, reps: null, holdSeconds: 30, level: null, rpm: null }), '30 s');
  assert.equal(formatLoggedSet({ weightLb: 25, reps: null, holdSeconds: 30, level: null, rpm: null }), '25 lb · 30 s');
  assert.equal(formatLoggedSet({ weightLb: null, reps: null, holdSeconds: 90, level: null, rpm: null }), '1:30');
  assert.equal(formatPlannedSet(detail('10', '25#')), '25 × 10');
  assert.equal(formatPlannedSet(detail('8-10', '20# dumbbells')), '20 × 8-10');
  assert.equal(formatPlannedSet(detail('10', 'BW')), 'BW × 10');
  assert.equal(formatPlannedSet(detail('', '', ':30')), '30 s');
  assert.equal(formatPlannedSet(undefined), '—');
});

test('compareToPlan shows arrows only where both sides are numbers', () => {
  const planned = detail('10', '20#');
  assert.deepEqual(compareToPlan([{ planned, done: { weightLb: 25, reps: 8, holdSeconds: null, level: null, rpm: null } }]), { weight: 'up', reps: 'down' });
  assert.deepEqual(compareToPlan([
    { planned, done: { weightLb: 25, reps: 10, holdSeconds: null, level: null, rpm: null } },
    { planned, done: { weightLb: 15, reps: null, holdSeconds: null, level: null, rpm: null } },
  ]), { weight: 'both' });
  assert.deepEqual(compareToPlan([{ planned: detail('8-10', 'band'), done: { weightLb: 25, reps: 8, holdSeconds: null, level: null, rpm: null } }]), {});
});
