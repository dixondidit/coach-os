import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isGroup,
  isGroupOfOne,
  nodeAt,
  planDrop,
  resolveDropTarget,
  type DropPlan,
  type Group,
  type Prescription,
  type ProgramDay,
  type ProgramNode,
} from '../tools/coach-os/src/lib/programGroups';

// Drag and drop on the Build canvas (#284): where a drop lands, and the rules
// that say whether it may.

const rx = (name: string, extra: Partial<Prescription> = {}): Prescription => ({
  kind: 'prescription', name, perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '', ...extra,
});
const straightSet = (prescription: Prescription, rounds: number, extra: Partial<Group> = {}): Group =>
  ({ kind: 'group', rounds, children: [prescription], ...extra });
const circuit = (rounds: number, children: ProgramNode[], extra: Partial<Group> = {}): Group =>
  ({ kind: 'group', rounds, children, ...extra });
const block = (title: string, children: ProgramNode[], rounds = 1): Group => ({ kind: 'group', title, rounds, children });

/** Warm-up ×1 · Main ×1 (a straight set, a superset ×3 resting 60s, a straight set) · Finisher ×2. */
function day(main: ProgramNode[] = [
  straightSet(rx('Goblet squat', { occurrenceId: 'occurrence:goblet' }), 3),
  circuit(3, [rx('DB row'), rx('Landmine press')], { rest: '60s' }),
  straightSet(rx('Pallof press'), 2),
]): ProgramDay {
  return {
    date: '2026-10-28',
    title: 'Lower',
    nodes: [block('Warm-up', [straightSet(rx('Cat cow'), 1)]), block('Main', main), block('Finisher', [straightSet(rx('Plank'), 1)], 2)],
  };
}

/** A list as the coach reads it: straight sets as `name×rounds`, groups as `[…]×rounds`. */
function shape(node: ProgramNode | undefined): string {
  if (!node) return 'missing';
  if (!isGroup(node)) return node.name;
  if (isGroupOfOne(node)) return `${node.children[0].name}×${node.rounds}`;
  return `[${node.children.map(shape).join(', ')}]×${node.rounds}`;
}
const list = (d: ProgramDay, path: number[]) => (nodeAt(d, path) as Group).children.map(shape);

function allowed(plan: DropPlan): ProgramDay {
  assert.ok(plan.ok, plan.ok ? '' : plan.reason);
  return plan.day;
}
function refused(plan: DropPlan, reason: RegExp) {
  assert.equal(plan.ok, false, 'the drop should be refused');
  if (!plan.ok) assert.match(plan.reason, reason);
}

test('a pointer lands before the first child whose middle is below it', () => {
  assert.deepEqual(resolveDropTarget([1], [10, 30, 50], 5), { parentPath: [1], index: 0 });
  assert.deepEqual(resolveDropTarget([1], [10, 30, 50], 31), { parentPath: [1], index: 2 });
  assert.deepEqual(resolveDropTarget([1], [10, 30, 50], 90), { parentPath: [1], index: 3 });
  assert.deepEqual(resolveDropTarget([1, 1], [], 90), { parentPath: [1, 1], index: 0 }, 'an empty list takes the drop at its start');
});

test('siblings reorder, and a drop beside itself changes nothing', () => {
  const plan = planDrop(day(), { kind: 'node', path: [1, 2] }, { parentPath: [1], index: 0 });
  assert.deepEqual(list(allowed(plan), [1]), ['Pallof press×2', 'Goblet squat×3', '[DB row, Landmine press]×3']);
  assert.equal(plan.label, 'into Main');

  const start = day();
  assert.equal(allowed(planDrop(start, { kind: 'node', path: [1, 0] }, { parentPath: [1], index: 0 })), start);
  assert.equal(allowed(planDrop(start, { kind: 'node', path: [1, 0] }, { parentPath: [1], index: 1 })), start);
});

test('blocks reorder among blocks, and nothing else goes between them', () => {
  const moved = allowed(planDrop(day(), { kind: 'node', path: [2] }, { parentPath: [], index: 0 }));
  assert.deepEqual(moved.nodes.map((node) => (node as Group).title), ['Finisher', 'Warm-up', 'Main']);

  refused(planDrop(day(), { kind: 'node', path: [1, 0] }, { parentPath: [], index: 0 }), /Only blocks/);
  refused(planDrop(day(), { kind: 'node', path: [0] }, { parentPath: [1], index: 0 }), /only moves among blocks/);
});

test('block to block moves a straight set as it is, unless the blocks run different rounds', () => {
  const moved = allowed(planDrop(day(), { kind: 'node', path: [0, 0] }, { parentPath: [1], index: 3 }));
  assert.deepEqual(list(moved, [0]), []);
  assert.deepEqual(list(moved, [1]).at(-1), 'Cat cow×1');

  refused(planDrop(day(), { kind: 'node', path: [1, 0] }, { parentPath: [2], index: 0 }), /Main runs ×1 and Finisher runs ×2/);
});

