import assert from 'node:assert/strict';
import test from 'node:test';
import { prescriptionLeaves, mapPrescriptions } from '../src/lib/programGroups';
import { INITIAL_INSTRUCTION_MARKERS, snapshotInstructionMarker } from '../src/lib/instructionMarkers';
import type { PrescriptionMediaSnapshot } from '../src/lib/prescriptionMedia';
import {
  sessionToDay,
  summariseGrid,
  foldRounds,
  groupChildren,
  ungroupAt,
  setRoundsAt,
    setGroupRest,
    setGroupSideOrder,
  setUniformDetail,
  varyByRound,
  setRoundDetail,
  makeUniform,
  setPrescriptionNotes,
  assignPrescriptionInstructionMarker,
  removePrescriptionInstructionMarker,
  assignGroupInstructionMarker,
  removeGroupInstructionMarker,
  moveNode,
  removeAt,
  nodeAt,
  addSection,
  renameSection,
  removeSection,
  appendNode,
  appendGroupOfOne,
  moveNodeTo,
  unnestAt,
  moveToSection,
  markDraftPrescriptions,
  swapExerciseAt,
  prescriptionExerciseFrom,
  isGroup,
  isGroupOfOne,
  type Prescription,
  type ProgramDay,
  type ProgramNode,
} from '../tools/coach-os/src/lib/programGroups';

const legacyExercise = (name: string, sets = '3', reps = '10', load = '') =>
  ({ name, sets, reps, load, notes: '' });

/** A day of one section holding three straight-set exercises. */
function flatDay(): ProgramDay {
  return sessionToDay({
    date: '2026-07-20',
    title: 'Push',
    sections: [{
      title: 'Main Set',
      exercises: [legacyExercise('Bench', '4', '8', '60kg'), legacyExercise('Row'), legacyExercise('Curl')],
    }],
  });
}

/** Names of the exercises under a node, in order. */
function names(node: ProgramNode): string[] {
  return isGroup(node) ? node.children.flatMap(names) : [node.name];
}

test('a legacy session becomes groups-of-one whose round count is the stored sets', () => {
  const day = flatDay();
  const section = day.nodes[0];

  assert.ok(isGroup(section) && section.title === 'Main Set');
  assert.equal(section.children.length, 3);
  assert.ok(section.children.every(isGroupOfOne), 'each exercise lands as a straight set');
  assert.equal((section.children[0] as any).rounds, 4, 'sets became the round count');
  assert.deepEqual((section.children[0] as any).children[0].perRound, [{ reps: '8', load: '60kg', rpe: '' }]);
  assert.ok(
    prescriptionLeaves(day).every(({ prescription }) => prescription.occurrenceId === undefined),
    'reading legacy storage does not invent occurrence identity',
  );
});

test('grouping contiguous siblings forms a circuit whose members share its rounds', () => {
  // Land-flat-then-group: the members were groups-of-one, so they unwrap and
  // cycle at the circuit's round count rather than keeping their own.
  const day = groupChildren(flatDay(), [0], [1, 2], 3);
  const section = day.nodes[0] as any;

  assert.equal(section.children.length, 2);
  assert.deepEqual(names(section.children[1]), ['Row', 'Curl']);
  assert.equal(section.children[1].rounds, 3);
  assert.ok(section.children[1].children.every((child: ProgramNode) => child.kind === 'prescription'));
});

test('grouping refuses a selection that is not contiguous siblings', () => {
  const day = flatDay();
  assert.equal(groupChildren(day, [0], [0, 2]), day, 'gaps are refused');
  assert.equal(groupChildren(day, [0], [1]), day, 'a single row is not a group');
});

test('grouping something already grouped nests it, and ungrouping dissolves one level', () => {
  const circuit = groupChildren(flatDay(), [0], [1, 2], 3);
  const nested = groupChildren(circuit, [0], [0, 1], 2);
  const outer = (nested.nodes[0] as any).children[0];

  assert.equal(outer.rounds, 2);
  assert.equal(outer.children[1].kind, 'group', 'the circuit survives as a nested group');
  assert.deepEqual(names(outer), ['Bench', 'Row', 'Curl']);

  const dissolved = ungroupAt(nested, [0, 0]);
  assert.deepEqual(names(dissolved.nodes[0]), ['Bench', 'Row', 'Curl'], 'ungrouping never loses exercises');
  // Grouping unwraps a group-of-one so its exercise cycles at the new group's
  // rounds, so ungrouping hands back a bare prescription rather than restoring
  // the original straight set — Bench's own x4 was spent when it joined.
  assert.deepEqual(
    (dissolved.nodes[0] as any).children.map((child: ProgramNode) => child.kind),
    ['prescription', 'group'],
  );
});

test('round count is set on the group, never on the exercise', () => {
  const day = setRoundsAt(flatDay(), [0, 0], 6);
  assert.equal((day.nodes[0] as any).children[0].rounds, 6);
  assert.equal(setRoundsAt(day, [0, 0], 0).nodes[0] && (setRoundsAt(day, [0, 0], 0).nodes[0] as any).children[0].rounds, 1, 'rounds floor at 1');
  assert.equal((nodeAt(setRoundsAt(day, [0, 0], 4.9), [0, 0]) as any).rounds, 4, 'fractional rounds floor to an integer');
  assert.equal((nodeAt(setRoundsAt(day, [0, 0], 0.9), [0, 0]) as any).rounds, 1, 'a fractional value below one still floors at 1');
});

