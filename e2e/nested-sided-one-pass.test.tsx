import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import './support/css-modules';
import {
  appendNode,
  fitSidedPasses,
  groupChildren,
  moveToSection,
  isSidedPassAt,
  nodeAt,
  setGroupSideOrder,
  setRoundsAt,
  setUniformDetail,
  type Group,
  type Prescription,
  type ProgramDay,
} from '../tools/coach-os/src/lib/programGroups';
import { copyDayForDate } from '../tools/coach-os/src/lib/programWeek';
import { prepareDraftDay } from '../tools/coach-os/src/lib/workoutDraft';
import { sidedPassRoundsPublicationError } from '../src/lib/planPublication';
import { findAll, parseMarkup, textOf } from './support/rendered-markup';

// #314: ADR 0044 reads a side-ordered group inside a repeating block as one
// pass of both sides per round of that block. Build holds it there at one
// round, and publishing refuses a new count above one.

const coachRequire = createRequire(new URL('../tools/coach-os/package.json', import.meta.url));
const CoachReact = coachRequire('react') as typeof import('react');
const { renderToStaticMarkup: renderCoachMarkup } = coachRequire('react-dom/server') as typeof import('react-dom/server');
(globalThis as { React?: unknown }).React = CoachReact;
const { default: GroupCanvas } = await import('../tools/coach-os/src/components/GroupCanvas');

