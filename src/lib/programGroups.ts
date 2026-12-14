import type { AnatomyDemoSpec } from './anatomyDemo';
import type { PrescriptionMediaSnapshot } from './prescriptionMedia';
import type { InstructionMarkerSnapshot } from './instructionMarkers';

/**
 * The recursive Group model — the shape a published session *is* (#131).
 *
 * The coach programs circuit-first, so one recursive shape covers everything: a
 * Group carries a round count and ordered children, and a child is either an
 * Exercise Prescription or another Group. Straight sets = group-of-one,
 * superset = group-of-two, circuit = group-of-many, nesting = group-in-group.
 * Round count is always a property of the group, never the exercise — there is
 * no `sets` field anywhere on the wire.
 *
 * This module holds only what both apps need: the model, the predicates that
 * read it, and the leaf walker. The ~350 lines of editing operations that
 * restructure a circuit live in `tools/coach-os/src/lib/programGroups.ts`. The
 * boundary is authoring / non-authoring rather than read/write — the client is
 * not strictly read-only (feedback keys a message to an exercise), but nothing
 * client-side restructures a circuit, so the editing ops stay out of its bundle.
 */

/** One round's prescription — reps/load/RPE/hold duration. */
export type RoundDetail = {
    reps: string;
    load: string;
    rpe: string;
    /** Hold duration is optional so plans published before #139 remain readable. */
    duration?: string;
};

export type Prescription = {
    kind: 'prescription';
    /** Stable identity for this use of an Exercise, distinct from Exercise identity. */
    occurrenceId?: string;
    exerciseStableId?: string;
    name: string;
    /**
     * Per-round grid. When `uniform`, holds a single shared row and the
     * enclosing group's round count says how many times it repeats — as
     * authored, not expanded, because the ramp display needs that distinction
     * (#132). When diverged, holds one row per round (a ramp).
     */
    perRound: RoundDetail[];
    uniform: boolean;
    notes: string;
    demo?: { gif?: string; video?: string; images?: string[] };
    exerciseMedia?: PrescriptionMediaSnapshot[];
    anatomyDemo?: AnatomyDemoSpec;
    /** Immutable presentation snapshots copied from the governed vocabulary. */
    markers?: InstructionMarkerSnapshot[];
    /** Rail draft-exercise flag until solidified in the workshop (#67 §7). */
    draft?: boolean;
};

export type Group = {
    kind: 'group';
    /** Round count lives here, never on the exercise. */
    rounds: number;
    /** Recovery between rounds. Optional for plans published before #139. */
    rest?: string;
    /** A round is one complete bilateral pass, beginning on this side. */
    sideOrder?: 'left-right' | 'right-left';
    children: ProgramNode[];
    /** A titled top-level group is what used to be a section. */
    title?: string;
    /** Coach notes for the group — authored on the section header (#131). */
    notes?: string;
    /** Server-rendered markdown for `notes`, attached by the dashboard page. */
    notesHtml?: string;
    /** Immutable presentation snapshots copied from the governed vocabulary. */
    markers?: InstructionMarkerSnapshot[];
};

export const orderedSides = (group: Pick<Group, 'sideOrder'>): Array<'Left' | 'Right'> =>
    group.sideOrder === 'right-left' ? ['Right', 'Left'] : ['Left', 'Right'];

export type ProgramNode = Group | Prescription;

export type ProgramDay = {
    date: string;
    title: string;
    /** Optional coach note for this specific day (Markdown). */
    notes?: string;
    /** Server-rendered HTML for `notes`, attached by the dashboard page and preview loader. */
    notesHtml?: string;
    /** Top-level nodes — one section-group per section. */
    nodes: ProgramNode[];
};

export const isGroup = (node: ProgramNode): node is Group => node.kind === 'group';
export const isPrescription = (node: ProgramNode): node is Prescription => node.kind === 'prescription';

/**
 * The name a client knows a repeating group by, read off its child count:
 * one child is straight sets, two a superset, more a circuit. Derived, never
 * authored, so both apps say the same word for the same shape.
 */
export type GroupShape = 'Straight sets' | 'Superset' | 'Circuit';
export const groupShape = (group: Group): GroupShape =>
    group.children.length <= 1 ? 'Straight sets' : group.children.length === 2 ? 'Superset' : 'Circuit';

/** "A", "A and B", "A, B and C". */
export const listNames = (names: string[]): string =>
    names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/**
 * The steps of one round of a superset or circuit, in order. An exercise is a
 * step. A side-ordered child is two steps — "Left side of A and B", then
 * "right" — because inside a repeating block it is one pass of both sides per
 * round of that block, whatever its own count says (#311); a one-pass child
 * group contributes its exercises in place. A child that repeats on its own
 * has no single sentence, so the result is empty.
 */
