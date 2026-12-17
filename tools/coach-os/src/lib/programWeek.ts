import {
    copyProgramNodeWithFreshOccurrenceIds,
    fitSidedPasses,
    isGroup,
    isGroupOfOne,
    isPrescription,
    type OccurrenceIdFactory,
    type Prescription,
    type ProgramDay,
    type ProgramNode,
} from './programGroups';
import type { InstructionMarkerSnapshot } from '../../../../src/lib/instructionMarkers';

/**
 * Week-level reading and arranging (#67 S5).
 *
 * "Granularity reduces as we zoom out": the Week view is read-and-arrange, not
 * compose. It needs two pure things — a *compact* projection of a day (block
 * titles, exercise names and targets) and the cross-day
 * choreography that stamps a dated shape onto other dates. Detail editing stays
 * in the Day view, so nothing here reaches inside a prescription.
 *
 * Days are addressed by date (the calendar-anchored spine), never by index, so
 * an op is safe to apply to whatever Mon–Sun window is on screen.
 */

// ---- The compact projection ----------------------------------------------

/**
 * One line of a day-column. The tree is flattened to depth-tagged rows because
 * a column is read top-to-bottom at a glance — a bracket row carries the group's
 * round-pill, and the exercises it covers follow it one level in.
 */
export type WeekRow =
    | { kind: 'bracket'; depth: number; rounds: number; nested: boolean; markers?: InstructionMarkerSnapshot[] }
    | { kind: 'exercise'; depth: number; rounds: number; target?: string; name: string; draft: boolean; ramp: boolean; hasDemo: boolean; hasAnatomy?: boolean; groupMarkers?: InstructionMarkerSnapshot[]; markers?: InstructionMarkerSnapshot[] };

export type WeekBlock = { title: string; rows: WeekRow[]; markers?: InstructionMarkerSnapshot[] };

export type DaySummary = {
    date: string;
    title: string;
    blocks: WeekBlock[];
    /** Week-shape/balance signals — how loaded a day reads against its neighbours. */
    exerciseCount: number;
    groupCount: number;
    isEmpty: boolean;
};

const hasDemo = (p: Prescription): boolean =>
    Boolean(p.exerciseMedia?.length || p.demo?.video || p.demo?.images?.length || p.anatomyDemo?.motionId);

function rowsFor(
    node: ProgramNode,
    depth: number,
    inheritedRounds: number,
    collapsedGroupMarkers: InstructionMarkerSnapshot[] = [],
): WeekRow[] {
    if (isPrescription(node)) {
        const first = node.perRound[0];
        const target = node.uniform && (first?.reps || first?.duration);
        return [{
            ...(target ? { target } : {}),
            kind: 'exercise', depth, rounds: inheritedRounds, name: node.name,
            draft: Boolean(node.draft), ramp: !node.uniform, hasDemo: hasDemo(node),
            ...(node.anatomyDemo?.motionId ? { hasAnatomy: true } : {}),
            ...(collapsedGroupMarkers.length ? { groupMarkers: collapsedGroupMarkers } : {}),
            ...(node.markers?.length ? { markers: node.markers } : {}),
        }];
    }
    // A group-of-one is a plain exercise wearing its own round count — no bracket.
    if (isGroupOfOne(node)) {
        return rowsFor(node.children[0], depth, node.rounds, [...collapsedGroupMarkers, ...(node.markers || [])]);
    }
    return [
        {
            kind: 'bracket', depth, rounds: node.rounds, nested: depth > 0,
            ...(node.markers?.length ? { markers: node.markers } : {}),
        },
        ...node.children.flatMap((child) => rowsFor(child, depth + 1, node.rounds)),
    ];
}

