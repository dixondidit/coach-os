import { exerciseProgress, METRIC_UNITS, TREND_METRICS, weekStartOf, type ExerciseProgress, type RecordedSet, type TrendMetric, type TrendSeries } from './clientProgress';
import type { ClientRun } from './clientRuns';
import type { MarkSide } from './completionMarks';
import { formatHold, formatLoggedSet, formatNumber, type LoggedValues } from './loggedSets';
import { isAtCap } from './progressChart';

/**
 * The client's own Progress page (issue #466): what they did, as totals, a
 * bar per week and a list of moments, newest first. Pure, built from
 * `recordedSets` (ADRs 0045 and 0046) on the server for both the dashboard
 * and Coach OS's Dashboard Preview, so the browser never receives raw rows.
 *
 * Everything here counts up. A week with no workouts is a short bar, never a
 * missed one; nothing is compared with the plan; a moment is only ever a
 * first, a round-number workout, or a new heaviest (or most reps, longest
 * hold, highest level).
 */

/** An exercise a moment names, keyed as `exerciseProgress` keys it so the page can open it. */
export type MomentExercise = { key: string; name: string };

export type Moment =
    | { kind: 'first-workout'; date: string }
    /** The `count`th day with work recorded: 5, 10, 25, 50, 100, then every 50. */
    | { kind: 'workout-count'; date: string; count: number }
    /** Exercises given numbers for the first time that day. `firstEver` when it is the first day any number was logged. */
    | { kind: 'first-numbers'; date: string; exercises: MomentExercise[]; firstEver: boolean }
    /**
     * A new best on the exercise's lead metric: more than every earlier day on
     * that side. `sides` is ['left', 'right'] when both sides reached the same
     * value together. `set` is the set that did it.
     */
    | { kind: 'best'; date: string; exercise: MomentExercise; metric: TrendMetric; value: number; gain: number; sides: MarkSide[]; set: LoggedValues };

export type WeekBar = { weekStart: string; workouts: number };

/** One line of the Progress exercise index: enough to sort, filter, preview best, and open it. Its days load on demand (`clientExerciseProgress`). */
export type ExerciseIndexEntry = Pick<ExerciseProgress, 'key' | 'name' | 'loggedDays'> & {
    lastLoggedDate: string | null;
    bestLabel: string | null;
};

export type ClientProgressSummary = {
    /** The client's today, YYYY-MM-DD. Nothing after it is counted. */
    today: string;
    /** The first day with work recorded, or null before any. */
    since: string | null;
    /** Days with work recorded. */
    workouts: number;
    /** Sets recorded, ticked or logged, each once. */
    sets: number;
    /** From the first recorded week (at most `WEEK_BARS` back) to this week, oldest first. */
    weeks: WeekBar[];
    moments: Moment[];
    /** Every exercise with logged numbers, without its days: the page fetches one when the client opens it (#524 L9). */
    exercises: ExerciseIndexEntry[];
    /** Logged runs up to `today`, newest first (#570, ADR 0054). */
    runs?: ClientRun[];
};

export const WEEK_BARS = 8;

const DAY_MS = 86_400_000;
const addDays = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** 5, 10, 25, 50, 100, 150, 200 … */
export const isWorkoutMilestone = (count: number): boolean => [5, 10, 25, 50].includes(count) || (count >= 100 && count % 50 === 0);

/**
 * The number a best and a line are measured by: weight, then reps, hold and
 * level, the first logged below the Log sheet's cap on at least half as many
 * days as the most-logged one, and on two days unless it is the most-logged.
 * One day with a vest does not turn push-ups into a weight exercise; one typo
 * day does not turn a press into a reps one.
 */
export function leadMetric(exercise: ExerciseProgress): TrendMetric | null {
    const days = new Map(TREND_METRICS.map((metric) => [metric, new Set(exercise.sessions
        .filter((session) => session.sets.some((set) => set[metric] !== null && !isAtCap(metric, set[metric]!)))
        .map((session) => session.date)).size]));
    const most = Math.max(...days.values());
    return most === 0 ? null : TREND_METRICS.find((metric) => {
        const count = days.get(metric)!;
        return count * 2 >= most && (count >= 2 || count === most);
    }) ?? null;
}

