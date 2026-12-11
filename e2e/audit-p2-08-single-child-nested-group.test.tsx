import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import './support/css-modules';
import {
  groupChildren,
  isGroup,
  isGroupOfOne,
  nodeAt,
  removeAt,
  sessionToDay,
  unnestAt,
  type Group,
  type Prescription,
  type ProgramDay,
} from '../tools/coach-os/src/lib/programGroups';
import { summariseDay } from '../tools/coach-os/src/lib/programWeek';
import { findAll, parseMarkup, textOf } from './support/rendered-markup';

// P2-08: an untitled group whose only child is another group is a real nested
// group, not a straight-set wrapper. These tests render the real builder and
// the reuse preview, because the defect was a render-time crash.

// GroupCanvas resolves React from Coach OS's own install, so render with that
// copy: hooks would otherwise be dispatched against a second React instance.
const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
const CoachReact = coachRequire('react') as typeof import('react');
const { renderToStaticMarkup: renderCoachMarkup } = coachRequire('react-dom/server') as typeof import('react-dom/server');
// Coach OS components compile with the classic JSX runtime under the root tsx config.
(globalThis as { React?: unknown }).React = CoachReact;
const { default: GroupCanvas } = await import('../tools/coach-os/src/components/GroupCanvas');
const { default: WorkoutHistoryDrawer } = await import('../tools/coach-os/src/components/WorkoutHistoryDrawer');

const rx = (name: string, occurrenceId: string, reps = '10'): Prescription => ({
  kind: 'prescription', occurrenceId, name, perRound: [{ reps, load: '', rpe: '', duration: '' }], uniform: true, notes: '',
});

/** Titled section → untitled outer circuit ×4 with [inner straight set ×3, sibling]. */
function reproDay(): ProgramDay {
  const inner: Group = { kind: 'group', rounds: 3, rest: '60s', children: [rx('Goblet Squat', 'occ-squat', '8')] };
  const outer: Group = { kind: 'group', rounds: 4, rest: '90s', children: [inner, rx('Push-up', 'occ-push')] };
  return { date: '2026-10-20', title: 'Repro', nodes: [{ kind: 'group', rounds: 1, title: 'Main', children: [outer] }] };
}

const renderCanvas = (day: ProgramDay, editable: boolean) => renderCoachMarkup(CoachReact.createElement(GroupCanvas, {
  day,
  ...(editable ? { onEdit: () => undefined } : {}),
}));

/** The round counts the canvas draws on its group pills, in tree order. */
function pillRounds(html: string, editable: boolean): string[] {
  const root = parseMarkup(html);
  if (editable) return findAll(root, (el) => el.tag === 'input' && el.attrs['aria-label'] === 'Group rounds').map((el) => el.attrs.value);
  return findAll(root, (el) => el.tag === 'span' && /^×\d+$/.test(textOf(el).trim())).map((el) => textOf(el).trim().slice(1));
}

test('the predicate separates a prescription wrapper from a one-child group of a group', () => {
  const day = removeAt(reproDay(), [0, 0, 1]);
  const outer = nodeAt(day, [0, 0])!;
  assert.ok(isGroup(outer) && outer.children.length === 1 && isGroup(outer.children[0]), 'removal leaves outer → inner');
  assert.equal(isGroupOfOne(outer), false, 'a one-child group whose child is a group is a real group');
  assert.equal(isGroupOfOne(nodeAt(day, [0, 0, 0])!), true, 'the inner straight set still wraps its prescription');
});

test('removing the sibling renders the remaining nested structure in the editable builder', () => {
  const day = removeAt(reproDay(), [0, 0, 1]);
  const html = renderCanvas(day, true);
  assert.match(html, /Goblet Squat/);
  assert.deepEqual(pillRounds(html, true), ['4'], 'the outer group keeps its own ×4 pill');
  // The inner straight set is a row with its own round count and rest.
  assert.match(html, /3 × 8/);
  assert.match(html, /rest 60s/);
});

test('the read-only builder and the reuse preview draw the same nested structure', () => {
  const day = removeAt(reproDay(), [0, 0, 1]);
  const readOnly = renderCanvas(day, false);
  assert.deepEqual(pillRounds(readOnly, false), ['4']);
  assert.match(readOnly, /Goblet Squat/);

  const drawer = renderCoachMarkup(CoachReact.createElement(WorkoutHistoryDrawer, {
    workouts: [day], destinations: {}, onApply: () => undefined, onUndo: () => undefined, undoAvailable: false, undoError: null, onClose: () => undefined,
  }));
  assert.match(drawer, /Copy group 1/);
  assert.match(drawer, /Goblet Squat/);
  assert.deepEqual(pillRounds(drawer, false), ['4'], 'the reuse preview keeps the outer round count');
});

test('a saved tree with the shape reopens and renders after a JSON round trip', () => {
  const stored = JSON.parse(JSON.stringify(removeAt(reproDay(), [0, 0, 1])));
  const reopened = sessionToDay(stored);
  assert.deepEqual(reopened.nodes, stored.nodes);
  const html = renderCanvas(reopened, true);
  assert.deepEqual(pillRounds(html, true), ['4']);
  assert.match(html, /Goblet Squat/);
});

test('unnesting from the one-child group keeps independent round ownership', () => {
  const day = removeAt(reproDay(), [0, 0, 1]);
  // Lift the inner straight set out of the outer group.
  const lifted = unnestAt(day, [0, 0, 0]);
  const section = lifted.nodes[0] as Group;
  assert.equal(section.children.length, 2);
  const [emptied, straightSet] = section.children as Group[];
  assert.equal(emptied.rounds, 4);
  assert.deepEqual(emptied.children, []);
  assert.equal(straightSet.rounds, 3, 'the inner group keeps its own rounds');
  assert.equal(straightSet.rest, '60s');
  assert.doesNotThrow(() => renderCanvas(lifted, true));

  // Lifting the prescription out of the inner group instead leaves outer → [inner(empty), Goblet].
  const prescriptionLifted = unnestAt(day, [0, 0, 0, 0]);
  const outer = nodeAt(prescriptionLifted, [0, 0]) as Group;
  assert.equal(outer.rounds, 4);
  assert.equal(outer.children.length, 2);
  assert.doesNotThrow(() => renderCanvas(prescriptionLifted, true));
});

test('grouping a one-child group of a group nests it instead of discarding its rounds', () => {
  const base = removeAt(reproDay(), [0, 0, 1]);
  const section = base.nodes[0] as Group;
  const withSibling: ProgramDay = {
    ...base,
    nodes: [{ ...section, children: [...section.children, { kind: 'group', rounds: 2, children: [rx('Row', 'occ-row')] }] }],
  };
  const grouped = groupChildren(withSibling, [0], [0, 1], 3);
  const circuit = nodeAt(grouped, [0, 0]) as Group;
  assert.equal(circuit.rounds, 3);
  const nested = circuit.children[0] as Group;
  assert.ok(isGroup(nested) && nested.rounds === 4, 'the one-child outer group survives as a nested group');
  assert.ok(isGroup(nested.children[0]) && (nested.children[0] as Group).rounds === 3);
});

test('the week column draws a bracket for the one-child group of a group', () => {
  const summary = summariseDay(removeAt(reproDay(), [0, 0, 1]));
  assert.deepEqual(summary.blocks[0].rows.map((row) => row.kind === 'bracket' ? `bracket×${row.rounds}` : `${row.name}×${row.rounds}`), [
    'bracket×4',
    'Goblet Squat×3',
  ]);
});
