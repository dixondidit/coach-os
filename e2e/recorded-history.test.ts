import assert from 'node:assert/strict';
import test from 'node:test';
import { recordedSets, type DatedMark } from '../src/lib/clientProgress';
import type { LoggedSetRecord, LoggedValues } from '../src/lib/loggedSets';
import type { HistoryExercise, PrescribedHistoryRecord } from '../tools/coach-os/src/lib/prescriptionHistory';
import { historyCards, latestHint, recordedHistoryFor, recordedRows, summarizeEntry } from '../tools/coach-os/src/lib/recordedHistory';

// Recorded history in Build (#532): Logged Sets and Completion Marks for one
// Exercise, by date, for the canvas's "Last …" line and the History panel.

const TODAY = '2026-12-03';

const exercises: HistoryExercise[] = [
    { id: 1, stableId: 'ex-squat', name: 'Goblet Squat', aliases: ['KB Goblet Squat'] },
    { id: 2, stableId: 'ex-row', name: 'Single-Arm Row', aliases: [] },
    { id: 3, stableId: 'ex-plank', name: 'Side Plank', aliases: [] },
    { id: 4, stableId: 'ex-bike', name: 'Assault Bike', aliases: [] },
];

const mark = (date: string, key: string, name: string): DatedMark => {
    const [occurrence, round, side] = key.split('|');
    return { date, occurrence, round: Number(round), side: side as DatedMark['side'], checked: true, exerciseName: name };
};

const log = (date: string, key: string, name: string, values: Partial<LoggedValues>, exerciseStableId: string | null): LoggedSetRecord => {
    const [occurrence, round, side] = key.split('|');
    return { date, occurrence, round: Number(round), side: side as LoggedSetRecord['side'], weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null, exerciseStableId, exerciseName: name, ...values };
};

const historyOf = (marks: DatedMark[], logs: LoggedSetRecord[], identity: { exerciseStableId?: string; name: string }) =>
    recordedHistoryFor(recordedSets(marks, logs), identity, exercises);

test('numeric sets at one weight read as one line', () => {
    const logs = [10, 10, 8].map((reps, index) => log('2026-11-24', `squat|${index + 1}|`, 'Goblet Squat', { weightLb: 40, reps }, 'ex-squat'));
    const days = historyOf([], logs, { exerciseStableId: 'ex-squat', name: 'Goblet Squat' });
    assert.equal(latestHint(days, TODAY), 'Last Nov 24: 40 lb × 10, 10, 8');
    assert.deepEqual(recordedRows(days[0].entries[0]), [{ side: '', chips: ['R1 40 × 10', 'R2 40 × 10', 'R3 40 × 8'] }]);
});

test('ramped rounds keep each round’s weight', () => {
    const logs = [[40, 10], [45, 8], [50, 6]].map(([weightLb, reps], index) => log('2026-11-24', `squat|${index + 1}|`, 'Goblet Squat', { weightLb, reps }, 'ex-squat'));
    const days = historyOf([], logs, { exerciseStableId: 'ex-squat', name: 'Goblet Squat' });
    assert.equal(latestHint(days, TODAY), 'Last Nov 24: 40 × 10, 45 × 8, 50 × 6');
    assert.deepEqual(recordedRows(days[0].entries[0])?.[0].chips, ['R1 40 × 10', 'R2 45 × 8', 'R3 50 × 6']);
});

test('Left and Right stay separate, Left first', () => {
    const logs = [
        log('2026-11-24', 'row|1|right', 'Single-Arm Row', { weightLb: 25, reps: 9 }, 'ex-row'),
        log('2026-11-24', 'row|1|left', 'Single-Arm Row', { weightLb: 25, reps: 10 }, 'ex-row'),
    ];
    const days = historyOf([], logs, { exerciseStableId: 'ex-row', name: 'Single-Arm Row' });
    assert.equal(latestHint(days, TODAY), 'Last Nov 24: L 25 lb × 10 · R 25 lb × 9');
    assert.deepEqual(recordedRows(days[0].entries[0]), [
        { side: 'left', chips: ['R1 25 × 10'] },
        { side: 'right', chips: ['R1 25 × 9'] },
    ]);
});

test('hold seconds and cardio level use the Progress formatting', () => {
    const holds = [log('2026-11-20', 'plank|1|left', 'Side Plank', { holdSeconds: 30 }, 'ex-plank'), log('2026-11-20', 'plank|2|left', 'Side Plank', { holdSeconds: 75 }, 'ex-plank')];
    assert.equal(latestHint(historyOf([], holds, { exerciseStableId: 'ex-plank', name: 'Side Plank' }), TODAY), 'Last Nov 20: L 30 s, 1:15');

    const bike = [log('2026-11-21', 'bike|1|', 'Assault Bike', { level: 12 }, 'ex-bike'), log('2026-11-21', 'bike|2|', 'Assault Bike', { level: 14 }, 'ex-bike')];
    const days = historyOf([], bike, { exerciseStableId: 'ex-bike', name: 'Assault Bike' });
    assert.equal(latestHint(days, TODAY), 'Last Nov 21: L12, L14');
    assert.deepEqual(recordedRows(days[0].entries[0])?.[0].chips, ['R1 L12', 'R2 L14']);
});

test('a ticked-only session says how many sets were ticked', () => {
    const marks = [1, 2, 3].map((round) => mark('2026-11-24', `squat|${round}|`, 'Goblet Squat'));
    const days = historyOf(marks, [], { name: 'Goblet Squat' });
    assert.equal(latestHint(days, TODAY), '✓ Nov 24: 3 sets ticked (no numbers)');
    assert.equal(recordedRows(days[0].entries[0]), null);
    assert.deepEqual(summarizeEntry(days[0].entries[0]), { text: '3 sets ticked (no numbers)', tickedOnly: true });
});

