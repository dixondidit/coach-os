import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import './support/css-modules';
import { daySlots, markKey, type CompletionMark, type Slot } from '../src/lib/completionMarks';
import { EMPTY_VALUES, type LoggedSetRecord, type LoggedValues } from '../src/lib/loggedSets';
import type { Group, Prescription, ProgramDay, RoundDetail } from '../src/lib/programGroups';
import { findAll, parseMarkup, textOf, type MarkupNode } from './support/rendered-markup';

// Issue #330 (ADR 0046): the client logs what they did from a sheet, sees last
// time's top set beside the Log button, and reads Plan / Did once logged.

// The client components import CSS modules, which Node cannot load unaided.
const { WorkoutSection, sectionsOf, CompletionContext, LogContext, logSaveWrites } = await import('../src/components/dashboard/WeeklyManager');
const { default: ExerciseRow, RowDetails, rowMedia } = await import('../src/components/dashboard/ExerciseRow');
const { default: ClientExerciseLibrary } = await import('../src/components/dashboard/ClientExerciseLibrary');
const { WorkoutDateContext } = await import('../src/components/dashboard/workoutDateContext');
const { DashboardRuntimeProvider } = await import('../src/lib/dashboardRuntime');
const { default: LogSheet, freezeScope, frozenScopeIndices, initialSheet, roundScopeIndices, sheetEntries, sheetFromLastTime, sheetValues, sheetFields } = await import('../src/components/dashboard/LogSheet');
const { useLoggedSets } = await import('../src/components/dashboard/useLoggedSets');
type DayLog = import('../src/components/dashboard/WeeklyManager').DayLog;
type RowLog = import('../src/components/dashboard/LogSheet').RowLog;

const DATE = '2026-11-09';
const detail = (reps: string, load = ''): RoundDetail => ({ reps, load, rpe: '' });
const goblet: Prescription = { kind: 'prescription', occurrenceId: 'occ-goblet', exerciseStableId: 'ex-goblet', name: 'Goblet Squat', perRound: [detail('10', '25#')], uniform: true, notes: '' };
const rdl: Prescription = { kind: 'prescription', occurrenceId: 'occ-rdl', exerciseStableId: 'ex-rdl', name: 'Romanian Deadlift', perRound: [detail('10', '95#'), detail('8', '115#'), detail('6', '135#')], uniform: false, notes: '' };
const strength = (...children: Prescription[]): Group => ({ kind: 'group', rounds: 3, title: 'Strength', children });
const dayOf = (...children: Prescription[]): ProgramDay => ({ date: DATE, title: 'Lower A', nodes: [strength(...children)] });

const record = (date: string, prescription: Prescription, round: number, values: Partial<LoggedValues>): LoggedSetRecord => ({
    date, occurrence: prescription.occurrenceId!, round, side: '', ...EMPTY_VALUES, ...values,
    exerciseStableId: prescription.exerciseStableId ?? null, exerciseName: prescription.name,
});

const markup = (node: ReactNode) => parseMarkup(renderToStaticMarkup(node));
const byLabel = (root: MarkupNode, label: string) => findAll(root, (element) => element.attrs['aria-label'] === label);
const inputValue = (root: MarkupNode, label: string) => {
    const [input] = byLabel(root, label);
    assert.ok(input, `an input labelled "${label}"`);
    return input.attrs.value;
};

