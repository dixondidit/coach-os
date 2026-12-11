import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import PrintSheet from '../src/components/dashboard/PrintSheet';
import type { Group, Prescription, ProgramDay, RoundDetail } from '../src/lib/programGroups';
import { findAll, hasClass, parseMarkup, textOf, type MarkupNode } from './support/rendered-markup';

// P2-11: a ramp nested under several repeating groups must repeat its own
// round sequence in every outer column. These tests render the real print
// sheet and read the text each cell shows.

const detail = (reps: string, load = '', rpe = '', duration = ''): RoundDetail => ({ reps, load, rpe, duration });

const ramp = (name: string, details: RoundDetail[]): Prescription => ({ kind: 'prescription', name, perRound: details, uniform: false, notes: '' });
const uniform = (name: string, one: RoundDetail): Prescription => ({ kind: 'prescription', name, perRound: [one], uniform: true, notes: '' });
const group = (rounds: number, children: Array<Group | Prescription>, extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });

const REPS = ['10', '8', '6'];
const threeRound = (name: string) => ramp(name, [detail('10', '100#', '7', '30s'), detail('8', '90#', '8', '40s'), detail('6', '80#', '9', '50s')]);

const printed = (nodes: Group[]) => {
    const session: ProgramDay = { date: '2026-10-14', title: 'Test session', nodes };
    return parseMarkup(renderToStaticMarkup(createElement(PrintSheet, { session, clientName: 'Alex', images: true, stills: {} })));
};

/** The round cells of the row printing `name`: one string per outer column, one entry per pass. */
function columnsOf(root: MarkupNode, name: string): string[][] {
    const rows = findAll(root, (element) => element.tag === 'tr' && findAll(element, (cell) => cell.tag === 'td' && textOf(cell).startsWith(name)).length > 0);
    assert.equal(rows.length, 1, `exactly one printed row starts with "${name}"`);
    return findAll(rows[0], (cell) => cell.tag === 'td' && hasClass(cell, 'text-center')).map((cell) => {
        const passes = findAll(cell, (element) => element.tag === 'span' && hasClass(element, 'font-mono') && hasClass(element, 'block'));
        return passes.length > 0 ? passes.map((pass) => textOf(pass)) : findAll(cell, (element) => hasClass(element, 'border-gray-400')).map(() => '□');
    });
}

const repeat = <T,>(values: T[], times: number) => Array.from({ length: times }, () => values).flat();

test('outer 2 → middle 2 → inner 3: every outer column repeats the inner 10/8/6 sequence', () => {
    const sheet = printed([group(2, [group(2, [group(3, [ramp('Row', REPS.map((reps) => detail(reps)))])])], { title: 'Deep' })]);
    const columns = columnsOf(sheet, 'Row');
    assert.equal(columns.length, 2, 'two outer columns');
    for (const column of columns) assert.deepEqual(column, repeat(['10', '8', '6'], 2));
});

test('load, RPE and hold duration follow the same inner round in every outer column', () => {
    const sheet = printed([group(2, [group(2, [group(3, [threeRound('Press')])])], { title: 'Deep' })]);
    const expected = repeat(['10 × 100# RPE 7 Hold 30s', '8 × 90# RPE 8 Hold 40s', '6 × 80# RPE 9 Hold 50s'], 2);
    const columns = columnsOf(sheet, 'Press');
    assert.equal(columns.length, 2);
    for (const column of columns) assert.deepEqual(column, expected);
});

test('three repeating ancestors keep repeating the innermost ramp', () => {
    const sheet = printed([group(2, [group(2, [group(2, [group(3, [threeRound('Curl')])])])], { title: 'Deeper' })]);
    const columns = columnsOf(sheet, 'Curl');
    assert.equal(columns.length, 2);
    for (const column of columns) {
        assert.equal(column.length, 12);
        assert.deepEqual(column.map((pass) => pass.split(' ')[0]), repeat(REPS, 4));
        assert.ok(column.every((pass) => !pass.startsWith('—')));
    }
});

