import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { markKey, OWNER_MISMATCH, type CompletionMark } from '../../lib/completionMarks';
import { indexLoggedSets, isEmptyValues, type LoggedSetRecord, type LoggedValues } from '../../lib/loggedSets';
import { brandingFromDocument, readStorageWithLegacy, storageKey } from '../../lib/coachBranding';
import { isSignedOut, useDashboardRuntime } from '../../lib/dashboardRuntime';
import type { SaveStatus } from './useCompletionMarks';

/**
 * The client's Logged Sets (ADR 0046): the numbers the page was rendered with,
 * plus every save since. It is saved the way Completion Marks are
 * (`useCompletionMarks`): a save shows at once and is sent behind it, a send
 * that fails for a reason that may pass waits in localStorage and is retried,
 * and each set carries the time it was entered so a late retry never undoes a
 * newer entry.
 *
 * The queue belongs to `owner`, the signed-in client's email, as the ticks'
 * does (issue #516). Nothing is written when `owner` is null: the Coach OS
 * preview and dev impersonation show the client's saved numbers, and edits
 * there stay on screen.
 */

// Numbers queued before #516 sit under the bare key with no owner; nothing reads it.
const STORAGE_SUFFIX = 'logged-sets:pending';
const ENDPOINT = '/api/feedback/logged-sets';
const RETRY_DELAYS = [2_000, 5_000, 15_000, 30_000, 60_000];
const MAX_BATCH = 300;

/** One set to save: where it is, what was done, and which Exercise it was. */
export type LoggedSetEntry = CompletionMark & LoggedValues & { exerciseStableId: string | null; exerciseName: string };

type PendingSet = LoggedSetRecord & { changedAt: string };
type Pending = Record<string, PendingSet>;

const pendingKey = (set: PendingSet) => `${set.date}|${markKey(set)}`;

/** Where `owner`'s unsent numbers wait on this device. */
const loggedSetsSuffix = (owner: string) => `${STORAGE_SUFFIX}:${owner.trim().toLowerCase()}`;
const loggedSetsStorageKey = (owner: string) => storageKey(loggedSetsSuffix(owner), brandingFromDocument());

function readPending(owner: string): Pending {
    try {
        const raw = readStorageWithLegacy(localStorage, loggedSetsSuffix(owner), brandingFromDocument());
        const parsed = JSON.parse(raw || '{}');
        if (!parsed || typeof parsed !== 'object') return {};
        // Saves queued before levels/RPM existed have no `level`/`rpm`; they read as none.
        return Object.fromEntries(Object.entries(parsed as Pending).map(([key, set]) => [key, { ...set, level: set.level ?? null, rpm: set.rpm ?? null }]));
    } catch {
        return {};
    }
}

function writePending(owner: string, pending: Pending) {
    try {
        if (Object.keys(pending).length) localStorage.setItem(loggedSetsStorageKey(owner), JSON.stringify(pending));
        else localStorage.removeItem(loggedSetsStorageKey(owner));
    } catch { /* Private mode: unsent numbers just are not kept across a reload. */ }
}

const recordOf = (date: string, entry: LoggedSetEntry): LoggedSetRecord => ({
    date,
    occurrence: entry.occurrence,
    round: entry.round,
    side: entry.side,
    weightLb: entry.weightLb,
    reps: entry.reps,
    holdSeconds: entry.holdSeconds,
    level: entry.level,
    rpm: entry.rpm,
    exerciseStableId: entry.exerciseStableId,
    exerciseName: entry.exerciseName,
});

