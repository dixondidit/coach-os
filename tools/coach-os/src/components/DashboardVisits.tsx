import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { History, X } from 'lucide-react';
import { describeLastVisit, formatVisitTimestamp, groupVisitsByDate, latestVisitSeconds, type DashboardVisit, type VisitSource } from '../lib/dashboardVisits';

type Snapshot = { source: VisitSource; latestVisitAt: number | null; visits: DashboardVisit[] };

const HOW_VISITS_ARE_RECORDED = 'A visit is recorded when the client loads a dashboard page. Your own account and the Coach OS preview are never counted, so "Active now" means a page load in the last 10 minutes, not that they are still there.';

function readSnapshot(payload: unknown): Snapshot | null {
    if (!payload || typeof payload !== 'object') return null;
    const { latestVisitAt, visits } = payload as Record<string, unknown>;
    if (!Array.isArray(visits) || (latestVisitAt !== null && typeof latestVisitAt !== 'number')) return null;
    const clean = visits.flatMap((item): DashboardVisit[] => {
        if (!item || typeof item !== 'object') return [];
        const { id, path, createdAt } = item as Record<string, unknown>;
        if (typeof id !== 'number' || typeof path !== 'string' || (createdAt !== null && typeof createdAt !== 'number')) return [];
        return [{ id, path, createdAt }];
    });
    return { source: 'live', latestVisitAt, visits: clean };
}

/**
 * When the client was last on their dashboard, under their name in Build
 * (issue #343). Read from production each time Build opens; if production
 * can't be reached it falls back to the sync:pull mirror and says so.
 */
export default function DashboardVisits({ clientEmail, clientName, mirrorVisits }: {
    clientEmail: string;
    clientName: string;
    /** The local mirror's visits, only as fresh as the last sync. */
    mirrorVisits: DashboardVisit[];
}) {
    const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const [open, setOpen] = useState(false);
    const mirrorRef = useRef(mirrorVisits);
    mirrorRef.current = mirrorVisits;

    const load = useCallback(async (signal?: AbortSignal) => {
        let next: Snapshot | null = null;
        try {
            const response = await fetch(`/api/client-dashboard/${encodeURIComponent(clientEmail)}/activity`, { signal, headers: { Accept: 'application/json' } });
            if (response.ok) next = readSnapshot(await response.json());
        } catch {
            if (signal?.aborted) return;
        }
        if (signal?.aborted) return;
        if (!next) {
            const visits = mirrorRef.current;
            next = { source: 'last-sync', latestVisitAt: latestVisitSeconds(visits), visits };
        }
        setSnapshot(next);
        setNow(Date.now());
    }, [clientEmail]);

    useEffect(() => {
        const controller = new AbortController();
        setSnapshot(null);
        void load(controller.signal);
        return () => controller.abort();
    }, [load]);

    // "Active now" lapses on its own; keep the relative time current while Build stays open.
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 30_000);
        return () => window.clearInterval(timer);
    }, []);

    if (!snapshot) {
        return <p className="mt-1 text-xs font-semibold text-coach-faint" data-testid="dashboard-visits-loading">Checking dashboard visits…</p>;
    }

    const last = describeLastVisit(snapshot.latestVisitAt, now, snapshot.source);
    const stale = snapshot.source === 'last-sync';
    const exact = last.kind === 'none' ? 'No dashboard visits recorded.' : `Last visit ${formatVisitTimestamp(last.at)}.`;
    const title = `${exact}${stale ? ' Production could not be reached, so this is as of the last sync.' : ''} ${HOW_VISITS_ARE_RECORDED}`;

    return (
        <>
            <button
                type="button"
                onClick={() => { setOpen(true); void load(); }}
                aria-haspopup="dialog"
                title={title}
                data-testid="dashboard-visits"
                className="mt-1 inline-flex items-center gap-1.5 rounded-md py-0.5 text-xs font-semibold text-coach-muted hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
            >
                <span aria-hidden="true" className={`h-2 w-2 rounded-full ${last.kind === 'active' ? 'bg-green-500' : last.kind === 'visited' ? 'bg-coach-faint' : 'border border-coach-border'}`} />
                <span>{last.label}</span>
                {stale && <span className="font-normal text-amber-700">· as of last sync</span>}
            </button>
            {open && <VisitHistoryDrawer clientName={clientName} snapshot={snapshot} onClose={() => setOpen(false)} />}
        </>
    );
}

