import type { PrescriptionMediaSnapshot } from '../../../../src/lib/prescriptionMedia';
import {
    instructionMarkerAllowsTarget,
    instructionMarkerDefinitionSchema,
    isAssignableInstructionMarker,
    snapshotInstructionMarker,
    type InstructionMarkerDefinition,
} from '../../../../src/lib/instructionMarkers';
import {
    governedRoundDetails,
    groupSequence,
    groupShape,
    isGroup,
    isGroupOfOne,
    isPrescription,
    isInsetSidedPass,
    isSidedPassAt,
    nodeAt,
    sidedPasses,
    sidedPassWords,
    type Group,
    type Prescription,
    type ProgramDay,
    type ProgramNode,
    type RoundDetail,
} from '../../../../src/lib/programGroups';

/**
 * Authoring operations over the recursive Group model (#67) — the Build
 * canvas's editing vocabulary.
 *
 * The model itself lives in root `src/lib/programGroups.ts`, because a
 * published session *is* a `ProgramDay` (#131) and both apps read it. What
 * stays here is everything that *restructures* a circuit: the split is
 * authoring / non-authoring rather than read/write, so these ~350 lines never
 * reach the client bundle. The model is re-exported so builder-side callers
 * keep importing one module.
 */

export {
    governedRoundDetails,
    groupSequence,
    groupShape,
    isGroup,
    isGroupOfOne,
    isPrescription,
    isInsetSidedPass,
    isSidedPassAt,
    nodeAt,
    sidedPasses,
    sidedPassWords,
    type Group,
    type Prescription,
    type ProgramDay,
    type ProgramNode,
    type RoundDetail,
};

export type OccurrenceIdFactory = () => string;

const defaultOccurrenceIdFactory: OccurrenceIdFactory = () => crypto.randomUUID();

// ---- Editable tree operations (#67 S4) ------------------------------------
//
// Pure, immutable operations addressed by a path of child indices from the
// day's top-level nodes. A path names a node; its parent is path.slice(0,-1).
// These are the primitives the editing UI drives — land-flat, then group.

/** Replace a parent's children array via `fn`. parentPath=[] targets day.nodes. */
function updateChildren(day: ProgramDay, parentPath: number[], fn: (children: ProgramNode[]) => ProgramNode[]): ProgramDay {
    const recurse = (nodes: ProgramNode[], path: number[]): ProgramNode[] => {
        if (path.length === 0) return fn(nodes);
        const [head, ...rest] = path;
        return nodes.map((node, i) => {
            if (i !== head || !isGroup(node)) return node;
            return { ...node, children: recurse(node.children, rest) };
        });
    };
    return { ...day, nodes: recurse(day.nodes, parentPath) };
}

export type GroupChildrenOptions = {
    /**
     * The governed marker catalogue. A wrapper's group marker can only move to
     * its Prescription when the catalogue says the marker also applies to an
     * exercise; without it, such a marker blocks the grouping.
     */
    instructionMarkerDefinitions?: readonly InstructionMarkerDefinition[];
};

type GroupingPlan =
    | { ok: true; min: number; max: number; rest?: string; members: ProgramNode[] }
    | { ok: false; reason: string | null };

const contiguousRange = (indices: number[]): { min: number; max: number } | null => {
    if (indices.length < 2) return null;
    const sorted = [...indices].sort((a, b) => a - b);
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    return max - min === sorted.length - 1 ? { min, max } : null;
};

const joinNotes = (own: string, carried: string): string => {
    if (!carried.trim() || own.trim() === carried.trim()) return own;
    return own.trim() ? `${own}\n\n${carried}` : carried;
};

/**
 * Unwrap one straight set into the Prescription a circuit will hold, carrying
 * every wrapper instruction that has an exercise-level equivalent. The wrapper's
 * rounds are deliberately replaced; its rest is decided across the selection.
 */
function unwrapStraightSet(
    wrapper: Group & { children: [Prescription] },
    definitions: readonly InstructionMarkerDefinition[] | undefined,
): { prescription: Prescription } | { reason: string } {
    const prescription = wrapper.children[0];
    const name = prescription.name || 'this exercise';
    if (wrapper.sideOrder) {
        const order = wrapper.sideOrder === 'right-left' ? 'Right then left' : 'Left then right';
        return { reason: `${name} has a side order (${order}) that only a group can carry, so it cannot join a circuit as a single exercise. Clear its side order first, or keep it as its own straight set.` };
    }
    const markers = [...(prescription.markers || [])];
    for (const marker of wrapper.markers || []) {
        if (markers.some(({ stableId }) => stableId === marker.stableId)) continue;
        const definition = definitions?.find((candidate) => candidate.stableId === marker.stableId);
        if (!definition) {
            return { reason: `The “${marker.label}” instruction on ${name} cannot be checked against the marker catalogue, so grouping would risk changing what it covers. Reload the catalogue or remove the instruction first.` };
        }
        if (!instructionMarkerAllowsTarget(definition, 'prescription')) {
            return { reason: `The “${marker.label}” instruction on ${name} only applies to a group; inside a circuit it would cover every exercise. Remove it first, or keep ${name} as its own straight set.` };
        }
        markers.push(marker);
    }
    const notes = joinNotes(prescription.notes, wrapper.notes || '');
    const carried: Prescription = { ...prescription, notes };
    if (markers.length) carried.markers = markers;
    return { prescription: carried };
}

