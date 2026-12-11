import type { InstructionMarkerSnapshot } from '../../../../src/lib/instructionMarkers';
import type { Prescription, ProgramDay, ProgramNode } from '../../../../src/lib/programGroups';
import { isGroup, isPrescription } from '../../../../src/lib/programGroups';
import { summariseGrid } from './programGroups';

/** Immutable marker data captured with one prescribed history occurrence. */
export type HistoryInstructionMarkers = {
    groups: InstructionMarkerSnapshot[];
    prescription: InstructionMarkerSnapshot[];
};

/** Stored rows can predate or violate today's snapshot schema. */
export type ParsedHistoryInstructionMarkers = {
    groups: unknown[];
    prescription: unknown[];
};

/**
 * The DB-ready, identity-independent portion of a prescribed history row.
 * Exercise identity is resolved separately so ADR 0009's strict resolver stays
 * the single authority for stable-ID versus legacy-name matching.
 */
export type MaterializedPrescribedHistory = {
    prescription: Prescription;
    date: string;
    sets: string;
    reps: string;
    load: string | null;
    notes: string | null;
    prescription_occurrence_id: string | null;
    instruction_markers_json: string;
};

const storedMarkers = (value: unknown): InstructionMarkerSnapshot[] =>
    Array.isArray(value) ? value as InstructionMarkerSnapshot[] : [];

/**
 * Flatten a published day without collapsing repeated exercises. Group marker
 * snapshots accumulate in tree order, so history reads outermost context first
 * and the Exercise instruction remains a distinct final collection.
 */
export function materializePrescribedHistory(day: ProgramDay): MaterializedPrescribedHistory[] {
    const rows: MaterializedPrescribedHistory[] = [];

    const walk = (node: ProgramNode, rounds: number, ancestorMarkers: InstructionMarkerSnapshot[]): void => {
        if (isPrescription(node)) {
            if (!node.name) return;
            const { reps, load } = summariseGrid(node.perRound);
            rows.push({
                prescription: node,
                date: day.date,
                sets: String(rounds),
                reps,
                load: load || null,
                notes: node.notes || null,
                prescription_occurrence_id: typeof node.occurrenceId === 'string' && node.occurrenceId.length > 0
                    ? node.occurrenceId
                    : null,
                instruction_markers_json: JSON.stringify({
                    groups: ancestorMarkers,
                    prescription: storedMarkers(node.markers),
                } satisfies HistoryInstructionMarkers),
            });
            return;
        }

        if (!isGroup(node)) return;
        const groupMarkers = storedMarkers(node.markers);
        const nextAncestorMarkers = groupMarkers.length
            ? [...ancestorMarkers, ...groupMarkers]
            : ancestorMarkers;
        node.children.forEach((child) => walk(child, node.rounds, nextAncestorMarkers));
    };

    (day.nodes ?? []).forEach((node) => walk(node, 1, []));
    return rows;
}

/**
 * History is a snapshot boundary, not a vocabulary reference. Parse only the
 * stored envelope; marker validation and readable malformed-label fallback are
 * delegated to the shared renderer, with no live-catalogue lookup.
 */
export function parsePrescribedHistoryMarkers(value: unknown): ParsedHistoryInstructionMarkers {
    if (typeof value !== 'string' || value.length === 0) return { groups: [], prescription: [] };
    try {
        const parsed = JSON.parse(value) as { groups?: unknown; prescription?: unknown } | null;
        if (!parsed || typeof parsed !== 'object') return { groups: [], prescription: [] };
        return {
            groups: storedMarkers(parsed.groups),
            prescription: storedMarkers(parsed.prescription),
        };
    } catch {
        return { groups: [], prescription: [] };
    }
}