/** The open section as the Ledger draws it, with the given ticks and Logged Sets. */
function renderSection(day: ProgramDay, { ticked = new Set<string>(), records = [], canLog = true }: { ticked?: Set<string>; records?: LoggedSetRecord[]; canLog?: boolean } = {}) {
    const [section] = sectionsOf(day);
    const isChecked = (mark: CompletionMark) => ticked.has(markKey(mark));
    const logged = new Map(records.filter((item) => item.date === day.date).map((item) => [markKey(item), item]));
    const dayLog: DayLog = {
        date: day.date,
        slots: daySlots(day),
        valuesFor: (mark) => logged.get(markKey(mark)) ?? null,
        records,
        canLog,
        setValues: () => undefined,
    };
    const noop = () => undefined;
    const done = new Set([1, 2, 3].filter((round) => daySlots(day).filter((slot) => slot.round === round).every(isChecked)));
    return markup(createElement(LogContext.Provider, { value: dayLog },
        createElement(CompletionContext.Provider, { value: { isChecked, setMarks: noop } },
            createElement(WorkoutSection, { section, open: true, done, onOpen: noop, onClose: noop, onToggleRound: noop, onRoundDone: noop }))));
}

/** A row's log as TickedRow builds it, for rendering a row or its sheet alone. */
const rowLog = (prescription: Prescription, values: Array<LoggedValues | null>, extra: Partial<RowLog> = {}): RowLog => {
    const slots = daySlots(dayOf(prescription));
    return {
        slots,
        values,
        details: slots.map((slot) => (prescription.uniform ? prescription.perRound[0] : prescription.perRound[slot.round - 1])),
        lastTime: null,
        canLog: true,
        onSave: () => undefined,
        ...extra,
    };
};

