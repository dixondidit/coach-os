import assert from 'node:assert/strict';
import test from 'node:test';
import { applyWorkoutReuse, searchHistoricalWorkouts, selectableWorkoutGroupIndices, undoWorkoutReuse } from '../tools/coach-os/src/lib/workoutReuse';
import { prescriptionLeaves, type ProgramDay, type ProgramNode } from '../src/lib/programGroups';

const prescription = (name: string, occurrenceId?: string): ProgramNode => ({ kind: 'prescription', ...(occurrenceId ? { occurrenceId } : {}), name, uniform: true, perRound: [{ reps: '8', load: '20 lb', rpe: '', duration: '' }], notes: 'Keep control' });
const group = (title: string, child: ProgramNode): ProgramNode => ({ kind: 'group', title, rounds: 2, rest: '60 sec', sideOrder: 'left-right', notes: 'Full structure', children: [child] });
const day = (date: string, title: string, nodes: ProgramNode[]): ProgramDay => ({ date, title, nodes });

test('history search matches workout title, ISO/formatted date, and nested exercise with date ordering', () => {
  const workouts = [day('2026-08-01', 'Lower body', [group('Strength', prescription('Split Squat'))]), day('2026-09-02', 'Mobility', [group('Prep', prescription('Hip CAR'))])];
  assert.deepEqual(searchHistoricalWorkouts(workouts, { search: 'split squat' }).map((item) => item.date), ['2026-08-01']);
  assert.deepEqual(searchHistoricalWorkouts(workouts, { search: 'September 2', from: '2026-09-01' }).map((item) => item.date), ['2026-09-02']);
  assert.deepEqual(searchHistoricalWorkouts(workouts, { sort: 'oldest' }).map((item) => item.date), ['2026-08-01', '2026-09-02']);
});

test('copying selected intact groups to multiple dates preserves structure and remints independent occurrences', () => {
  const source = day('2026-08-01', 'Lower body', [group('Strength', prescription('Split Squat', 'source-1')), { kind: 'group', title: 'Empty', rounds: 1, children: [] }]);
  assert.deepEqual(selectableWorkoutGroupIndices(source), [0]);
  let sequence = 0;
  const result = applyWorkoutReuse({ source, selectedIndices: [0, 1], destinationDates: ['2026-10-01', '2026-10-02'], destinations: {}, mode: 'replace', occurrenceIdFactory: () => `copy-${++sequence}` });
  assert.deepEqual(result.days['2026-10-01'].nodes[0], { ...source.nodes[0] as any, children: [{ ...prescription('Split Squat', 'copy-1') }] });
  assert.deepEqual(prescriptionLeaves(result.days['2026-10-02']).map(({ prescription: item }) => item.occurrenceId), ['copy-2']);
  assert.notEqual(result.days['2026-10-01'].nodes[0], result.days['2026-10-02'].nodes[0]);
  assert.equal(prescriptionLeaves(source)[0].prescription.occurrenceId, 'source-1');
});

test('append undo removes only unchanged copies and preserves later unrelated edits', () => {
  const source = day('2026-08-01', 'Source', [group('Copied', prescription('Squat'))]);
  const original = day('2026-10-01', 'Target', [group('Original', prescription('Row', 'original'))]);
  const applied = applyWorkoutReuse({ source, selectedIndices: [0], destinationDates: [original.date], destinations: { [original.date]: original }, mode: 'append', occurrenceIdFactory: () => 'copied' });
  const later = { ...applied.days[original.date], title: 'Later title', nodes: [{ ...applied.days[original.date].nodes[0] as any, notes: 'Later unrelated edit' }, ...applied.days[original.date].nodes.slice(1), group('Later addition', prescription('Carry', 'later'))] };
  const undone = undoWorkoutReuse({ [original.date]: later }, applied.batch);
  assert.equal(undone.ok, true);
  if (undone.ok) {
    assert.equal(undone.days[original.date].title, 'Later title');
    assert.deepEqual(undone.days[original.date].nodes.map((node: any) => node.title), ['Original', 'Later addition']);
    assert.equal((undone.days[original.date].nodes[0] as any).notes, 'Later unrelated edit');
  }
});

test('replace undo restores prior groups, preserves unrelated additions, and blocks changed copied content', () => {
  const source = day('2026-08-01', 'Source', [group('Copied', prescription('Squat'))]);
  const original = day('2026-10-01', 'Target', [group('Original', prescription('Row', 'original'))]);
  const applied = applyWorkoutReuse({ source, selectedIndices: [0], destinationDates: [original.date], destinations: { [original.date]: original }, mode: 'replace', occurrenceIdFactory: () => 'copied' });
  const changedCopy = { ...applied.days[original.date], nodes: [{ ...applied.days[original.date].nodes[0] as any, notes: 'Edited copy' }] };
  const blocked = undoWorkoutReuse({ [original.date]: changedCopy }, applied.batch);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.match(blocked.reason, /copied workout content.*edited/i);

  const withLaterAddition = { ...applied.days[original.date], title: 'Later title', nodes: [...applied.days[original.date].nodes, group('Later addition', prescription('Carry', 'later'))] };
  const undone = undoWorkoutReuse({ [original.date]: withLaterAddition }, applied.batch);
  assert.equal(undone.ok, true);
  if (undone.ok) {
    assert.equal(undone.days[original.date].title, 'Later title');
    assert.deepEqual(undone.days[original.date].nodes.map((node: any) => node.title), ['Original', 'Later addition']);
  }
});

test('copy rejects blank, malformed, and impossible calendar dates at the pure boundary', () => {
  const source = day('2026-08-01', 'Source', [group('Copied', prescription('Squat'))]);
  for (const destination of ['', '12/01/2026', '2026-02-30']) {
    assert.throws(() => applyWorkoutReuse({ source, selectedIndices: [0], destinationDates: [destination], destinations: {}, mode: 'append' }), /valid destination dates|Choose at least/);
  }
});