function planGrouping(children: ProgramNode[], indices: number[], options: GroupChildrenOptions): GroupingPlan {
    const range = contiguousRange(indices);
    if (!range || range.max >= children.length) return { ok: false, reason: null };
    const selected = children.slice(range.min, range.max + 1);
    const straightSetRests = selected.filter(isGroupOfOne).map((node) => node.rest ?? '');
    const hasAuthoredRest = straightSetRests.some(Boolean);
    // A circuit has one rest between rounds. Refuse to silently pick one
    // when the selected straight sets disagree or are mixed with a nested
    // group whose recovery has a different structural meaning.
    if (hasAuthoredRest && straightSetRests.length !== selected.length) {
        return { ok: false, reason: 'A circuit has one rest between rounds, and a straight set\'s rest cannot apply to a nested group in the selection. Clear the straight set\'s rest first.' };
    }
    if (hasAuthoredRest && straightSetRests.some((rest) => rest !== straightSetRests[0])) {
        const distinct = Array.from(new Set(straightSetRests.map((rest) => rest || 'none')));
        return { ok: false, reason: `The selected straight sets have different rests (${distinct.join(', ')}). A circuit has one rest between rounds — make them match first.` };
    }
    // Forming a circuit: unwrap groups-of-one so the exercises share the new
    // group's round count (a circuit's members cycle at the circuit's rounds).
    // Real groups stay intact — grouping them is nesting.
    const members: ProgramNode[] = [];
    for (const node of selected) {
        if (!isGroupOfOne(node)) {
            members.push(node);
            continue;
        }
        const unwrapped = unwrapStraightSet(node, options.instructionMarkerDefinitions);
        if ('reason' in unwrapped) return { ok: false, reason: unwrapped.reason };
        members.push(unwrapped.prescription);
    }
    return { ok: true, ...range, ...(hasAuthoredRest ? { rest: straightSetRests[0] } : {}), members };
}

function childrenAt(day: ProgramDay, parentPath: number[]): ProgramNode[] | undefined {
    if (parentPath.length === 0) return day.nodes;
    const parent = nodeAt(day, parentPath);
    return parent && isGroup(parent) ? parent.children : undefined;
}

/**
 * Why grouping these siblings would be refused, in words the coach can act on —
 * or null when it is allowed (or simply not a groupable selection).
 */
export function groupChildrenBlocker(day: ProgramDay, parentPath: number[], indices: number[], options: GroupChildrenOptions = {}): string | null {
    const children = childrenAt(day, parentPath);
    if (!children) return null;
    const plan = planGrouping(children, indices, options);
    return plan.ok ? null : plan.reason;
}

/**
 * Wrap the contiguous `indices` under `parentPath` into a new group of `rounds`.
 * A straight set's authored instructions travel to its Prescription when they
 * mean the same thing there; when they cannot, the day is returned unchanged
 * and `groupChildrenBlocker` says why (P2-09). Occurrence identities never change.
 */
export function groupChildren(day: ProgramDay, parentPath: number[], indices: number[], rounds = 3, options: GroupChildrenOptions = {}): ProgramDay {
    const children = childrenAt(day, parentPath);
    if (!children) return day;
    const plan = planGrouping(children, indices, options);
    if (!plan.ok) return day;
    const wrapped: Group = {
        kind: 'group',
        rounds,
        ...(plan.rest ? { rest: plan.rest } : {}),
        children: plan.members,
    };
    const grouped = updateChildren(day, parentPath, (current) => [...current.slice(0, plan.min), wrapped, ...current.slice(plan.max + 1)]);
    return fitSidedPasses(grouped, [...parentPath, plan.min]);
}

/** Dissolve the group at `path`, splicing its children into its parent. */
export function ungroupAt(day: ProgramDay, path: number[]): ProgramDay {
    if (path.length === 0) return day;
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    return updateChildren(day, parentPath, (children) => {
        const target = children[index];
        if (!target || !isGroup(target)) return children;
        if (target.rest) {
            // Dissolving a simple circuit turns each member back into a straight
            // set. Copy the circuit's rounds/rest onto those new groups rather
            // than dropping authored recovery. A nested group has no lossless
            // projection, so leave that structure unchanged.
            if (target.children.some(isGroup)) return children;
            const straightSets: Group[] = target.children.map((child) => ({
                kind: 'group',
                rounds: target.rounds,
                rest: target.rest,
                children: [child],
            }));
            return [...children.slice(0, index), ...straightSets, ...children.slice(index + 1)];
        }
        // A ramp's rows are its governing group's rounds. Spliced bare into a
        // parent with a different count it would no longer match (P2-10), so it
        // keeps the dissolved group's rounds as its own straight set. Uniform
        // prescriptions are handed back bare, as they always were.
        const parent = parentPath.length ? nodeAt(day, parentPath) : undefined;
        const parentRounds = parent && isGroup(parent) ? parent.rounds : 1;
        const released = target.children.map((child): ProgramNode =>
            isPrescription(child) && !child.uniform && target.rounds !== parentRounds
                ? { kind: 'group', rounds: target.rounds, children: [child] }
                : child);
        return [...children.slice(0, index), ...released, ...children.slice(index + 1)];
    });
}

/**
 * The ramp resize rule (P2-10): a ramp holds one row per governing round.
 * Shrinking drops the trailing rounds; growing repeats the final authored
 * round, which the builder shows as ordinary editable rows so nothing is
 * hidden. A uniform prescription is one shared row and is never expanded.
 */
export function resizeRampDetails(perRound: RoundDetail[], rounds: number): RoundDetail[] {
    const count = Math.max(1, Math.floor(rounds) || 1);
    if (perRound.length >= count) return perRound.slice(0, count);
    const last = perRound[perRound.length - 1] ?? emptyDetail();
    return [...perRound, ...Array.from({ length: count - perRound.length }, () => ({ ...last }))];
}

const fitPrescription = (prescription: Prescription, rounds: number): Prescription =>
    prescription.uniform || prescription.perRound.length === rounds
        ? prescription
        : { ...prescription, perRound: resizeRampDetails(prescription.perRound, rounds) };

/**
 * Set the round count on the group at `path`, keeping the grid in range. The
 * ramps of Prescriptions directly under the group follow it; a nested group
 * owns its rounds independently, so its descendants are left alone — except a
 * side-ordered group inside a repeating block, which is one pass of both sides
 * per round of that block and stays at one round (#314).
 */
export function setRoundsAt(day: ProgramDay, path: number[], rounds: number): ProgramDay {
    if (path.length === 0) return day;
    return fitSidedPasses(withRounds(day, path, rounds), path);
}

/**
 * Hold every side-ordered group inside a repeating block, at or under `scope`,
 * at one round (ADR 0044, #314), fitting the ramps directly under it. Scoped so
 * an edit fixes what it touched and leaves the rest of the day as it was.
 */