function VisitHistoryDrawer({ clientName, snapshot, onClose }: { clientName: string; snapshot: Snapshot; onClose: () => void }) {
    const panelRef = useRef<HTMLElement>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    const days = groupVisitsByDate(snapshot.visits);

    useEffect(() => {
        const returnFocus = document.activeElement as HTMLElement | null;
        closeRef.current?.focus();
        return () => { returnFocus?.focus({ preventScroll: true }); };
    }, []);

    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
        // The close button is the panel's only control, so Tab stays on it.
        if (event.key === 'Tab') { event.preventDefault(); closeRef.current?.focus(); }
    };

    return (
        <>
            <div className="fixed inset-0 z-40 bg-black/20" onClick={onClose} aria-hidden="true" />
            <aside
                ref={panelRef}
                onKeyDown={onKeyDown}
                role="dialog"
                aria-modal="true"
                aria-labelledby="dashboard-visits-title"
                className="fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-coach-border bg-coach-card shadow-xl animate-in slide-in-from-right duration-200 sm:w-[440px]"
            >
                <header className="flex items-center gap-2 border-b border-coach-border p-5">
                    <History size={16} className="text-green-600" />
                    <h2 id="dashboard-visits-title" className="text-sm font-black uppercase tracking-tighter text-coach-ink">Dashboard visits</h2>
                    <button ref={closeRef} type="button" onClick={onClose} className="ml-auto rounded-lg p-1.5 text-coach-faint transition-colors hover:bg-coach-surface hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" aria-label="Close dashboard visits">
                        <X size={16} />
                    </button>
                </header>
                <div className="flex-1 overflow-y-auto p-5">
                    <p className="mb-1 text-xs text-coach-muted">Each time {clientName} loads a page of their dashboard. Your own visits and the Coach OS preview aren't counted.</p>
                    <p className={`mb-4 text-xs font-semibold ${snapshot.source === 'live' ? 'text-coach-faint' : 'text-amber-700'}`}>
                        {snapshot.source === 'live' ? 'From production.' : 'Production could not be reached. This is as of the last sync.'}
                    </p>
                    {days.length === 0 ? (
                        <div className="rounded-xl border-2 border-dashed border-coach-border py-10 text-center">
                            <p className="text-xs font-bold uppercase tracking-widest text-coach-faint">No visits yet</p>
                        </div>
                    ) : (
                        <div className="space-y-4">
                            {days.map(day => (
                                <section key={day.key} aria-label={day.label}>
                                    <div className="flex items-baseline justify-between pb-1">
                                        <h3 className="text-[11px] font-black uppercase tracking-widest text-coach-muted">{day.label}</h3>
                                        <span className="text-[10px] font-bold uppercase tracking-widest text-coach-faint">{day.visits.length} {day.visits.length === 1 ? 'visit' : 'visits'}</span>
                                    </div>
                                    <ul className="space-y-px">
                                        {day.visits.map(visit => (
                                            <li key={visit.id} className="flex items-center justify-between rounded-lg px-3 py-2 hover:bg-coach-surface">
                                                <span className="flex items-center gap-2">
                                                    <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-green-400" />
                                                    <span className="text-sm font-medium text-coach-ink" title={visit.path}>{visit.page}</span>
                                                </span>
                                                <span className="shrink-0 text-xs tabular-nums text-coach-faint">{visit.time}</span>
                                            </li>
                                        ))}
                                    </ul>
                                </section>
                            ))}
                        </div>
                    )}
                </div>
            </aside>
        </>
    );
}
