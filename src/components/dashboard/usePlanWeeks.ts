import { useCallback, useRef, useState } from 'react';
import type { ProgramDay } from '../../lib/programGroups';
import type { LoggedSetRecord } from '../../lib/loggedSets';
import type { ClientRun } from '../../lib/clientRuns';
import { addDays, weekStart, weekStarts, weekWindow, type PlanWindow } from '../../lib/planWeeks';
import { isSignedOut, useDashboardRuntime } from '../../lib/dashboardRuntime';

const ENDPOINT = '/api/feedback/plan-days';

/** What `GET /api/feedback/plan-days` answers: `DashboardDays` from `dashboardPlanWindow.ts`. */
export type FetchedDays = { plan: ProgramDay[]; checks: Record<string, string[]>; loggedSets: LoggedSetRecord[]; runs?: ClientRun[] };

const startsOf = (windows: readonly PlanWindow[]) => windows.flatMap(({ from, to }) => weekStarts(from, to));

/**
 * The plan days the workout view can draw (issue #503). The page renders with
 * the weeks in `loaded`; `ensure(dateKey)` fetches whichever of that date's
 * week and its neighbours are missing, adds their days, and hands their marks
 * and sets to `onFetched`. Without `loaded` (the Coach OS preview), `plan` is
 * every day there is and nothing is fetched.
 *
 * `hasFailed(dateKey)` is true while the last fetch of that date's week failed;
 * calling `ensure` for it again retries. `signedOut` is true once a fetch
 * found the Access session gone, which only a reload fixes.
 *
 * `progressFailed` says the page drew `plan` without the client's saved
 * marks and sets (issue #517). Its days still draw, but `progressMissing(dateKey)`
 * stays true for their weeks (the `loaded` weeks and the workout carried past
 * each) until a fetch brings them: `retryProgress`, or `ensure` reaching them.
 */
export function usePlanWeeks(plan: ProgramDay[], loaded: PlanWindow[] | undefined, progressFailed: boolean, onFetched: (fetched: FetchedDays) => void) {
    // Read through refs so `ensure` changes only when the loaded weeks do (see useCompletionMarks).
    const { apiFetch } = useDashboardRuntime();
    const apiFetchRef = useRef(apiFetch);
    apiFetchRef.current = apiFetch;
    const onFetchedRef = useRef(onFetched);
    onFetchedRef.current = onFetched;
    const [days, setDays] = useState(plan);
    const [weeks, setWeeks] = useState<ReadonlySet<string> | null>(() => (loaded ? new Set(startsOf(loaded)) : null));
    const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
    const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set(loaded && progressFailed ? [...startsOf(loaded), ...plan.map((day) => weekStart(day.date))] : []));
    const [retrying, setRetrying] = useState(false);
    const [signedOut, setSignedOut] = useState(false);
    const inFlight = useRef(new Set<string>());

    const isLoaded = useCallback((dateKey: string) => !weeks || weeks.has(weekStart(dateKey)), [weeks]);
    const hasFailed = useCallback((dateKey: string) => failed.has(weekStart(dateKey)), [failed]);
    const progressMissing = useCallback((dateKey: string) => missing.has(weekStart(dateKey)), [missing]);
    const updateSet = (setter: typeof setFailed, starts: string[], value: boolean) => setter((current) => {
        const next = new Set(current);
        for (const start of starts) if (value) next.add(start); else next.delete(start);
        return next;
    });

    /** Fetches `from`..`to`, adds its days and hands over its progress; throws when it cannot. */
    const load = async (from: string, to: string) => {
        const params = new URLSearchParams({ from, to });
        // Local development reads the client from the page's `impersonate` query.
        const impersonate = new URL(window.location.href).searchParams.get('impersonate');
        if (impersonate) params.set('impersonate', impersonate);
        try {
            const response = await apiFetchRef.current(`${ENDPOINT}?${params}`);
            if (!response.ok) throw new Error(`Plan days answered ${response.status}`);
            const fetched = await response.json() as FetchedDays;
            // First match per date wins, as everywhere else that reads the plan.
            setDays((current) => {
                const known = new Set(current.map((day) => day.date));
                return [...current, ...fetched.plan.filter((day) => !known.has(day.date))];
            });
            onFetchedRef.current(fetched);
        } catch (failure) {
            if (isSignedOut(failure)) setSignedOut(true);
            throw failure;
        }
    };

    const ensure = useCallback(async (dateKey: string) => {
        if (!weeks) return;
        const around = weekWindow(dateKey);
        const starts = weekStarts(around.from, around.to).filter((start) => !weeks.has(start) && !inFlight.current.has(start));
        if (!starts.length) return;
        for (const start of starts) inFlight.current.add(start);
        updateSet(setFailed, starts, false);
        try {
            await load(starts[0], addDays(starts[starts.length - 1], 6));
            setWeeks((current) => new Set([...(current ?? []), ...starts]));
            updateSet(setMissing, starts, false);
        } catch {
            updateSet(setFailed, starts, true);
        } finally {
            for (const start of starts) inFlight.current.delete(start);
        }
    }, [weeks]);

    // The page's own windows again. A window's answer covers its own weeks; the
    // workout it carries past them may share a week with another window, so
    // every carried workout unlocks only once all the windows have answered.
    const retryProgress = useCallback(async () => {
        if (!loaded || retrying) return;
        setRetrying(true);
        try {
            let all = true;
            for (const { from, to } of loaded) {
                try {
                    await load(from, to);
                    updateSet(setMissing, weekStarts(from, to), false);
                } catch { all = false; /* Still missing: the notice stays, with its retry. */ }
            }
            if (all) setMissing(new Set());
        } finally {
            setRetrying(false);
        }
    }, [loaded, retrying]);

    return { days, isLoaded, hasFailed, signedOut, ensure, progressMissing, retryProgress, retrying };
}
