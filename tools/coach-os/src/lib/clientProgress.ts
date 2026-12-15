/**
 * Client Progress for Coach OS (#464): the mirror's rows turned into the
 * recorded sets the shared aggregation reads (root `src/lib/clientProgress.ts`),
 * and the window the Progress mode and the Cockpit's Recent rhythm card show.
 * Pure; `clientProgressLoader.ts` reads the rows.
 *
 * For the Progress mode the server sends recorded sets, not a finished grid,
 * so the page can draw eight or twelve weeks from one answer with the same
 * shared functions. The Recent rhythm card gets the finished four-week grid
 * instead (`RecentRhythmPayload`, #524 L10): it draws nothing else.
 */
import { consistencyGrid, exerciseProgress, GRID_WEEKS, recordedSets, weekStartOf, type ExerciseProgress, type GridWeek, type RecordedSet } from '../../../../src/lib/clientProgress';
import type { ClientRun } from '../../../../src/lib/clientRuns';
import type { MarkSide } from '../../../../src/lib/completionMarks';
import type { ProgramDay } from '../../../../src/lib/programGroups';
import type { LoggedSetRow, WorkoutCheckRow } from './clientCompletion';
import { addDaysToKey } from './dateKeys';

export type ClientProgressPayload = {
    email: string;
    /** The coach's calendar date when the mirror was read. */
    today: string;
    /** When the mirror last synced from production, or null when unknown. */
    asOf: string | null;
    /** Every set recorded from `progressWindowStart(today)` through today, oldest first. */
    recorded: RecordedSet[];
    /** Dates of the client's live sessions in the same window. Empty when the session store could not be read. */
    sessionDates: string[];
    /** Outside runs logged in the same twelve-week window, newest first (#570). */
    runs?: ClientRun[];
};

/** How many weeks the Cockpit's Recent rhythm card shows. */
export const RHYTHM_WEEKS = 4;

/** The Recent rhythm card's answer: per-day counts only, no sets. */
export type RecentRhythmPayload = {
    email: string;
    today: string;
    /** `RHYTHM_WEEKS` weeks ending with the one `today` is in, oldest first. */
    weeks: GridWeek[];
};

/** The Monday `weeks` whole weeks back, counting the week `today` is in. */
export const progressWindowStart = (today: string, weeks = GRID_WEEKS): string => addDaysToKey(weekStartOf(today), -7 * (weeks - 1));

const sideOf = (side: string): MarkSide => (side === 'left' || side === 'right' ? side : '');

/** Mirror rows to recorded sets. `publishedDays` names the Exercise of a set that was only ticked. */
export function recordedFromRows(checks: WorkoutCheckRow[], logged: LoggedSetRow[], publishedDays: ProgramDay[]): RecordedSet[] {
    return recordedSets(
        checks.map((row) => ({ date: row.workoutDate, occurrence: row.occurrenceKey, round: Number(row.round), side: sideOf(row.side), checked: row.checked === true || row.checked === 1, exerciseName: row.exerciseName })),
        logged.map((row) => ({ date: row.workoutDate, occurrence: row.occurrenceKey, round: Number(row.round), side: sideOf(row.side), weightLb: row.weightLb, reps: row.reps, holdSeconds: row.holdSeconds, level: row.level, rpm: row.rpm, exerciseStableId: row.exerciseStableId, exerciseName: row.exerciseName })),
        publishedDays,
    );
}

export type ProgressView = {
    /** The first day shown: a Monday. */
    start: string;
    weeks: GridWeek[];
    /** Exercises with logged numbers in these weeks, the latest logged first. */
    exercises: ExerciseProgress[];
    sessionDates: string[];
    /** Days with any recorded set, and the weeks that hold them. */
    activeDays: number;
    activeWeeks: number;
    /** Outside runs logged in these weeks, newest first (#570). */
    runs: ClientRun[];
};

/** What the page shows for the last `weeks` weeks of one answer. */
export function progressView(payload: Pick<ClientProgressPayload, 'today' | 'recorded' | 'sessionDates' | 'runs'>, weeks: number): ProgressView {
    const start = progressWindowStart(payload.today, weeks);
    const recorded = payload.recorded.filter((set) => set.date >= start && set.date <= payload.today);
    const grid = consistencyGrid(recorded, payload.today, weeks);
    const runs = (payload.runs ?? [])
        .filter((run) => run.runDate >= start && run.runDate <= payload.today)
        .sort((a, b) => b.runDate.localeCompare(a.runDate) || b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    return {
        start,
        weeks: grid,
        exercises: exerciseProgress(recorded),
        sessionDates: payload.sessionDates.filter((date) => date >= start && date <= payload.today),
        activeDays: grid.reduce((sum, week) => sum + week.activeDays, 0),
        activeWeeks: grid.filter((week) => week.activeDays > 0).length,
        runs,
    };
}

/** "31 days with work recorded, in 11 of the last 12 weeks", or that nothing was. */
export function describeActivity(view: Pick<ProgressView, 'activeDays' | 'activeWeeks' | 'weeks'>): string {
    if (view.activeDays === 0) return `No work recorded in the last ${view.weeks.length} weeks`;
    return `${view.activeDays} ${view.activeDays === 1 ? 'day' : 'days'} with work recorded, in ${view.activeWeeks} of the last ${view.weeks.length} weeks`;
}