export function fitSidedPasses(day: ProgramDay, scope: number[] = []): ProgramDay {
    return sidedPasses(day)
        .filter(({ group, path }) => group.rounds !== 1 && isPrefixOf(scope, path))
        .reduce((next, { path }) => withRounds(next, path, 1), day);
}

function withRounds(day: ProgramDay, path: number[], rounds: number): ProgramDay {
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    const next = Math.max(1, Math.floor(rounds) || 1);
    return updateChildren(day, parentPath, (children) => children.map((node, i) => {
        if (i !== index || !isGroup(node)) return node;
        return {
            ...node,
            rounds: next,
            children: node.children.map((child) => (isPrescription(child) ? fitPrescription(child, next) : child)),
        };
    }));
}

/** Set (or clear) the recovery prescribed between a group's rounds. */
export function setGroupRest(day: ProgramDay, path: number[], rest: string): ProgramDay {
    if (path.length === 0) return day;
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    return updateChildren(day, parentPath, (children) => children.map((node, i) => {
        if (i !== index || !isGroup(node)) return node;
        if (!rest) {
            const { rest: _dropped, ...withoutRest } = node;
            return withoutRest;
        }
        return { ...node, rest };
    }));
}

export function setGroupSideOrder(day: ProgramDay, path: number[], sideOrder: Group['sideOrder']): ProgramDay {
    if (path.length === 0) return day;
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    const next = updateChildren(day, parentPath, (children) => children.map((node, i) => {
        if (i !== index || !isGroup(node)) return node;
        if (!sideOrder) {
            const { sideOrder: _dropped, ...withoutSideOrder } = node;
            return withoutSideOrder;
        }
        return { ...node, sideOrder };
    }));
    return fitSidedPasses(next, path);
}

const emptyDetail = (): RoundDetail => ({ reps: '', load: '', rpe: '', duration: '' });

/**
 * Update the prescription a row points at. A row path may address a prescription
 * directly (a circuit member) or a group-of-one wrapping one (a plain exercise).
 */
function updateRowPrescription(day: ProgramDay, rowPath: number[], fn: (p: Prescription) => Prescription): ProgramDay {
    const node = nodeAt(day, rowPath);
    if (!node) return day;
    if (isPrescription(node)) {
        const parentPath = rowPath.slice(0, -1);
        const idx = rowPath[rowPath.length - 1];
        return updateChildren(day, parentPath, (ch) => ch.map((n, i) => (i === idx && isPrescription(n) ? fn(n) : n)));
    }
    if (isGroupOfOne(node)) {
        return updateChildren(day, rowPath, (ch) => (ch.length === 1 && isPrescription(ch[0]) ? [fn(ch[0])] : ch));
    }
    return day;
}

/** Assign a governed snapshot to the Prescription addressed by a Day row. */
export function assignPrescriptionInstructionMarker(
    day: ProgramDay,
    rowPath: number[],
    definition: InstructionMarkerDefinition,
    occurrenceIdFactory: OccurrenceIdFactory = defaultOccurrenceIdFactory,
): ProgramDay {
    if (!instructionMarkerDefinitionSchema.safeParse(definition).success
        || !isAssignableInstructionMarker(definition, 'prescription')) return day;
    const marker = snapshotInstructionMarker(definition);
    return updateRowPrescription(day, rowPath, (prescription) => {
        if (prescription.markers?.some(({ stableId }) => stableId === marker.stableId)) return prescription;
        return {
            ...prescription,
            occurrenceId: prescription.occurrenceId || occurrenceIdFactory(),
            markers: [...(prescription.markers || []), marker],
        };
    });
}

/** Remove one snapshot from the Prescription addressed by a Day row. */
export function removePrescriptionInstructionMarker(day: ProgramDay, rowPath: number[], stableId: string): ProgramDay {
    return updateRowPrescription(day, rowPath, (prescription) => {
        const markers = (prescription.markers || []).filter((marker) => marker.stableId !== stableId);
        if (markers.length === (prescription.markers || []).length) return prescription;
        if (markers.length) return { ...prescription, markers };
        const { markers: _removed, ...withoutMarkers } = prescription;
        return withoutMarkers;
    });
}

/** Assign a governed snapshot to a Group and identify every descendant occurrence. */
export function assignGroupInstructionMarker(
    day: ProgramDay,
    groupPath: number[],
    definition: InstructionMarkerDefinition,
    occurrenceIdFactory: OccurrenceIdFactory = defaultOccurrenceIdFactory,
): ProgramDay {
    if (groupPath.length === 0
        || !instructionMarkerDefinitionSchema.safeParse(definition).success
        || !isAssignableInstructionMarker(definition, 'group')) return day;
    const target = nodeAt(day, groupPath);
    if (!target || !isGroup(target)) return day;
    const marker = snapshotInstructionMarker(definition);
    if (target.markers?.some(({ stableId }) => stableId === marker.stableId)) return day;

    const identify = (node: ProgramNode): ProgramNode => {
        if (isPrescription(node)) {
            return node.occurrenceId ? node : { ...node, occurrenceId: occurrenceIdFactory() };
        }
        return { ...node, children: node.children.map(identify) };
    };
    const parentPath = groupPath.slice(0, -1);
    const index = groupPath[groupPath.length - 1];
    return updateChildren(day, parentPath, (children) => children.map((node, childIndex) => {
        if (childIndex !== index || !isGroup(node)) return node;
        return {
            ...node,
            markers: [...(node.markers || []), marker],
            children: node.children.map(identify),
        };
    }));
}

/** Remove one snapshot from exactly one Group; descendant identities remain stable. */
export function removeGroupInstructionMarker(day: ProgramDay, groupPath: number[], stableId: string): ProgramDay {
    if (groupPath.length === 0) return day;
    const parentPath = groupPath.slice(0, -1);
    const index = groupPath[groupPath.length - 1];
    return updateChildren(day, parentPath, (children) => children.map((node, childIndex) => {
        if (childIndex !== index || !isGroup(node)) return node;
        const markers = (node.markers || []).filter((marker) => marker.stableId !== stableId);
        if (markers.length === (node.markers || []).length) return node;
        if (markers.length) return { ...node, markers };
        const { markers: _removed, ...withoutMarkers } = node;
        return withoutMarkers;
    }));
}

