import assert from 'node:assert/strict';
import test from 'node:test';
import {
    prescribedHistoryForExercise,
    resolvePrescriptionHistoryTarget,
    type HistoryExercise,
    type PrescribedHistoryRecord,
} from '../tools/coach-os/src/lib/prescriptionHistory';

const exercises: HistoryExercise[] = [
    { id: 11, stableId: 'exercise:split-squat', name: 'Split Squat', aliases: ['Rear-Foot Elevated Split Squat'] },
    { id: 12, stableId: 'exercise:row', name: 'Cable Row', aliases: ['Seated Row'] },
    { id: 13, stableId: 'exercise:alias-collision', name: 'Seated Row', aliases: [] },
];

test('stable identity resolves the matching Exercise', () => {
    assert.deepEqual(
        resolvePrescriptionHistoryTarget({ exerciseStableId: 'exercise:split-squat', name: 'Renamed movement' }, exercises),
        { exerciseId: 11, exerciseName: 'Split Squat' },
    );
});

test('unknown stable identity never falls back to display name', () => {
    assert.equal(
        resolvePrescriptionHistoryTarget({ exerciseStableId: 'exercise:missing', name: 'Split Squat' }, exercises),
        null,
    );
});

test('legacy Canonical Name resolution is case-insensitive', () => {
    assert.deepEqual(
        resolvePrescriptionHistoryTarget({ name: '  sPlIt SqUaT ' }, exercises),
        { exerciseId: 11, exerciseName: 'Split Squat' },
    );
});

test('legacy Alias resolution is case-insensitive and follows Canonical Name', () => {
    assert.deepEqual(
        resolvePrescriptionHistoryTarget({ name: 'rear-foot elevated split squat' }, exercises),
        { exerciseId: 11, exerciseName: 'Split Squat' },
    );
    assert.deepEqual(
        resolvePrescriptionHistoryTarget({ name: 'SEATED ROW' }, exercises),
        { exerciseId: 13, exerciseName: 'Seated Row' },
    );
});

test('unresolved legacy identity returns unavailable', () => {
    assert.equal(resolvePrescriptionHistoryTarget({ name: 'Unknown movement' }, exercises), null);
});

test('resolved Exercise with no records has empty prescribed history', () => {
    const records: PrescribedHistoryRecord[] = [
        { id: 1, date: '2026-08-01', exercise_id: 11, sets: '3', reps: '8', load: '50 lb', notes: 'Smooth' },
    ];
    assert.deepEqual(prescribedHistoryForExercise(records, 12), []);
});

test('record selection preserves the server-provided ordering and fields', () => {
    const records: PrescribedHistoryRecord[] = [
        { id: 2, date: '2026-08-15', exercise_id: 11, sets: '4', reps: '6', load: '60 lb', notes: 'Strong' },
        { id: 3, date: '2026-08-10', exercise_id: 12, sets: '3', reps: '10', load: '40 lb', notes: null },
        { id: 1, date: '2026-08-01', exercise_id: 11, sets: '3', reps: '8', load: '50 lb', notes: 'Smooth' },
    ];
    assert.deepEqual(prescribedHistoryForExercise(records, 11), [records[0], records[2]]);
});