test('a row with logged values reads Plan beside Did, set by set, in place of the prescription', () => {
    const root = markup(createElement(ExerciseRow, { prescription: goblet, currentRound: 3, log: rowLog(goblet, [{ weightLb: 30, reps: 10, holdSeconds: null, level: null, rpm: null }, { weightLb: 30, reps: 8, holdSeconds: null, level: null, rpm: null }, null]) }));
    const [table] = byLabel(root, 'Goblet Squat plan and logged');
    assert.ok(table, 'the Plan / Did table');
    const rows = findAll(table, (element) => element.tag === 'tr');
    assert.deepEqual(rows.map(textOf), ['Set Plan Did', '1 25 × 10 30 × 10', '2 25 × 10 30 × 8', '3 25 × 10 —']);
    assert.deepEqual(rows.slice(1).map((row) => row.attrs['data-round-state']), ['done', 'done', 'current']);
    // The uniform prescription on the right gives way to the table.
    assert.doesNotMatch(textOf(root), /10 25#/);
    assert.equal(byLabel(root, 'Log Goblet Squat')[0].attrs['data-logged'], 'true');
});

test('a row with nothing logged keeps its prescription and offers Log', () => {
    const root = markup(createElement(ExerciseRow, { prescription: goblet, log: rowLog(goblet, [null, null, null]) }));
    assert.equal(byLabel(root, 'Goblet Squat plan and logged').length, 0);
    assert.match(textOf(root), /10 25#/);
    assert.doesNotMatch(textOf(root), /10 reps/);
    assert.equal(byLabel(root, 'Log Goblet Squat')[0].attrs['data-logged'], 'false');
});

test('sided slots are labelled by round and side', () => {
    const slots: Slot[] = [
        { occurrence: 'occ-goblet', round: 1, side: 'left', section: 0, sectionRound: 1, path: [0, 0], name: 'Goblet Squat', rounds: 1 },
        { occurrence: 'occ-goblet', round: 1, side: 'right', section: 0, sectionRound: 1, path: [0, 0], name: 'Goblet Squat', rounds: 1 },
    ];
    const log = { ...rowLog(goblet, []), slots, values: [{ weightLb: 20, reps: 10, holdSeconds: null, level: null, rpm: null }, null], details: [goblet.perRound[0], goblet.perRound[0]] };
    const [table] = byLabel(markup(createElement(ExerciseRow, { prescription: goblet, log })), 'Goblet Squat plan and logged');
    assert.deepEqual(findAll(table, (element) => element.tag === 'tr').slice(1).map(textOf), ['1 L 25 × 10 20 × 10', '1 R 25 × 10 —']);
});

test('the preview shows last time and logged values but never the Log button', () => {
    const records = [record('2026-11-03', goblet, 1, { weightLb: 25, reps: 10 }), record('2026-11-03', goblet, 2, { weightLb: 25, reps: 9 })];
    const preview = renderSection(dayOf(goblet), { records, canLog: false });
    assert.equal(byLabel(preview, 'Log Goblet Squat').length, 0);
    assert.match(textOf(preview), /last 25 × 10/);
    // The same day, writable, offers the button beside the same hint.
    assert.equal(byLabel(renderSection(dayOf(goblet), { records }), 'Log Goblet Squat').length, 1);
});

test('the sheet opens on a numeric prescription as one value for every set', () => {
    const root = markup(createElement(LogSheet, { exerciseName: 'Goblet Squat', log: rowLog(goblet, [null, null, null]), currentRound: 1, onClose: () => undefined }));
    const [dialog] = findAll(root, (element) => element.tag === 'dialog');
    assert.ok(dialog, 'LogSheet renders a native <dialog>');
    const title = findAll(root, (element) => element.attrs.id === dialog.attrs['aria-labelledby']);
    assert.equal(textOf(title[0]), 'Goblet Squat');
    assert.equal(inputValue(root, 'Weight in pounds'), '25');
    assert.equal(inputValue(root, 'Reps'), '10');
    assert.equal(byLabel(root, 'Hold in seconds').length, 0);
    const [scope] = byLabel(root, 'Log scope');
    assert.ok(scope, '3-way segmented scope control');
    const buttons = findAll(scope, (element) => element.tag === 'button');
    assert.deepEqual(buttons.map((button) => [textOf(button), button.attrs['aria-pressed']]), [
        ['All 3 sets', 'true'],
        ['Round 1 only', 'false'],
        ['Each set', 'false'],
    ]);
    const text = textOf(root);
    assert.match(text, /Prescribed 3 sets of 25 × 10/);
    assert.match(text, /Save and tick 3 sets/);
    assert.doesNotMatch(text, /Clear logged numbers/);
});

test('a cardio machine logs a level, bikes also log RPM, and other exercises can add level only', () => {
    const bike: Prescription = { kind: 'prescription', occurrenceId: 'occ-bike', name: 'Bike Intervals', perRound: [{ reps: '1:00 hard, 1:00 easy', load: '', rpe: '' }], uniform: true, notes: '' };
    const rower: Prescription = { kind: 'prescription', occurrenceId: 'occ-rower', name: 'Concept2 Rower', perRound: [{ reps: '1:00 hard, 1:00 easy', load: '', rpe: '' }], uniform: true, notes: '' };
    const intervals: Group = { kind: 'group', rounds: 7, title: 'Intervals', children: [bike] };
    const day: ProgramDay = { date: DATE, title: 'Cardio', nodes: [intervals] };
    const open = (name: string, log: RowLog) => markup(createElement(LogSheet, { exerciseName: name, log, onClose: () => undefined }));
    const cardio = open('Bike Intervals', { ...rowLog(bike, Array(7).fill(null)), slots: daySlots(day), details: daySlots(day).map(() => bike.perRound[0]) });
    assert.equal(byLabel(cardio, 'Level').length, 1);
    assert.equal(byLabel(cardio, 'RPM').length, 1);
    assert.equal(byLabel(cardio, 'Hold in seconds').length, 0);
    assert.equal(byLabel(cardio, 'Reps').length, 0);
    assert.doesNotMatch(textOf(cardio), /Add level/);
    assert.doesNotMatch(textOf(cardio), /Add RPM/);

    // Non-bike cardio machines show Level without RPM or an Add RPM toggle.
    const rowerSheet = open('Concept2 Rower', rowLog(rower, [null, null, null]));
    assert.equal(byLabel(rowerSheet, 'Level').length, 1);
    assert.equal(byLabel(rowerSheet, 'RPM').length, 0);
    assert.doesNotMatch(textOf(rowerSheet), /Add RPM/);

    const strengthSheet = open('Goblet Squat', rowLog(goblet, [null, null, null]));
    assert.equal(byLabel(strengthSheet, 'Level').length, 0);
    assert.equal(byLabel(strengthSheet, 'RPM').length, 0);
    assert.match(textOf(strengthSheet), /Add level/);
    assert.doesNotMatch(textOf(strengthSheet), /Add RPM/);
    // A saved level or RPM keeps the field visible on reopen, with its value.
    const saved = open('Goblet Squat', rowLog(goblet, Array(3).fill({ ...EMPTY_VALUES, level: 7, rpm: 82 })));
    assert.equal(inputValue(saved, 'Level'), '7');
    assert.equal(inputValue(saved, 'RPM'), '82');
});

test('a ramp opens split, one line per set, and last time can fill it', () => {
    const last = { date: '2026-11-03', sets: [record('2026-11-03', rdl, 1, { weightLb: 95, reps: 10 }), record('2026-11-03', rdl, 2, { weightLb: 115, reps: 8 }), record('2026-11-03', rdl, 3, { weightLb: 125, reps: 6 })] };
    const log = rowLog(rdl, [null, null, null], { lastTime: last });
    const root = markup(createElement(LogSheet, { exerciseName: 'Romanian Deadlift', log, currentRound: 2, onClose: () => undefined }));
    assert.equal(inputValue(root, 'Set 1 weight in pounds'), '95');
    assert.equal(inputValue(root, 'Set 2 weight in pounds'), '115');
    assert.equal(inputValue(root, 'Set 3 reps'), '6');
    const [scope] = byLabel(root, 'Log scope');
    const buttons = findAll(scope, (element) => element.tag === 'button');
    assert.deepEqual(buttons.map((button) => [textOf(button), button.attrs['aria-pressed']]), [
        ['All 3 sets', 'false'],
        ['Round 2 only', 'false'],
        ['Each set', 'true'],
    ]);
    assert.match(textOf(root), /Last time, Tue 3 Nov 95 × 10, 115 × 8, 125 × 6 Use these/);

    // One set per slot fills each line; any other count fills every set with the top set.
    const used = sheetFromLastTime(last, 3, initialSheet('Goblet Squat', log));
    assert.deepEqual(sheetValues(used, sheetFields('Goblet Squat', log), 3).map((values) => values.weightLb), [95, 115, 125]);
    const top = sheetFromLastTime({ ...last, sets: last.sets.slice(0, 2) }, 3, initialSheet('Goblet Squat', log));
    assert.equal(top.mode, 'whole');
    assert.deepEqual(sheetValues(top, sheetFields('Goblet Squat', log), 3).map((values) => values.weightLb), [115, 115, 115]);
});

test('reopening shows the day\'s logged numbers, split when they differ, and offers to clear them', () => {
    const log = rowLog(goblet, [{ weightLb: 30, reps: 10, holdSeconds: null, level: null, rpm: null }, { weightLb: 30, reps: 10, holdSeconds: null, level: null, rpm: null }, { weightLb: 30, reps: 8, holdSeconds: null, level: null, rpm: null }]);
    const root = markup(createElement(LogSheet, { exerciseName: 'Goblet Squat', log, onClose: () => undefined }));
    assert.equal(inputValue(root, 'Set 3 reps'), '8');
    assert.match(textOf(root), /Clear logged numbers/);
});

test('a weight not prescribed as pounds stays behind Add weight, and a timed hold asks for seconds', () => {
    const plank: Prescription = { kind: 'prescription', occurrenceId: 'occ-plank', name: 'Side Plank', perRound: [{ reps: '', load: 'BW', rpe: '', duration: ':30' }], uniform: true, notes: '' };
    const root = markup(createElement(LogSheet, { exerciseName: 'Side Plank', log: rowLog(plank, [null, null, null]), onClose: () => undefined }));
    assert.equal(inputValue(root, 'Hold in seconds'), '30');
    assert.equal(byLabel(root, 'Weight in pounds').length, 0);
    assert.match(textOf(root), /Add weight/);
});

test('saving one value for every set logs each set and ticks it on the row', () => {
    const day = dayOf(goblet);
    const log = rowLog(goblet, [null, null, null]);
    const state = initialSheet('Goblet Squat', log);
    state.whole = { ...state.whole, weight: '30' };
    const values = sheetValues(state, sheetFields('Goblet Squat', log), log.slots.length);
    const entries = log.slots.map((slot, index) => ({ slot, values: values[index] }));

    // Round 1 was already ticked by hand: it keeps its own tick time.
    const ticked = new Set([markKey(log.slots[0])]);
    const writes = logSaveWrites(goblet, entries, (mark) => ticked.has(markKey(mark)));
    assert.deepEqual(writes.sets.map((set) => [set.round, set.weightLb, set.reps, set.exerciseStableId]), [[1, 30, 10, 'ex-goblet'], [2, 30, 10, 'ex-goblet'], [3, 30, 10, 'ex-goblet']]);
    assert.deepEqual(writes.tick.map((mark) => mark.round), [2, 3]);

    for (const mark of writes.tick) ticked.add(markKey(mark));
    const records = writes.sets.map((set) => ({ ...set, date: DATE }));
    const root = renderSection(day, { ticked, records });
    assert.equal(byLabel(root, 'Goblet Squat done')[0].attrs['aria-pressed'], 'true');
    assert.deepEqual(findAll(byLabel(root, 'Goblet Squat plan and logged')[0], (element) => element.tag === 'tr').slice(1).map(textOf), ['1 25 × 10 30 × 10', '2 25 × 10 30 × 10', '3 25 × 10 30 × 10']);

    // Clearing writes empty sets and never unticks.
    const cleared = logSaveWrites(goblet, log.slots.map((slot) => ({ slot, values: { ...EMPTY_VALUES } })), () => false);
    assert.equal(cleared.sets.length, 3);
    assert.deepEqual(cleared.tick, []);
});

test('typed numbers are clamped and counts are whole', () => {
    const log = rowLog(goblet, [null, null, null]);
    const state = { ...initialSheet('Goblet Squat', log), whole: { weight: '9999', reps: '8.6', hold: '', level: '', rpm: '' } };
    assert.deepEqual(sheetValues(state, sheetFields('Goblet Squat', log), 1)[0], { weightLb: 2000, reps: 9, holdSeconds: null, level: null, rpm: null });
    const empty = { ...state, whole: { weight: '', reps: '', hold: '', level: '', rpm: '' } };
    assert.deepEqual(sheetValues(empty, sheetFields('Goblet Squat', log), 1)[0], EMPTY_VALUES);

    // Bike RPM is clamped to 0..300 and rounded to whole numbers.
    const bike: Prescription = { kind: 'prescription', occurrenceId: 'occ-bike', name: 'Bike Intervals', perRound: [detail('1:00 hard, 1:00 easy')], uniform: true, notes: '' };
    const bikeLog = rowLog(bike, [null, null, null]);
    const bikeState = { ...initialSheet('Bike Intervals', bikeLog), whole: { weight: '', reps: '', hold: '', level: '12', rpm: '999' } };
    assert.deepEqual(sheetValues(bikeState, sheetFields('Bike Intervals', bikeLog), 1)[0], { weightLb: null, reps: null, holdSeconds: null, level: 12, rpm: 300 });
    const roundedBike = { ...bikeState, whole: { ...bikeState.whole, rpm: '82.6' } };
    assert.deepEqual(sheetValues(roundedBike, sheetFields('Bike Intervals', bikeLog), 1)[0], { weightLb: null, reps: null, holdSeconds: null, level: 12, rpm: 83 });
});

test('a save is queued and sent only for a signed-in owner', async () => {
    const storage = new Map<string, string>();
    const posts: Array<{ url: string; body: string }> = [];
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = { localStorage: globals.localStorage, fetch: globals.fetch };
    globals.localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); }, removeItem: (key: string) => { storage.delete(key); } };
    globals.fetch = async (url: string, init: RequestInit) => { posts.push({ url: String(url), body: String(init.body) }); return new Response('{"saved":1}', { status: 200 }); };
    try {
        const entry = { occurrence: 'occ-goblet', round: 1, side: '' as const, weightLb: 30, reps: 10, holdSeconds: null, level: null, rpm: null, exerciseStableId: 'ex-goblet', exerciseName: 'Goblet Squat' };
        // A render that saves once, then reads the value back.
        const probe = (owner: string | null) => {
            let sent = false;
            function Probe() {
                const logged = useLoggedSets([], owner);
                if (!sent) { sent = true; logged.setValues(DATE, [entry]); }
                return createElement('output', null, JSON.stringify(logged.valuesFor(DATE, entry)));
            }
            return renderToStaticMarkup(createElement(Probe));
        };

        assert.match(probe(null), /&quot;weightLb&quot;:30/, 'the value shows on screen');
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(storage.size, 0, 'nothing queued in localStorage');
        assert.equal(posts.length, 0, 'nothing sent');

        probe('client@example.com');
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(posts.length, 1);
        assert.equal(posts[0].url, '/api/feedback/logged-sets');
        const body = JSON.parse(posts[0].body);
        assert.equal(body.date, DATE);
        assert.equal(body.owner, 'client@example.com', 'the save names whose queue it came from (#516)');
        assert.deepEqual(Object.keys(body.sets[0]).sort(), ['changedAt', 'holdSeconds', 'level', 'occurrence', 'reps', 'round', 'rpm', 'side', 'weightLb']);
        assert.equal(storage.size, 0, 'the saved set leaves the queue');
    } finally {
        globals.localStorage = saved.localStorage;
        globals.fetch = saved.fetch;
    }
});

