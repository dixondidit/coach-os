import { markKey, occurrenceKeyOf, type CompletionMark, type MarkSide } from './completionMarks';
import { isEmptyValues, topSet, type LoggedSetRecord, type LoggedValues } from './loggedSets';
import { normalizePrescriptionName } from './prescriptionResolution';
import { prescriptionLeaves, type ProgramDay } from './programGroups';

/**
 * Client Progress: what a client's Completion Marks (ADR 0045) and Logged Sets
 * (ADR 0046) say over weeks and months (issue #464). Pure, and shared by Coach
 * OS and the client dashboard.
 *
 * It answers the two questions the saved rows can answer honestly:
 *
 * 1. On which days did the client record work? `consistencyGrid`.
 * 2. What load, reps, hold or level did they log for an exercise?
 *    `exerciseProgress` and `trendSeries`.
 *
 * Everything starts from `recordedSets`, which turns the two tables into one
 * list with one entry per set, so a set that was both ticked and logged is
 * counted once. Use it first and pass its result to the others.
 *
 * Nothing here measures work against the plan. Only the latest published copy
 * of a plan is kept, so a missed session, a completion percentage or a
 * prescribed line could not be told apart from a plan that changed. A day with
 * no rows is a day with nothing recorded, never a missed one.
 */

/** A Completion Mark with its workout date, as `workout_checks` holds it. */
export type DatedMark = CompletionMark & {
    /** Workout date, YYYY-MM-DD. */
    date: string;
    checked: boolean;
    /** The exercise's name when it was marked. */
    exerciseName: string;
};

/** One set the client recorded as done. */
export type RecordedSet = CompletionMark & {
    date: string;
    exerciseName: string;
    /** Null when neither a Logged Set on this occurrence nor the published plan names the Exercise. */
    exerciseStableId: string | null;
    /** The numbers logged for this set, or null when it was only ticked. */
    values: LoggedValues | null;
};

const datedKey = (set: CompletionMark & { date: string }): string => `${set.date}|${markKey(set)}`;
const occurrenceOn = (set: { date: string; occurrence: string }): string => `${set.date}|${set.occurrence}`;

const valuesOf = ({ weightLb, reps, holdSeconds, level, rpm }: LoggedValues): LoggedValues => ({ weightLb, reps, holdSeconds, level, rpm });

/**
 * Every set the client recorded, once each, oldest first.
 *
 * - A set is recorded when its mark is ticked or its Logged Set has numbers,
 *   as the Day Ledger reads it. Both together are still one set.
 * - An unticked mark with no numbers is not recorded work. Numbers left on an
 *   unticked set (ADR 0046 keeps them) still count, once.
 * - A cleared Logged Set (all numbers empty) adds nothing.
 * - A value logged for a whole exercise arrives as one row per set it covers,
 *   so it is that many sets on one day.
 *
 * `publishedDays` is only read to name the Exercise of a set that was ticked
 * and never logged.
 */
export function recordedSets(marks: DatedMark[], logged: LoggedSetRecord[], publishedDays: ProgramDay[] = []): RecordedSet[] {
    const stableIds = new Map<string, string>();
    for (const day of publishedDays) {
        for (const leaf of prescriptionLeaves(day)) {
            const id = leaf.prescription.exerciseStableId;
            if (id) stableIds.set(occurrenceOn({ date: day.date, occurrence: occurrenceKeyOf(leaf.prescription, leaf.path) }), id);
        }
    }
    // A cleared Logged Set still knows which Exercise its occurrence is.
    for (const record of logged) if (record.exerciseStableId) stableIds.set(occurrenceOn(record), record.exerciseStableId);

    const sets = new Map<string, RecordedSet>();
    for (const mark of marks) {
        if (!mark.checked) continue;
        sets.set(datedKey(mark), {
            date: mark.date,
            occurrence: mark.occurrence,
            round: mark.round,
            side: mark.side,
            exerciseName: mark.exerciseName,
            exerciseStableId: stableIds.get(occurrenceOn(mark)) ?? null,
            values: null,
        });
    }
    for (const log of logged) {
        if (isEmptyValues(log)) continue;
        sets.set(datedKey(log), {
            date: log.date,
            occurrence: log.occurrence,
            round: log.round,
            side: log.side,
            exerciseName: log.exerciseName,
            exerciseStableId: stableIds.get(occurrenceOn(log)) ?? null,
            values: valuesOf(log),
        });
    }
    return [...sets.values()].sort(byDateThenSlot);
}