/** Edit a value shared across all rounds (keeps the prescription uniform). */
export function setUniformDetail(day: ProgramDay, rowPath: number[], field: keyof RoundDetail, value: string): ProgramDay {
    return updateRowPrescription(day, rowPath, (p) => ({
        ...p, uniform: true, perRound: [{ ...(p.perRound[0] ?? emptyDetail()), [field]: value }],
    }));
}

/** Expand a uniform prescription into an editable per-round grid (a ramp). */
export function varyByRound(day: ProgramDay, rowPath: number[], rounds: number): ProgramDay {
    return updateRowPrescription(day, rowPath, (p) => {
        const base = p.perRound[0] ?? emptyDetail();
        return { ...p, uniform: false, perRound: Array.from({ length: Math.max(1, rounds) }, () => ({ ...base })) };
    });
}

/**
 * Bring a legacy ramp saved with the wrong number of rows into line with its
 * governing `rounds`, by the same rule a round-count change applies.
 */
export function fitRampToRounds(day: ProgramDay, rowPath: number[], rounds: number): ProgramDay {
    return updateRowPrescription(day, rowPath, (p) => fitPrescription(p, Math.max(1, Math.floor(rounds) || 1)));
}

/**
 * Edit one round's value in a diverged prescription. A legacy ramp shorter
 * than its rounds gains empty rows — the builder shows missing rounds empty,
 * so editing one never fills the others with values the coach did not see.
 */
export function setRoundDetail(day: ProgramDay, rowPath: number[], roundIndex: number, field: keyof RoundDetail, value: string, rounds: number): ProgramDay {
    return updateRowPrescription(day, rowPath, (p) => {
        const rows = p.perRound.length >= rounds
            ? [...p.perRound]
            : Array.from({ length: rounds }, (_, i) => ({ ...(p.perRound[i] ?? (p.uniform ? p.perRound[0] : undefined) ?? emptyDetail()) }));
        if (rows[roundIndex]) rows[roundIndex] = { ...rows[roundIndex], [field]: value };
        return { ...p, uniform: false, perRound: rows };
    });
}

/** Collapse a diverged prescription back to a single uniform row. */
export function makeUniform(day: ProgramDay, rowPath: number[]): ProgramDay {
    return updateRowPrescription(day, rowPath, (p) => ({ ...p, uniform: true, perRound: [p.perRound[0] ?? emptyDetail()] }));
}

/** Edit an exercise's cues/notes. */
export function setPrescriptionNotes(day: ProgramDay, rowPath: number[], notes: string): ProgramDay {
    return updateRowPrescription(day, rowPath, (p) => ({ ...p, notes }));
}

/** The Prescription a Day row shows: the node itself, or the one a group-of-one wraps. */
function rowPrescription(day: ProgramDay, rowPath: number[]): Prescription | undefined {
    const node = nodeAt(day, rowPath);
    if (!node) return undefined;
    if (isPrescription(node)) return node;
    return isGroupOfOne(node) ? node.children[0] : undefined;
}

/** The Prescription fields that come from the Exercise it prescribes. */
export type PrescriptionExercise = Pick<Prescription, 'exerciseStableId' | 'name' | 'demo' | 'exerciseMedia' | 'anatomyDemo'>;

/** The Library fields a Prescription is built from. */
type PrescriptionSource = {
    stableId: string | null;
    name: string;
    default_demo_url: string | null;
    exerciseMedia?: PrescriptionMediaSnapshot[];
    anatomyDemo?: Prescription['anatomyDemo'] | null;
};

const isImageUrl = (url: string) =>
    /\.(jpg|jpeg|png|gif|webp|avif|svg)$/i.test(url) || url.includes('imagedelivery.net');

/**
 * Map a Rail Exercise onto the Prescription fields it supplies. A Rail pull and
 * a swap share this, so a swapped row carries exactly what a fresh pull would.
 * The media is a snapshot: later Library edits do not reach into the plan.
 */
export function prescriptionExerciseFrom(exercise: PrescriptionSource): PrescriptionExercise {
    const media = exercise.exerciseMedia?.length ? exercise.exerciseMedia : undefined;
    const fallback = !media && exercise.default_demo_url ? exercise.default_demo_url : undefined;
    return {
        ...(exercise.stableId ? { exerciseStableId: exercise.stableId } : {}),
        name: exercise.name,
        ...(fallback ? { demo: isImageUrl(fallback) ? { images: [fallback] } : { video: fallback } } : {}),
        ...(media ? { exerciseMedia: JSON.parse(JSON.stringify(media)) as PrescriptionMediaSnapshot[] } : {}),
        ...(exercise.anatomyDemo ? { anatomyDemo: JSON.parse(JSON.stringify(exercise.anatomyDemo)) as NonNullable<Prescription['anatomyDemo']> } : {}),
    };
}

/**
 * Put a different Exercise in the row at `rowPath` (#279). The slot stays: its
 * place in the tree, its per-round grid (ramps included), notes, markers, and
 * everything on the enclosing groups. The Exercise's own fields are replaced,
 * and the old Exercise's media never lingers on the new one. The `draft` flag
 * is dropped and re-derived from the new Exercise when the day is read.
 *
 * A different Exercise is a different placement, so the row gets a new
 * occurrence identity; conversations stay with the old one. Picking an
 * Exercise with the same stable identity changes nothing, so it cannot cut a
 * row off its conversations.
 */
export function swapExerciseAt(
    day: ProgramDay,
    rowPath: number[],
    replacement: PrescriptionExercise,
    occurrenceIdFactory: OccurrenceIdFactory = defaultOccurrenceIdFactory,
): ProgramDay {
    const current = rowPrescription(day, rowPath);
    if (!current) return day;
    if (replacement.exerciseStableId && replacement.exerciseStableId === current.exerciseStableId) return day;
    return updateRowPrescription(day, rowPath, (prescription) => {
        const { exerciseStableId: _stableId, demo: _demo, exerciseMedia: _media, anatomyDemo: _anatomyDemo, draft: _draft, ...slot } = prescription;
        return {
            ...slot,
            occurrenceId: occurrenceIdFactory(),
            ...(replacement.exerciseStableId ? { exerciseStableId: replacement.exerciseStableId } : {}),
            name: replacement.name,
            ...(replacement.demo ? { demo: replacement.demo } : {}),
            ...(replacement.exerciseMedia?.length ? { exerciseMedia: replacement.exerciseMedia } : {}),
            ...(replacement.anatomyDemo ? { anatomyDemo: replacement.anatomyDemo } : {}),
        };
    });
}