test('a ramp owned by the middle group follows the middle rounds, beside a deeper ramp', () => {
    const sheet = printed([group(2, [group(2, [
        ramp('Middle ramp', [detail('12'), detail('9')]),
        group(3, [ramp('Inner ramp', REPS.map((reps) => detail(reps)))]),
    ])], { title: 'Mixed' })]);
    for (const column of columnsOf(sheet, 'Middle ramp')) assert.deepEqual(column, ['12', '9']);
    for (const column of columnsOf(sheet, 'Inner ramp')) assert.deepEqual(column, repeat(REPS, 2));
});

test('a ramp directly under the printed group is still indexed by the outer column', () => {
    const sheet = printed([group(3, [ramp('Bench', REPS.map((reps) => detail(reps, '135#')))], { title: 'Straight' })]);
    assert.deepEqual(columnsOf(sheet, 'Bench'), [['10 × 135#'], ['8 × 135#'], ['6 × 135#']]);
});

test('a ramp in a repeating group inside a one-round section is indexed by that group', () => {
    const sheet = printed([group(1, [group(3, [ramp('Squat', REPS.map((reps) => detail(reps)))])], { title: 'Plain' })]);
    assert.deepEqual(columnsOf(sheet, 'Squat'), [['10'], ['8'], ['6']]);
});

test('a one-round wrapper does not take over the round index of the group around it', () => {
    const sheet = printed([group(3, [group(1, [ramp('Wrapped', REPS.map((reps) => detail(reps)))])], { title: 'Wrapped' })]);
    assert.deepEqual(columnsOf(sheet, 'Wrapped'), [['10'], ['8'], ['6']]);
});

test('each side of a nested side-ordered group prints the inner ramp in every outer column', () => {
    const sheet = printed([group(2, [group(2, [group(3, [ramp('Split squat', REPS.map((reps) => detail(reps)))])], { sideOrder: 'left-right' })], { title: 'Sides' })]);
    const rows = findAll(sheet, (element) => element.tag === 'tr' && findAll(element, (cell) => cell.tag === 'td' && textOf(cell).includes('Split squat')).length > 0);
    assert.equal(rows.length, 2, 'one row per side');
    assert.match(textOf(rows[0]), /Left/);
    assert.match(textOf(rows[1]), /Right/);
    for (const row of rows) {
        const columns = findAll(row, (cell) => cell.tag === 'td' && hasClass(cell, 'text-center')).map((cell) =>
            findAll(cell, (element) => element.tag === 'span' && hasClass(element, 'font-mono') && hasClass(element, 'block')).map((pass) => textOf(pass)));
        assert.equal(columns.length, 2);
        for (const column of columns) assert.deepEqual(column, repeat(REPS, 2));
    }
});

test('uniform prescriptions print their one-line prescription and a box per pass in every column', () => {
    const sheet = printed([group(2, [group(2, [group(3, [uniform('Plank', detail('12', '25#', '6', '45s'))])])], { title: 'Static' })]);
    const rows = findAll(sheet, (element) => element.tag === 'tr' && findAll(element, (cell) => cell.tag === 'td' && textOf(cell).startsWith('Plank')).length > 0);
    assert.equal(rows.length, 1);
    assert.match(textOf(rows[0]), /12 reps · 25# · RPE 6 · Hold 45s/);
    assert.deepEqual(columnsOf(sheet, 'Plank'), [repeat(['□'], 6), repeat(['□'], 6)]);
});

test('a ramp shorter than its governing rounds keeps a placeholder instead of inventing values', () => {
    const sheet = printed([group(2, [group(2, [group(3, [ramp('Legacy', [detail('10'), detail('8')])])])], { title: 'Legacy' })]);
    const columns = columnsOf(sheet, 'Legacy');
    assert.equal(columns.length, 2);
    for (const column of columns) assert.deepEqual(column, repeat(['10', '8', '—'], 2));
});