test('a uniform prescription expands to a per-round grid and collapses back', () => {
  const path = [0, 0];
  let day = setUniformDetail(flatDay(), path, 'load', '60');
  const uniform = (nodeAt(day, path) as any).children[0] as Prescription;
  assert.equal(uniform.uniform, true);
  assert.deepEqual(uniform.perRound, [{ reps: '8', load: '60', rpe: '' }]);

  day = varyByRound(day, path, 4);
  const varied = (nodeAt(day, path) as any).children[0] as Prescription;
  assert.equal(varied.uniform, false);
  assert.equal(varied.perRound.length, 4, 'one row per round, seeded from the shared row');
  assert.ok(varied.perRound.every((row) => row.load === '60'));

  day = setRoundDetail(day, path, 2, 'load', '80', 4);
  day = setRoundDetail(day, path, 2, 'rpe', '9', 4);
  const ramped = (nodeAt(day, path) as any).children[0] as Prescription;
  assert.deepEqual(ramped.perRound[2], { reps: '8', load: '80', rpe: '9' });
  assert.equal(ramped.perRound[1].load, '60', 'other rounds are untouched');

  const flat = (nodeAt(makeUniform(day, path), path) as any).children[0] as Prescription;
  assert.equal(flat.uniform, true);
  assert.deepEqual(flat.perRound, [{ reps: '8', load: '60', rpe: '' }]);
});

test('a diverged grid still collapses to the strings training history is written in', () => {
  let day = varyByRound(flatDay(), [0, 0], 4);
  day = setRoundDetail(day, [0, 0], 1, 'load', '70', 4);
  day = setRoundDetail(day, [0, 0], 2, 'load', '80', 4);

  const [bench] = prescriptionLeaves(day);
  assert.equal(bench.rounds, 4, 'the round count history stamps as sets comes off the group');
  assert.equal(summariseGrid(bench.prescription.perRound).load, '60kg→70→80', 'a ramp reads as its progression');
  assert.equal(summariseGrid(bench.prescription.perRound).reps, '8', 'an unchanged column stays a single value');
});

test('the leaf walker reports every prescription in order with the round count that governs it', () => {
  // A nested pair inside a circuit: the flat shape could only ever say one of
  // these two round counts, which is the case it cannot express (#141 §7).
  const circuit = groupChildren(flatDay(), [0], [1, 2], 3);
  const nested = groupChildren(circuit, [0], [0, 1], 2);
  const leaves = prescriptionLeaves(nested);

  assert.deepEqual(leaves.map((leaf) => leaf.prescription.name), ['Bench', 'Row', 'Curl']);
  assert.deepEqual(leaves.map((leaf) => leaf.rounds), [2, 3, 3], 'the innermost group governs, and the outer one is not lost');
  assert.deepEqual(leaves.map((leaf) => leaf.sectionTitle), ['Main Set', 'Main Set', 'Main Set']);
  assert.deepEqual(leaves[1].path, [0, 0, 1, 0]);
});

test('mapping prescriptions rebuilds the tree without disturbing its shape', () => {
  const day = groupChildren(flatDay(), [0], [1, 2], 3);
  const stamped = mapPrescriptions(day, (leaf) => ({ ...leaf.prescription, notes: `${leaf.rounds} rounds` }));

  assert.deepEqual(names(stamped.nodes[0]), ['Bench', 'Row', 'Curl']);
  assert.deepEqual(prescriptionLeaves(stamped).map((leaf) => leaf.prescription.notes), ['4 rounds', '3 rounds', '3 rounds']);
  assert.deepEqual(prescriptionLeaves(day).map((leaf) => leaf.prescription.notes), ['', '', ''], 'the input is never mutated');
});

test('editing cues reaches the prescription under a group-of-one', () => {
  const day = setPrescriptionNotes(flatDay(), [0, 1], 'brace the ribs');
  assert.equal((nodeAt(day, [0, 1]) as any).children[0].notes, 'brace the ribs');
});

test('moving a node swaps it with an adjacent sibling and stops at the boundary', () => {
  const day = flatDay();
  assert.deepEqual(names(moveNode(day, [0, 1], -1).nodes[0]), ['Row', 'Bench', 'Curl']);
  assert.deepEqual(names(moveNode(day, [0, 1], 1).nodes[0]), ['Bench', 'Curl', 'Row']);
  assert.deepEqual(names(moveNode(day, [0, 0], -1).nodes[0]), ['Bench', 'Row', 'Curl'], 'the first row cannot move up');
  assert.deepEqual(names(moveNode(day, [0, 2], 1).nodes[0]), ['Bench', 'Row', 'Curl'], 'the last row cannot move down');
});

test('regrouping, moving, and editing preserve Prescription occurrence identities', () => {
  let identityIndex = 0;
  const day = mapPrescriptions(flatDay(), ({ prescription }) => ({
    ...prescription,
    occurrenceId: `occurrence:${++identityIndex}`,
  }));
  const grouped = groupChildren(day, [0], [1, 2], 3);
  const moved = moveNode(grouped, [0, 1], -1);
  const edited = setPrescriptionNotes(moved, [0, 0, 0], 'keep this occurrence');

  assert.deepEqual(
    prescriptionLeaves(edited).map(({ prescription }) => [prescription.name, prescription.occurrenceId]),
    [['Row', 'occurrence:2'], ['Curl', 'occurrence:3'], ['Bench', 'occurrence:1']],
  );
});

test('removing a circuit member leaves the rest of the circuit intact', () => {
  const circuit = groupChildren(flatDay(), [0], [0, 1, 2], 3);
  const day = removeAt(circuit, [0, 0, 1]);
  assert.deepEqual(names(day.nodes[0]), ['Bench', 'Curl']);
});

test('sections can be added, renamed, removed, and pasted as a deep copy', () => {
  let day = addSection(flatDay(), 'Finisher');
  assert.equal(day.nodes.length, 2);
  assert.equal((day.nodes[1] as any).title, 'Finisher');

  day = renameSection(day, 1, 'Cooldown');
  assert.equal((day.nodes[1] as any).title, 'Cooldown');

  const pasted = appendNode(day, day.nodes[0]);
  assert.equal(pasted.nodes.length, 3);
  assert.deepEqual(names(pasted.nodes[2]), ['Bench', 'Row', 'Curl']);
  assert.notEqual(pasted.nodes[2], day.nodes[0], 'paste clones rather than aliases');
  assert.ok(
    prescriptionLeaves({ ...pasted, nodes: [pasted.nodes[2]] }).every(({ prescription }) => Boolean(prescription.occurrenceId)),
    'even legacy source Prescriptions receive identity in the duplicate',
  );

  assert.equal(removeSection(pasted, 1).nodes.length, 2);
});