/** Swap the node at `path` with its sibling `delta` positions away (±1). Works
 *  for exercises within a group and for sections at the top level. */
export function moveNode(day: ProgramDay, path: number[], delta: number): ProgramDay {
    if (path.length === 0) return day;
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    return updateChildren(day, parentPath, (children) => {
        const target = index + delta;
        if (target < 0 || target >= children.length) return children;
        const next = [...children];
        [next[index], next[target]] = [next[target], next[index]];
        return next;
    });
}

const samePath = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => b[i] === v);
const isPrefixOf = (prefix: number[], path: number[]) =>
    path.length >= prefix.length && prefix.every((v, i) => path[i] === v);

/**
 * Re-address a path to survive the removal of the node at `removed`: anything
 * that sat after it under the same parent shifts down one.
 */
function adjustForRemoval(path: number[], removed: number[]): number[] {
    const depth = removed.length - 1;
    if (path.length <= depth) return path;
    if (!samePath(removed.slice(0, depth), path.slice(0, depth))) return path;
    if (path[depth] <= removed[depth]) return path;
    const next = [...path];
    next[depth] -= 1;
    return next;
}

/**
 * Move the node at `fromPath` to `toIndex` under `toParentPath` — the general
 * case behind reordering, moving between blocks, and un-nesting (#67 §3).
 * `toParentPath` is read against the *pre-move* tree; the removal is accounted
 * for internally so callers can address the day as they see it.
 */
export function moveNodeTo(day: ProgramDay, fromPath: number[], toParentPath: number[], toIndex: number): ProgramDay {
    if (fromPath.length === 0) return day;
    const node = nodeAt(day, fromPath);
    if (!node) return day;
    // A node cannot be moved inside itself.
    if (isPrefixOf(fromPath, toParentPath)) return day;
    const target = toParentPath.length === 0 ? undefined : nodeAt(day, toParentPath);
    if (toParentPath.length > 0 && (!target || !isGroup(target))) return day;

    const fromParent = fromPath.slice(0, -1);
    const fromIndex = fromPath[fromPath.length - 1];
    const parentPath = adjustForRemoval(toParentPath, fromPath);
    let index = toIndex;
    if (samePath(parentPath, fromParent) && toIndex > fromIndex) index -= 1;

    let landed = [...parentPath, index];
    const moved = updateChildren(removeAt(day, fromPath), parentPath, (children) => {
        const at = Math.max(0, Math.min(index, children.length));
        landed = [...parentPath, at];
        return [...children.slice(0, at), node, ...children.slice(at)];
    });
    // Landing inside a repeating block makes a sided group one pass (#314).
    return fitSidedPasses(moved, landed);
}

/**
 * Lift a node out of the group it sits in, landing it just after that group.
 * Only applies inside a real group — a section's own children are already at
 * the top of a block, and top level is reserved for blocks.
 */
export function unnestAt(day: ProgramDay, path: number[]): ProgramDay {
    if (path.length < 3) return day;
    const groupPath = path.slice(0, -1);
    return moveNodeTo(day, path, groupPath.slice(0, -1), groupPath[groupPath.length - 1] + 1);
}

/** Move a node to the end of another top-level block. */
export function moveToSection(day: ProgramDay, path: number[], sectionIndex: number): ProgramDay {
    const section = day.nodes[sectionIndex];
    if (!section || !isGroup(section)) return day;
    return moveNodeTo(day, path, [sectionIndex], section.children.length);
}

// ---- Drag and drop on the Build canvas (#284) ------------------------------
//
// The canvas measures where the pointer is; these say where that lands and
// whether the drop is allowed. Moving reuses Group's rule for joining a
// circuit and Ungroup's for leaving one, so a drop never silently changes how
// many sets the client does.

/** What is being dragged: a node already on the canvas, or a new exercise from the Rail. */
export type DropSource =
    | { kind: 'node'; path: number[] }
    | { kind: 'rail'; prescription: Prescription };

/** Where a drop lands: before child `index` of the list at `parentPath`. `[]` is the list of blocks. */
export type DropTarget = { parentPath: number[]; index: number };

/**
 * A drop the coach is hovering: `label` says what it would do; a refused drop
 * carries the reason instead of a day. An allowed drop that changes nothing
 * returns the input day itself.
 */
export type DropPlan =
    | { ok: true; day: ProgramDay; label: string }
    | { ok: false; label: string; reason: string };

/**
 * Resolve a pointer to a drop target: before the first child whose vertical
 * middle is below the pointer. `childMiddles` run top to bottom.
 */
export function resolveDropTarget(parentPath: number[], childMiddles: number[], pointerY: number): DropTarget {
    return { parentPath, index: childMiddles.filter((middle) => middle < pointerY).length };
}

const blockTitle = (block: ProgramNode | undefined) => (block && isGroup(block) && block.title) || 'Block';
const circuitWord = (group: Group) => groupShape(group) === 'Straight sets' ? 'group' : groupShape(group);

/** What the coach calls the dragged thing, for the overlay and refusal reasons. */
export function dropSourceName(day: ProgramDay, source: DropSource): string {
    if (source.kind === 'rail') return source.prescription.name;
    const node = nodeAt(day, source.path);
    if (!node) return '';
    if (source.path.length === 1) return blockTitle(node);
    if (isPrescription(node)) return node.name;
    return isGroupOfOne(node) ? node.children[0].name : circuitWord(node);
}

/** Replace the node at `path` in place; no address changes. */
function replaceAt(day: ProgramDay, path: number[], node: ProgramNode): ProgramDay {
    const index = path[path.length - 1];
    return updateChildren(day, path.slice(0, -1), (children) => children.map((child, i) => i === index ? node : child));
}