test('a superset inside a one-pass section tracks its own rounds, so rounds 2 and 3 can be ticked and logged', () => {
    // Peter's Day A: a "Strength" section that runs once and holds a 3-round superset.
    const press: Prescription = { ...goblet, occurrenceId: 'occ-press', name: 'Machine Chest Press' };
    const row: Prescription = { ...goblet, occurrenceId: 'occ-row', name: 'Seated Row Machine' };
    const day: ProgramDay = { date: DATE, title: 'Day A', nodes: [{ kind: 'group', rounds: 1, title: 'Strength', children: [
        { kind: 'group', rounds: 3, children: [press, row] },
        { ...goblet, occurrenceId: 'occ-curl', name: 'Biceps Curl' },
    ] }] };
    const roundOne = new Set([markKey({ occurrence: 'occ-press', round: 1, side: '' }), markKey({ occurrence: 'occ-row', round: 1, side: '' })]);
    const root = renderSection(day, { ticked: roundOne, records: [record(DATE, press, 1, { weightLb: 120, reps: 10 })] });

    assert.equal(byLabel(root, 'Round 1, done').length, 1);
    assert.equal(byLabel(root, 'Round 2, in progress').length, 1);
    // The rows now tick round 2, which is open.
    assert.equal(byLabel(root, 'Machine Chest Press done')[0]?.attrs['aria-pressed'], 'false');
    const [table] = byLabel(root, 'Machine Chest Press plan and logged');
    assert.ok(table, 'Plan / Did across the three rounds');
    assert.equal(findAll(table, (element) => element.tag === 'tr').length, 4);
});