test('pasting a section recursively mints fresh identities for every Prescription occurrence', () => {
  let sourceIndex = 0;
  const day = mapPrescriptions(flatDay(), ({ prescription }) => ({
    ...prescription,
    occurrenceId: `occurrence:source-${++sourceIndex}`,
  }));
  let copyIndex = 0;

  const pasted = appendNode(day, day.nodes[0], () => `occurrence:copy-${++copyIndex}`);
  const pastedDay = { ...pasted, nodes: [pasted.nodes.at(-1)!] };

  assert.deepEqual(
    prescriptionLeaves(pastedDay).map(({ prescription }) => prescription.occurrenceId),
    ['occurrence:copy-1', 'occurrence:copy-2', 'occurrence:copy-3'],
  );
  assert.deepEqual(
    prescriptionLeaves(day).map(({ prescription }) => prescription.occurrenceId),
    ['occurrence:source-1', 'occurrence:source-2', 'occurrence:source-3'],
    'the source identities are unchanged',
  );
});

const pulledPrescription = (): Prescription => ({
  kind: 'prescription', exerciseStableId: 'exercise:pull', name: 'Pull-up',
  perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '',
});

test('a rail pull appends a three-round straight set to the last block', () => {
  const starting = addSection(flatDay(), 'Finisher');
  const day = appendGroupOfOne(starting, pulledPrescription(), 3);
  const finisher = day.nodes[1] as any;

  assert.equal((day.nodes[0] as any).children.length, 3, 'earlier blocks are left alone');
  assert.equal(finisher.children.length, 1);
  assert.ok(isGroupOfOne(finisher.children[0]));
  assert.equal(finisher.children[0].rounds, 3, 'new straight sets keep the three-round default');
});

test('a stored session that already holds the tree is read as it stands', () => {
  const grouped = groupChildren(flatDay(), [0], [1, 2], 3);

  const reread = sessionToDay({ date: grouped.date, title: grouped.title, nodes: grouped.nodes });
  assert.deepEqual(reread.nodes, grouped.nodes, 'the tree is the stored shape, not something re-derived');

  // Drafts written before the cutover carried the tree beside the flat sections.
  const preCutover = sessionToDay({ date: grouped.date, title: grouped.title, groupTree: grouped.nodes, sections: [] });
  assert.deepEqual(preCutover.nodes, grouped.nodes, 'an in-flight draft does not lose its grouping');
});

test('a section carries its own notes across, which is what made them authorable', () => {
  const day = sessionToDay({
    date: '2026-07-20',
    title: 'Push',
    sections: [
      { title: 'Main Set', notes: 'Slow on the eccentric.', exercises: [legacyExercise('Bench')] },
      { title: 'Finisher', exercises: [legacyExercise('Curl')] },
    ],
  });

  assert.equal((day.nodes[0] as any).notes, 'Slow on the eccentric.');
  assert.ok(!('notes' in (day.nodes[1] as any)), 'a section without notes gains no empty field');
});

test('legacy rest and hold duration land at their authorable structural levels', () => {
  const day = sessionToDay({
    date: '2026-07-20',
    title: 'Push',
    sections: [{ title: 'Main Set', exercises: [{ name: 'Plank', sets: '3', reps: '1', rest: '60s', duration: '30s', notes: '' }] }],
  });
  const [plank] = prescriptionLeaves(day);
  const straightSet = (day.nodes[0] as any).children[0];

  assert.equal(straightSet.rest, '60s', 'rest belongs to the group that repeats');
  assert.equal(plank.prescription.perRound[0].duration, '30s', 'hold duration belongs to the round detail');
  assert.equal('rest' in plank.prescription, false, 'rest is never duplicated on the exercise');
});

test('rest and hold duration are editable without disturbing neighbouring prescription data', () => {
  const path = [0, 0];
  let day = setGroupRest(flatDay(), path, '75s');
  day = setUniformDetail(day, path, 'duration', '30s');

  assert.equal((nodeAt(day, path) as any).rest, '75s');
  assert.deepEqual((nodeAt(day, path) as any).children[0].perRound, [
    { reps: '8', load: '60kg', rpe: '', duration: '30s' },
  ]);

  day = varyByRound(day, path, 4);
  day = setRoundDetail(day, path, 2, 'duration', '45s', 4);
  const ramp = (nodeAt(day, path) as any).children[0] as Prescription;
  assert.deepEqual(ramp.perRound.map((detail) => detail.duration), ['30s', '30s', '45s', '30s']);

  const cleared = setGroupRest(day, path, '');
  assert.equal('rest' in (nodeAt(cleared, path) as any), false, 'clearing rest removes the optional field');
});

test('side order is explicit Group structure and one round remains one bilateral pass', () => {
  const original = flatDay();
  const authoredRounds = (nodeAt(original, [0, 0]) as any).rounds;
  const leftFirst = setGroupSideOrder(original, [0, 0], 'left-right');
  assert.equal((nodeAt(leftFirst, [0, 0]) as any).sideOrder, 'left-right');
  assert.equal((nodeAt(leftFirst, [0, 0]) as any).rounds, authoredRounds, 'side order does not double the authored rounds');
  assert.equal((nodeAt(original, [0, 0]) as any).sideOrder, undefined, 'old plans remain unchanged');
  const rightFirst = setGroupSideOrder(leftFirst, [0, 0], 'right-left');
  assert.equal((nodeAt(rightFirst, [0, 0]) as any).sideOrder, 'right-left');
  assert.equal((nodeAt(setGroupSideOrder(rightFirst, [0, 0], undefined), [0, 0]) as any).sideOrder, undefined);
});

