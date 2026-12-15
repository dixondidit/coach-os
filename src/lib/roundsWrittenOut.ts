import { sectionSlots, type Slot } from './completionMarks';
import { EMPTY_VALUES, formatLoggedSet, formatNumber, prescriptionAt, slotDetail, type LoggedValues } from './loggedSets';
import { countPrescriptions, hoistedBlock, isGroup, orderedSides, type Group, type Prescription, type ProgramNode, type RoundDetail } from './programGroups';

/**
 * Rounds written out (issue #419, mock A of #388): a superset or circuit drawn
 * one round at a time, every set on its own line, for a client whose
 * `clients.rounds_written_out` is on. Only the drawing changes. Each line is
 * one `sectionSlots` slot, read in the same order, so a tick on a line writes
 * the Completion Mark the exercise-first Ledger writes for that set, and a
 * Logged Set lands on the same row.
 */

/** "10" or "8-12" reads as a count; "5 per side" is already a sentence. */
export const isCount = (reps: string) => /^\d+(?:\s*[-–]\s*\d+)?$/.test(reps.trim());

/** The group whose rounds the section header counts: the section itself, or the one block it wraps. */
const countedBlock = (node: ProgramNode): Group | null => {
    if (!isGroup(node)) return null;
    return hoistedBlock(node) ?? (node.rounds > 1 ? node : null);
};

/** A repeat inside a round ("3 sets per round"). A sided pair is one pass per round whatever its count (ADR 0044). */
const repeatsInsideRound = (group: Group): boolean =>
    group.children.some((child) => isGroup(child) && ((!child.sideOrder && child.rounds > 1) || repeatsInsideRound(child)));

/**
 * Does a client with the setting on read this section round by round? Only a
 * superset or circuit the section header counts: the section repeats or wraps
 * one repeating block, and that block holds two or more exercises. Straight
 * sets, one-pass sections, a side-ordered section (its own Left/Right switch
 * counts its rounds) and a block with a repeat nested inside a round keep the
 * exercise-first view.
 */
export function writesOutRounds(node: ProgramNode): boolean {
    const block = countedBlock(node);
    if (!block || (isGroup(node) && node.sideOrder)) return false;
    return countPrescriptions(block) >= 2 && !repeatsInsideRound(block);
}

/** The sub-label above a line where the side changes: a sided pair's sides, then the bilateral rows after it. */
export type SideLabel = 'Left' | 'Right' | 'Both sides';

export type WrittenLine = {
    slot: Slot;
    prescription: Prescription;
    /** What this set prescribes: a uniform row repeats, a ramp row is its round's. */
    detail: RoundDetail | undefined;
    label?: SideLabel;
};

export type WrittenRound = { round: number; lines: WrittenLine[] };

const SIDE_LABELS: Record<Slot['side'], SideLabel> = { left: 'Left', right: 'Right', '': 'Both sides' };

/** Every round of section `index` in full, one line per slot, in reading order. */
export function writtenOutRounds(node: ProgramNode, index: number): WrittenRound[] {
    const rounds = new Map<number, WrittenLine[]>();
    for (const slot of sectionSlots(node, index)) {
        // Slot paths start at the day's section index; the section is the only node here.
        const prescription = prescriptionAt({ nodes: [node] }, [0, ...slot.path.slice(1)]);
        if (!prescription) continue;
        const lines = rounds.get(slot.sectionRound) ?? [];
        const previous = lines.length ? lines[lines.length - 1].slot.side : '';
        lines.push({ slot, prescription, detail: slotDetail(prescription, slot), ...(slot.side !== previous ? { label: SIDE_LABELS[slot.side] } : {}) });
        rounds.set(slot.sectionRound, lines);
    }
    return [...rounds].map(([round, lines]) => ({ round, lines }));
}

/** The section's rest between rounds, as authored ("90s"), or empty. */
export const roundRest = (node: ProgramNode): string => countedBlock(node)?.rest?.trim() ?? '';

/**
 * The one line above the rounds: "3 rounds. Rest 90s between rounds." A block
 * with a sided pair adds the order inside each round: "In each round, the left
 * side, then the right, then both sides."
 */
export function roundsIntro(node: ProgramNode): string {
    const block = countedBlock(node);
    if (!block) return '';
    const rest = roundRest(node);
    const words = [`${block.rounds} rounds.${rest ? ` Rest ${rest} between rounds.` : ''}`];
    const sided = block.children.findIndex((child) => isGroup(child) && child.sideOrder);
    if (sided >= 0) {
        const [first, second] = orderedSides(block.children[sided] as Group);
        const bilateralAfter = block.children.slice(sided + 1).some((child) => !(isGroup(child) && child.sideOrder));
        words.push(`In each round, the ${first.toLowerCase()} side, then the ${second.toLowerCase()}${bilateralAfter ? ', then both sides' : ''}.`);
    }
    return words.join(' ');
}

/**
 * One set's words around the exercise name, which is never changed: a bare
 * count goes before it ("15 Bench Press"); reps that are not a count, or a
 * hold, follow it verbatim ("Dead Bug 8 per side", "Plank hold 0:30"); load
 * reads "@ 100#".
 */
export function lineWords(detail: RoundDetail | undefined): { count: string; after: string[]; load: string; rpe: string } {
    const reps = detail?.reps.trim() ?? '';
    const duration = detail?.duration?.trim() ?? '';
    const load = detail?.load.trim() ?? '';
    const after = [reps && !isCount(reps) ? reps : '', duration ? (reps ? `hold ${duration}` : duration) : ''].filter(Boolean);
    return {
        count: isCount(reps) ? reps : '',
        after,
        load: load && load !== '-' ? `@ ${load}` : '',
        rpe: detail?.rpe.trim() ? `RPE ${detail.rpe.trim()}` : '',
    };
}

/** What was logged on one line, reps first as the line reads: "15 × 105"; level and rpm lead: "L12 · 80 rpm · 15 × 105". */
export function formatDid(values: LoggedValues): string {
    if (values.reps === null || values.weightLb === null) return formatLoggedSet(values);
    const hold = values.holdSeconds !== null ? formatLoggedSet({ ...EMPTY_VALUES, holdSeconds: values.holdSeconds }) : '';
    const prefix = [values.level !== null ? `L${values.level}` : '', values.rpm !== null ? `${values.rpm} rpm` : ''].filter(Boolean).join(' · ');
    return `${prefix ? `${prefix} · ` : ''}${values.reps} × ${formatNumber(values.weightLb)}${hold ? ` · ${hold}` : ''}`;
}
