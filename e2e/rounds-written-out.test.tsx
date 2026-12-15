import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';
import { daySlots, markKey, type CompletionMark } from '../src/lib/completionMarks';
import { EMPTY_VALUES, type LoggedValues } from '../src/lib/loggedSets';
import { INITIAL_INSTRUCTION_MARKERS, snapshotInstructionMarker } from '../src/lib/instructionMarkers';
import { formatDid, lineWords, writesOutRounds, writtenOutRounds } from '../src/lib/roundsWrittenOut';
import type { Group, Prescription, ProgramDay, RoundDetail } from '../src/lib/programGroups';
import { findAll, parseMarkup, textOf, type MarkupNode } from './support/rendered-markup';

// Issue #419: a client who opts in reads each superset and circuit written out
// round by round (mock A of #388). Only the drawing changes: every line is one
// Completion Mark slot, so ticks and Logged Sets are the rows today's view writes.

// The client components import CSS modules, which Node cannot load unaided.
const { WorkoutSection, sectionsOf, CompletionContext, LogContext } = await import('../src/components/dashboard/WeeklyManager');
const { WorkoutDateContext } = await import('../src/components/dashboard/workoutDateContext');
const { DashboardRuntimeProvider } = await import('../src/lib/dashboardRuntime');
type DayLog = import('../src/components/dashboard/WeeklyManager').DayLog;

const DATE = '2026-11-13';
const row = (reps: string, load = '', duration?: string): RoundDetail => ({ reps, load, rpe: '', ...(duration ? { duration } : {}) });
const move = (name: string, perRound: RoundDetail[]): Prescription => ({
    kind: 'prescription', occurrenceId: `occ:${name}`, name, perRound, uniform: perRound.length === 1, notes: '',
});
const group = (rounds: number, children: Array<Group | Prescription>, extra: Partial<Group> = {}): Group => ({ kind: 'group', rounds, children, ...extra });
const dayOf = (node: Group): ProgramDay => ({ date: DATE, title: 'Friday', nodes: [node] });

/** Fixture 1: a ramp superset, the client's own example. */
const rampSuperset = group(1, [group(3, [
    move('Bench Press', [row('15', '100#'), row('12', '120#'), row('10', '140#')]),
    move('Bosu Plank Tilts', [row('10'), row('20'), row('30')]),
], { rest: '90s' })], { title: 'Superset' });

/** Fixture 2: a uniform 4-round circuit of 6, with "per side" reps and a hold. */
const circuit = group(4, [
    move('Goblet Squat', [row('10', '35#')]),
    move('Dead Bug', [row('8 per side')]),
    move('Push-up', [row('12')]),
    move('Plank hold', [row('', '', '0:30')]),
    move('Reverse Lunge', [row('6 per side', '20#')]),
    move('Band Pull-apart', [row('15')]),
], { title: 'Circuit', rest: '60s' });

/** Fixture 3: a sided pair followed by two bilateral moves inside a 3-round block (ADR 0044). */
const sidedBlock = group(1, [group(3, [
    group(2, [move('Shoulder Rotations', [row('10', '15#')]), move('Prone Hovers', [row('8-10', '2#')])], { sideOrder: 'left-right' }),
    move('Hover Abductions', [row('10', '20#')]),
    move('Floor Press Hovers', [row('15', '20#')]),
], { rest: '45s' })], { title: 'Posterior Chain' });

/** One line as the client reads it: "15 Bench Press @ 100#". */
const lineText = (name: string, detail: RoundDetail | undefined) => {
    const words = lineWords(detail);
    return [words.count, name, ...words.after, words.load, words.rpe].filter(Boolean).join(' ');
};

/** Each round's lines, with any side sub-label in front of the line it heads. */
const roundsAsText = (node: Group) => writtenOutRounds(node, 0).map(({ round, lines }) => ({
    round,
    lines: lines.map((line) => `${line.label ? `[${line.label}] ` : ''}${lineText(line.prescription.name, line.detail)}`),
}));