test('grouping preserves one shared rest and refuses to discard conflicting rests', () => {
  let day = setGroupRest(flatDay(), [0, 0], '60s');
  day = setGroupRest(day, [0, 1], '60s');
  const grouped = groupChildren(day, [0], [0, 1], 3);
  assert.equal((nodeAt(grouped, [0, 0]) as any).rest, '60s');

  const ungrouped = ungroupAt(grouped, [0, 0]);
  assert.deepEqual(
    (ungrouped.nodes[0] as any).children.slice(0, 2).map((group: any) => ({ rounds: group.rounds, rest: group.rest })),
    [{ rounds: 3, rest: '60s' }, { rounds: 3, rest: '60s' }],
    'dissolving a circuit projects its recovery onto the resulting straight sets',
  );

  const conflicting = setGroupRest(day, [0, 1], '90s');
  assert.deepEqual(groupChildren(conflicting, [0], [0, 1], 3), conflicting, 'no rest value is chosen silently');
});

test('a numeric sets or reps narrows to a string, because the wire says string', () => {
  // The flat schema allowed `z.union([z.string(), z.number()])`, and 11 of the
  // 555 published prescriptions took it up. A number surviving into `perRound`
  // would be rejected by the publication schema the next time that client's
  // plan was published.
  const day = sessionToDay({
    date: '2026-07-20',
    title: 'Push',
    sections: [{ title: 'Main Set', exercises: [{ name: 'Bench', sets: 3, reps: 8, load: 60, notes: '' } as any] }],
  });
  const [bench] = prescriptionLeaves(day);

  assert.equal(bench.rounds, 3);
  assert.deepEqual(bench.prescription.perRound, [{ reps: '8', load: '60', rpe: '' }]);
});

test('the fold rule turns every published sets value into a round count, and never halts', () => {
  // Measured against production: `-` ×12, empty ×9, `1/side` ×9, and every one
  // of those already carries a populated reps (#134).
  assert.deepEqual(foldRounds('3', '10'), { rounds: 3, reps: '10', interpreted: false });
  assert.deepEqual(foldRounds('-', '12'), { rounds: 1, reps: '12', interpreted: true });
  assert.deepEqual(foldRounds('', '12'), { rounds: 1, reps: '12', interpreted: true });
  assert.deepEqual(foldRounds('1/side', '90 seconds'), { rounds: 1, reps: '90 seconds/side', interpreted: true });
  assert.deepEqual(foldRounds('2/side', '10'), { rounds: 2, reps: '10/side', interpreted: true });
  // A value nobody anticipated is folded and reported, not escalated.
  assert.deepEqual(foldRounds('AMRAP', '10'), { rounds: 1, reps: '10 AMRAP', interpreted: true });
  // Both measured against the real published plans: a `?` marks an unknown
  // count, and a `Δ` sits in `sets` and `reps` alike — saying it twice would be
  // the fold inventing information.
  assert.deepEqual(foldRounds('?', '15'), { rounds: 1, reps: '15?', interpreted: true });
  assert.deepEqual(foldRounds('Δ ', 'Δ '), { rounds: 1, reps: 'Δ ', interpreted: true });
  assert.deepEqual(foldRounds('0', '10'), { rounds: 1, reps: '10', interpreted: true }, 'rounds floor at 1, and the clamp is reported');
});

test('the converter reports every sets value it had to interpret', () => {
  const folds: any[] = [];
  sessionToDay({
    date: '2026-07-20',
    title: 'Push',
    sections: [{
      title: 'Main Set',
      exercises: [legacyExercise('Bench', '4', '8'), { name: 'Stretch', sets: '1/side', reps: '90 seconds', load: '', notes: '' }],
    }],
  }, folds);

  assert.deepEqual(folds, [
    { exercise: 'Stretch', sets: '1/side', rounds: 1, repsBefore: '90 seconds', repsAfter: '90 seconds/side' },
  ]);
});

test('draft flags are derived from the current staged set, and clear themselves', () => {
  const pulled: Prescription = {
    kind: 'prescription', exerciseStableId: 'exercise:staged', name: 'New Move',
    perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '',
  };
  const day = appendGroupOfOne(flatDay(), pulled, 3);
  const flagOf = (d: ProgramDay) => ((d.nodes[0] as any).children[3].children[0] as Prescription).draft;

  const flagged = markDraftPrescriptions(day, new Set(['exercise:staged']));
  assert.equal(flagOf(flagged), true);

  const solidified = markDraftPrescriptions(flagged, new Set());
  assert.equal(flagOf(solidified), undefined, 'the flag is removed, not left as false');

  assert.equal(markDraftPrescriptions(day, new Set()), day, 'nothing to do returns the same tree');
  assert.equal(flagOf(day), undefined, 'the input is never mutated');
});

test('appending a new Prescription mints its stable occurrence identity', () => {
  const pulled: Prescription = {
    kind: 'prescription', exerciseStableId: 'exercise:new-move', name: 'New Move',
    perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '',
  };

  const appended = appendGroupOfOne(flatDay(), pulled, 3, () => 'occurrence:new-move');
  const prescription = prescriptionLeaves(appended).at(-1)?.prescription;

  assert.equal(prescription?.occurrenceId, 'occurrence:new-move');
  assert.equal(pulled.occurrenceId, undefined, 'the input is never mutated');
});

test('appending a Prescription that already has an occurrence identity preserves it', () => {
  const pulled: Prescription = {
    kind: 'prescription', occurrenceId: 'occurrence:existing', name: 'Existing Move',
    perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '',
  };

  const appended = appendGroupOfOne(flatDay(), pulled, 3, () => 'occurrence:replacement');

  assert.equal(prescriptionLeaves(appended).at(-1)?.prescription.occurrenceId, 'occurrence:existing');
});