/** Dropping a node just before or just after itself leaves it where it is. */
const staysPut = (from: number[], target: DropTarget) =>
    samePath(from.slice(0, -1), target.parentPath) && [from[from.length - 1], from[from.length - 1] + 1].includes(target.index);

function insertAt(day: ProgramDay, parentPath: number[], index: number, node: ProgramNode): ProgramDay {
    return updateChildren(day, parentPath, (children) => {
        const at = Math.max(0, Math.min(index, children.length));
        return [...children.slice(0, at), node, ...children.slice(at)];
    });
}

/**
 * Plan dropping `source` at `target` under the agreed rules (#284):
 * - same list: plain reorder; blocks only reorder among blocks;
 * - block to block: moves as it is, refused when the blocks' rounds differ;
 * - into a circuit: joins like Group (a straight set unwraps to the circuit's
 *   rounds), refused for Group's reasons, a different rest, a ramp of the wrong
 *   length, or a whole circuit;
 * - out of a circuit: lands as a straight set with the circuit's rounds and
 *   rest, as Ungroup does; refused from a nested group;
 * - from the Rail: a straight set ×3 in a block, a plain exercise in a circuit.
 */
export function planDrop(
    day: ProgramDay,
    source: DropSource,
    target: DropTarget,
    options: GroupChildrenOptions = {},
    occurrenceIdFactory: OccurrenceIdFactory = defaultOccurrenceIdFactory,
): DropPlan {
    const { parentPath, index } = target;
    const name = dropSourceName(day, source);
    const isBlockDrag = source.kind === 'node' && source.path.length === 1;
    if (parentPath.length === 0) {
        if (isBlockDrag) return { ok: true, day: staysPut(source.path, target) ? day : moveNodeTo(day, source.path, [], index), label: `moves ${name}` };
        return { ok: false, label: "can't move", reason: 'Only blocks sit between blocks. Drop it inside a block.' };
    }
    if (isBlockDrag) return { ok: false, label: "can't move", reason: `${name} is a block, so it only moves among blocks.` };

    const list = nodeAt(day, parentPath);
    if (!list || !isGroup(list)) return { ok: false, label: "can't move", reason: 'That is not somewhere an exercise can go.' };
    const intoBlock = parentPath.length === 1;
    const joinLabel = `joins ${circuitWord(list)} · runs ×${list.rounds}`;
    const label = intoBlock ? `into ${blockTitle(list)}` : joinLabel;
    const refuse = (reason: string): DropPlan => ({ ok: false, label: intoBlock ? "can't move" : "can't join", reason });

    if (source.kind === 'rail') {
        const prescription = source.prescription.occurrenceId
            ? source.prescription
            : { ...source.prescription, occurrenceId: occurrenceIdFactory() };
        const node: ProgramNode = intoBlock ? { kind: 'group', rounds: 3, children: [prescription] } : prescription;
        return { ok: true, day: insertAt(day, parentPath, index, node), label };
    }

    const from = source.path;
    const node = nodeAt(day, from);
    if (!node) return refuse('That exercise is no longer on the canvas.');
    if (isPrefixOf(from, parentPath)) return refuse(`${name} cannot be dropped inside itself.`);
    const fromParentPath = from.slice(0, -1);
    if (samePath(fromParentPath, parentPath)) {
        const moved = staysPut(from, target) ? day : moveNodeTo(day, from, parentPath, index);
        return { ok: true, day: moved, label: intoBlock ? label : `within ${circuitWord(list)}` };
    }

    const fromBlock = day.nodes[from[0]];
    const toBlock = day.nodes[parentPath[0]];
    const roundsOf = (block: ProgramNode | undefined) => (block && isGroup(block) ? block.rounds : 1);
    if (from[0] !== parentPath[0] && roundsOf(fromBlock) !== roundsOf(toBlock)) {
        return refuse(`${blockTitle(fromBlock)} runs ×${roundsOf(fromBlock)} and ${blockTitle(toBlock)} runs ×${roundsOf(toBlock)}, so moving ${name} would change every set count.`);
    }

    // Leaving a circuit: only a plain exercise of an un-nested circuit can, so
    // the sets it repeats are the circuit's rounds and nothing else.
    const fromCircuit = from.length >= 3 ? nodeAt(day, fromParentPath) : undefined;
    if (fromCircuit && isGroup(fromCircuit) && (!isPrescription(node) || fromParentPath.length >= 3)) {
        return refuse(`${name} repeats inside each round of the group around it, so moving it out would change how many sets it gets.`);
    }

    if (intoBlock) {
        const moving: ProgramNode = fromCircuit && isGroup(fromCircuit) && isPrescription(node)
            ? { kind: 'group', rounds: fromCircuit.rounds, ...(fromCircuit.rest ? { rest: fromCircuit.rest } : {}), children: [node] }
            : node;
        return { ok: true, day: moveNodeTo(replaceAt(day, from, moving), from, parentPath, index), label };
    }

    // Joining a circuit, as Group would have it.
    // An exercise leaving another circuit carries that circuit's rest, as it would on the way out.
    let prescription: Prescription;
    let ownRest: string | undefined;
    if (isPrescription(node)) {
        prescription = node;
        ownRest = fromCircuit && isGroup(fromCircuit) ? fromCircuit.rest : undefined;
    } else if (isGroupOfOne(node)) {
        const unwrapped = unwrapStraightSet(node, options.instructionMarkerDefinitions);
        if ('reason' in unwrapped) return refuse(unwrapped.reason);
        prescription = unwrapped.prescription;
        ownRest = node.rest;
    } else {
        return refuse(`A ${circuitWord(node)} cannot be dropped inside another group. Select both and Group them to nest one in the other.`);
    }
    if (ownRest && ownRest !== (list.rest ?? '')) {
        return refuse(`${name} rests ${ownRest} and the ${circuitWord(list)} rests ${list.rest || 'not at all'} between rounds. A circuit has one rest between rounds, so make them match first.`);
    }
    if (!prescription.uniform && prescription.perRound.length !== list.rounds) {
        return refuse(`${name} ramps over ${prescription.perRound.length} rounds and the ${circuitWord(list)} runs ${list.rounds}. Fit the ramp to ${list.rounds} rounds first.`);
    }
    return { ok: true, day: moveNodeTo(replaceAt(day, from, prescription), from, parentPath, index), label: joinLabel };
}