/**
 * The set with the most of `metric` that day, below the cap; for weight, the
 * most reps at that weight. Null when no set has it below the cap.
 */
export function bestSet(sets: LoggedValues[], metric: TrendMetric): LoggedValues | null {
    let best: LoggedValues | null = null;
    for (const set of sets) {
        const value = set[metric];
        // A value at the Log sheet's cap is almost always a slipped stepper; it is never a best.
        if (value === null || isAtCap(metric, value)) continue;
        const current = best?.[metric] ?? null;
        const reps = (one: LoggedValues | null) => (one?.reps != null && !isAtCap('reps', one.reps) ? one.reps : 0);
        if (current === null || value > current || (value === current && reps(set) > reps(best))) best = set;
    }
    return best;
}

function bestsOf(exercise: ExerciseProgress): Moment[] {
    const metric = leadMetric(exercise);
    if (!metric) return [];
    const named: MomentExercise = { key: exercise.key, name: exercise.name };
    const perSide: Array<Extract<Moment, { kind: 'best' }>> = [];
    for (const side of exercise.sides) {
        let previous: number | null = null;
        for (const session of exercise.sessions.filter((one) => one.side === side)) {
            const set = bestSet(session.sets, metric);
            const value = set?.[metric] ?? null;
            if (set === null || value === null) continue;
            if (previous !== null && value > previous) {
                perSide.push({ kind: 'best', date: session.date, exercise: named, metric, value, gain: value - previous, sides: [side], set });
            }
            previous = Math.max(previous ?? value, value);
        }
    }
    // Left and right reaching the same best on the same day read as one moment.
    const merged: Moment[] = [];
    for (const moment of perSide) {
        const twin = moment.sides[0] === 'right' && merged.find((other): other is Extract<Moment, { kind: 'best' }> => other.kind === 'best' && other.date === moment.date
            && other.sides.length === 1 && other.sides[0] === 'left' && other.value === moment.value && other.gain === moment.gain && other.set.reps === moment.set.reps);
        if (twin) twin.sides = [...twin.sides, ...moment.sides];
        else merged.push(moment);
    }
    return merged;
}

/**
 * The exercise view's line: one series per side on the lead metric, each
 * recorded day's best below the cap, null on a day without one (a gap).
 * `sets` keeps every number logged, the capped ones included.
 */
export function leadSeries(exercise: ExerciseProgress): TrendSeries[] {
    const metric = leadMetric(exercise);
    if (!metric) return [];
    return exercise.sides.map((side) => ({
        metric,
        unit: METRIC_UNITS[metric],
        side,
        points: exercise.sessions.filter((session) => session.side === side).map((session) => ({
            date: session.date,
            value: bestSet(session.sets, metric)?.[metric] ?? null,
            sets: session.sets.flatMap((set) => (set[metric] === null ? [] : [set[metric]!])),
        })),
    }));
}

const KIND_ORDER: Record<Moment['kind'], number> = { best: 0, 'first-numbers': 1, 'workout-count': 2, 'first-workout': 3 };