test('Prescription marker assignment snapshots the definition, enforces targets, and prevents duplicates', () => {
  const pulses = INITIAL_INSTRUCTION_MARKERS.find(({ stableId }) => stableId === 'instruction-marker:pulses')!;
  const lactic = INITIAL_INSTRUCTION_MARKERS.find(({ stableId }) => stableId === 'instruction-marker:lactic-style')!;
  const assigned = assignPrescriptionInstructionMarker(flatDay(), [0, 0], pulses, () => 'occurrence:bench');
  const duplicated = assignPrescriptionInstructionMarker(assigned, [0, 0], pulses, () => 'occurrence:replacement');
  const wrongTarget = assignPrescriptionInstructionMarker(duplicated, [0, 0], lactic);
  const prescription = prescriptionLeaves(wrongTarget)[0].prescription;

  assert.equal(prescription.occurrenceId, 'occurrence:bench');
  assert.deepEqual(prescription.markers, [{
    stableId: pulses.stableId,
    label: 'Pulses',
    compactIdentity: { kind: 'icon', value: 'Activity' },
    shape: 'capsule',
    color: 'violet',
  }]);
  assert.notEqual(prescription.markers?.[0], pulses, 'assignment copies snapshot fields rather than retaining the live definition');
  assert.equal(removePrescriptionInstructionMarker(wrongTarget, [0, 0], pulses.stableId).nodes[0] &&
    prescriptionLeaves(removePrescriptionInstructionMarker(wrongTarget, [0, 0], pulses.stableId))[0].prescription.markers, undefined);
});

test('Group marker assignment identifies every nested legacy Prescription and removal changes only the Group', () => {
  const lactic = INITIAL_INSTRUCTION_MARKERS.find(({ stableId }) => stableId === 'instruction-marker:lactic-style')!;
  const nested = groupChildren(groupChildren(flatDay(), [0], [1, 2], 3), [0], [0, 1], 2);
  let occurrenceIndex = 0;
  const assigned = assignGroupInstructionMarker(nested, [0, 0], lactic, () => `occurrence:${++occurrenceIndex}`);
  const group = nodeAt(assigned, [0, 0]);

  assert.ok(group && isGroup(group));
  assert.deepEqual(group.markers?.map(({ stableId }) => stableId), [lactic.stableId]);
  assert.deepEqual(
    prescriptionLeaves(assigned).map(({ prescription }) => prescription.occurrenceId),
    ['occurrence:1', 'occurrence:2', 'occurrence:3'],
    'every descendant receives occurrence identity, outer and nested alike',
  );

  const duplicate = assignGroupInstructionMarker(assigned, [0, 0], lactic, () => 'occurrence:replacement');
  assert.equal(duplicate, assigned, 'duplicate Group identities are impossible');
  const removed = removeGroupInstructionMarker(assigned, [0, 0], lactic.stableId);
  assert.equal((nodeAt(removed, [0, 0]) as any).markers, undefined);
  assert.deepEqual(
    prescriptionLeaves(removed).map(({ prescription }) => prescription.occurrenceId),
    ['occurrence:1', 'occurrence:2', 'occurrence:3'],
    'removing presentation never rewrites occurrence identity',
  );
});

test('archived and malformed live definitions cannot enter a Program Draft', () => {
  const archived = { ...INITIAL_INSTRUCTION_MARKERS[0], lifecycle: 'archived' as const };
  const malformed = { ...INITIAL_INSTRUCTION_MARKERS[0], color: 'unsafe-css' as any };
  const day = flatDay();

  assert.equal(assignGroupInstructionMarker(day, [0, 0], archived), day);
  assert.equal(assignPrescriptionInstructionMarker(day, [0, 0], malformed), day);
});

test('a node moves between blocks, landing at the end of the target', () => {
  const day = addSection(flatDay(), 'Finisher');
  const moved = moveToSection(day, [0, 2], 1);

  assert.deepEqual(names(moved.nodes[0]), ['Bench', 'Row']);
  assert.deepEqual(names(moved.nodes[1]), ['Curl']);
});

test('un-nesting lifts a node out of its group, landing it just after', () => {
  const circuit = groupChildren(flatDay(), [0], [0, 1, 2], 3);
  const lifted = unnestAt(circuit, [0, 0, 1]);
  const section = lifted.nodes[0] as any;

  assert.deepEqual(names(section.children[0]), ['Bench', 'Curl'], 'the group keeps the rest');
  assert.deepEqual(names(section.children[1]), ['Row'], 'the lifted node follows the group');
  assert.deepEqual(names(lifted.nodes[0]), ['Bench', 'Curl', 'Row']);
});

test('un-nesting does not apply to a block s own children or to top level', () => {
  const day = flatDay();
  assert.equal(unnestAt(day, [0, 1]), day, 'already at the top of its block');
  assert.equal(unnestAt(day, [0]), day, 'a block cannot be lifted');
});

test('moving within one parent re-indexes correctly in both directions', () => {
  const day = flatDay();
  assert.deepEqual(names(moveNodeTo(day, [0, 0], [0], 2).nodes[0]), ['Row', 'Bench', 'Curl']);
  assert.deepEqual(names(moveNodeTo(day, [0, 0], [0], 3).nodes[0]), ['Row', 'Curl', 'Bench']);
  assert.deepEqual(names(moveNodeTo(day, [0, 2], [0], 0).nodes[0]), ['Curl', 'Bench', 'Row']);
  assert.deepEqual(names(moveNodeTo(day, [0, 1], [0], 1).nodes[0]), ['Bench', 'Row', 'Curl'], 'a move onto itself is inert');
});

test('a target address later in the same parent survives the source being removed', () => {
  // [0,0] is removed before the insert, so the caller's [0] / index 2 must still
  // mean "after Row" rather than silently shifting.
  const day = flatDay();
  assert.deepEqual(names(moveNodeTo(day, [0, 0], [0], 2).nodes[0]), ['Row', 'Bench', 'Curl']);

  // The same shift one level up: moving a block's child into a later block.
  const twoBlocks = addSection(flatDay(), 'Finisher');
  const withTail = appendGroupOfOne(twoBlocks, {
    kind: 'prescription', name: 'Plank', perRound: [{ reps: '30s', load: '', rpe: '' }], uniform: true, notes: '',
  }, 2);
  const moved = moveNodeTo(withTail, [0, 0], [1], 0);
  assert.deepEqual(names(moved.nodes[0]), ['Row', 'Curl']);
  assert.deepEqual(names(moved.nodes[1]), ['Bench', 'Plank']);
});

test('a node cannot be moved inside itself', () => {
  const circuit = groupChildren(flatDay(), [0], [0, 1, 2], 3);
  assert.equal(moveNodeTo(circuit, [0, 0], [0, 0], 0), circuit);
  assert.equal(moveNodeTo(circuit, [0], [0, 0], 0), circuit);
});