const move = (name: string, reps = '10'): Prescription => ({ kind: 'prescription', occurrenceId: `occ-${name}`, name, perRound: [{ reps, load: '', rpe: '', duration: '' }], uniform: true, notes: '' });
const ramp = (name: string, reps: string[]): Prescription => ({ ...move(name), uniform: false, perRound: reps.map((r) => ({ reps: r, load: '', rpe: '', duration: '' })) });
const group = (rounds: number, children: Array<Group | Prescription>, extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

/** Alexis's "shoulder and Posterior Chain" as published: a 3-round superset whose sided pair says ×2. */
const alexisDay = (date = '2026-10-27', innerRounds = 2): ProgramDay => ({
  date,
  title: 'Tuesday Workout',
  nodes: [group(1, [group(3, [
    group(innerRounds, [move('Rotations'), move('Hovers')], { sideOrder: 'left-right' }),
    group(1, [move('Abductions'), move('Press Hovers')]),
  ])], { title: 'Shoulder and Posterior Chain' })],
});
const PAIR = [0, 0, 0];
const roundsAt = (day: ProgramDay, path: number[]) => (nodeAt(day, path) as Group).rounds;

test('a side-ordered group is a sided pass only under a repeating group', () => {
  assert.equal(isSidedPassAt(alexisDay(), PAIR), true);
  assert.equal(isSidedPassAt(alexisDay(), [0, 0, 1]), false, 'the bilateral pair has no side order');
  const alone: ProgramDay = { date: '2026-10-27', title: 'T', nodes: [group(1, [group(3, [move('Split Squat')], { sideOrder: 'left-right' })], { title: 'Legs' })] };
  assert.equal(isSidedPassAt(alone, [0, 0]), false, 'a sided straight set in a one-pass section keeps its own sets');
  const inRepeatingSection: ProgramDay = { date: '2026-10-27', title: 'T', nodes: [group(3, [group(2, [move('Row')], { sideOrder: 'right-left' })], { title: 'Back' })] };
  assert.equal(isSidedPassAt(inRepeatingSection, [0, 0]), true, 'a repeating section is a repeating block too');
});

test('the round control cannot raise a sided pass above one', () => {
  const day = alexisDay(undefined, 1);
  assert.equal(roundsAt(setRoundsAt(day, PAIR, 4), PAIR), 1);
  assert.equal(roundsAt(setRoundsAt(day, [0, 0], 5), [0, 0]), 5, 'the block itself still takes any count');
});

test('making the block repeat, adding sides, or grouping into a repeat each land at one pass', () => {
  // Raising the outer block from one pass to three.
  const onePass = alexisDay(undefined, 2);
  const flat = setRoundsAt(onePass, [0, 0], 1);
  assert.equal(roundsAt(flat, PAIR), 2, 'inside a one-pass block the pair keeps its count');
  assert.equal(roundsAt(setRoundsAt(flat, [0, 0], 3), PAIR), 1);

  // Choosing a side order for a nested ×2 group, whose ramp fits the new count.
  const bilateral: ProgramDay = { date: '2026-10-27', title: 'T', nodes: [group(1, [group(3, [group(2, [ramp('Rotations', ['8', '12']), move('Hovers')]), move('Abductions')])], { title: 'S' })] };
  const sided = setGroupSideOrder(bilateral, PAIR, 'left-right');
  assert.equal(roundsAt(sided, PAIR), 1);
  assert.deepEqual((nodeAt(sided, [0, 0, 0, 0]) as Prescription).perRound.map((r) => r.reps), ['8'], 'the ramp keeps its first round');

  // Grouping a sided ×2 pair with a neighbour into a new superset of 3.
  const loose: ProgramDay = { date: '2026-10-27', title: 'T', nodes: [group(1, [group(2, [move('Rotations'), move('Hovers')], { sideOrder: 'left-right' }), group(3, [move('Abductions')])], { title: 'S' })] };
  const grouped = groupChildren(loose, [0], [0, 1], 3);
  assert.equal(roundsAt(grouped, PAIR), 1);
});

test('moving a sided straight set into a repeating section, or pasting a section, lands at one pass', () => {
  const day: ProgramDay = { date: '2026-10-27', title: 'T', nodes: [
    group(1, [group(2, [move('Single Arm Row')], { sideOrder: 'left-right' })], { title: 'Loose' }),
    group(3, [move('Push-up')], { title: 'Circuit' }),
  ] };
  const moved = moveToSection(day, [0, 0], 1);
  assert.equal(roundsAt(moved, [1, 1]), 1);

  const pasted = appendNode(alexisDay(), alexisDay().nodes[0], () => 'fresh');
  assert.equal(roundsAt(pasted, [1, 0, 0]), 1, 'the pasted copy is one pass');
  assert.equal(roundsAt(pasted, PAIR), 2, 'the original section is left alone');
});

test('an unrelated edit leaves a published ×2 pair as it was', () => {
  const edited = setUniformDetail(alexisDay(), [0, 0, 1, 0], 'reps', '12');
  assert.equal(roundsAt(edited, PAIR), 2, 'Build only changes the group an edit touched');
  assert.equal(roundsAt(fitSidedPasses(edited, [0, 0, 1]), PAIR), 2, 'a scope beside the pair does not reach it');
  assert.equal(roundsAt(fitSidedPasses(edited), PAIR), 1);
});

test('copying a workout forward lands the pair at one pass', () => {
  const copy = copyDayForDate(alexisDay(), '2026-11-03', () => 'fresh');
  assert.equal(copy.date, '2026-11-03');
  assert.equal(roundsAt(copy, PAIR), 1);
});

test('publishing refuses a new sided pass above one and names it, but grandfathers what is published', () => {
  const published = [alexisDay('2026-10-27')];
  assert.equal(sidedPassRoundsPublicationError(published, published), null, 'republishing the published plan is allowed');
  const unrelated = [setUniformDetail(alexisDay('2026-10-27'), [0, 0, 1, 0], 'reps', '12')];
  assert.equal(sidedPassRoundsPublicationError(unrelated, published), null, 'an unrelated edit does not block');

  const fresh = [...published, alexisDay('2026-11-03')];
  const error = sidedPassRoundsPublicationError(fresh, published) ?? '';
  assert.match(error, /one pass of both sides per round of the block/);
  assert.match(error, /2026-11-03 · Shoulder and Posterior Chain · Rotations and Hovers \(×2\)/);
  assert.doesNotMatch(error, /2026-10-27/);
  assert.equal(sidedPassRoundsPublicationError([...published, alexisDay('2026-11-03', 1)], published), null, 'one pass publishes');
  const doubled = alexisDay('2026-10-27');
  doubled.nodes = [doubled.nodes[0], doubled.nodes[0]];
  assert.match(sidedPassRoundsPublicationError([doubled], published) ?? '', /2026-10-27/, 'a second copy of a published ×2 pair is new');
});

test('an agent draft with a sided pass above one is refused', () => {
  const day = alexisDay('2026-11-03');
  const result = prepareDraftDay(day, { date: day.date, library: [] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.errors.some((e) => /one pass of both sides/.test(e)), result.errors.join('\n'));
});

const render = (day: ProgramDay) => parseMarkup(renderCoachMarkup(CoachReact.createElement(GroupCanvas, { day, onEdit: () => undefined })));

test('Build fixes the pair at ×1 and says why, with a fix for a saved ×2', () => {
  const legacy = render(alexisDay());
  const text = textOf(legacy);
  assert.match(text, /×1/);
  assert.match(text, /one pass of both sides per round of the block/);
  const fixes = findAll(legacy, (el) => el.tag === 'button' && /Saved as ×2 · set to 1/.test(textOf(el)));
  assert.equal(fixes.length, 1);
  // The block and the bilateral pair keep editable counts; the sided pair has none.
  const inputs = findAll(legacy, (el) => el.tag === 'input' && el.attrs['aria-label'] === 'Group rounds').map((el) => el.attrs.value);
  assert.deepEqual(inputs, ['3', '1']);

  const fixed = render(alexisDay(undefined, 1));
  assert.equal(findAll(fixed, (el) => el.tag === 'button' && /Saved as/.test(textOf(el))).length, 0);
  assert.match(textOf(fixed), /one pass of both sides per round of the block/);
});