const SIDE_RANK: Record<MarkSide, number> = { left: 0, right: 1, '': 2 };

const byDateThenSlot = (a: RecordedSet, b: RecordedSet): number =>
    a.date.localeCompare(b.date) || a.occurrence.localeCompare(b.occurrence) || a.round - b.round || SIDE_RANK[a.side] - SIDE_RANK[b.side];

// ---------------------------------------------------------------------------
// Question 1: on which days did the client record work?

const DAY_MS = 86_400_000;

const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The Monday on or before `date`. Weeks run Monday to Sunday, as Build's do. */
export const weekStartOf = (date: string): string => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));

/** How many weeks the grid shows unless asked otherwise. */
export const GRID_WEEKS = 12;

export type GridDay = {
    date: string;
    /** Sets recorded that day, ticked or logged, each once. */
    sets: number;
    /** How many of those sets have logged numbers. */
    loggedSets: number;
    /** Exercises with at least one recorded set that day. */
    exercises: number;
    /** After `today`: nothing could be recorded yet. */
    future: boolean;
};

export type GridWeek = {
    /** The week's Monday. */
    weekStart: string;
    /** Monday to Sunday. */
    days: GridDay[];
    /** Days in the week with any recorded set. */
    activeDays: number;
};

/**
 * `weeks` whole weeks ending with the one `today` is in, oldest first. A day
 * with no recorded set has zeros; it says nothing about whether a workout was
 * planned.
 */
export function consistencyGrid(recorded: RecordedSet[], today: string, weeks = GRID_WEEKS): GridWeek[] {
    const byDate = new Map<string, RecordedSet[]>();
    for (const set of recorded) byDate.set(set.date, [...(byDate.get(set.date) ?? []), set]);

    const lastWeek = weekStartOf(today);
    const grid: GridWeek[] = [];
    for (let back = Math.max(1, weeks) - 1; back >= 0; back -= 1) {
        const weekStart = addDays(lastWeek, -7 * back);
        const days = Array.from({ length: 7 }, (_, index): GridDay => {
            const date = addDays(weekStart, index);
            const sets = date > today ? [] : byDate.get(date) ?? [];
            return {
                date,
                sets: sets.length,
                loggedSets: sets.filter((set) => set.values !== null).length,
                exercises: new Set(sets.map((set) => set.occurrence)).size,
                future: date > today,
            };
        });
        grid.push({ weekStart, days, activeDays: days.filter((day) => day.sets > 0).length });
    }
    return grid;
}

// ---------------------------------------------------------------------------
// Question 2: what did they log for an exercise?

export type TrendMetric = 'weightLb' | 'reps' | 'holdSeconds' | 'level' | 'rpm';

export const TREND_METRICS = ['weightLb', 'reps', 'holdSeconds', 'level', 'rpm'] as const satisfies readonly TrendMetric[];

/** The unit each number is in. A series is always one metric, so one unit. */
export const METRIC_UNITS: Record<TrendMetric, string> = { weightLb: 'lb', reps: 'reps', holdSeconds: 's', level: 'level', rpm: 'rpm' };

/** One exercise on one day on one side. */
export type ExerciseSession = {
    date: string;
    hasWorkout?: boolean;
    side: MarkSide;
    /** The numbers logged for each set, in round order. Empty when the sets were only ticked. */
    sets: LoggedValues[];
    /** The heaviest logged set (`topSet`), or null when nothing was logged. */
    top: LoggedValues | null;
};

export type ExerciseProgress = {
    /** `id:<exerciseStableId>`, or `name:<normalized name>` when no Exercise is known. */
    key: string;
    exerciseStableId: string | null;
    /** The name it was last recorded under. */
    name: string;
    /** Every day and side it was recorded on, oldest first, ticked-only days included. */
    sessions: ExerciseSession[];
    /** Days with at least one logged number. */
    loggedDays: number;
    lastLoggedDate: string;
    /** The numbers ever logged for it, in `TREND_METRICS` order. */
    metrics: TrendMetric[];
    /** The sides it has logged numbers on: left, right, then '' for both at once. */
    sides: MarkSide[];
};