test('a move to a target that is not a group is refused', () => {
  const circuit = groupChildren(flatDay(), [0], [0, 1, 2], 3);
  assert.equal(moveNodeTo(circuit, [0, 0, 0], [0, 0, 1], 0), circuit, 'a prescription holds nothing');
  assert.equal(moveNodeTo(circuit, [0, 0, 0], [9], 0), circuit, 'an address that does not exist');
});

// ---- Swapping an Exercise in place (#279) ----------------------------------

const PULSES = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS.find(({ stableId }) => stableId === 'instruction-marker:pulses')!);
const LACTIC = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS.find(({ stableId }) => stableId === 'instruction-marker:lactic-style')!);

const mediaSnapshot = (id: string): PrescriptionMediaSnapshot => ({
  exerciseMediaStableId: `exercise-media:${id}`,
  mediaAssetStableId: null,
  mediaType: 'external',
  url: `https://media.example/${id}.mp4`,
  isPrimary: true,
  displayOrder: 0,
  caption: `${id} caption`,
  accessibilityDescription: null,
  thumbnail: null,
});

const prescription = (name: string, overrides: Partial<Prescription> = {}): Prescription => ({
  kind: 'prescription',
  occurrenceId: `occ-${name.toLowerCase().replace(/\s+/g, '-')}`,
  exerciseStableId: `exercise:${name.toLowerCase().replace(/\s+/g, '-')}`,
  name,
  perRound: [{ reps: '10', load: '20kg', rpe: '7' }],
  uniform: true,
  notes: '',
  ...overrides,
});

/**
 * A hand-built day with an exercise at every depth:
 *   [0]         Warm-up section, holding a straight set (a group-of-one) at [0, 0]
 *   [1]         Main section, holding the circuit at [1, 0]
 *   [1, 0, 0]   Lunge, a bare circuit member
 *   [1, 0, 1]   Row, a circuit member with a ramp, notes and a marker
 *   [1, 0, 2]   a nested circuit, holding Curl at [1, 0, 2, 0] and Plank at [1, 0, 2, 1]
 */
function swapDay(): ProgramDay {
  return {
    date: '2026-10-27',
    title: 'Swap day',
    nodes: [
      {
        kind: 'group', rounds: 1, title: 'Warm-up', notes: 'Easy pace',
        children: [{
          kind: 'group', rounds: 4, rest: '90s', sideOrder: 'left-right',
          children: [prescription('Goblet Squat', { notes: 'Elbows tucked', markers: [PULSES] })],
        }],
      },
      {
        kind: 'group', rounds: 1, title: 'Main',
        children: [{
          kind: 'group', rounds: 3, rest: '60s', sideOrder: 'right-left', markers: [LACTIC], notes: 'Keep moving',
          children: [
            prescription('Lunge'),
            prescription('Row', {
              perRound: [
                { reps: '12', load: '30kg', rpe: '6', duration: '' },
                { reps: '10', load: '35kg', rpe: '7', duration: '' },
                { reps: '8', load: '40kg', rpe: '8', duration: '' },
              ],
              uniform: false,
              notes: 'Pause at the top',
              markers: [PULSES],
            }),
            {
              kind: 'group', rounds: 2, rest: '30s', notes: 'Nested notes', markers: [LACTIC],
              children: [prescription('Curl'), prescription('Plank')],
            },
          ],
        }],
      },
    ],
  };
}

const rail = (name: string, id: string) => ({ exerciseStableId: `exercise:${id}`, name });

test('swapping a straight set replaces its Exercise and leaves it a group-of-one with the same rounds, rest, and side order', () => {
  const day = swapDay();
  const swapped = swapExerciseAt(day, [0, 0], rail('Split Squat', 'split-squat'), () => 'occ-new');
  const wrapper = nodeAt(swapped, [0, 0])!;

  assert.ok(isGroup(wrapper) && isGroupOfOne(wrapper), 'a straight set stays a straight set');
  assert.equal(wrapper.rounds, 4);
  assert.equal(wrapper.rest, '90s');
  assert.equal(wrapper.sideOrder, 'left-right');
  assert.equal(wrapper.title, undefined, 'the wrapper does not become a titled section');
  assert.equal(wrapper.children[0].name, 'Split Squat');
  assert.equal(wrapper.children[0].exerciseStableId, 'exercise:split-squat');
  assert.equal(wrapper.children[0].occurrenceId, 'occ-new', 'a different Exercise is a new placement');

  assert.equal(swapped.nodes[1], day.nodes[1], 'the untouched section is the same object');
  assert.equal((swapped.nodes[0] as any).notes, 'Easy pace', 'the section keeps its notes');
  assert.deepEqual(day, swapDay(), 'the input day is never mutated');

  const defaultId = prescriptionLeaves(swapExerciseAt(day, [0, 0], rail('Split Squat', 'split-squat')))[0].prescription.occurrenceId;
  assert.ok(defaultId && defaultId !== 'occ-goblet-squat', 'with no factory the swap still mints a fresh id of its own');
});

test('swapping a circuit member replaces only that member, and the circuit keeps everything it carried', () => {
  const day = swapDay();
  const circuit = nodeAt(day, [1, 0]) as any;
  const swapped = swapExerciseAt(day, [1, 0, 0], rail('Step-Up', 'step-up'), () => 'occ-new');
  const swappedCircuit = nodeAt(swapped, [1, 0]) as any;

  assert.deepEqual(names(swappedCircuit), ['Step-Up', 'Row', 'Curl', 'Plank'], 'the member holds its place in the order');
  assert.equal(swappedCircuit.children[0].occurrenceId, 'occ-new');
  assert.equal(swappedCircuit.rounds, 3);
  assert.equal(swappedCircuit.rest, '60s');
  assert.equal(swappedCircuit.sideOrder, 'right-left');
  assert.deepEqual(swappedCircuit.markers, [LACTIC]);
  assert.equal(swappedCircuit.notes, 'Keep moving');

  assert.equal(swappedCircuit.children[1], circuit.children[1], 'the Row sibling is the same object');
  assert.equal(swappedCircuit.children[2], circuit.children[2], 'the nested circuit sibling is the same object');
  assert.equal(swapped.nodes[0], day.nodes[0], 'the other section is the same object');
  assert.notEqual(swappedCircuit, circuit, 'the path to the change is rebuilt');
  assert.deepEqual(day, swapDay(), 'the input day is never mutated');
});

