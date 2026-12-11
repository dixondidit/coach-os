import { hoistedBlock, isGroup, orderedSides, type Group, type Prescription, type ProgramDay, type ProgramNode } from './programGroups';

/**
 * Completion Marks — what a client ticks on a workout, saved (ADR 0045).
 *
 * The one saved fact is "this exercise, in this round, on this side, was
 * done". A round or a side is never saved on its own: ticking "Round 2 done"
 * marks every exercise in round 2, and a round reads as done when every
 * exercise in it is marked. So the dashboard, the API and Coach OS all derive
 * rounds and sides from the same rows, and a row that was never ticked is the
 * only way a set reads as missed.
 *
 * `daySlots` lists every mark a day can hold, in reading order. It mirrors how
 * the Ledger draws a day (`WeeklyManager.tsx`): the section header counts the
 * section's rounds; a side-ordered group inside a counted round is one pass of
 * both sides per round (ADR 0044); any repeating group that nothing above it
 * counts keeps its own rounds, like the supersets inside a one-pass "Strength"
 * section; and a repeat nested inside a counted round ("3 sets per round") is
 * not counted again.
 */

export type MarkSide = 'left' | 'right' | '';

export type CompletionMark = {
    /** The Prescription's `occurrenceId`, or `path:0.1.2` for plans published before it existed. */
    occurrence: string;
    /** 1-based round of whatever counts rounds above this exercise. */
    round: number;
    side: MarkSide;
};

/** A mark as saved: the client's latest state for it, and when they set it. */
export type SavedMark = CompletionMark & {
    checked: boolean;
    changedAt: string;
    /** Name of the exercise when it was marked; kept so a removed exercise still has one. */
    exerciseName?: string;
};

export type Slot = CompletionMark & {
    /** Index of the top-level node — the section — this slot sits in. */
    section: number;
    /** The section-header round this slot counts toward. */
    sectionRound: number;
    /** Child-index path of the Prescription from `day.nodes`. */
    path: number[];
    name: string;
    /** How many rounds the counter this slot belongs to has, for "round 2 of 3". */
    rounds: number;
};

export const MARK_SIDES = ['left', 'right', ''] as const;

/**
 * Workout writes name the client whose offline queue they came from (issue
 * #516). A write whose owner is not the signed-in client answers 401 with this
 * error, and the dashboard keeps it queued for its owner. A bundle from before
 * #516 names no owner; nobody can say whose its queue is, so it gets the same
 * 401, which that bundle also retries rather than drops.
 */
export const OWNER_MISMATCH = 'owner-mismatch';
export const isOwnerMismatch = (owner: string | undefined, email: string) => owner?.trim().toLowerCase() !== email;

export const markKey = ({ occurrence, round, side }: CompletionMark): string => `${occurrence}|${round}|${side}`;

export const occurrenceKeyOf = (prescription: Pick<Prescription, 'occurrenceId'>, path: number[]): string =>
    prescription.occurrenceId || `path:${path.join('.')}`;

const sideOf = (side: 'Left' | 'Right'): MarkSide => (side === 'Left' ? 'left' : 'right');

/** The rounds a section's header counts — its hoisted block's, or its own. */
export const sectionRounds = (node: ProgramNode): number => {
    const block = hoistedBlock(node);
    return block ? block.rounds : isGroup(node) ? Math.max(1, node.rounds) : 1;
};

type Context = { round: number; rounds: number; side: MarkSide; sectionRound: number; counted: boolean };

/** Every slot under `group`'s children, given the counter above it. */
export function groupSlots(group: Group, path: number[], section: number, context: Context): Slot[] {
    const slots: Slot[] = [];
    group.children.forEach((child, index) => {
        const childPath = [...path, index];
        if (!isGroup(child)) {
            slots.push({
                occurrence: occurrenceKeyOf(child, childPath),
                round: context.round,
                side: context.side,
                section,
                sectionRound: context.sectionRound,
                path: childPath,
                name: child.name,
                rounds: context.rounds,
            });
            return;
        }
        // A superset or straight set that nothing above counts counts its own rounds.
        if (!child.sideOrder && !context.counted && child.rounds > 1) {
            for (let round = 1; round <= child.rounds; round += 1) {
                slots.push(...groupSlots(child, childPath, section, { ...context, round, rounds: child.rounds, counted: true }));
            }
            return;
        }
        if (!child.sideOrder || context.side) {
            slots.push(...groupSlots(child, childPath, section, context));
            return;
        }
        // A sided group inside a counted round is one pass of both sides (ADR 0044).
        if (context.counted) {
            for (const side of orderedSides(child)) slots.push(...groupSlots(child, childPath, section, { ...context, side: sideOf(side) }));
            return;
        }
        // Nothing above counts rounds, so this group counts its own.
        const rounds = Math.max(1, child.rounds);
        for (let round = 1; round <= rounds; round += 1) {
            for (const side of orderedSides(child)) {
                slots.push(...groupSlots(child, childPath, section, { ...context, round, rounds, side: sideOf(side), counted: true }));
            }
        }
    });
    return slots;
}

