import assert from 'node:assert/strict';
import test from 'node:test';
import { LIMITS } from '../src/lib/loggedSets';
import { barePlan, isFinished, setNoteLine, type RunPlan } from '../tools/coach-os/src/lib/liveRunSheet';
import {
  LOAD, LOAD_KG, REPS, loadBounds, loadRun, loadUnit, logSet, newAgendaId, newRun, planLine, plannedValues, runSheetFor, saveRun, sessionClock, setLabel,
  skipExercise, startingValues, stepValue, typedValue, unlogSet, upNext, type RunRecord,
} from '../tools/coach-os/src/lib/sessionRun';

/** The Run screen's rules (issue #126): stepper bounds, the numbers read from a planned set, and a run that logs, undoes, skips and survives a reload. Exercise names are made up. */

const plan = (name: string, sets: string[], over: Partial<RunPlan> = {}): RunPlan => ({ ...barePlan(name), sets, ...over });
const now = (plans: RunPlan[], record: RunRecord) => { const sheet = runSheetFor(plans, record); return sheet.items[sheet.index]!; };

function memoryStorage(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    get length() { return data.size; },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

test('the steppers stop at their bounds, which are the client log\'s own limits', () => {
  assert.equal(stepValue(8, 1, REPS), 9);
  assert.equal(stepValue(0, -1, REPS), 0, 'reps never go below zero');
  assert.equal(stepValue(LIMITS.reps, 1, REPS), LIMITS.reps);
  assert.equal(stepValue(35, 1, LOAD), 40);
  assert.equal(stepValue(12.5, -1, LOAD), 7.5, 'a typed half keeps its half');
  assert.equal(stepValue(2.5, -1, LOAD), 0, 'load never goes below zero');
  assert.equal(stepValue(LIMITS.weightLb - 2, 1, LOAD), LIMITS.weightLb);
  assert.equal(loadUnit('24 kg × 10'), 'kg');
  assert.equal(loadUnit('35 × 8'), 'lb');
  assert.equal(loadUnit('30 s'), 'lb');
  assert.equal(loadBounds('kg'), LOAD_KG);
  assert.equal(stepValue(24, 1, LOAD_KG), 26.5, 'kilograms move by a small plate');
  assert.equal(stepValue(LOAD_KG.max, 1, LOAD_KG), LOAD_KG.max);
});

test('a typed value is held to the same bounds', () => {
  assert.equal(typedValue('12', REPS), 12);
  assert.equal(typedValue('7.6', REPS), 8, 'reps are whole');
  assert.equal(typedValue('99999', REPS), LIMITS.reps);
  assert.equal(typedValue('-3', REPS), 0);
  assert.equal(typedValue('', REPS), 0);
  assert.equal(typedValue('abc', LOAD), 0);
  assert.equal(typedValue('12,5', LOAD), 12.5, 'a decimal comma is a decimal point');
  assert.equal(typedValue('12.55', LOAD), 12.6);
  assert.equal(typedValue('25000', LOAD), LIMITS.weightLb);
});

test('the steppers start from the numbers in the planned set, and from zero when it has none', () => {
  assert.deepEqual(plannedValues('35 × 8'), { reps: 8, load: 35 });
  assert.deepEqual(plannedValues('12.5 × 10 · hold :05 · RPE 7'), { reps: 10, load: 12.5 });
  assert.deepEqual(plannedValues('BW × 10 per side'), { reps: 10, load: 0 });
  assert.deepEqual(plannedValues('20# band × 8-10'), { reps: 8, load: 0 }, 'a range starts at its lower end');
  assert.deepEqual(plannedValues('left 35 × 8, right 30 × 6'), { reps: 8, load: 35 }, 'differing sides start from the first');
  assert.deepEqual(plannedValues('10 reps'), { reps: 10, load: 0 });
  assert.deepEqual(plannedValues('25 lb'), { reps: 0, load: 25 });
  assert.deepEqual(plannedValues('24 kg × 10 · RPE 7'), { reps: 10, load: 24 }, 'a plan in kilograms starts from its own number');
  assert.deepEqual(plannedValues('40kg'), { reps: 0, load: 40 });
  for (const text of ['30 s', '1:30', 'AMRAP', '—', '', undefined]) assert.deepEqual(plannedValues(text), { reps: 0, load: 0 }, String(text));
});

test('the plan reads as a sentence for a plain set and keeps the ledger\'s words otherwise', () => {
  assert.equal(planLine('35 × 8'), 'Plan 8 reps at 35 lb');
  assert.equal(planLine('35 × 1'), 'Plan 1 rep at 35 lb');
  assert.equal(planLine('53 × 10 · RPE 7.5'), 'Plan 10 reps at 53 lb, RPE 7.5');
  assert.equal(planLine('24 kg × 10'), 'Plan 10 reps at 24 kg');
  assert.equal(planLine('BW × 10 per side'), 'Plan BW × 10 per side');
  assert.equal(planLine('—'), 'No numbers in the plan');
  assert.equal(planLine(undefined), 'No numbers in the plan');
  assert.equal(setLabel({ done: 1, sets: ['a', 'b', 'c'] }), 'Set 2 of 3');
  assert.equal(setLabel({ done: 0, sets: ['a'] }), 'One set');
  assert.equal(setLabel({ done: 3, sets: ['a', 'b', 'c'] }), 'Set 4');
  assert.equal(setLabel({ done: 1, sets: [] }), 'Set 2');
});

test('a logged set is a line of the note with its reps and load', () => {
  const [item] = runSheetFor([plan('Goblet squat', ['35 × 8', '35 × 8'])], null).items;
  assert.equal(setNoteLine(item!, 8, 35), 'Goblet squat, set 1: 8 reps at 35 lb (plan 35 × 8)');
  assert.equal(setNoteLine({ ...item!, done: 1 }, 6, 32.5), 'Goblet squat, set 2: 6 reps at 32.5 lb (plan 35 × 8)');
  assert.equal(setNoteLine(item!, 0, 40), 'Goblet squat, set 1: 40 lb (plan 35 × 8)');
  assert.equal(setNoteLine(item!, 0, 0), 'Goblet squat, set 1: done (plan 35 × 8)');
  assert.equal(setNoteLine(item!, 8, 16, 'kg'), 'Goblet squat, set 1: 8 reps at 16 kg (plan 35 × 8)');
});

test('logging sets works through the plan, a superset alternates, and the last set leaves every line finished', () => {
  const plans = [plan('Squat', ['35 × 8', '35 × 8']), plan('Row', ['20 × 10'], { loop: 'g' }), plan('Press', ['15 × 10'], { loop: 'g' })];
  let record = newRun('agenda-1', 1_000);
  assert.equal(now(plans, record).name, 'Squat');
  assert.equal(upNext(runSheetFor(plans, record))?.name, 'Row', 'next is the following exercise, not the same one again');

  record = logSet(runSheetFor(plans, record), record, { reps: 8, load: 35 });
  assert.deepEqual([now(plans, record).name, now(plans, record).done], ['Squat', 1]);
  record = logSet(runSheetFor(plans, record), record, { reps: 7, load: 35 });
  assert.equal(now(plans, record).name, 'Row');
  assert.equal(upNext(runSheetFor(plans, record))?.name, 'Press');
  record = logSet(runSheetFor(plans, record), record, { reps: 10, load: 20 });
  assert.equal(now(plans, record).name, 'Press');
  assert.equal(upNext(runSheetFor(plans, record)), null, 'nothing follows the last exercise');
  record = logSet(runSheetFor(plans, record), record, { reps: 10, load: 15 });

  assert.ok(runSheetFor(plans, record).items.every(isFinished));
  assert.deepEqual(record.lines['Squat#1'], { done: 2, closed: false, sets: [{ reps: 8, load: 35 }, { reps: 7, load: 35 }] });
});

test('undo takes the last set back and returns to its exercise; skip leaves an exercise as it is', () => {
  const plans = [plan('Squat', ['35 × 8']), plan('Row', ['20 × 10', '20 × 10'])];
  let record = logSet(runSheetFor(plans, newRun('agenda-1', 0)), newRun('agenda-1', 0), { reps: 8, load: 35 });
  assert.equal(now(plans, record).name, 'Row');
  record = unlogSet(runSheetFor(plans, record), record, 'Squat#1');
  assert.deepEqual([now(plans, record).name, now(plans, record).done, record.lines['Squat#1']!.sets], ['Squat', 0, []]);

  record = skipExercise(runSheetFor(plans, record), record);
  assert.equal(now(plans, record).name, 'Row');
  assert.equal(record.lines['Squat#1']!.closed, true);
  record = logSet(runSheetFor(plans, record), record, { reps: 10, load: 20 });
  record = logSet(runSheetFor(plans, record), record, { reps: 9, load: 20 });
  assert.ok(runSheetFor(plans, record).items.every(isFinished), 'a skipped exercise does not hold the day open');
});

test('the next set starts from what was just logged while the plan repeats, and from the plan when it changes', () => {
  const plans = [plan('Squat', ['35 × 8', '35 × 8', '40 × 6'])];
  let record = newRun('agenda-1', 0);
  assert.deepEqual(startingValues(now(plans, record), []), { reps: 8, load: 35 });
  record = logSet(runSheetFor(plans, record), record, { reps: 8, load: 30 });
  assert.deepEqual(startingValues(now(plans, record), record.lines['Squat#1']!.sets), { reps: 8, load: 30 }, 'the lighter load carries to the same set again');
  record = logSet(runSheetFor(plans, record), record, { reps: 8, load: 30 });
  assert.deepEqual(startingValues(now(plans, record), record.lines['Squat#1']!.sets), { reps: 6, load: 40 }, 'a set planned differently starts from its own plan');
});

test('a run is kept per client and day, comes back after a reload, and keeps what still matches a republished plan', () => {
  const storage = memoryStorage({ 'coach-os-run:ava@example.com:2026-12-30': '{"agendaId":"old","startedAt":1,"current":null,"lines":{}}', unrelated: 'kept' });
  const plans = [plan('Squat', ['35 × 8', '35 × 8']), plan('Row', ['20 × 10'])];
  let record = newRun('agenda-1', 5_000);
  record = logSet(runSheetFor(plans, record), record, { reps: 8, load: 35 });
  saveRun(storage, 'Ava@Example.com', '2027-01-01', record);

  assert.deepEqual([...storage.data.keys()].sort(), ['coach-os-run:ava@example.com:2027-01-01', 'unrelated'], 'another day\'s run is dropped, nothing else is touched');
  const reloaded = loadRun(storage, 'ava@example.com', '2027-01-01');
  assert.deepEqual(reloaded, record);
  assert.deepEqual([now(plans, reloaded!).name, now(plans, reloaded!).done], ['Squat', 1]);
  assert.equal(loadRun(storage, 'ava@example.com', '2027-01-02'), null);
  assert.equal(loadRun(memoryStorage({ 'coach-os-run:ava@example.com:2027-01-01': 'not json' }), 'ava@example.com', '2027-01-01'), null);

  // The plan is republished mid-session with an exercise put first: the squat keeps its logged set.
  const republished = [plan('Carry', ['40 × 1']), ...plans];
  const sheet = runSheetFor(republished, reloaded);
  assert.deepEqual(sheet.items.map((item) => item.done), [0, 1, 0]);
  assert.equal(sheet.items[sheet.index]!.name, 'Squat');
});

test('the same exercise twice in a day keeps two lines apart', () => {
  const plans = [plan('Squat', ['35 × 8']), plan('Row', ['20 × 10']), plan('Squat', ['45 × 5'])];
  const sheet = runSheetFor(plans, null);
  assert.deepEqual(sheet.items.map((item) => item.id), ['Squat#1', 'Row#1', 'Squat#2']);
});

test('the session clock reads as minutes and seconds, then hours', () => {
  assert.equal(sessionClock(0), '0:00');
  assert.equal(sessionClock(7_900), '0:07');
  assert.equal(sessionClock(42 * 60_000 + 10_000), '42:10');
  assert.equal(sessionClock(3_725_000), '1:02:05');
  assert.equal(sessionClock(-500), '0:00');
});

test('a note started on a phone over plain HTTP still gets a UUID', () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(newAgendaId(), uuid);
  const real = Object.getOwnPropertyDescriptor(globalThis.crypto, 'randomUUID') ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(globalThis.crypto), 'randomUUID')!;
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
  try {
    const made = newAgendaId();
    assert.match(made, uuid);
    assert.notEqual(made, newAgendaId());
  } finally {
    Object.defineProperty(globalThis.crypto, 'randomUUID', real);
  }
});
