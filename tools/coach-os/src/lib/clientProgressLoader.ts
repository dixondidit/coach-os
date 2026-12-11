/**
 * Client Progress from the local production mirror (#464): the client's
 * Completion Marks and Logged Sets for the last twelve weeks as recorded
 * sets, plus the dates of their live sessions from the session store; and
 * the Cockpit's Recent rhythm card, the last four weeks as per-day counts;
 * and Build's recorded history (#532), the last year's recorded sets.
 * Read-only.
 */
import { consistencyGrid } from '../../../../src/lib/clientProgress';
import { LAST_TIME_LOOKBACK_DAYS } from '../../../../src/lib/loggedSets';
import { progressWindowStart, recordedFromRows, RHYTHM_WEEKS, type ClientProgressPayload, type RecentRhythmPayload } from './clientProgress';
import { readLoggedSets, readPublishedDays, readWorkoutChecks } from './clientCompletionLoader';
import { readClientRuns } from './clientRunsLoader';
import { readProductionSyncStatus } from './productionSyncStatus';
import { getSessionStore } from './sessionRoute';
import { addDaysToKey } from './dateKeys';
import type { RecordedHistoryPayload } from './recordedHistory';

/** Live session dates are markers on a graph: when the session store cannot be read, the graph goes without them. */
function readSessionDates(email: string, from: string, to: string): string[] {
    try {
        const dates = getSessionStore().listSummaries(email).map((session) => session.date).filter((date) => date >= from && date <= to);
        return [...new Set(dates)].sort();
    } catch (error) {
        console.error('Could not read live session dates for Progress:', error);
        return [];
    }
}

export function loadClientProgress(email: string, today: string): ClientProgressPayload {
    const from = progressWindowStart(today);
    return {
        email,
        today,
        asOf: readProductionSyncStatus()?.lastSucceededAt ?? null,
        recorded: recordedFromRows(readWorkoutChecks(email, from, today), readLoggedSets(email, from, today), readPublishedDays(email)),
        sessionDates: readSessionDates(email, from, today),
        runs: readClientRuns(email, from, today),
    };
}

/**
 * The Recent rhythm card's four weeks. Reads only those weeks' rows and skips
 * the plan: it names a ticked set's Exercise, which counting sets never needs.
 */
export function loadRecentRhythm(email: string, today: string): RecentRhythmPayload {
    const from = progressWindowStart(today, RHYTHM_WEEKS);
    const recorded = recordedFromRows(readWorkoutChecks(email, from, today), readLoggedSets(email, from, today), []);
    return { email, today, weeks: consistencyGrid(recorded, today, RHYTHM_WEEKS) };
}

/**
 * Build's recorded history (#532): every set recorded in the year before
 * `today` (the dashboard's "last time" lookback), loaded with the workspace.
 * Null when the mirror cannot be read, so Build still opens without it.
 */
export function loadRecordedHistory(email: string, today: string): RecordedHistoryPayload | null {
    try {
        const from = addDaysToKey(today, -LAST_TIME_LOOKBACK_DAYS);
        return {
            asOf: readProductionSyncStatus()?.lastSucceededAt ?? null,
            recorded: recordedFromRows(readWorkoutChecks(email, from, today), readLoggedSets(email, from, today), readPublishedDays(email)),
        };
    } catch (error) {
        console.error('Could not read recorded history for Build:', error);
        return null;
    }
}