test('swapping a nested-circuit member leaves every enclosing group, and every sibling, as it was', () => {
  const day = swapDay();
  const outer = nodeAt(day, [1, 0]) as any;
  const inner = nodeAt(day, [1, 0, 2]) as any;
  const swapped = swapExerciseAt(day, [1, 0, 2, 1], rail('Dead Bug', 'dead-bug'), () => 'occ-new');
  const swappedOuter = nodeAt(swapped, [1, 0]) as any;
  const swappedInner = nodeAt(swapped, [1, 0, 2]) as any;

  assert.deepEqual(names(swappedOuter), ['Lunge', 'Row', 'Curl', 'Dead Bug']);
  assert.equal(swappedInner.children[1].occurrenceId, 'occ-new');
  assert.equal(swappedInner.rounds, 2);
  assert.equal(swappedInner.rest, '30s');
  assert.equal(swappedInner.notes, 'Nested notes');
  assert.deepEqual(swappedInner.markers, [LACTIC]);
  assert.equal(swappedOuter.rounds, 3);
  assert.equal(swappedOuter.rest, '60s');
  assert.equal(swappedOuter.sideOrder, 'right-left');
  assert.deepEqual(swappedOuter.markers, [LACTIC]);
  assert.equal(swappedOuter.notes, 'Keep moving');

  assert.equal(swappedInner.children[0], inner.children[0], 'Curl, beside it in the nested circuit, is the same object');
  assert.equal(swappedOuter.children[0], outer.children[0], 'Lunge is the same object');
  assert.equal(swappedOuter.children[1], outer.children[1], 'Row is the same object');
  assert.equal(swapped.nodes[0], day.nodes[0], 'the other section is the same object');
  assert.deepEqual(day, swapDay(), 'the input day is never mutated');
});

test('swapping a ramped row keeps its per-round grid, notes, and markers', () => {
  const day = swapDay();
  const before = nodeAt(day, [1, 0, 1]) as Prescription;
  const swapped = swapExerciseAt(day, [1, 0, 1], rail('Cable Row', 'cable-row'), () => 'occ-new');
  const after = nodeAt(swapped, [1, 0, 1]) as Prescription;

  assert.equal(after.name, 'Cable Row');
  assert.equal(after.uniform, false, 'a ramp stays a ramp');
  assert.deepEqual(after.perRound, before.perRound, 'every round keeps its reps, load, and RPE');
  assert.equal(after.perRound.length, 3);
  assert.equal(after.notes, 'Pause at the top');
  assert.deepEqual(after.markers, [PULSES]);
  assert.equal(after.occurrenceId, 'occ-new');

  const straight = swapExerciseAt(day, [0, 0], rail('Split Squat', 'split-squat'), () => 'occ-new');
  const straightAfter = nodeAt(straight, [0, 0, 0]) as Prescription;
  assert.equal(straightAfter.notes, 'Elbows tucked', 'a straight set keeps its notes too');
  assert.deepEqual(straightAfter.markers, [PULSES], 'and its prescription markers');
});

test('a swap leaves nothing of the old Exercise behind: not its demo, media, identity, or draft flag', () => {
  const stale = (): ProgramDay => ({
    date: '2026-10-27',
    title: 'Stale',
    nodes: [{
      kind: 'group', rounds: 1, title: 'Main',
      children: [prescription('Old Move', {
        demo: { video: 'https://media.example/old.mp4', images: ['https://media.example/old.jpg'] },
        exerciseMedia: [mediaSnapshot('old')],
        draft: true,
      })],
    }],
  });
  const fieldsOf = (day: ProgramDay) => prescriptionLeaves(day)[0].prescription;

  const replacementMedia = [mediaSnapshot('new')];
  const withMedia = fieldsOf(swapExerciseAt(stale(), [0, 0], { name: 'New Move', exerciseStableId: 'exercise:new-move', exerciseMedia: replacementMedia }, () => 'occ-new'));
  assert.equal(withMedia.demo, undefined, 'the old demo does not linger under the new media');
  assert.deepEqual(withMedia.exerciseMedia, replacementMedia, 'the old media snapshot is replaced, not merged');
  assert.equal(withMedia.draft, undefined, 'the stale draft flag is gone');
  assert.ok(!('draft' in withMedia), 'it is removed, not left as false');

  const withNothing = fieldsOf(swapExerciseAt(stale(), [0, 0], { name: 'Bare Move' }, () => 'occ-new'));
  assert.equal(withNothing.name, 'Bare Move');
  assert.ok(
    !('exerciseStableId' in withNothing) && !('demo' in withNothing) && !('exerciseMedia' in withNothing) && !('draft' in withNothing),
    `no Exercise field survives, got ${Object.keys(withNothing).sort().join(', ')}`,
  );
  assert.equal(withNothing.occurrenceId, 'occ-new');

  const withDemo = fieldsOf(swapExerciseAt(stale(), [0, 0], { name: 'Demo Move', exerciseStableId: 'exercise:demo-move', demo: { video: 'https://media.example/new.mp4' } }, () => 'occ-new'));
  assert.deepEqual(withDemo.demo, { video: 'https://media.example/new.mp4' }, 'the old demo images are not merged into the new demo');
  assert.equal(withDemo.exerciseMedia, undefined, 'the old media snapshot does not linger under a legacy demo');

  const emptyMedia = fieldsOf(swapExerciseAt(stale(), [0, 0], { name: 'Empty Move', exerciseStableId: 'exercise:empty-move', exerciseMedia: [] }, () => 'occ-new'));
  assert.ok(!('exerciseMedia' in emptyMedia), 'an empty snapshot list is dropped rather than stored');
});