/** Project a day into the compact shape a week-column renders. */
export function summariseDay(day: ProgramDay): DaySummary {
    const blocks: WeekBlock[] = day.nodes.map((node, index) => ({
        title: isGroup(node) && node.title ? node.title : `Block ${index + 1}`,
        ...(isGroup(node) && node.markers?.length ? { markers: node.markers } : {}),
        rows: isGroup(node)
            ? node.children.flatMap((child) => rowsFor(child, 0, node.rounds))
            : rowsFor(node, 0, 1),
    }));
    const rows = blocks.flatMap((b) => b.rows);
    return {
        date: day.date,
        title: day.title,
        blocks,
        exerciseCount: rows.filter((r) => r.kind === 'exercise').length,
        groupCount: rows.filter((r) => r.kind === 'bracket').length,
        isEmpty: rows.length === 0,
    };
}

// ---- Cross-day arrange ----------------------------------------------------

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** Derive the generated day title without letting the host timezone shift a date-only value. */
function defaultWorkoutTitle(date: string): string | undefined {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
    const parsed = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return undefined;
    return `${WEEKDAYS[parsed.getUTCDay()]} Workout`;
}

/**
 * Deep-copy a day onto a destination date. Copy/paste rewrites a title only
 * when it is the source date's exact, case-sensitive generated default; custom
 * titles remain first-class authored content.
 */
export function copyDayForDate(
    source: ProgramDay,
    destinationDate: string,
    occurrenceIdFactory?: OccurrenceIdFactory,
): ProgramDay {
    const sourceDefault = defaultWorkoutTitle(source.date);
    const destinationDefault = defaultWorkoutTitle(destinationDate);
    const title = sourceDefault && destinationDefault && source.title === sourceDefault
        ? destinationDefault
        : source.title;
    // A copy is a new workout, so a sided group inside a repeating block lands
    // at one pass per round rather than carrying an older count forward (#314).
    return fitSidedPasses({
        ...source,
        date: destinationDate,
        title,
        nodes: source.nodes.map((node) => copyProgramNodeWithFreshOccurrenceIds(node, occurrenceIdFactory)),
    });
}

const findDay = (days: ProgramDay[], date: string): ProgramDay | undefined =>
    days.find((d) => d.date === date);

/**
 * Stamp the shape of `fromDate` onto `toDate`. The target keeps its own date —
 * a copied day is a shape, and the date is the spine it lands on.
 */
export function copyDayOnto(
    days: ProgramDay[],
    fromDate: string,
    toDate: string,
    occurrenceIdFactory?: OccurrenceIdFactory,
): ProgramDay[] {
    const source = findDay(days, fromDate);
    if (!source || fromDate === toDate || !findDay(days, toDate)) return days;
    return days.map((day) => (day.date === toDate
        ? copyDayForDate(source, day.date, occurrenceIdFactory)
        : day));
}

/** Empty a day. Pass `title` to reset the header too (a cleared day's default). */
export function clearDay(days: ProgramDay[], date: string, title?: string): ProgramDay[] {
    if (!findDay(days, date)) return days;
    return days.map((day) => (day.date === date
        ? { date: day.date, title: title ?? day.title, nodes: [] }
        : day));
}

/** Copy then clear the source — the day moves to another date within the week. */
export function moveDayOnto(days: ProgramDay[], fromDate: string, toDate: string, clearedTitle?: string): ProgramDay[] {
    const source = findDay(days, fromDate);
    if (fromDate === toDate || !source || !findDay(days, toDate)) return days;
    const moved = days.map((day) => (day.date === toDate
        ? { ...clone(source), date: day.date }
        : day));
    return clearDay(moved, fromDate, clearedTitle);
}

/** Swap two days' shapes (titles and day notes travel with them). */
export function swapDays(days: ProgramDay[], aDate: string, bDate: string): ProgramDay[] {
    const a = findDay(days, aDate);
    const b = findDay(days, bDate);
    if (!a || !b || aDate === bDate) return days;
    return days.map((day) => {
        if (day.date === aDate) return { date: day.date, title: b.title, ...(b.notes ? { notes: b.notes } : {}), nodes: clone(b.nodes) };
        if (day.date === bDate) return { date: day.date, title: a.title, ...(a.notes ? { notes: a.notes } : {}), nodes: clone(a.nodes) };
        return day;
    });
}