/** The slots of one section, round by round. */
export function sectionSlots(node: ProgramNode, section: number): Slot[] {
    const path = [section];
    if (!isGroup(node)) {
        return [{ occurrence: occurrenceKeyOf(node, path), round: 1, side: '', section, sectionRound: 1, path, name: node.name, rounds: 1 }];
    }
    const rounds = sectionRounds(node);
    const block = hoistedBlock(node);
    const slots: Slot[] = [];
    for (let round = 1; round <= rounds; round += 1) {
        const context: Context = { round, rounds, side: '', sectionRound: round, counted: rounds > 1 };
        if (node.sideOrder) {
            for (const side of orderedSides(node)) slots.push(...groupSlots(node, path, section, { ...context, side: sideOf(side), counted: true }));
        } else if (block) {
            slots.push(...groupSlots(block, [section, 0], section, context));
        } else {
            slots.push(...groupSlots(node, path, section, context));
        }
    }
    return slots;
}

export const daySlots = (day: ProgramDay): Slot[] => (day.nodes ?? []).flatMap((node, index) => sectionSlots(node, index));

/** Is `path` inside the subtree at `prefix` (or the same node)? */
export const pathWithin = (path: number[], prefix: number[]): boolean =>
    prefix.length <= path.length && prefix.every((index, position) => path[position] === index);

/** Every slot is ticked. An empty list is not done: there is nothing to tick. */
export const allMarked = (slots: Slot[], checked: (mark: CompletionMark) => boolean): boolean =>
    slots.length > 0 && slots.every(checked);

export type DayProgressStatus = 'rest' | 'scheduled' | 'in-progress' | 'done';

/**
 * Per-day completion state for the client week strip, derived from `daySlots`
 * and the saved/in-memory Completion Marks already loaded on the page:
 * - `rest`: no scheduled session on this day
 * - `scheduled`: session exists, no current slots ticked (or 0 slots)
 * - `in-progress`: some slots ticked, not all
 * - `done`: every slot of the session ticked
 */
export function dayProgressStatus(
    day: ProgramDay | undefined,
    checked: (mark: CompletionMark) => boolean,
): DayProgressStatus {
    if (!day) return 'rest';
    const slots = daySlots(day);
    if (slots.length === 0) return 'scheduled';
    let ticked = 0;
    for (const slot of slots) if (checked(slot)) ticked += 1;
    if (ticked === 0) return 'scheduled';
    return ticked === slots.length ? 'done' : 'in-progress';
}

/** The first round of `rounds` with an unticked slot, or `rounds + 1` once all are. */
export function firstOpenRound(slots: Slot[], rounds: number, checked: (mark: CompletionMark) => boolean, roundOf: (slot: Slot) => number = (slot) => slot.round): number {
    for (let round = 1; round <= rounds; round += 1) {
        if (!allMarked(slots.filter((slot) => roundOf(slot) === round), checked)) return round;
    }
    return rounds + 1;
}

export type DayCompletion = {
    date: string;
    title: string;
    exercises: { total: number; done: number };
    rounds: { total: number; done: number };
    /** Slots not ticked, in reading order. */
    missing: Slot[];
    /** Ticked marks that no longer match the plan — the day was republished after the client started. */
    orphans: SavedMark[];
    /** The client ticked anything on this day, current or orphaned. */
    started: boolean;
    lastChangedAt: string | null;
};

/**
 * How much of a day the client ticked, for the coach. An exercise counts as
 * done when every one of its slots is ticked; a section round when every slot
 * in it is.
 */
export function dayCompletion(day: ProgramDay, saved: SavedMark[]): DayCompletion {
    const slots = daySlots(day);
    const checkedKeys = new Set(saved.filter((mark) => mark.checked).map(markKey));
    const checked = (mark: CompletionMark) => checkedKeys.has(markKey(mark));
    const slotKeys = new Set(slots.map(markKey));

    const byExercise = new Map<string, Slot[]>();
    for (const slot of slots) byExercise.set(slot.path.join('.'), [...(byExercise.get(slot.path.join('.')) ?? []), slot]);
    const exercisesDone = [...byExercise.values()].filter((group) => allMarked(group, checked)).length;

    let roundsTotal = 0;
    let roundsDone = 0;
    (day.nodes ?? []).forEach((node, section) => {
        const rounds = sectionRounds(node);
        roundsTotal += rounds;
        const inSection = slots.filter((slot) => slot.section === section);
        for (let round = 1; round <= rounds; round += 1) {
            if (allMarked(inSection.filter((slot) => slot.sectionRound === round), checked)) roundsDone += 1;
        }
    });

    const changed = saved.map((mark) => mark.changedAt).sort();
    return {
        date: day.date,
        title: day.title,
        exercises: { total: byExercise.size, done: exercisesDone },
        rounds: { total: roundsTotal, done: roundsDone },
        missing: slots.filter((slot) => !checked(slot)),
        orphans: saved.filter((mark) => mark.checked && !slotKeys.has(markKey(mark))),
        started: saved.some((mark) => mark.checked),
        lastChangedAt: changed.length ? changed[changed.length - 1] : null,
    };
}

/** "Bench Press round 3", "Copenhagen Plank right side round 2", "Plank". */
export function describeSlot(slot: Pick<Slot, 'name' | 'round' | 'rounds' | 'side'>): string {
    const side = slot.side ? ` ${slot.side} side` : '';
    const round = slot.rounds > 1 ? ` round ${slot.round}` : '';
    return `${slot.name}${side}${round}`;
}
