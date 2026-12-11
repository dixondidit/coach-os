import assert from 'node:assert/strict';
import test from 'node:test';
import { dayCompletion, dayProgressStatus, daySlots, describeSlot, firstOpenRound, markKey, type SavedMark } from '../src/lib/completionMarks';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';

const ex = (name: string, occurrenceId?: string): Prescription => ({
  kind: 'prescription', name, perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '', ...(occurrenceId ? { occurrenceId } : {}),
});
const group = (rounds: number, children: Group['children'], extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

const day: ProgramDay = {
  date: '2026-10-27',
  title: 'Lower A',
  nodes: [
    ex('Bike', 'bike'),
    // A titled section wrapping one repeating superset: hoisted, header counts 2 rounds.
    group(1, [group(2, [ex('Goblet Squat', 'squat'), ex('Bench Press', 'bench')])], { title: 'Superset A' }),
    // A repeating block with a sided pair inside: one pass of both sides per round (ADR 0044).
    group(2, [group(3, [ex('Split Squat', 'split')], { sideOrder: 'left-right' }), ex('Plank', 'plank')], { title: 'Circuit' }),
    // A one-pass section around a sided group that counts its own rounds, right first.
    group(1, [group(2, [ex('Copenhagen Plank')], { sideOrder: 'right-left' })], { title: 'Finisher' }),
  ],
};

test('daySlots lists every exercise per counted round and side, in reading order', () => {
  const slots = daySlots(day).map((slot) => `${slot.section}:${slot.sectionRound} ${slot.occurrence} r${slot.round}/${slot.rounds}${slot.side ? ` ${slot.side}` : ''}`);
  assert.deepEqual(slots, [
    '0:1 bike r1/1',
    '1:1 squat r1/2', '1:1 bench r1/2',
    '1:2 squat r2/2', '1:2 bench r2/2',
    '2:1 split r1/2 left', '2:1 split r1/2 right', '2:1 plank r1/2',
    '2:2 split r2/2 left', '2:2 split r2/2 right', '2:2 plank r2/2',
    // No occurrenceId: keyed by path. The group's own rounds, sides in its order.
    '3:1 path:3.0.0 r1/2 right', '3:1 path:3.0.0 r1/2 left',
    '3:1 path:3.0.0 r2/2 right', '3:1 path:3.0.0 r2/2 left',
  ]);
});

test('a repeat nothing above counts keeps its own rounds; one nested in a counted round does not', () => {
  // A one-pass section holding two supersets: each counts its own rounds.
  const strength: ProgramDay = { date: 'd', title: 't', nodes: [group(1, [
    group(3, [ex('Leg Press', 'press'), ex('Chest Press', 'chest')]),
    group(2, [ex('Row', 'row')]),
  ], { title: 'Strength' })] };
  assert.deepEqual(daySlots(strength).map((slot) => `${slot.sectionRound} ${slot.occurrence} r${slot.round}/${slot.rounds}`), [
    '1 press r1/3', '1 chest r1/3', '1 press r2/3', '1 chest r2/3', '1 press r3/3', '1 chest r3/3',
    '1 row r1/2', '1 row r2/2',
  ]);
  // "3 sets per round" inside a counted circuit stays one slot per circuit round.
  const circuit: ProgramDay = { date: 'd', title: 't', nodes: [group(2, [group(3, [ex('Curl', 'curl')]), ex('Plank', 'plank')])] };
  assert.deepEqual(daySlots(circuit).map((slot) => `${slot.occurrence} r${slot.round}/${slot.rounds}`), ['curl r1/2', 'plank r1/2', 'curl r2/2', 'plank r2/2']);
});

test('a side-ordered section counts its rounds with both sides in each', () => {
  const sided: ProgramDay = { date: 'd', title: 't', nodes: [group(2, [ex('Lunge', 'lunge')], { sideOrder: 'left-right', title: 'Single leg' })] };
  assert.deepEqual(daySlots(sided).map(markKey), ['lunge|1|left', 'lunge|1|right', 'lunge|2|left', 'lunge|2|right']);
});

test('firstOpenRound advances only when every slot of a round is ticked', () => {
  const slots = daySlots(day).filter((slot) => slot.section === 1);
  const ticked = new Set(['squat|1|', 'bench|1|', 'squat|2|']);
  const checked = (mark: Parameters<typeof markKey>[0]) => ticked.has(markKey(mark));
  assert.equal(firstOpenRound(slots, 2, checked), 2);
  ticked.add('bench|2|');
  assert.equal(firstOpenRound(slots, 2, checked), 3);
});

test('dayCompletion counts exercises and rounds, lists what was missed, and keeps orphans', () => {
  const at = '2026-10-27T18:00:00.000Z';
  const mark = (key: string, checked = true): SavedMark => {
    const [occurrence, round, side] = key.split('|');
    return { occurrence, round: Number(round), side: side as SavedMark['side'], checked, changedAt: at };
  };
  const everything = daySlots(day).map(markKey);
  const saved = everything
    .filter((key) => !['bench|2|', 'plank|1|', 'path:3.0.0|2|left'].includes(key))
    .map((key) => mark(key))
    .concat(mark('bird-dog|1|'), { ...mark('plank|1|', false), changedAt: '2026-10-27T18:05:00.000Z' });
  const summary = dayCompletion(day, saved);
  assert.deepEqual(summary.exercises, { total: 6, done: 3 });
  // Rounds: Bike 1/1, Superset 1/2, Circuit 1/2 (plank r1 unticked), Finisher 0/1.
  assert.deepEqual(summary.rounds, { total: 6, done: 3 });
  assert.deepEqual(summary.missing.map(describeSlot), ['Bench Press round 2', 'Plank round 1', 'Copenhagen Plank left side round 2']);
  assert.deepEqual(summary.orphans.map((orphan) => orphan.occurrence), ['bird-dog']);
  assert.equal(summary.started, true);
  assert.equal(summary.lastChangedAt, '2026-10-27T18:05:00.000Z');
});

test('an untouched day has not started', () => {
  const summary = dayCompletion(day, []);
  assert.equal(summary.started, false);
  assert.equal(summary.exercises.done, 0);
  assert.equal(summary.missing.length, daySlots(day).length);
});

test('dayProgressStatus distinguishes rest, scheduled, in-progress, and done from daySlots', () => {
  const allKeys = daySlots(day).map(markKey);
  const checkedFrom = (keys: string[]) => {
    const set = new Set(keys);
    return (mark: Parameters<typeof markKey>[0]) => set.has(markKey(mark));
  };

  assert.equal(dayProgressStatus(undefined, checkedFrom([])), 'rest');
  assert.equal(dayProgressStatus({ date: '2026-10-28', title: 'Empty', nodes: [] }, checkedFrom([])), 'scheduled');
  assert.equal(dayProgressStatus(day, checkedFrom([])), 'scheduled');
  // An orphan mark not in current daySlots does not count as started.
  assert.equal(dayProgressStatus(day, checkedFrom(['removed-ex|1|'])), 'scheduled');
  // Ticking one slot (or all but one) is in-progress.
  assert.equal(dayProgressStatus(day, checkedFrom([allKeys[0]])), 'in-progress');
  assert.equal(dayProgressStatus(day, checkedFrom(allKeys.slice(0, -1))), 'in-progress');
  // Every slot ticked is done.
  assert.equal(dayProgressStatus(day, checkedFrom(allKeys)), 'done');
});