test('single-round scope prefills from that round, saves only its slot(s), and handles sided blocks (#486)', () => {
    const log = rowLog(goblet, [{ weightLb: 30, reps: 10, holdSeconds: null, level: null, rpm: null }, null, null]);
    const round2 = roundScopeIndices(log.slots, 2);
    assert.deepEqual(round2, [1]);

    // Round 2 is unlogged: prefilled from Round 2's prescription (25 × 10), not empty.
    const state = initialSheet('Goblet Squat', log, round2);
    assert.equal(state.mode, 'split');
    assert.deepEqual(state.round, { weight: '25', reps: '10', hold: '', level: '', rpm: '' });

    // Editing in round mode writes and ticks only Round 2; Rounds 1 and 3 stay untouched.
    const entries = sheetEntries({ ...state, mode: 'round', round: { ...state.round, weight: '35' } }, sheetFields('Goblet Squat', log), log.slots, round2);
    const writes = logSaveWrites(goblet, entries, (mark) => mark.round === 1);
    assert.deepEqual(writes.sets.map((set) => [set.round, set.weightLb, set.reps]), [[2, 35, 10]]);
    assert.deepEqual(writes.tick.map((mark) => mark.round), [2]);

    // When Round 1 is already logged, Round 1's draft prefills from its logged values.
    const round1 = roundScopeIndices(log.slots, 1);
    assert.deepEqual(initialSheet('Goblet Squat', log, round1).round, { weight: '30', reps: '10', hold: '', level: '', rpm: '' });

    // Last time while in round mode stays in round mode and fills that round's steppers.
    const last = { date: '2026-11-03', sets: [record('2026-11-03', rdl, 1, { weightLb: 95, reps: 10 }), record('2026-11-03', rdl, 2, { weightLb: 115, reps: 8 }), record('2026-11-03', rdl, 3, { weightLb: 125, reps: 6 })] };
    const rdlLog = rowLog(rdl, [null, null, null], { lastTime: last });
    const roundState = { ...initialSheet('Romanian Deadlift', rdlLog, [1]), mode: 'round' as const };
    const filled = sheetFromLastTime(last, 3, roundState, [1]);
    assert.equal(filled.mode, 'round');
    assert.deepEqual(filled.round, { weight: '115', reps: '8', hold: '', level: '', rpm: '' });

    // Single-slot sheet (RoundsWrittenOut) renders no scope switcher; finished rounds (currentRound > rounds) drops Round N only.
    const singleSlot = { ...log, slots: [log.slots[0]], values: [null], details: [log.details[0]] };
    assert.equal(byLabel(markup(createElement(LogSheet, { exerciseName: 'Goblet Squat', log: singleSlot, currentRound: 1, onClose: () => undefined })), 'Log scope').length, 0);
    const allDone = markup(createElement(LogSheet, { exerciseName: 'Goblet Squat', log, currentRound: 4, onClose: () => undefined }));
    assert.deepEqual(findAll(byLabel(allDone, 'Log scope')[0], (element) => element.tag === 'button').map(textOf), ['All 3 sets', 'Each set']);

    // Sided multi-round block scopes to (round, side) when active side is passed, or both sides of that round when omitted.
    const sidedSlots: Slot[] = [1, 2].flatMap((round) => (['left', 'right'] as const).map((side) => ({
        occurrence: 'occ-split', round, side, section: 0, sectionRound: round, path: [0, 0], name: 'Split Squat', rounds: 2,
    })));
    assert.deepEqual(roundScopeIndices(sidedSlots, 2, 'left'), [2]);
    assert.deepEqual(roundScopeIndices(sidedSlots, 2), [2, 3]);
    const oneRoundSided = sidedSlots.slice(0, 2);
    assert.deepEqual(roundScopeIndices(oneRoundSided, 1, 'left'), []);
    assert.deepEqual(roundScopeIndices(oneRoundSided, 1), []);
});