/** Moments, newest first. */
export function progressMoments(recorded: RecordedSet[], exercises: ExerciseProgress[] = exerciseProgress(recorded)): Moment[] {
    const moments: Moment[] = [];
    const days = [...new Set(recorded.map((set) => set.date))].sort();
    if (days.length) moments.push({ kind: 'first-workout', date: days[0] });
    days.forEach((date, index) => { if (isWorkoutMilestone(index + 1)) moments.push({ kind: 'workout-count', date, count: index + 1 }); });

    const firstLogged = new Map<string, MomentExercise[]>();
    for (const exercise of exercises) {
        const first = exercise.sessions.find((session) => session.sets.length > 0)?.date;
        if (first) firstLogged.set(first, [...(firstLogged.get(first) ?? []), { key: exercise.key, name: exercise.name }]);
    }
    const firstEver = [...firstLogged.keys()].sort()[0];
    for (const [date, named] of firstLogged) {
        moments.push({ kind: 'first-numbers', date, exercises: named.sort((a, b) => a.name.localeCompare(b.name)), firstEver: date === firstEver });
    }

    for (const exercise of exercises) moments.push(...bestsOf(exercise));
    return moments.sort((a, b) => b.date.localeCompare(a.date) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

const doneBy = (recorded: RecordedSet[], today: string) => recorded.filter((set) => set.date <= today);

/**
 * What the Progress page renders with for one client. `recorded` is that
 * client's `recordedSets`. Lifetime totals and moments are worked out here,
 * but each exercise travels as an index entry; its days come from
 * `clientExerciseProgress` when the client opens it.
 */
export function clientProgressSummary(
    recorded: RecordedSet[],
    today: string,
    weekBars = WEEK_BARS,
    runs: ClientRun[] = [],
): ClientProgressSummary {
    const done = doneBy(recorded, today);
    const days = [...new Set(done.map((set) => set.date))].sort();
    const exercises = exerciseProgress(done);

    const thisWeek = weekStartOf(today);
    const firstWeek = days.length ? weekStartOf(days[0]) : thisWeek;
    const weeks: WeekBar[] = [];
    for (let week = firstWeek; week <= thisWeek; week = addDays(week, 7)) {
        const end = addDays(week, 7);
        weeks.push({ weekStart: week, workouts: days.filter((day) => day >= week && day < end).length });
    }
    const loggedRuns = runs
        .filter((run) => run.runDate <= today)
        .sort((a, b) => b.runDate.localeCompare(a.runDate) || b.createdAt - a.createdAt || b.id.localeCompare(a.id));

    return {
        today,
        since: days[0] ?? null,
        workouts: days.length,
        sets: done.length,
        weeks: weeks.slice(-Math.max(1, weekBars)),
        moments: progressMoments(done, exercises),
        exercises: exercises.map((exercise) => {
            let lastLoggedDate: string | null = null;
            for (const session of exercise.sessions) {
                if (session.sets.length > 0 && (lastLoggedDate === null || session.date > lastLoggedDate)) {
                    lastLoggedDate = session.date;
                }
            }
            return {
                key: exercise.key,
                name: exercise.name,
                loggedDays: exercise.loggedDays,
                lastLoggedDate,
                bestLabel: exerciseBestLabel(exercise),
            };
        }),
        ...(loggedRuns.length ? { runs: loggedRuns } : {}),
    };
}

/** Overall best set across an exercise's logged days, formatted concisely for the index row and detail subtitle. */
export function exerciseBestLabel(exercise: ExerciseProgress): string | null {
    const metric = leadMetric(exercise);
    if (!metric) return null;
    const best = bestSet(exercise.sessions.flatMap((session) => session.sets), metric);
    if (!best) return null;
    const value = best[metric];
    if (value === null) return null;
    if (metric === 'weightLb') {
        const reps = best.reps !== null && !isAtCap('reps', best.reps) ? ` × ${formatNumber(best.reps)}` : ' lb';
        return `${formatNumber(value)}${reps}`;
    }
    if (metric === 'reps') return `${formatNumber(value)} ${value === 1 ? 'rep' : 'reps'}`;
    if (metric === 'holdSeconds') return formatHold(value);
    return `level ${formatNumber(value)}`;
}

/**
 * Format one day's logged sets for the 2-column Exercise detail table.
 * When every set on the day shares the same weight and has reps (no hold/level),
 * group the reps under that single weight (`170 × 10, 10, 9`) so narrow phones
 * stay on one line instead of repeating the weight three times.
 */
export function formatDaySets(sets: readonly LoggedValues[]): string {
    if (sets.length === 0) return '—';
    const first = sets[0];
    if (
        sets.length > 1
        && first.weightLb !== null
        && sets.every((set) => set.weightLb === first.weightLb && set.reps !== null && set.holdSeconds === null && set.level === null && set.rpm === null)
    ) {
        return `${formatNumber(first.weightLb)} × ${sets.map((set) => formatNumber(set.reps!)).join(', ')}`;
    }
    return sets.map(formatLoggedSet).join(', ');
}

/** One exercise's every recorded day up to `today`, keyed as the summary's index keys it; null when nothing has that key. */
export function clientExerciseProgress(recorded: RecordedSet[], today: string, key: string): ExerciseProgress | null {
    return exerciseProgress(doneBy(recorded, today)).find((exercise) => exercise.key === key) ?? null;
}