/** The open section, drawn with the given ticks. */
function render(node: Group, { writtenOut = true, ticked = new Set<string>(), done = new Set<number>(), logged = new Map<string, LoggedValues>(), canLog = true } = {}) {
    const day = dayOf(node);
    const [section] = sectionsOf(day);
    const isChecked = (mark: CompletionMark) => ticked.has(markKey(mark));
    const dayLog: DayLog = { date: DATE, slots: daySlots(day), valuesFor: (mark) => logged.get(markKey(mark)) ?? null, records: [], canLog, setValues: () => undefined };
    const noop = () => undefined;
    return renderToStaticMarkup(createElement(LogContext.Provider, { value: dayLog },
        createElement(CompletionContext.Provider, { value: { isChecked, setMarks: noop } },
            createElement(WorkoutSection, { section, open: true, done, onOpen: noop, onClose: noop, onToggleRound: noop, onRoundDone: noop, writtenOut }))));
}

const roundPanel = (root: MarkupNode, round: number) => {
    const [panel] = findAll(root, (element) => element.tag === 'section' && element.attrs['aria-label'] === `Round ${round}`);
    assert.ok(panel, `a Round ${round} panel`);
    return panel;
};

test('a ramp superset reads round by round, reps first, the load after the name', () => {
    assert.deepEqual(roundsAsText(rampSuperset), [
        { round: 1, lines: ['15 Bench Press @ 100#', '10 Bosu Plank Tilts'] },
        { round: 2, lines: ['12 Bench Press @ 120#', '20 Bosu Plank Tilts'] },
        { round: 3, lines: ['10 Bench Press @ 140#', '30 Bosu Plank Tilts'] },
    ]);
    const root = parseMarkup(render(rampSuperset, { done: new Set([1]) }));
    const text = textOf(root);
    assert.match(text, /3 rounds\. Rest 90s between rounds\./);
    assert.equal((text.match(/Rest 90s(?! between)/g) ?? []).length, 2, 'rest between each pair of panels');
    assert.equal(roundPanel(root, 1).attrs['data-round-state'], 'done');
    assert.equal(roundPanel(root, 2).attrs['data-round-state'], 'current');
    assert.equal(roundPanel(root, 3).attrs['data-round-state'], 'todo');
    assert.match(textOf(roundPanel(root, 1)), /^Round 1 done 15 Bench Press @ 100# 10 Bosu Plank Tilts$/);
    // "Round N done" and the Log buttons sit in the current round only.
    assert.match(textOf(roundPanel(root, 2)), /^Round 2 now .* Round 2 done$/);
    assert.doesNotMatch(textOf(roundPanel(root, 3)), /Round 3 done|Log/);
    assert.deepEqual(findAll(root, (element) => /^Log /.test(element.attrs['aria-label'] ?? '')).map((element) => element.attrs['aria-label']),
        ['Log Bench Press round 2', 'Log Bosu Plank Tilts round 2']);
    // The exercise-first ramp table is gone.
    assert.equal(findAll(root, (element) => element.tag === 'table').length, 0);
});

test('a uniform circuit of 6 writes every round in full, "per side" and a hold after the name', () => {
    const rounds = roundsAsText(circuit);
    assert.equal(rounds.length, 4);
    for (const { lines } of rounds) {
        assert.deepEqual(lines, ['10 Goblet Squat @ 35#', 'Dead Bug 8 per side', '12 Push-up', 'Plank hold 0:30', 'Reverse Lunge 6 per side @ 20#', '15 Band Pull-apart']);
    }
    const root = parseMarkup(render(circuit));
    assert.match(textOf(root), /^Circuit Round 1 2 3 4 4 rounds\. Rest 60s between rounds\. Round 1 now 10 Goblet Squat @ 35#/);
    // One tick per set: 4 rounds of 6.
    assert.equal(findAll(root, (element) => /round \d done$/.test(element.attrs['aria-label'] ?? '')).length, 24);
});

test('a sided pair reads Left, Right in its order, then Both sides, inside each round', () => {
    for (const { lines } of roundsAsText(sidedBlock)) {
        assert.deepEqual(lines, [
            '[Left] 10 Shoulder Rotations @ 15#', '8-10 Prone Hovers @ 2#',
            '[Right] 10 Shoulder Rotations @ 15#', '8-10 Prone Hovers @ 2#',
            '[Both sides] 10 Hover Abductions @ 20#', '15 Floor Press Hovers @ 20#',
        ]);
    }
    const text = textOf(parseMarkup(render(sidedBlock)));
    assert.match(text, /3 rounds\. Rest 45s between rounds\. In each round, the left side, then the right, then both sides\./);
    // No side switch and no "Left side done" in this view.
    assert.doesNotMatch(text, /side done|Do these 2 on your left/);
    // A pair authored right first, with nothing after it, says only its two sides.
    const flipped = group(1, [group(3, [
        group(1, [move('Shoulder Rotations', [row('10', '15#')]), move('Prone Hovers', [row('8-10', '2#')])], { sideOrder: 'right-left' }),
    ])], { title: 'Pair' });
    assert.deepEqual(roundsAsText(flipped)[0].lines.map((line) => line.split(' ')[0]), ['[Right]', '8-10', '[Left]', '8-10']);
    assert.match(textOf(parseMarkup(render(flipped))), /In each round, the right side, then the left\./);
});

test('every line is one of the day\'s slots, in reading order, so a tick writes the mark today\'s view writes', () => {
    for (const node of [rampSuperset, circuit, sidedBlock]) {
        const lines = writtenOutRounds(node, 0).flatMap(({ lines }) => lines.map((line) => markKey(line.slot)));
        assert.deepEqual(lines, daySlots(dayOf(node)).map(markKey));
    }
    // A saved mark shows ticked on the same set in both views.
    const mark = markKey({ occurrence: 'occ:Bench Press', round: 2, side: '' });
    const ticked = new Set([mark]);
    const written = parseMarkup(render(rampSuperset, { ticked }));
    const pressed = findAll(written, (element) => element.attrs['aria-pressed'] === 'true').map((element) => element.attrs['aria-label']);
    assert.deepEqual(pressed, ['Bench Press round 2 done']);
    const current = parseMarkup(render(rampSuperset, { ticked, writtenOut: false, done: new Set([1]) }));
    // Today's rows tick the round the header is on: round 2, once round 1 is done.
    assert.deepEqual(findAll(current, (element) => element.attrs['aria-pressed'] === 'true' && !/^Round/.test(element.attrs['aria-label'] ?? '')).map((element) => element.attrs['aria-label']), ['Bench Press done']);
});

test('a logged set says what was done under its line, reps first', () => {
    const logged = new Map([[markKey({ occurrence: 'occ:Bench Press', round: 1, side: '' }), { ...EMPTY_VALUES, reps: 15, weightLb: 105 }]]);
    const text = textOf(roundPanel(parseMarkup(render(rampSuperset, { logged })), 1));
    assert.match(text, /15 Bench Press @ 100# did 15 × 105/);
    assert.equal(formatDid({ weightLb: null, reps: 12, holdSeconds: null, level: null, rpm: null }), '12 reps');
    assert.equal(formatDid({ weightLb: null, reps: null, holdSeconds: 30, level: null, rpm: null }), '30 s');
    assert.equal(formatDid({ weightLb: null, reps: null, holdSeconds: null, level: 10, rpm: 80 }), 'L10 · 80 rpm');
    assert.equal(formatDid({ weightLb: null, reps: null, holdSeconds: null, level: null, rpm: 85 }), '85 rpm');
});

test('an exercise\'s instruction markers show on its current-round line only', () => {
    const pulses = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS.find((marker) => marker.stableId === 'instruction-marker:pulses')!);
    const marked = group(1, [group(3, [{ ...move('Bench Press', [row('10')]), markers: [pulses] }, move('Row', [row('10')])])], { title: 'Marked' });
    const root = parseMarkup(render(marked, { done: new Set([1]) }));
    const lists = (round: number) => findAll(roundPanel(root, round), (element) => element.attrs['aria-label'] === 'Exercise instructions').length;
    assert.deepEqual([lists(1), lists(2), lists(3)], [0, 1, 0]);
});

test('the preview, which cannot log, shows no Log button', () => {
    assert.doesNotMatch(textOf(parseMarkup(render(rampSuperset, { canLog: false }))), /\bLog\b/);
});

test('straight sets, one-pass sections, a side-ordered section and a repeat inside a round keep today\'s view', () => {
    const kept: Group[] = [
        group(1, [group(3, [move('Deadlift', [row('5', '200#')])])], { title: 'Straight sets' }),
        group(1, [move('Bench Press', [row('10')]), move('Row', [row('10')])], { title: 'One pass' }),
        group(2, [move('Adductor hold', [row('', '', '30s')]), move('Hip raise', [row('10')])], { title: 'Warm-up', sideOrder: 'right-left' }),
        group(3, [group(3, [move('Lunge', [row('8')])]), move('Row', [row('10')])], { title: 'Sets per round' }),
    ];
    for (const node of kept) {
        assert.equal(writesOutRounds(node), false, node.title);
        assert.equal(render(node), render(node, { writtenOut: false }), node.title);
    }
    for (const node of [rampSuperset, circuit, sidedBlock]) assert.equal(writesOutRounds(node), true, node.title);
});

test('the setting off draws exactly today\'s view', () => {
    for (const node of [rampSuperset, circuit, sidedBlock]) {
        const day = dayOf(node);
        const [section] = sectionsOf(day);
        const noop = () => undefined;
        const props = { section, open: true, done: new Set<number>(), onOpen: noop, onClose: noop, onToggleRound: noop, onRoundDone: noop };
        assert.equal(renderToStaticMarkup(createElement(WorkoutSection, { ...props, writtenOut: false })), renderToStaticMarkup(createElement(WorkoutSection, props)));
        assert.equal(findAll(parseMarkup(render(node, { writtenOut: false })), (element) => element.attrs['aria-label'] === 'Round 1' && element.tag === 'section').length, 0);
    }
});

test('direct Form check link sits on the current round\'s lines only, and never in read-only preview (#486)', () => {
    const day = dayOf(rampSuperset);
    const [section] = sectionsOf(day);
    const dayLog: DayLog = { date: DATE, slots: daySlots(day), valuesFor: () => null, records: [], canLog: true, setValues: () => undefined };
    const noop = () => undefined;
    const renderWithDate = (readOnly: boolean) => parseMarkup(renderToStaticMarkup(
        createElement(DashboardRuntimeProvider, {
            value: { readOnly },
            children: createElement(WorkoutDateContext.Provider, { value: DATE },
                createElement(LogContext.Provider, { value: { ...dayLog, canLog: !readOnly } },
                    createElement(CompletionContext.Provider, { value: { isChecked: () => false, setMarks: noop } },
                        createElement(WorkoutSection, { section, open: true, done: new Set([1]), onOpen: noop, onClose: noop, onToggleRound: noop, onRoundDone: noop, writtenOut: true })))),
        }),
    ));

    const live = renderWithDate(false);
    const linksIn = (root: MarkupNode, round: number) =>
        findAll(roundPanel(root, round), (element) => element.tag === 'a' && /^Form check for /.test(element.attrs['aria-label'] ?? ''));
    assert.equal(linksIn(live, 1).length, 0);
    assert.deepEqual(linksIn(live, 2).map((el) => el.attrs['aria-label']), ['Form check for Bench Press', 'Form check for Bosu Plank Tilts']);
    assert.equal(linksIn(live, 3).length, 0);

    const preview = renderWithDate(true);
    assert.equal(linksIn(preview, 2).length, 0);
});