test('an open sheet keeps the round and side it opened on, and drops its scope if the row\'s slots change (#524 L14)', () => {
    const log = rowLog(goblet, [null, null, null]);
    const scope = freezeScope(log.slots, 1);
    // Round 1 stays the scope whatever round the client has reached since.
    assert.deepEqual(frozenScopeIndices(log.slots, scope), [0]);
    // Other slots than those it opened on: nothing in scope can be saved until it starts again.
    assert.equal(frozenScopeIndices(log.slots.slice(0, 2), scope), null);
    const sidedSlots: Slot[] = [1, 2].flatMap((round) => (['left', 'right'] as const).map((side) => ({
        occurrence: 'occ-split', round, side, section: 0, sectionRound: round, path: [0, 0], name: 'Split Squat', rounds: 2,
    })));
    assert.deepEqual(frozenScopeIndices(sidedSlots, freezeScope(sidedSlots, 1, 'right')), [1]);
});

test('direct Form check link renders on every live workout row including bare rows, never in Library, preview, or RowDetails (#486)', () => {
    // Bare row (no media, no notes, no guides) inside a live workout still shows Form check.
    const bare: Prescription = { kind: 'prescription', occurrenceId: 'occ-bare', name: 'Wall Slide', perRound: [detail('10')], uniform: true, notes: '' };
    const live = markup(createElement(WorkoutDateContext.Provider, { value: DATE },
        createElement(ExerciseRow, { prescription: bare, log: rowLog(bare, [null, null, null]) })));
    const [link] = byLabel(live, 'Form check for Wall Slide');
    assert.ok(link, 'bare live workout row renders direct Form check link');
    assert.equal(link.attrs.title, 'Send form check');
    assert.equal(link.attrs.href, `/dashboard/messages?workoutDate=${DATE}&occurrenceId=occ-bare&formCheck=1`);
    assert.equal(byLabel(live, 'Show details for Wall Slide').length, 0, 'bare row still has no expand button (ADR 0039)');

    // RowDetails no longer repeats "Send a form check".
    const noted: Prescription = { ...bare, notes: 'Keep ribs stacked.' };
    const details = markup(createElement(WorkoutDateContext.Provider, { value: DATE },
        createElement(RowDetails, { prescription: noted, media: rowMedia(noted) })));
    assert.doesNotMatch(textOf(details), /form check/i);

    // Read-only Coach OS preview omits Form check.
    const preview = markup(createElement(DashboardRuntimeProvider, {
        value: { readOnly: true },
        children: createElement(WorkoutDateContext.Provider, { value: DATE },
            createElement(ExerciseRow, { prescription: bare, log: rowLog(bare, [null, null, null], { canLog: false }) })),
    }));
    assert.equal(byLabel(preview, 'Form check for Wall Slide').length, 0);

    // Exercise Library omits Form check.
    const library = markup(createElement(ClientExerciseLibrary, {
        exercises: [{ id: 1, stableId: 'ex-1', name: 'Wall Slide', tags: null, modality: null, default_demo_url: null }],
        assignedIds: [1],
    }));
    assert.doesNotMatch(textOf(library), /Form check/);
});

test('a historical row without an occurrence id offers a workout-level form check, never in preview (#524 L12)', () => {
    const legacy: Prescription = { kind: 'prescription', name: 'Goblet Squat', perRound: [detail('8')], uniform: true, notes: '' };
    const live = markup(createElement(WorkoutDateContext.Provider, { value: DATE },
        createElement(ExerciseRow, { prescription: legacy })));
    const [link] = byLabel(live, 'Workout form check, from Goblet Squat');
    assert.ok(link, 'legacy row renders the workout-level form check');
    assert.equal(link.attrs.title, 'Workout form check');
    assert.equal(link.attrs.href, `/dashboard/messages?workoutDate=${DATE}&formCheck=1`);

    const preview = markup(createElement(DashboardRuntimeProvider, {
        value: { readOnly: true },
        children: createElement(WorkoutDateContext.Provider, { value: DATE }, createElement(ExerciseRow, { prescription: legacy })),
    }));
    assert.doesNotMatch(textOf(preview), /form check/i);
});