test('swapping to the same Exercise, or at an address that is not an exercise row, returns the day untouched', () => {
  const day = swapDay();
  let minted = 0;
  const factory = () => `occ-${++minted}`;

  assert.equal(swapExerciseAt(day, [1, 0, 0], rail('Lunge', 'lunge'), factory), day, 'the same Exercise is not a swap');
  assert.equal(swapExerciseAt(day, [0, 0], { name: 'Goblet Squat v2', exerciseStableId: 'exercise:goblet-squat' }, factory), day, 'identity decides, not the name');
  assert.equal(minted, 0, 'no occurrence id is spent on a no-op, so the row keeps its conversations');

  assert.equal(swapExerciseAt(day, [], rail('X', 'x'), factory), day, 'the empty path');
  assert.equal(swapExerciseAt(day, [9], rail('X', 'x'), factory), day, 'a top-level index that does not exist');
  assert.equal(swapExerciseAt(day, [1, 0, 9], rail('X', 'x'), factory), day, 'a child index that does not exist');
  assert.equal(swapExerciseAt(day, [1, 0, 0, 0], rail('X', 'x'), factory), day, 'a path through a Prescription');
  assert.equal(swapExerciseAt(day, [1], rail('X', 'x'), factory), day, 'a titled section is not a row');
  assert.equal(swapExerciseAt(day, [1, 0], rail('X', 'x'), factory), day, 'a circuit is not a row');
  assert.equal(swapExerciseAt(day, [1, 0, 2], rail('X', 'x'), factory), day, 'a nested circuit is not a row');

  // A row with no identity (legacy storage) and a replacement with none cannot
  // be proven the same Exercise, so that still swaps.
  const legacy = sessionToDay({ date: '2026-10-27', title: 'Legacy', sections: [{ title: 'Main', exercises: [legacyExercise('Bench')] }] });
  const swapped = swapExerciseAt(legacy, [0, 0], { name: 'Press' }, () => 'occ-new');
  assert.notEqual(swapped, legacy);
  assert.deepEqual(names(swapped.nodes[0]), ['Press']);
});

test('after a swap the row is flagged draft only when its new Exercise is still staged', () => {
  const day = swapDay();
  const staged = markDraftPrescriptions(day, new Set(['exercise:lunge']));
  assert.equal((nodeAt(staged, [1, 0, 0]) as Prescription).draft, true, 'the old Exercise was a staged draft');

  const swapped = swapExerciseAt(staged, [1, 0, 0], rail('Step-Up', 'step-up'), () => 'occ-new');
  assert.equal((nodeAt(swapped, [1, 0, 0]) as Prescription).draft, undefined, 'the flag does not travel with the slot');

  const stillOld = markDraftPrescriptions(swapped, new Set(['exercise:lunge']));
  assert.equal((nodeAt(stillOld, [1, 0, 0]) as Prescription).draft, undefined, 'the old Exercise staying staged does not flag the new row');

  const flagged = markDraftPrescriptions(swapped, new Set(['exercise:step-up']));
  assert.equal((nodeAt(flagged, [1, 0, 0]) as Prescription).draft, true, 'a staged replacement flags the swapped row');
  assert.equal((nodeAt(flagged, [1, 0, 1]) as Prescription).draft, undefined, 'and only that row');
});

test('a Rail Exercise maps onto Prescription fields by the type of its default demo URL', () => {
  const image = prescriptionExerciseFrom({ stableId: 'exercise:a', name: 'A', default_demo_url: 'https://cdn.example/a.webp' });
  assert.deepEqual(image, { exerciseStableId: 'exercise:a', name: 'A', demo: { images: ['https://cdn.example/a.webp'] } });

  const delivered = prescriptionExerciseFrom({ stableId: 'exercise:b', name: 'B', default_demo_url: 'https://imagedelivery.net/hash/id/public' });
  assert.deepEqual(delivered.demo, { images: ['https://imagedelivery.net/hash/id/public'] }, 'a provider delivery URL has no extension but is an image');

  const video = prescriptionExerciseFrom({ stableId: 'exercise:c', name: 'C', default_demo_url: 'https://cdn.example/c.mp4' });
  assert.deepEqual(video, { exerciseStableId: 'exercise:c', name: 'C', demo: { video: 'https://cdn.example/c.mp4' } });
});

test('Rail media snapshots win over the default demo URL and are copied, not shared', () => {
  const source = [mediaSnapshot('one'), { ...mediaSnapshot('two'), isPrimary: false, displayOrder: 1 }];
  const mapped = prescriptionExerciseFrom({ stableId: 'exercise:d', name: 'D', default_demo_url: 'https://cdn.example/d.jpg', exerciseMedia: source });

  assert.deepEqual(mapped.exerciseMedia, source);
  assert.notEqual(mapped.exerciseMedia, source, 'the array is a copy');
  assert.notEqual(mapped.exerciseMedia![0], source[0], 'so is each snapshot');
  assert.ok(!('demo' in mapped), 'the default demo URL does not ride along once media is composed');

  mapped.exerciseMedia![0].caption = 'edited later';
  assert.equal(source[0].caption, 'one caption', 'a later Library edit cannot reach into the plan');

  const emptyMedia = prescriptionExerciseFrom({ stableId: 'exercise:e', name: 'E', default_demo_url: 'https://cdn.example/e.mp4', exerciseMedia: [] });
  assert.ok(!('exerciseMedia' in emptyMedia), 'an empty media list is not stored');
  assert.deepEqual(emptyMedia.demo, { video: 'https://cdn.example/e.mp4' }, 'and the default demo URL is the fallback');
});

test('a Rail Exercise with no identity or demo yields only its name', () => {
  const mapped = prescriptionExerciseFrom({ stableId: null, name: 'Floor Slide', default_demo_url: null });

  assert.deepEqual(mapped, { name: 'Floor Slide' });
  assert.ok(!('exerciseStableId' in mapped), 'a missing identity is absent, not null or undefined');
  assert.ok(!('demo' in mapped));
  assert.ok(!('exerciseMedia' in mapped));
});