test('a straight set joins a circuit as Group would: unwrapped, at the circuit rounds', () => {
  const plan = planDrop(day(), { kind: 'node', path: [1, 0] }, { parentPath: [1, 1], index: 2 });
  const joined = allowed(plan);
  assert.equal(plan.label, 'joins Superset · runs ×3');
  assert.deepEqual(list(joined, [1]), ['[DB row, Landmine press, Goblet squat]×3', 'Pallof press×2']);
  assert.equal((nodeAt(joined, [1, 0, 2]) as Prescription).occurrenceId, 'occurrence:goblet', 'the occurrence keeps its identity');
});

test('joining a circuit is refused where Group would lose something', () => {
  const withSides = day([straightSet(rx('Split squat'), 3, { sideOrder: 'right-left' }), circuit(3, [rx('DB row'), rx('Landmine press')])]);
  refused(planDrop(withSides, { kind: 'node', path: [1, 0] }, { parentPath: [1, 1], index: 0 }), /side order/);

  const otherRest = day([straightSet(rx('Goblet squat'), 3, { rest: '90s' }), circuit(3, [rx('DB row'), rx('Landmine press')], { rest: '60s' })]);
  refused(planDrop(otherRest, { kind: 'node', path: [1, 0] }, { parentPath: [1, 1], index: 0 }), /rests 90s/);

  const sameRest = day([straightSet(rx('Goblet squat'), 3, { rest: '60s' }), circuit(3, [rx('DB row'), rx('Landmine press')], { rest: '60s' })]);
  allowed(planDrop(sameRest, { kind: 'node', path: [1, 0] }, { parentPath: [1, 1], index: 0 }));

  const ramp = rx('Deadlift', { uniform: false, perRound: [{ reps: '8', load: '', rpe: '' }, { reps: '6', load: '', rpe: '' }] });
  const shortRamp = day([straightSet(ramp, 2), circuit(3, [rx('DB row'), rx('Landmine press')])]);
  refused(planDrop(shortRamp, { kind: 'node', path: [1, 0] }, { parentPath: [1, 1], index: 0 }), /ramps over 2 rounds/);

  const twoCircuits = day([circuit(2, [rx('A'), rx('B')]), circuit(3, [rx('C'), rx('D')])]);
  refused(planDrop(twoCircuits, { kind: 'node', path: [1, 0] }, { parentPath: [1, 1], index: 0 }), /Group them to nest/);
});

test('an exercise leaves a circuit as a straight set with the circuit rounds and rest', () => {
  const left = allowed(planDrop(day(), { kind: 'node', path: [1, 1, 0] }, { parentPath: [1], index: 3 }));
  assert.deepEqual(list(left, [1]), ['Goblet squat×3', 'Landmine press×3', 'Pallof press×2', 'DB row×3']);
  assert.equal((nodeAt(left, [1, 3]) as Group).rest, '60s');

  const nested = day([circuit(3, [rx('A'), straightSet(rx('B'), 2)])]);
  refused(planDrop(nested, { kind: 'node', path: [1, 0, 1] }, { parentPath: [1], index: 0 }), /repeats inside each round/);
});

test('an exercise moves from one circuit to another at the new circuit rounds', () => {
  const twoCircuits = day([circuit(3, [rx('A'), rx('B')]), circuit(4, [rx('C'), rx('D')])]);
  const moved = allowed(planDrop(twoCircuits, { kind: 'node', path: [1, 0, 0] }, { parentPath: [1, 1], index: 2 }));
  assert.deepEqual(list(moved, [1]), ['B×3', '[C, D, A]×4']);
});

test('nothing is dropped inside itself', () => {
  refused(planDrop(day(), { kind: 'node', path: [1, 1] }, { parentPath: [1, 1], index: 0 }), /inside itself/);
});

test('a Rail exercise lands as a straight set ×3 in a block, or plainly inside a circuit', () => {
  const pulled = rx('Pull-up');
  const intoBlock = allowed(planDrop(day(), { kind: 'rail', prescription: pulled }, { parentPath: [0], index: 0 }, {}, () => 'occurrence:new'));
  assert.deepEqual(list(intoBlock, [0]), ['Pull-up×3', 'Cat cow×1']);
  assert.equal((nodeAt(intoBlock, [0, 0, 0]) as Prescription).occurrenceId, 'occurrence:new');
  assert.equal(pulled.occurrenceId, undefined, 'the Rail card is never mutated');

  const intoCircuit = allowed(planDrop(day(), { kind: 'rail', prescription: pulled }, { parentPath: [1, 1], index: 1 }));
  assert.deepEqual(list(intoCircuit, [1])[1], '[DB row, Pull-up, Landmine press]×3');

  refused(planDrop(day(), { kind: 'rail', prescription: pulled }, { parentPath: [], index: 0 }), /Only blocks/);
});

test('an exercise leaving one circuit for another carries its rest, so a different rest is refused', () => {
  const restsDiffer = day([circuit(3, [rx('A'), rx('B')], { rest: '90s' }), circuit(3, [rx('C'), rx('D')], { rest: '60s' })]);
  refused(planDrop(restsDiffer, { kind: 'node', path: [1, 0, 0] }, { parentPath: [1, 1], index: 0 }), /A rests 90s and the Superset rests 60s/);
});
