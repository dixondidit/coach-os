import { useCallback, useEffect, useState } from 'react';
import { coachTimeZone } from '../lib/dateKeys';
import CoachDialog from './CoachDialog';
import { History, X } from 'lucide-react';
import { describeLastVisit, formatVisitTimestamp, groupVisitsByDate, latestVisitSeconds, type DashboardVisit, type VisitSource } from '../lib/dashboardVisits';

type Snapshot = { source: VisitSource; latestVisitAt: number | null; visits: DashboardVisit[] };

const HOW_VISITS_ARE_RECORDED = 'Visits count dashboard page loads. Coach visits and previews are excluded.';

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

export default function DashboardVisits({ clientEmail, clientName, mirrorVisits, messagesOpen, onUnread }: {
    messagesOpen: boolean;
    onUnread: (count: number | null) => void;
    clientEmail: string;
    clientName: string;
    /** The local mirror's visits, only as fresh as the last sync. */
    mirrorVisits: DashboardVisit[];
}) {
    const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const [open, setOpen] = useState(false);
    const [loading, setLoading] = useState(false);

    const load = useCallback(async (signal: AbortSignal) => {
        setLoading(true);
        try {
            const url = `/api/client-dashboard/${encodeURIComponent(clientEmail)}/activity${open ? '' : '?summary=1'}`;
            const response = await fetch(url, { signal, headers: { Accept: 'application/json' } });
            const payload = response.ok ? await response.json() : null;
            const next = readSnapshot(payload);
            if (!next) throw new Error('Activity unavailable');
            if (signal.aborted) return;
            if (!open) onUnread(Number.isSafeInteger(payload.unread) ? payload.unread : null);
            setSnapshot(next);
        } catch {
            if (signal.aborted) return;
            if (!open) onUnread(null);
            setSnapshot({ source: 'last-sync', latestVisitAt: latestVisitSeconds(mirrorVisits), visits: mirrorVisits });
        } finally {
            if (!signal.aborted) { setLoading(false); setNow(Date.now()); }
        }
    }, [clientEmail, open, mirrorVisits, onUnread]);

    useEffect(() => {
        let controller = new AbortController();
        const refresh = () => {
            if (document.hidden) return;
            controller.abort();
            controller = new AbortController();
            void load(controller.signal);
        };
        void load(controller.signal);
        document.addEventListener('visibilitychange', refresh);
        return () => { controller.abort(); document.removeEventListener('visibilitychange', refresh); };
    }, [load, messagesOpen]);

    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 30_000);
        return () => window.clearInterval(timer);
    }, []);

    if (!snapshot) {
        return <p className="mt-1 text-xs font-semibold text-coach-faint" data-testid="dashboard-visits-loading">Checking dashboard visits…</p>;
    }

    const last = describeLastVisit(snapshot.latestVisitAt, now, snapshot.source);
    const stale = snapshot.source === 'last-sync';
    const exact = last.kind === 'none' ? 'No dashboard visits recorded.' : `Last visit ${formatVisitTimestamp(last.at, coachTimeZone())}.`;
    const title = `${exact}${stale ? ' Production could not be reached, so this is as of the last sync.' : ''} ${HOW_VISITS_ARE_RECORDED}`;

    return (
        <>
            <button
                type="button"
                onClick={() => { setLoading(true); setOpen(true); }}
                aria-haspopup="dialog"
                title={title}
                data-testid="dashboard-visits"
                className="mt-1 inline-flex items-center gap-1.5 rounded-md py-0.5 text-xs font-semibold text-coach-muted hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
            >
                <History size={15} aria-hidden="true" />
                <span>{last.label}</span>
                {stale && <span className="font-normal text-amber-700">· as of last sync</span>}
            </button>
            {open && <VisitHistoryDrawer loading={loading} clientName={clientName} snapshot={snapshot} onClose={() => setOpen(false)} />}
        </>
    );
}

function VisitHistoryDrawer({ clientName, snapshot, loading, onClose }: { clientName: string; snapshot: Snapshot; loading: boolean; onClose: () => void }) {
    const timeZone = coachTimeZone();
    const days = groupVisitsByDate(snapshot.visits, timeZone);
    const latest = days[0]?.visits[0];
    return (
        <CoachDialog variant="drawer" aria-labelledby="dashboard-visits-title" onClose={onClose}>
                <header className="flex items-center gap-2 border-b border-coach-border p-5">
                    <History size={16} className="text-green-600" />
                    <h2 id="dashboard-visits-title" className="text-sm font-black uppercase tracking-tighter text-coach-ink">Dashboard visits</h2>
                    <button type="button" onClick={onClose} className="ml-auto rounded-lg p-1.5 text-coach-faint transition-colors hover:bg-coach-surface hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" aria-label="Close dashboard visits">
                        <X size={16} />
                    </button>
                </header>
                <div className="flex-1 overflow-y-auto p-5">
                    <h3 className="font-semibold">{clientName}</h3>
                    {!loading && latest && <p className="my-2 text-sm">Last page opened · {latest.page}</p>}
                    <p className="mb-1 text-xs text-coach-muted">{HOW_VISITS_ARE_RECORDED} Times shown in {timeZone}.</p>
                    <p className={`mb-4 text-xs font-semibold ${snapshot.source === 'live' ? 'text-coach-faint' : 'text-amber-700'}`}>
                        {snapshot.source === 'live' ? 'From production.' : 'Production could not be reached. This is as of the last sync.'}{snapshot.source === 'last-sync' && snapshot.visits.length === 100 && ' Showing the latest 100 visits.'}
                    </p>
                    {loading ? <p role="status">Loading visits…</p> : days.length === 0 ? (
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
        </CoachDialog>
    );
}
