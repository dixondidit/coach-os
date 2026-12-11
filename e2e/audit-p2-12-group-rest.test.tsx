import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';
import type { Group, Prescription, ProgramDay } from '../src/lib/programGroups';
import { parseMarkup, textOf } from './support/rendered-markup';

// The client components import CSS modules, which Node cannot load unaided.
const { default: PrintSheet } = await import('../src/components/dashboard/PrintSheet');
const { WorkoutSection, sectionsOf } = await import('../src/components/dashboard/WeeklyManager');

// P2-12: authored group recovery must be shown wherever its group is drawn, once,
// by both the client dashboard and the printed sheet. Everything here renders the
// real components and reads the text a person would see.

const detail = (reps: string) => ({ reps, load: '', rpe: '', duration: '' });
const move = (name: string): Prescription => ({ kind: 'prescription', name, perRound: [detail('10')], uniform: true, notes: '' });
const group = (rounds: number, children: Array<Group | Prescription>, extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

const day = (nodes: Group[]): ProgramDay => ({ date: '2026-10-14', title: 'Rest session', nodes });

/** Every section of the day, opened, as the client reads it. */
const clientText = (nodes: Group[]) => {
    const session = day(nodes);
    const noop = () => undefined;
    return sectionsOf(session)
        .map((section) => textOf(parseMarkup(renderToStaticMarkup(createElement(WorkoutSection, { section, open: true, done: new Set<number>(), onOpen: noop, onClose: noop, onToggleRound: noop, onRoundDone: noop })))))
        .join(' | ');
};

const printText = (nodes: Group[]) => textOf(parseMarkup(renderToStaticMarkup(createElement(PrintSheet, { session: day(nodes), clientName: 'Alex', images: true, stills: {} }))));

/** Recovery statements ("rest 90 sec"), in reading order, whichever surface says them. */
const rests = (text: string) => [...text.matchAll(/\brest (\d+ sec)/gi)].map((match) => match[1]);

const agree = (label: string, nodes: Group[], expected: string[]) => {
    assert.deepEqual(rests(clientText(nodes)), expected, `${label}: client`);
    assert.deepEqual(rests(printText(nodes)), expected, `${label}: print`);
};

test('a repeating top-level section shows its authored recovery once', () => {
    agree('section', [group(3, [move('Squat'), move('Row')], { title: 'Circuit', rest: '90 sec' })], ['90 sec']);
});

test('a repeating top-level straight-set section shows its recovery once', () => {
    agree('straight sets', [group(4, [move('Deadlift')], { title: 'Heavy', rest: '90 sec' })], ['90 sec']);
});

test('a one-round nested group shows its authored recovery once', () => {
    agree('one-round nested', [group(1, [group(1, [move('Lunge'), move('Dip')], { rest: '90 sec' })], { title: 'Warm' })], ['90 sec']);
});

test('an ordinary repeating nested group keeps its single recovery', () => {
    agree('repeating nested', [group(1, [group(3, [move('Lunge'), move('Dip')], { rest: '90 sec' })], { title: 'Work' })], ['90 sec']);
});

test('a hoisted block shows the recovery of the block it wraps once', () => {
    agree('hoisted', [group(1, [group(3, [move('Press'), move('Pull')], { rest: '90 sec' })], { title: 'Superset' })], ['90 sec']);
});

test('a side-ordered top-level section shows its recovery once', () => {
    agree('side-ordered section', [group(2, [move('Side plank')], { title: 'Sides', sideOrder: 'left-right', rest: '90 sec' })], ['90 sec']);
});

test('a one-round side-ordered top-level section shows its recovery once', () => {
    agree('one-round side-ordered section', [group(1, [move('Side plank')], { title: 'Sides', sideOrder: 'right-left', rest: '90 sec' })], ['90 sec']);
});

test('a nested side-ordered group shows its recovery once', () => {
    agree('side-ordered nested', [group(1, [group(2, [move('Split squat')], { sideOrder: 'left-right', rest: '90 sec' })], { title: 'Unilateral' })], ['90 sec']);
});

test('a one-round nested side-ordered group shows its recovery once', () => {
    agree('one-round side-ordered nested', [group(1, [group(1, [move('Split squat')], { sideOrder: 'left-right', rest: '90 sec' })], { title: 'Unilateral' })], ['90 sec']);
});

test('each group shows its own recovery at its own location, in order', () => {
    agree('scopes', [group(3, [
        move('Squat'),
        group(1, [move('Lunge')], { rest: '45 sec' }),
        group(2, [move('Row'), move('Curl')], { rest: '60 sec' }),
        group(2, [move('Carry')], { sideOrder: 'left-right', rest: '75 sec' }),
    ], { title: 'Everything', rest: '90 sec' })], ['90 sec', '45 sec', '60 sec', '75 sec']);
});

test('groups without authored recovery print no recovery text on either surface', () => {
    const nodes = [group(3, [move('Squat'), group(1, [move('Lunge')])], { title: 'Plain' }), group(2, [move('Plank')], { title: 'Sides', sideOrder: 'left-right' })];
    assert.deepEqual(rests(clientText(nodes)), []);
    assert.deepEqual(rests(printText(nodes)), []);
});