/** Remove the node at `path` from its parent. A circuit left with one member
 *  naturally reads as a group-of-one; an emptied section stays as an empty block. */
export function removeAt(day: ProgramDay, path: number[]): ProgramDay {
    if (path.length === 0) return day;
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    return updateChildren(day, parentPath, (children) => children.filter((_, i) => i !== index));
}

/**
 * Stamp the `draft` flag onto every prescription drawn from a library exercise
 * that is still staged in the workshop (#67 §7).
 *
 * Derived at render rather than frozen at pull time, and it *clears* the flag as
 * well as setting it — so once an exercise is solidified in the workshop the
 * highlight goes away on its own, and a stale flag that reached `groupTree`
 * through an edit is corrected the next time the day is read.
 */
export function markDraftPrescriptions(day: ProgramDay, draftStableIds: Set<string>): ProgramDay {
    if (draftStableIds.size === 0 && !hasDraftFlag(day.nodes)) return day;
    const mark = (node: ProgramNode): ProgramNode => {
        if (isGroup(node)) return { ...node, children: node.children.map(mark) };
        const isDraft = Boolean(node.exerciseStableId && draftStableIds.has(node.exerciseStableId));
        if (isDraft === Boolean(node.draft)) return node;
        if (isDraft) return { ...node, draft: true };
        const { draft, ...rest } = node;
        return rest;
    };
    return { ...day, nodes: day.nodes.map(mark) };
}

const hasDraftFlag = (nodes: ProgramNode[]): boolean =>
    nodes.some((node) => (isGroup(node) ? hasDraftFlag(node.children) : Boolean(node.draft)));

/** Append a new empty section (a titled, rounds=1 top-level group). */
export function addSection(day: ProgramDay, title = 'New Section'): ProgramDay {
    return { ...day, nodes: [...day.nodes, { kind: 'group', rounds: 1, title, children: [] }] };
}

/**
 * Set (or clear) the coach notes on the group at `path`.
 *
 * Section notes were rendered prominently long before they were authorable —
 * the flat compiler dropped them, so the only way to write one was by hand in
 * the JSON. Shipping `Group.notes` without this editor would have recreated
 * that same dead field on purpose (#131).
 */
export function setGroupNotes(day: ProgramDay, path: number[], notes: string): ProgramDay {
    if (path.length === 0) return day;
    const parentPath = path.slice(0, -1);
    const index = path[path.length - 1];
    return updateChildren(day, parentPath, (children) => children.map((node, i) => {
        if (i !== index || !isGroup(node)) return node;
        if (!notes) {
            const { notes: _dropped, ...rest } = node;
            return rest;
        }
        return { ...node, notes };
    }));
}

/** Rename the section at `sectionIndex`. */
export function renameSection(day: ProgramDay, sectionIndex: number, title: string): ProgramDay {
    return { ...day, nodes: day.nodes.map((n, i) => (i === sectionIndex && isGroup(n) ? { ...n, title } : n)) };
}

/** Deep-copy a node while giving every duplicated Prescription a new occurrence identity. */
export function copyProgramNodeWithFreshOccurrenceIds(
    node: ProgramNode,
    occurrenceIdFactory: OccurrenceIdFactory = defaultOccurrenceIdFactory,
): ProgramNode {
    const copy = JSON.parse(JSON.stringify(node)) as ProgramNode;
    const remint = (candidate: ProgramNode): ProgramNode => {
        if (isPrescription(candidate)) return { ...candidate, occurrenceId: occurrenceIdFactory() };
        return { ...candidate, children: candidate.children.map(remint) };
    };
    return remint(copy);
}

/** Append a deep copy of `node` as a new top-level block (paste a section). */
export function appendNode(
    day: ProgramDay,
    node: ProgramNode,
    occurrenceIdFactory: OccurrenceIdFactory = defaultOccurrenceIdFactory,
): ProgramDay {
    const appended = { ...day, nodes: [...day.nodes, copyProgramNodeWithFreshOccurrenceIds(node, occurrenceIdFactory)] };
    return fitSidedPasses(appended, [day.nodes.length]);
}

/** Remove the section at `sectionIndex` and everything in it. */
export function removeSection(day: ProgramDay, sectionIndex: number): ProgramDay {
    return { ...day, nodes: day.nodes.filter((_, i) => i !== sectionIndex) };
}

/**
 * Append a new exercise as a group-of-one to the last block, which is where the
 * Rail's + button puts it; dragging from the Rail places it anywhere (#284).
 * An empty day gets its first Main Set.
 */
export function appendGroupOfOne(
    day: ProgramDay,
    prescription: Prescription,
    rounds: number,
    occurrenceIdFactory: OccurrenceIdFactory = defaultOccurrenceIdFactory,
): ProgramDay {
    const occurrence = prescription.occurrenceId
        ? prescription
        : { ...prescription, occurrenceId: occurrenceIdFactory() };
    const groupOfOne: Group = { kind: 'group', rounds: Math.max(1, rounds), children: [occurrence] };
    const nodes = [...day.nodes];
    const targetIndex = nodes.findLastIndex(isGroup);
    if (targetIndex >= 0) {
        const target = nodes[targetIndex] as Group;
        nodes[targetIndex] = { ...target, children: [...target.children, groupOfOne] };
    } else {
        nodes.push({ kind: 'group', rounds: 1, title: 'Main Set', children: [groupOfOne] });
    }
    return { ...day, nodes };
}

// ---- History derivation ---------------------------------------------------

/**
 * Collapse a possibly-diverged grid to the single strings training history is
 * written in — the joined `"10→15→16"` form. This is all that survives of the
 * flat published shape: the 1100 existing history rows use it, and changing it
 * would make old and new rows mean different things side by side in the coach's
 * lookback (#131). Rounds-aware history is a separate change.
 */
export function summariseGrid(perRound: RoundDetail[]): { reps: string; load: string } {
    if (perRound.length === 0) return { reps: '', load: '' };
    const join = (key: keyof RoundDetail) => {
        const values = perRound.map((r) => r[key]).filter((v) => v !== '');
        const distinct = Array.from(new Set(values));
        return distinct.length <= 1 ? (distinct[0] ?? '') : distinct.join('→');
    };
    return { reps: join('reps'), load: join('load') };
}

