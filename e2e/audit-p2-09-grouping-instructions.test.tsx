import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import './support/css-modules';
import {
  INITIAL_INSTRUCTION_MARKERS,
  snapshotInstructionMarker,
  type InstructionMarkerDefinition,
} from '../src/lib/instructionMarkers';
import {
  groupChildren,
  groupChildrenBlocker,
  nodeAt,
  type Group,
  type Prescription,
  type ProgramDay,
} from '../tools/coach-os/src/lib/programGroups';
import { prescriptionLeaves } from '../src/lib/programGroups';

// P2-09: grouping straight sets unwraps each wrapper into its Prescription.
// Instructions authored on a wrapper must survive with the same meaning, or
// the grouping must be refused with a reason the coach can read.

// GroupCanvas resolves React from Coach OS's own install, so render with that
// copy: hooks would otherwise be dispatched against a second React instance.
const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
const CoachReact = coachRequire('react') as typeof import('react');
const { renderToStaticMarkup: renderCoachMarkup } = coachRequire('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = CoachReact;
const { default: GroupCanvas } = await import('../tools/coach-os/src/components/GroupCanvas');

const definitions: InstructionMarkerDefinition[] = [...INITIAL_INSTRUCTION_MARKERS];
const definition = (stableId: string) => definitions.find((candidate) => candidate.stableId === stableId)!;
const singleSide = snapshotInstructionMarker(definition('instruction-marker:single-side')); // group + prescription
const lactic = snapshotInstructionMarker(definition('instruction-marker:lactic-style')); // group only
const pulses = snapshotInstructionMarker(definition('instruction-marker:pulses')); // prescription only

const rx = (name: string, occurrenceId: string | undefined, extra: Partial<Prescription> = {}): Prescription => ({
  kind: 'prescription', ...(occurrenceId ? { occurrenceId } : {}), name, perRound: [{ reps: '10', load: '', rpe: '', duration: '' }], uniform: true, notes: '', ...extra,
});
const wrap = (child: Prescription, extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds: 3, children: [child], ...extra });
const dayOf = (...children: Group[]): ProgramDay => ({ date: '2026-10-21', title: 'Grouping', nodes: [{ kind: 'group', rounds: 1, title: 'Main', children }] });

const options = { instructionMarkerDefinitions: definitions };

test('a wrapper marker with an exercise-level equivalent moves onto its Prescription', () => {
  const day = dayOf(
    wrap(rx('Split Squat', 'occ-split', { markers: [pulses] }), { markers: [singleSide] }),
    wrap(rx('Row', 'occ-row')),
  );
  assert.equal(groupChildrenBlocker(day, [0], [0, 1], options), null);
  const grouped = groupChildren(day, [0], [0, 1], 4, options);
  const circuit = nodeAt(grouped, [0, 0]) as Group;
  assert.equal(circuit.rounds, 4, 'round replacement itself is intentional');
  assert.equal(circuit.markers, undefined, 'the marker does not widen to the whole circuit');
  const [split, row] = circuit.children as Prescription[];
  assert.deepEqual(split.markers?.map(({ stableId }) => stableId), [pulses.stableId, singleSide.stableId]);
  assert.equal(row.markers, undefined);
});

test('a marker already on the Prescription is not duplicated', () => {
  const day = dayOf(
    wrap(rx('Split Squat', 'occ-split', { markers: [singleSide] }), { markers: [singleSide] }),
    wrap(rx('Row', 'occ-row')),
  );
  const split = nodeAt(groupChildren(day, [0], [0, 1], 3, options), [0, 0, 0]) as Prescription;
  assert.deepEqual(split.markers?.map(({ stableId }) => stableId), [singleSide.stableId]);
});

test('a group-only marker on a wrapper refuses the grouping with a reason', () => {
  const day = dayOf(wrap(rx('Sled Push', 'occ-sled'), { markers: [lactic] }), wrap(rx('Row', 'occ-row')));
  const reason = groupChildrenBlocker(day, [0], [0, 1], options);
  assert.match(reason ?? '', /Lactic style/);
  assert.match(reason ?? '', /Sled Push/);
  assert.equal(groupChildren(day, [0], [0, 1], 3, options), day, 'refused grouping leaves the day untouched');
});

test('wrapper markers cannot be moved without the marker catalogue', () => {
  const day = dayOf(wrap(rx('Split Squat', 'occ-split'), { markers: [singleSide] }), wrap(rx('Row', 'occ-row')));
  assert.match(groupChildrenBlocker(day, [0], [0, 1]) ?? '', /Single side/);
  assert.equal(groupChildren(day, [0], [0, 1], 3), day);
});

test('wrapper notes move to the Prescription notes, after its own cues', () => {
  const day = dayOf(
    wrap(rx('Deadlift', 'occ-dl', { notes: 'Brace before each pull' }), { notes: 'Last set to technical failure' }),
    wrap(rx('Row', 'occ-row'), { notes: 'Pause at the top' }),
  );
  const circuit = nodeAt(groupChildren(day, [0], [0, 1], 3, options), [0, 0]) as Group;
  assert.equal(circuit.notes, undefined);
  const [deadlift, row] = circuit.children as Prescription[];
  assert.equal(deadlift.notes, 'Brace before each pull\n\nLast set to technical failure');
  assert.equal(row.notes, 'Pause at the top');
});

test('side order on a wrapper has no exercise-level equivalent, so grouping is refused', () => {
  const day = dayOf(wrap(rx('Single-arm Row', 'occ-sar'), { sideOrder: 'left-right' }), wrap(rx('Press', 'occ-press')));
  assert.match(groupChildrenBlocker(day, [0], [0, 1], options) ?? '', /Single-arm Row.*side order/i);
  assert.equal(groupChildren(day, [0], [0, 1], 3, options), day);
});

test('conflicting rests are refused with a reason; a shared rest becomes the circuit rest', () => {
  const conflicting = dayOf(wrap(rx('A', 'occ-a'), { rest: '60s' }), wrap(rx('B', 'occ-b'), { rest: '90s' }));
  assert.match(groupChildrenBlocker(conflicting, [0], [0, 1], options) ?? '', /rest/i);
  assert.equal(groupChildren(conflicting, [0], [0, 1], 3, options), conflicting);

  const shared = dayOf(wrap(rx('A', 'occ-a'), { rest: '60s' }), wrap(rx('B', 'occ-b'), { rest: '60s' }));
  assert.equal(groupChildrenBlocker(shared, [0], [0, 1], options), null);
  assert.equal((nodeAt(groupChildren(shared, [0], [0, 1], 3, options), [0, 0]) as Group).rest, '60s');
});

test('grouping keeps every Prescription occurrence identity unchanged', () => {
  const day = dayOf(
    wrap(rx('A', 'occ-a'), { markers: [singleSide], notes: 'cue' }),
    wrap(rx('B', 'occ-b')),
    wrap(rx('C', undefined)),
  );
  const grouped = groupChildren(day, [0], [0, 1, 2], 3, options);
  assert.deepEqual(prescriptionLeaves(grouped).map(({ prescription }) => prescription.occurrenceId), ['occ-a', 'occ-b', undefined]);
});

test('the builder shows a straight set\'s side order so a refusal can be acted on', () => {
  const day = dayOf(wrap(rx('Single-arm Row', 'occ-sar'), { sideOrder: 'right-left' }), wrap(rx('Press', 'occ-press')));
  const html = renderCoachMarkup(CoachReact.createElement(GroupCanvas, { day, onEdit: () => undefined, instructionMarkerDefinitions: definitions }));
  assert.match(html, /Right → Left/);
});