export const groupSequence = (group: Group): string[] => {
    const steps: string[] = [];
    for (const child of group.children) {
        if (isPrescription(child)) {
            steps.push(child.name);
            continue;
        }
        if (child.children.length === 0 || !child.children.every(isPrescription)) return [];
        const names = child.children.map((grandchild) => grandchild.name);
        if (child.sideOrder && (group.rounds > 1 || child.rounds <= 1)) {
            const [first, second] = orderedSides(child);
            steps.push(`${first} side of ${listNames(names)}`, second.toLowerCase());
        } else if (!child.sideOrder && child.rounds <= 1) {
            steps.push(...names);
        } else {
            return [];
        }
    }
    return steps;
};

/**
 * A side-ordered group inside a repeating block. It is one pass of both sides
 * per round of that block, whatever its own `rounds` says (ADR 0044), so the
 * builder holds it at one round (#314).
 */
export type SidedPass = {
    group: Group;
    /** Child-index path from `day.nodes`. */
    path: number[];
    /** The nearest enclosing titled group, as `prescriptionLeaves` reports it. */
    sectionTitle: string;
};

/** Every side-ordered group with a repeating group anywhere above it, in tree order. */
export function sidedPasses(day: ProgramDay): SidedPass[] {
    const found: SidedPass[] = [];
    const walk = (nodes: ProgramNode[], parentPath: number[], repeating: boolean, sectionTitle: string): void => {
        nodes.forEach((node, index) => {
            if (!isGroup(node)) return;
            const path = [...parentPath, index];
            const title = node.title || sectionTitle;
            if (repeating && node.sideOrder) found.push({ group: node, path, sectionTitle: title });
            walk(node.children, path, repeating || node.rounds > 1, title);
        });
    };
    walk(day.nodes ?? [], [], false, '');
    return found;
}

/** Is the node at `path` a side-ordered group inside a repeating block? */
export const isSidedPassAt = (day: ProgramDay, path: number[]): boolean =>
    sidedPasses(day).some((pass) => pass.path.length === path.length && pass.path.every((step, i) => step === path[i]));

/** Does any exercise in the group change from round to round? */
export const groupRamps = (group: Group): boolean =>
    group.children.some((child) => isPrescription(child) ? !child.uniform : groupRamps(child));

/**
 * A section that is one pass over a single repeating block — the shape the
 * builder makes when a superset or straight set is the whole section. The
 * block's rounds are the section's rounds for any reader that tracks them.
 */
export const hoistedBlock = (node: ProgramNode): Group | null => {
    if (!isGroup(node) || node.rounds > 1 || node.sideOrder || node.children.length !== 1) return null;
    const child = node.children[0];
    return isGroup(child) && child.rounds > 1 && !child.sideOrder ? child : null;
};

/** Every exercise under a node, however deep. */
export const countPrescriptions = (node: ProgramNode): number =>
    isGroup(node) ? node.children.reduce((total, child) => total + countPrescriptions(child), 0) : 1;

/**
 * Does the dashboard draw the group at `path` as an inset sided pass, titled
 * with its order (ADR 0044)? This is the dashboard's rule, narrower than
 * `isSidedPassAt`, which holds any sided group under any repeating block at
 * one round: a one-pass section around more than one thing counts no rounds,
 * so a sided group in a circuit there keeps the plain "one side, then switch"
 * copy. A section header counts rounds when the section repeats or
 * wraps one repeating block, and a sided group under it is a pass, unless a
 * sided group above it already says which side the client is on.
 */
export const isInsetSidedPass = (day: ProgramDay, path: number[]): boolean => {
    const section = day.nodes[path[0]];
    if (path.length < 2 || !section || !isGroup(section)) return false;
    if (section.rounds <= 1 && !hoistedBlock(section)) return false;
    let node: ProgramNode = section;
    for (const index of path.slice(1)) {
        if (!isGroup(node) || node.sideOrder) return false;
        node = node.children[index];
        if (!node) return false;
    }
    return isGroup(node) && Boolean(node.sideOrder);
};

/**
 * What the client reads on a sided pass: a title and a sentence that names its
 * rows. One derivation, so Build and print use the dashboard's words.
 */
export const sidedPassWords = (group: Pick<Group, 'sideOrder' | 'children'>): { title: string; sentence: string } => {
    const [first, second] = orderedSides(group);
    const count = group.children.reduce((total, child) => total + countPrescriptions(child), 0);
    return {
        title: `${first}, then ${second.toLowerCase()}`,
        sentence: `Do ${count === 1 ? 'this one' : `these ${count}`} on your ${first.toLowerCase()}, then your ${second.toLowerCase()}.`,
    };
};

/** The label on the rows that follow a sided pair: both sides at once (#311). */
export const BOTH_SIDES_FOLLOW = 'Then, both sides';

/** An untitled group wrapping exactly one Prescription. */
export type StraightSetWrapper = Group & { children: [Prescription] };