// ---- The legacy shape, and the one-way conversion off it -------------------
//
// Sessions published before the grouping cutover are flat: titled sections
// holding exercises stamped with a `sets` string. Nothing writes that shape any
// more — this is the migration's converter (#141 §6.1) and the reader that lets
// a draft written before the cutover still open.

type LegacyExercise = {
    exerciseStableId?: string;
    name: string;
    // The flat schema allowed `z.union([z.string(), z.number()])` for the first
    // two, and 11 of the 555 published prescriptions took it up — so conversion
    // has to narrow them rather than assume.
    sets?: string | number;
    reps?: string | number;
    load?: string | number;
    rest?: string;
    duration?: string;
    notes?: string;
    demo?: { gif?: string; video?: string; images?: string[] };
    exerciseMedia?: PrescriptionMediaSnapshot[];
};
type LegacySection = { title?: string; notes?: string; exercises?: LegacyExercise[] };
export type LegacySession = {
    date: string;
    title: string;
    sections?: LegacySection[];
    /** Pre-cutover drafts stored the tree here, beside the flat sections. */
    groupTree?: ProgramNode[];
};

/** What a stored session can look like: the tree, or the flat shape before it. */
export type StoredSession = LegacySession & { nodes?: ProgramNode[]; notes?: string };

/** One `sets` value the fold rule had to interpret, for the migration's report. */
export type RoundsFold = {
    exercise: string;
    sets: string;
    rounds: number;
    repsBefore: string;
    repsAfter: string;
};

const LEADING_INTEGER = /^(\d+)(.*)$/;

/** Append the un-parsed remainder of `sets` to the reps it belongs with. */
function appendToReps(reps: string, extra: string): string {
    if (!extra) return reps;
    if (!reps) return extra;
    // The coach sometimes writes the same mark in both columns — production has
    // a `Δ` sitting in `sets` and `reps` alike. Carrying it across would say it
    // twice rather than say it once.
    if (reps.trim() === extra.trim()) return reps;
    return /^\w/.test(extra) ? `${reps} ${extra}` : `${reps}${extra}`;
}

/**
 * `Group.rounds` needs an integer and 30 of the published prescriptions do not
 * have one (`-`, empty, `1/side`). Every one of them already carries a
 * populated `reps`, so this is not reps typed into the wrong field — the dash is
 * the coach's own "not applicable" glyph, and `1/side` is a qualifier that
 * belongs with the reps.
 *
 * **The fold never halts.** A value nobody anticipated is folded by this rule
 * and reported, not escalated, so the migration completes unattended (#134).
 */
export function foldRounds(sets: string, reps: string): { rounds: number; reps: string; interpreted: boolean } {
    const trimmed = String(sets ?? '').trim();
    if (/^\d+$/.test(trimmed)) {
        const rounds = parseInt(trimmed, 10);
        // `0` is numeric and still not a round count — clamping it is an
        // interpretation, so it belongs in the report like any other.
        return { rounds: Math.max(1, rounds), reps, interpreted: rounds < 1 };
    }
    if (trimmed === '' || trimmed === '-') return { rounds: 1, reps, interpreted: true };
    const leading = LEADING_INTEGER.exec(trimmed);
    if (leading) {
        return { rounds: Math.max(1, parseInt(leading[1], 10)), reps: appendToReps(reps, leading[2]), interpreted: true };
    }
    return { rounds: 1, reps: appendToReps(reps, trimmed), interpreted: true };
}

function legacyExerciseToNode(ex: LegacyExercise, folds?: RoundsFold[]): Group {
    // `RoundDetail` is strings all the way down, and the publication schema now
    // says so — a number surviving into `perRound` would be rejected the next
    // time that client's plan was published.
    const repsBefore = String(ex.reps ?? '');
    const { rounds, reps, interpreted } = foldRounds(String(ex.sets ?? ''), repsBefore);
    if (interpreted && folds) {
        folds.push({ exercise: ex.name, sets: String(ex.sets ?? ''), rounds, repsBefore, repsAfter: reps });
    }
    const prescription: Prescription = {
        kind: 'prescription',
        ...(ex.exerciseStableId ? { exerciseStableId: ex.exerciseStableId } : {}),
        name: ex.name,
        perRound: [{
            reps,
            load: String(ex.load ?? ''),
            rpe: '',
            ...(ex.duration ? { duration: ex.duration } : {}),
        }],
        uniform: true,
        notes: ex.notes ?? '',
        ...(ex.demo ? { demo: ex.demo } : {}),
        ...(ex.exerciseMedia ? { exerciseMedia: ex.exerciseMedia } : {}),
    };
    // Each legacy exercise becomes a group-of-one whose round count is its sets.
    return {
        kind: 'group',
        rounds,
        ...(ex.rest ? { rest: ex.rest } : {}),
        children: [prescription],
    };
}

/**
 * Read a stored session as a `ProgramDay`. A session already holding `nodes` is
 * one; anything else is pre-cutover and lands flat — each section a titled
 * `rounds: 1` group carrying its own notes, each exercise a group-of-one.
 *
 * `folds` collects every `sets` value the fold rule had to interpret.
 */
export function sessionToDay(session: StoredSession, folds?: RoundsFold[]): ProgramDay {
    const notes = typeof session.notes === 'string' && session.notes.trim() ? { notes: session.notes } : {};
    const tree = session.nodes ?? session.groupTree;
    if (Array.isArray(tree)) return { date: session.date, title: session.title, ...notes, nodes: tree };
    const nodes: ProgramNode[] = (session.sections ?? []).map((section) => ({
        kind: 'group',
        rounds: 1,
        title: section.title ?? '',
        // Section notes are used on 113 of 472 sections and prominently
        // rendered, but the flat compiler dropped them — which is how they
        // became unauthorable in the builder (#131).
        ...(section.notes ? { notes: section.notes } : {}),
        children: (section.exercises ?? []).map((exercise) => legacyExerciseToNode(exercise, folds)),
    }));
    return { date: session.date, title: session.title, ...notes, nodes };
}