/**
 * Every exercise the client has logged numbers for, the most recently logged
 * first. Sets are grouped by Exercise, not by Prescription Occurrence, because
 * every workout has new occurrences. A set with no Exercise id joins the
 * Exercise its name was logged under elsewhere, unless that name was logged
 * under two Exercises, and otherwise groups by name.
 * An exercise that was only ever ticked is left out: it has nothing to graph.
 */
export function exerciseProgress(recorded: RecordedSet[]): ExerciseProgress[] {
    // A name stands for an Exercise only while every id logged under it agrees.
    const idByName = new Map<string, string | null>();
    for (const set of recorded) {
        if (!set.exerciseStableId) continue;
        const name = normalizePrescriptionName(set.exerciseName);
        idByName.set(name, idByName.has(name) && idByName.get(name) !== set.exerciseStableId ? null : set.exerciseStableId);
    }

    const groups = new Map<string, RecordedSet[]>();
    for (const set of recorded) {
        const name = normalizePrescriptionName(set.exerciseName);
        const id = set.exerciseStableId ?? idByName.get(name) ?? null;
        const key = id ? `id:${id}` : `name:${name}`;
        groups.set(key, [...(groups.get(key) ?? []), set]);
    }

    const exercises: ExerciseProgress[] = [];
    for (const [key, sets] of groups) {
        const logged = sets.filter((set) => set.values !== null);
        if (logged.length === 0) continue;

        const bySession = new Map<string, RecordedSet[]>();
        for (const set of sets) bySession.set(`${set.date}|${set.side}`, [...(bySession.get(`${set.date}|${set.side}`) ?? []), set]);
        const sessions = [...bySession.values()].map((group): ExerciseSession => {
            const values = group.flatMap((set) => (set.values ? [set.values] : []));
            return { date: group[0].date, side: group[0].side, sets: values, top: topSet(values) };
        }).sort((a, b) => a.date.localeCompare(b.date) || SIDE_RANK[a.side] - SIDE_RANK[b.side]);

        const last = sets[sets.length - 1];
        exercises.push({
            key,
            exerciseStableId: key.startsWith('id:') ? key.slice(3) : null,
            name: last.exerciseName.trim(),
            sessions,
            loggedDays: new Set(logged.map((set) => set.date)).size,
            lastLoggedDate: logged[logged.length - 1].date,
            metrics: TREND_METRICS.filter((metric) => logged.some((set) => set.values?.[metric] != null)),
            sides: (['left', 'right', ''] as const).filter((side) => logged.some((set) => set.side === side)),
        });
    }
    return exercises.sort((a, b) => b.lastLoggedDate.localeCompare(a.lastLoggedDate) || b.loggedDays - a.loggedDays || a.name.localeCompare(b.name));
}

export type TrendPoint = {
    date: string;
    /**
     * The top set's number that day. Null when the exercise was recorded that
     * day and its top set has no such number: a gap, which a graph must leave
     * open and never draw across.
     */
    value: number | null;
    /** Every set's number that day, in round order. */
    sets: number[];
};

export type TrendSeries = {
    metric: TrendMetric;
    unit: string;
    /** Left and right are separate series; '' is work done on both sides at once. */
    side: MarkSide;
    points: TrendPoint[];
};

/**
 * One series per number and side the exercise has logged, each with a point
 * for every day it was recorded on that side. Days it was not recorded at all
 * are not points; days it was recorded without the number are null points. A
 * series whose every point is null still exists when some set logged the
 * number: its `sets` hold what was logged.
 */
export function trendSeries(exercise: ExerciseProgress): TrendSeries[] {
    const series: TrendSeries[] = [];
    for (const metric of exercise.metrics) {
        for (const side of exercise.sides) {
            const points = exercise.sessions.filter((session) => session.side === side).map((session): TrendPoint => {
                const sets = session.sets.flatMap((set) => {
                    const value = set[metric];
                    return value === null ? [] : [value];
                });
                return { date: session.date, value: session.top?.[metric] ?? null, sets };
            });
            if (points.some((point) => point.sets.length > 0)) series.push({ metric, unit: METRIC_UNITS[metric], side, points });
        }
    }
    return series;
}