test('ticks stay on their side', () => {
    const marks = [mark('2026-11-24', 'row|1|left', 'Single-Arm Row'), mark('2026-11-24', 'row|2|left', 'Single-Arm Row'), mark('2026-11-24', 'row|1|right', 'Single-Arm Row')];
    assert.equal(latestHint(historyOf(marks, [], { name: 'Single-Arm Row' }), TODAY), '✓ Nov 24: L 2 sets ticked · R 1 set ticked (no numbers)');
    const mixed = historyOf(marks, [log('2026-11-24', 'row|1|left', 'Single-Arm Row', { weightLb: 25, reps: 10 }, 'ex-row')], { exerciseStableId: 'ex-row', name: 'Single-Arm Row' });
    assert.equal(latestHint(mixed, TODAY), 'Last Nov 24: L 25 lb × 10 +1 ticked · R 1 set ticked');
});

test('the latest day speaks through an occurrence with numbers', () => {
    const days = historyOf(
        [mark('2026-11-24', 'a-first|1|', 'Goblet Squat')],
        [log('2026-11-24', 'b-second|1|', 'Goblet Squat', { weightLb: 40, reps: 10 }, 'ex-squat')],
        { exerciseStableId: 'ex-squat', name: 'Goblet Squat' },
    );
    assert.equal(days[0].entries.length, 2);
    assert.equal(latestHint(days, TODAY), 'Last Nov 24: 40 lb × 10');
});

test('a ticked round beside logged ones is a ✓ chip and a count', () => {
    const days = historyOf(
        [mark('2026-11-24', 'squat|2|', 'Goblet Squat')],
        [log('2026-11-24', 'squat|1|', 'Goblet Squat', { weightLb: 40, reps: 10 }, 'ex-squat')],
        { exerciseStableId: 'ex-squat', name: 'Goblet Squat' },
    );
    assert.equal(latestHint(days, TODAY), 'Last Nov 24: 40 lb × 10 +1 ticked');
    assert.deepEqual(recordedRows(days[0].entries[0])?.[0].chips, ['R1 40 × 10', 'R2 ✓']);
});

test('an unrecorded date has no recorded part and nothing says missed', () => {
    const prescribed = (id: number, date: string): PrescribedHistoryRecord => ({ id, date, exercise_id: 1, sets: '3', reps: '10', load: '40#', notes: null });
    const days = historyOf([], [log('2026-11-24', 'squat|1|', 'Goblet Squat', { weightLb: 40, reps: 10 }, 'ex-squat')], { exerciseStableId: 'ex-squat', name: 'Goblet Squat' });
    const cards = historyCards([prescribed(2, '2026-11-24'), prescribed(1, '2026-11-17')], days);
    assert.deepEqual(cards.map((card) => [card.date, card.prescribed.length, card.recorded?.date ?? null]), [
        ['2026-11-24', 1, '2026-11-24'],
        ['2026-11-17', 1, null],
    ]);
    assert.equal(latestHint([], TODAY), null);
    assert.doesNotMatch(JSON.stringify(cards) + latestHint(days, TODAY), /miss|skip|%/i);
});

test('a date recorded but not prescribed gets its own card, once', () => {
    const logs = [log('2026-11-26', 'squat|1|', 'Goblet Squat', { weightLb: 45, reps: 8 }, 'ex-squat'), log('2026-11-26', 'squat|2|', 'Goblet Squat', { weightLb: 45, reps: 8 }, 'ex-squat')];
    const days = historyOf([], logs, { exerciseStableId: 'ex-squat', name: 'Goblet Squat' });
    const cards = historyCards([{ id: 1, date: '2026-11-24', exercise_id: 1, sets: '3', reps: '10', load: '40#', notes: null }], days);
    assert.deepEqual(cards.map((card) => [card.date, card.prescribed.length, card.recorded?.entries.length ?? 0]), [
        ['2026-11-26', 0, 1],
        ['2026-11-24', 1, 0],
    ]);
});

test('matching: stable id first, then canonical name and aliases, never a different id', () => {
    const logs = [
        log('2026-11-10', 'a|1|', 'Renamed Squat', { weightLb: 30, reps: 10 }, 'ex-squat'),
        log('2026-11-12', 'b|1|', 'KB Goblet Squat', { weightLb: 35, reps: 10 }, null),
        log('2026-11-14', 'c|1|', 'Goblet Squat', { weightLb: 99, reps: 1 }, 'ex-other'),
    ];
    const recorded = recordedSets([], logs);
    // A Prescription carrying the stable id picks up the renamed set and the legacy alias row.
    assert.deepEqual(recordedHistoryFor(recorded, { exerciseStableId: 'ex-squat', name: 'Goblet Squat' }, exercises).map((day) => day.date), ['2026-11-12', '2026-11-10']);
    // A legacy Prescription written as the alias resolves to the same Exercise.
    assert.deepEqual(recordedHistoryFor(recorded, { name: 'kb goblet squat' }, exercises).map((day) => day.date), ['2026-11-12', '2026-11-10']);
    // A name outside the Library still matches rows by that name only.
    assert.deepEqual(recordedHistoryFor(recordedSets([], [log('2026-11-12', 'd|1|', 'Wall Sit', { holdSeconds: 45 }, null)]), { name: 'Wall Sit' }, exercises).map((day) => day.date), ['2026-11-12']);
});

test('dates from another year carry the year', () => {
    const days = historyOf([], [log('2025-12-29', 'squat|1|', 'Goblet Squat', { reps: 12 }, 'ex-squat')], { exerciseStableId: 'ex-squat', name: 'Goblet Squat' });
    assert.equal(latestHint(days, TODAY), 'Last Dec 29, 2025: 12 reps');
});
