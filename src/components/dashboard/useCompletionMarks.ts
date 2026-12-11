import { useCallback, useEffect, useRef, useState } from 'react';
import { markKey, OWNER_MISMATCH, type CompletionMark } from '../../lib/completionMarks';
import { brandingFromDocument, readStorageWithLegacy, storageKey } from '../../lib/coachBranding';
import { isSignedOut, useDashboardRuntime } from '../../lib/dashboardRuntime';

/**
 * The client's Completion Marks (ADR 0045): the ticks the page was rendered
 * with, plus every tap since. A tap shows at once and is saved behind it. A
 * save that fails for a reason that may pass (offline, a server error, an
 * expired sign-in) waits in localStorage and is sent again, so a tick made in
 * a basement gym still arrives; each mark carries the time of its tap and the
 * server keeps the latest, so a late retry never undoes a newer tap.
 *
 * The queue belongs to `owner`, the signed-in client's email (issue #516): a
 * shared phone keeps one queue per client, and each request names its owner so
 * the Worker refuses it under anyone else's sign-in. Nothing is written when
 * `owner` is null: the Coach OS preview and dev impersonation show the
 * client's saved ticks, and taps there stay on screen.
 */

// Taps queued before #516 sit under the bare key with no owner. Nothing reads
// it, so whoever signs in next never sees or sends another client's taps.
const STORAGE_SUFFIX = 'completion-marks:pending';
const ENDPOINT = '/api/feedback/workout-checks';
const RETRY_DELAYS = [2_000, 5_000, 15_000, 30_000, 60_000];
const MAX_BATCH = 300;

type PendingMark = CompletionMark & { date: string; checked: boolean; changedAt: string };
type Pending = Record<string, PendingMark>;

/** date → markKey → ticked. */
export type MarkState = Record<string, Record<string, boolean>>;

export type SaveStatus = 'idle' | 'retrying' | 'plan-changed' | 'signed-out';

const pendingKey = (mark: PendingMark) => `${mark.date}|${markKey(mark)}`;

/** Where `owner`'s unsent taps wait on this device. */
const completionMarksSuffix = (owner: string) => `${STORAGE_SUFFIX}:${owner.trim().toLowerCase()}`;
const completionMarksStorageKey = (owner: string) => storageKey(completionMarksSuffix(owner), brandingFromDocument());

function readPending(owner: string): Pending {
    try {
        const raw = readStorageWithLegacy(localStorage, completionMarksSuffix(owner), brandingFromDocument());
        const parsed = JSON.parse(raw || '{}');
        return parsed && typeof parsed === 'object' ? parsed as Pending : {};
    } catch {
        return {};
    }
}

function writePending(owner: string, pending: Pending) {
    try {
        if (Object.keys(pending).length) localStorage.setItem(completionMarksStorageKey(owner), JSON.stringify(pending));
        else localStorage.removeItem(completionMarksStorageKey(owner));
    } catch { /* Private mode: unsent ticks just are not kept across a reload. */ }
}

const fromChecks = (checks: Record<string, string[]>): MarkState =>
    Object.fromEntries(Object.entries(checks).map(([date, keys]) => [date, Object.fromEntries(keys.map((key) => [key, true]))]));

export function useCompletionMarks(checks: Record<string, string[]>, owner: string | null) {
    // The runtime hands out a new `apiFetch` each render; reading it through a
    // ref keeps `flush` stable, so a queued tick cannot re-run the effect below
    // on every render and skip the retry delays.
    const { apiFetch } = useDashboardRuntime();
    const apiFetchRef = useRef(apiFetch);
    apiFetchRef.current = apiFetch;
    const [marks, setMarkState] = useState<MarkState>(() => fromChecks(checks));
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
            // One request per day, at most MAX_BATCH marks each (the API's limit).
            const batches = new Map<string, PendingMark[]>();
            for (const mark of Object.values(readPending(owner))) {
                let index = 0;
                while ((batches.get(`${mark.date}#${index}`)?.length ?? 0) >= MAX_BATCH) index += 1;
                batches.set(`${mark.date}#${index}`, [...(batches.get(`${mark.date}#${index}`) ?? []), mark]);
            }
            for (const batch of batches.values()) {
                const date = batch[0].date;
                let response: Response;
                try {
                    response = await apiFetchRef.current(ENDPOINT, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            owner,
                            date,
                            marks: batch.map(({ occurrence, round, side, checked, changedAt }) => ({ occurrence, round, side, checked, changedAt })),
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
                // Saved, or refused for good (the plan changed, or the request can never succeed): stop sending it.
                // Only the marks sent are dropped; a newer tap on the same mark stays queued.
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
            // A tap made while this flush was running is still queued.
            if (Object.keys(readPending(owner)).length) timer.current = setTimeout(() => { void flush(); }, 0);
        }
    }, [owner]);

    // Unsent taps from an earlier visit show at once and are sent again.
    useEffect(() => {
        if (!owner) return;
        const pending = Object.values(readPending(owner));
        if (pending.length) {
            setMarkState((current) => {
                const next = { ...current };
                for (const mark of pending) next[mark.date] = { ...next[mark.date], [markKey(mark)]: mark.checked };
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

    const isChecked = useCallback((date: string, mark: CompletionMark) => Boolean(marks[date]?.[markKey(mark)]), [marks]);

    const setMarks = useCallback((date: string, changed: CompletionMark[], checked: boolean) => {
        if (!changed.length) return;
        setMarkState((current) => {
            const day = { ...current[date] };
            for (const mark of changed) day[markKey(mark)] = checked;
            return { ...current, [date]: day };
        });
        if (!owner) return;
        const changedAt = new Date().toISOString();
        const pending = readPending(owner);
        for (const mark of changed) {
            const entry: PendingMark = { occurrence: mark.occurrence, round: mark.round, side: mark.side, date, checked, changedAt };
            pending[pendingKey(entry)] = entry;
        }
        writePending(owner, pending);
        attempt.current = 0;
        void flush();
    }, [owner, flush]);

    /** Saved marks for days fetched after the page loaded (issue #503). A tap or unsent mark already on screen wins. */
    const addSaved = useCallback((saved: Record<string, string[]>) => {
        setMarkState((current) => {
            const next = { ...current };
            for (const [date, keys] of Object.entries(fromChecks(saved))) next[date] = { ...keys, ...current[date] };
            return next;
        });
    }, []);

    return { isChecked, setMarks, addSaved, status };
}