/**
 * A straight set: an untitled group whose single child is a Prescription, so
 * the builder can draw it as one exercise row wearing the group's rounds.
 *
 * An untitled group whose single child is another *group* is not one — it is a
 * real nested group (removing a circuit member can leave exactly that), and
 * its rounds repeat its child's rounds independently. Every consumer that
 * collapses a wrapper into a row must ask this, never just count children.
 */
export const isGroupOfOne = (node: ProgramNode): node is StraightSetWrapper =>
    isGroup(node) && node.children.length === 1 && !node.title && isPrescription(node.children[0]);

/**
 * Was RPE authored anywhere on this prescription? An unauthored cell is an
 * empty string, so a renderer that asks this omits the column or the chip
 * rather than filling it with dashes (#132).
 */
export const hasAuthoredRpe = (prescription: Prescription): boolean =>
    prescription.perRound.some((detail) => detail.rpe !== '');

/** Was a hold duration authored anywhere on this prescription? */
export const hasAuthoredDuration = (prescription: Prescription): boolean =>
    prescription.perRound.some((detail) => Boolean(detail.duration));

/**
 * The detail a prescription prescribes for each of its governing group's
 * `rounds` — exactly that many entries, never more (P2-10). A uniform row
 * repeats; a ramp round with no saved detail is `undefined`, which readers draw
 * as a dash rather than inventing a value. Legacy plans may hold a ramp longer
 * or shorter than its rounds; publication now refuses that shape.
 */
export function governedRoundDetails(prescription: Prescription, rounds: number): Array<RoundDetail | undefined> {
    const count = Math.max(1, Math.floor(rounds) || 1);
    if (prescription.uniform) return Array.from({ length: count }, () => prescription.perRound[0]);
    return Array.from({ length: count }, (_, index) => prescription.perRound[index]);
}

/** A ramp whose saved rows disagree with the round count of the group governing it. */
export type RampRoundMismatch = {
    date: string;
    name: string;
    occurrenceId?: string;
    path: number[];
    sectionTitle: string;
    rows: number;
    rounds: number;
};

/** Every governed ramp in the day whose row count differs from its group's rounds. */
export function rampRoundMismatches(day: ProgramDay): RampRoundMismatch[] {
    return prescriptionLeaves(day)
        .filter(({ prescription, rounds }) => !prescription.uniform && prescription.perRound.length !== rounds)
        .map(({ prescription, rounds, path, sectionTitle }) => ({
            date: day.date,
            name: prescription.name,
            ...(prescription.occurrenceId ? { occurrenceId: prescription.occurrenceId } : {}),
            path,
            sectionTitle,
            rows: prescription.perRound.length,
            rounds,
        }));
}

/** Read the node at `path`, or undefined. */
export function nodeAt(day: ProgramDay, path: number[]): ProgramNode | undefined {
    let nodes: ProgramNode[] = day.nodes;
    let node: ProgramNode | undefined;
    for (const index of path) {
        node = nodes[index];
        if (!node) return undefined;
        nodes = isGroup(node) ? node.children : [];
    }
    return node;
}

/**
 * Every prescription in the tree, in order, with the round count that governs
 * it — what publication used to stamp onto each exercise as `sets`.
 */
export type PrescriptionLeaf = {
    prescription: Prescription;
    /** The enclosing group's round count. */
    rounds: number;
    /** Child-index path from `day.nodes`. Positional, not stable across republish. */
    path: number[];
    /** The nearest enclosing titled group — the section an occurrence sits in. */
    sectionTitle: string;
};

/**
 * The single traversal every non-rendering consumer shares. The renderers
 * cannot use it — drawing a rail or a print grid is recursion over the tree,
 * not iteration over a flat list — so they consume the model and predicates
 * above instead, and the guarantee that all three agree is asserted at the
 * exits rather than by a shared call (#134).
 */
export function prescriptionLeaves(day: ProgramDay): PrescriptionLeaf[] {
    const leaves: PrescriptionLeaf[] = [];
    const walk = (node: ProgramNode, path: number[], rounds: number, sectionTitle: string): void => {
        if (isPrescription(node)) {
            leaves.push({ prescription: node, rounds, path, sectionTitle });
            return;
        }
        const title = node.title || sectionTitle;
        node.children.forEach((child, index) => walk(child, [...path, index], node.rounds, title));
    };
    (day.nodes ?? []).forEach((node, index) => walk(node, [index], 1, ''));
    return leaves;
}

/** Rebuild the tree, replacing each prescription with `fn`'s result. */
export function mapPrescriptions(day: ProgramDay, fn: (leaf: PrescriptionLeaf) => Prescription): ProgramDay {
    const walk = (node: ProgramNode, path: number[], rounds: number, sectionTitle: string): ProgramNode => {
        if (isPrescription(node)) return fn({ prescription: node, rounds, path, sectionTitle });
        const title = node.title || sectionTitle;
        return { ...node, children: node.children.map((child, index) => walk(child, [...path, index], node.rounds, title)) };
    };
    return { ...day, nodes: (day.nodes ?? []).map((node, index) => walk(node, [index], 1, '')) };
}
