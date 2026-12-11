import assert from 'node:assert/strict';
import test from 'node:test';
import type { InstructionMarkerSnapshot } from '../src/lib/instructionMarkers';
import type { Prescription, ProgramDay } from '../src/lib/programGroups';
import {
    materializePrescribedHistory,
    parsePrescribedHistoryMarkers,
} from '../tools/coach-os/src/lib/prescribedHistory';

const marker = (stableId: string, label: string): InstructionMarkerSnapshot => ({
    stableId,
    label,
    compactIdentity: { kind: 'text', value: label.slice(0, 2) },
    shape: 'capsule',
    color: 'indigo',
});

const prescription = (overrides: Partial<Prescription> = {}): Prescription => ({
    kind: 'prescription',
    name: 'Split Squat',
    exerciseStableId: 'exercise:split-squat',
    occurrenceId: 'occurrence:one',
    perRound: [
        { reps: '10', load: '20', rpe: '' },
        { reps: '12', load: '25', rpe: '' },
    ],
    uniform: false,
    notes: 'Controlled lowering',
    markers: [marker('marker:exercise', 'Exercise cue')],
    ...overrides,
});

test('materializes ancestor Group markers outermost-to-innermost before Exercise markers', () => {
    const day: ProgramDay = {
        date: '2026-09-01',
        title: 'Lower',
        nodes: [{
            kind: 'group',
            rounds: 3,
            markers: [marker('marker:outer', 'Outer cue')],
            children: [{
                kind: 'group',
                rounds: 2,
                markers: [marker('marker:inner', 'Inner cue')],
                children: [prescription()],
            }],
        }],
    };

    const [row] = materializePrescribedHistory(day);

    assert.equal(row.prescription_occurrence_id, 'occurrence:one');
    assert.equal(row.sets, '2');
    assert.equal(row.reps, '10→12');
    assert.equal(row.load, '20→25');
    assert.equal(row.notes, 'Controlled lowering');
    assert.deepEqual(parsePrescribedHistoryMarkers(row.instruction_markers_json), {
        groups: [marker('marker:outer', 'Outer cue'), marker('marker:inner', 'Inner cue')],
        prescription: [marker('marker:exercise', 'Exercise cue')],
    });
});

test('keeps same-Exercise, same-date occurrences distinct and in authored order', () => {
    const first = prescription({ occurrenceId: 'occurrence:first', notes: 'First context' });
    const second = prescription({ occurrenceId: 'occurrence:second', notes: 'Second context' });
    const day: ProgramDay = {
        date: '2026-09-02',
        title: 'Full Body',
        nodes: [{
            kind: 'group',
            rounds: 4,
            children: [first, second],
        }],
    };

    const rows = materializePrescribedHistory(day);

    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.prescription_occurrence_id), [
        'occurrence:first',
        'occurrence:second',
    ]);
    assert.deepEqual(rows.map((row) => row.notes), ['First context', 'Second context']);
    assert.equal(rows[0].prescription, first);
    assert.equal(rows[1].prescription, second);
});

test('legacy occurrences remain nullable and old or invalid envelopes render no marker sections', () => {
    const day: ProgramDay = {
        date: '2026-09-03',
        title: 'Legacy',
        nodes: [{
            kind: 'group',
            rounds: 1,
            children: [prescription({ occurrenceId: undefined, markers: undefined })],
        }],
    };

    const [row] = materializePrescribedHistory(day);

    assert.equal(row.prescription_occurrence_id, null);
    assert.deepEqual(parsePrescribedHistoryMarkers(row.instruction_markers_json), {
        groups: [],
        prescription: [],
    });
    assert.deepEqual(parsePrescribedHistoryMarkers(null), { groups: [], prescription: [] });
    assert.deepEqual(parsePrescribedHistoryMarkers('{bad json'), { groups: [], prescription: [] });
});

test('preserves unknown and malformed stored snapshots for snapshot-only rendering', () => {
    const malformedWithLabel = { stableId: 'retired:marker', label: 'Historical cue' };
    const parsed = parsePrescribedHistoryMarkers(JSON.stringify({
        groups: [malformedWithLabel],
        prescription: [marker('unknown:stable-id', 'Unknown but complete')],
    }));

    assert.deepEqual(parsed.groups, [malformedWithLabel]);
    assert.equal((parsed.prescription[0] as { stableId: string }).stableId, 'unknown:stable-id');
});