export function useLoggedSets(initial: LoggedSetRecord[], owner: string | null) {
    // Read through a ref so `flush` stays stable across renders (see useCompletionMarks).
    const { apiFetch } = useDashboardRuntime();
    const apiFetchRef = useRef(apiFetch);
    apiFetchRef.current = apiFetch;
    const [sets, setSetState] = useState(() => indexLoggedSets(initial));
    const [status, setStatus] = useState<SaveStatus>('idle');
    const attempt = useRef(0);
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const flushing = useRef(false);

    const flush = useCallback(async () => {
        if (!owner || flushing.current) return;
        if (timer.current) { clearTimeout(timer.current); timer.current = null; }
        flushing.current = true;
        let retry = false;
        try {
            // One request per day, at most MAX_BATCH sets each (the API's limit).
            const batches = new Map<string, PendingSet[]>();
            for (const set of Object.values(readPending(owner))) {
                let index = 0;
                while ((batches.get(`${set.date}#${index}`)?.length ?? 0) >= MAX_BATCH) index += 1;
                batches.set(`${set.date}#${index}`, [...(batches.get(`${set.date}#${index}`) ?? []), set]);
            }
            for (const batch of batches.values()) {
                let response: Response;
                try {
                    response = await apiFetchRef.current(ENDPOINT, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            owner,
                            date: batch[0].date,
                            sets: batch.map(({ occurrence, round, side, weightLb, reps, holdSeconds, level, rpm, changedAt }) => ({ occurrence, round, side, weightLb, reps, holdSeconds, level, rpm, changedAt })),
                        }),
                    });
                } catch (failure) {
                    retry = true;
                    if (isSignedOut(failure)) setStatus('signed-out');
                    continue;
                }
                if (response.status === 401) {
                    retry = true;
                    // Someone else is signed in on this device now: these stay queued for their owner.
                    if (await response.json().then((body) => body?.error === OWNER_MISMATCH, () => false)) setStatus('signed-out');
                    continue;
                }
                if (response.status >= 500 || response.status === 429) { retry = true; continue; }
                // Saved, or refused for good: drop what was sent, but keep a newer entry for the same set.
                const left = readPending(owner);
                for (const sent of batch) if (left[pendingKey(sent)]?.changedAt === sent.changedAt) delete left[pendingKey(sent)];
                writePending(owner, left);
                if (response.status === 409) setStatus('plan-changed');
            }
        } finally {
            flushing.current = false;
        }
        if (retry) {
            setStatus((current) => (current === 'signed-out' || current === 'plan-changed' ? current : 'retrying'));
            const delay = RETRY_DELAYS[Math.min(attempt.current, RETRY_DELAYS.length - 1)];
            attempt.current += 1;
            timer.current = setTimeout(() => { void flush(); }, delay);
        } else {
            attempt.current = 0;
            setStatus((current) => (current === 'plan-changed' ? current : 'idle'));
            if (Object.keys(readPending(owner)).length) timer.current = setTimeout(() => { void flush(); }, 0);
        }
    }, [owner]);

    // Numbers left unsent on an earlier visit show at once and are sent again.
    useEffect(() => {
        if (!owner) return;
        const pending = Object.values(readPending(owner));
        if (pending.length) {
            setSetState((current) => {
                const next = { ...current };
                for (const { changedAt: _changedAt, ...record } of pending) next[record.date] = { ...next[record.date], [markKey(record)]: record };
                return next;
            });
            void flush();
        }
        const online = () => { attempt.current = 0; void flush(); };
        window.addEventListener('online', online);
        return () => {
            window.removeEventListener('online', online);
            if (timer.current) clearTimeout(timer.current);
        };
    }, [owner, flush]);

    /** What was logged for this set on this day, or null when nothing was (or it was cleared). */
    const valuesFor = useCallback((date: string, mark: CompletionMark): LoggedValues | null => {
        const record = sets[date]?.[markKey(mark)];
        return record && !isEmptyValues(record) ? { weightLb: record.weightLb, reps: record.reps, holdSeconds: record.holdSeconds, level: record.level, rpm: record.rpm } : null;
    }, [sets]);

    // Every non-empty Logged Set, saved or entered since, for "last time".
    const merged = useMemo(
        () => Object.values(sets).flatMap((day) => Object.values(day)).filter((record) => !isEmptyValues(record)),
        [sets],
    );
    const records = useCallback(() => merged, [merged]);

    const setValues = useCallback((date: string, entries: LoggedSetEntry[]) => {
        if (!entries.length) return;
        setSetState((current) => {
            const day = { ...current[date] };
            for (const entry of entries) day[markKey(entry)] = recordOf(date, entry);
            return { ...current, [date]: day };
        });
        if (!owner) return;
        const changedAt = new Date().toISOString();
        const pending = readPending(owner);
        for (const entry of entries) {
            const set: PendingSet = { ...recordOf(date, entry), changedAt };
            pending[pendingKey(set)] = set;
        }
        writePending(owner, pending);
        attempt.current = 0;
        void flush();
    }, [owner, flush]);

    /** Saved sets for days fetched after the page loaded (issue #503). An entry already on screen wins. */
    const addSaved = useCallback((saved: LoggedSetRecord[]) => {
        setSetState((current) => {
            const next = { ...current };
            for (const [date, day] of Object.entries(indexLoggedSets(saved))) next[date] = { ...day, ...current[date] };
            return next;
        });
    }, []);

    return { valuesFor, records, setValues, addSaved, status };
}
