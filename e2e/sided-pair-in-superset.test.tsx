import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';
import { groupSequence, isInsetSidedPass, sidedPassWords, type Group, type Prescription, type ProgramDay } from '../src/lib/programGroups';
import { parseMarkup, textOf } from './support/rendered-markup';

// The client components import CSS modules, which Node cannot load unaided.
const { WorkoutSection, sectionsOf } = await import('../src/components/dashboard/WeeklyManager');

// #311: a side-ordered group inside a repeating block is one pass of both sides
// per round of that block, and the client reads it as left, then right, then
// the bilateral moves — with one round counter, the block's.

const move = (name: string): Prescription => ({ kind: 'prescription', name, perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '' });
const group = (rounds: number, children: Array<Group | Prescription>, extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

/** Alexis's "shoulder and Posterior Chain": a 3-round superset of a sided pair and two bilateral moves. */
const sidedPair = (sideOrder: Group['sideOrder'] = 'left-right', innerRounds = 2) => group(3, [
    group(innerRounds, [move('Rotations'), move('Hovers')], { sideOrder }),
    group(1, [move('Abductions'), move('Press Hovers')]),
]);

/** The section as the client reads it, opened, on the given round. */
const clientText = (node: Group, done: number[] = []) => {
    const session: ProgramDay = { date: '2026-10-13', title: 'Tuesday Workout', nodes: [node] };
    const [section] = sectionsOf(session);
    const noop = () => undefined;
    return textOf(parseMarkup(renderToStaticMarkup(createElement(WorkoutSection, { section, open: true, done: new Set(done), onOpen: noop, onClose: noop, onToggleRound: noop, onRoundDone: noop }))));
};

test('groupSequence still names a plain superset in order', () => {
    assert.deepEqual(groupSequence(group(3, [move('Bench Press'), move('Bosu Plank Tilts')])), ['Bench Press', 'Bosu Plank Tilts']);
});

test('groupSequence describes a sided child as its first side, then the other, then what follows', () => {
    assert.deepEqual(groupSequence(sidedPair()), ['Left side of Rotations and Hovers', 'right', 'Abductions', 'Press Hovers']);
    assert.deepEqual(groupSequence(sidedPair('right-left')), ['Right side of Rotations and Hovers', 'left', 'Abductions', 'Press Hovers']);
    assert.deepEqual(groupSequence(group(2, [group(1, [move('Side plank')], { sideOrder: 'left-right' }), move('Dead bug')])), ['Left side of Side plank', 'right', 'Dead bug']);
    assert.deepEqual(groupSequence(group(2, [group(1, [move('A'), move('B'), move('C')], { sideOrder: 'left-right' })])), ['Left side of A, B and C', 'right']);
});

test('groupSequence has no sentence for a child that repeats on its own', () => {
    // A circuit nested in a block keeps its own rounds, so there is no single order to state.
    assert.deepEqual(groupSequence(group(3, [group(2, [move('Lunge'), move('Dip')]), move('Row')])), []);
    // A sided group that repeats inside a one-pass parent is not one pass per round of anything.
    assert.deepEqual(groupSequence(group(1, [group(2, [move('Side plank')], { sideOrder: 'left-right' }), move('Row')])), []);
});

test('the client reads a sided pair in a superset as left, then right, then both sides, with one round counter', () => {
    const text = clientText(group(1, [sidedPair()], { title: 'Posterior Chain' }));
    assert.match(text, /Superset · 3 rounds/);
    assert.match(text, /Left side of Rotations and Hovers, then right, then Abductions, then Press Hovers, back to back\./);
    assert.match(text, /Left, then right/);
    assert.match(text, /Do these 2 on your left, then your right\./);
    assert.match(text, /Then, both sides/);
    assert.doesNotMatch(text, /Do everything below on one side/);
    assert.doesNotMatch(text, /Round 1 of 2/);
    // The pair's rest is one pass's rest, not "between rounds" of its own count.
    const rested = clientText(group(1, [group(3, [group(2, [move('Rotations')], { sideOrder: 'left-right', rest: '45 sec' }), move('Press')])], { title: 'Chain' }));
    assert.match(rested, /rest 45 sec after both sides/);
    assert.doesNotMatch(rested, /between rounds/);
});

test('a sided group that is the whole section keeps its own round count and copy', () => {
    const text = clientText(group(2, [move('Adductor hold'), move('Hip raise')], { title: 'Warm-up', sideOrder: 'right-left' }));
    assert.match(text, /Do everything below on one side, then switch\./);
    assert.doesNotMatch(text, /Then, both sides/);
    const nested = clientText(group(1, [group(2, [move('Side plank')], { sideOrder: 'left-right' }), move('Dead bug')], { title: 'Core' }));
    assert.match(nested, /Round 1 of 2/);
    assert.match(nested, /Then, both sides/);
});

// #315: Build and print say what the client reads, from one derivation.

test('isInsetSidedPass follows the dashboard: a sided group under a counted round, not under another sided group', () => {
    const day = (...nodes: Group[]): ProgramDay => ({ date: '2026-10-13', title: 'Day', nodes });
    // Hoisted: a one-pass section around one repeating block counts the block's rounds.
    assert.equal(isInsetSidedPass(day(group(1, [sidedPair()])), [0, 0, 0]), true);
    assert.equal(isInsetSidedPass(day(group(1, [sidedPair()])), [0, 0, 1]), false);
    assert.equal(isInsetSidedPass(day(group(1, [sidedPair()])), [0, 0]), false);
    // A repeating section counts its own rounds.
    assert.equal(isInsetSidedPass(day(group(3, [group(1, [move('Lunge')], { sideOrder: 'left-right' }), move('Row')])), [0, 0]), true);
    // A one-pass section that wraps more than one thing counts nothing.
    assert.equal(isInsetSidedPass(day(group(1, [group(2, [move('Lunge')], { sideOrder: 'left-right' }), move('Row')])), [0, 0]), false);
    assert.equal(isInsetSidedPass(day(group(1, [sidedPair(), move('Row')])), [0, 0, 0]), false);
    // A sided section, and a sided group inside one, already say the side.
    assert.equal(isInsetSidedPass(day(group(2, [group(1, [move('Lunge')], { sideOrder: 'left-right' })], { sideOrder: 'right-left' })), [0, 0]), false);
    assert.equal(isInsetSidedPass(day(group(1, [sidedPair()])), [0, 9]), false);
});

test('sidedPassWords is the sentence the client reads on the inset pair', () => {
    assert.deepEqual(sidedPassWords(group(1, [move('Rotations'), move('Hovers')], { sideOrder: 'left-right' })), { title: 'Left, then right', sentence: 'Do these 2 on your left, then your right.' });
    assert.deepEqual(sidedPassWords(group(1, [move('Side plank')], { sideOrder: 'right-left' })), { title: 'Right, then left', sentence: 'Do this one on your right, then your left.' });
    // The dashboard draws exactly these words.
    const text = clientText(group(1, [sidedPair()], { title: 'Posterior Chain' }));
    const words = sidedPassWords(sidedPair().children[0] as Group);
    assert.ok(text.includes(words.title) && text.includes(words.sentence));
});
