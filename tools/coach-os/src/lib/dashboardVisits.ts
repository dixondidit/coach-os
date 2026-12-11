/**
 * When a client was last on their dashboard (issue #343).
 *
 * A visit is a row `trackVisit` writes when the client loads a server-rendered
 * dashboard page; the coach's own account is never recorded. There is no
 * heartbeat, so "Active now" means a page load in the last ten minutes, not
 * that the client is still looking. Visit times are unix seconds.
 */

export const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

export type DashboardVisit = { id: number; path: string; createdAt: number | null };

/** Where the visits came from: production, or the local mirror as of the last sync. */
export type VisitSource = 'live' | 'last-sync';

export type LastVisit =
    | { kind: 'none'; label: string }
    | { kind: 'active'; label: string; at: number }
    | { kind: 'visited'; label: string; at: number };

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "5m ago", "2h ago", "3d ago", "2w ago", then the date. */
export function relativeTime(atMs: number, nowMs: number, timeZone?: string): string {
    const elapsed = Math.max(0, nowMs - atMs);
    if (elapsed < MINUTE) return 'just now';
    if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m ago`;
    if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h ago`;
    if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d ago`;
    if (elapsed < 5 * 7 * DAY) return `${Math.floor(elapsed / (7 * DAY))}w ago`;
    const sameYear = new Date(atMs).toLocaleDateString('en-US', { year: 'numeric', timeZone }) === new Date(nowMs).toLocaleDateString('en-US', { year: 'numeric', timeZone });
    return `on ${new Date(atMs).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), timeZone })}`;
}

/**
 * The words under the client's name. Only a live read can say "Active now":
 * the mirror is as old as the last sync, so it never claims the client is here.
 */
export function describeLastVisit(latestSeconds: number | null, nowMs: number, source: VisitSource, timeZone?: string): LastVisit {
    if (latestSeconds === null || !Number.isFinite(latestSeconds)) return { kind: 'none', label: 'No visits yet' };
    const at = latestSeconds * 1000;
    if (source === 'live' && nowMs - at < ACTIVE_WINDOW_MS) return { kind: 'active', label: 'Active now', at };
    return { kind: 'visited', label: `Visited ${relativeTime(at, nowMs, timeZone)}`, at };
}

/** The newest visit time in a list, in unix seconds. */
export function latestVisitSeconds(visits: DashboardVisit[]): number | null {
    let latest: number | null = null;
    for (const visit of visits) if (visit.createdAt !== null && (latest === null || visit.createdAt > latest)) latest = visit.createdAt;
    return latest;
}

export function formatVisitTimestamp(atMs: number, timeZone?: string): string {
    return new Date(atMs).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone });
}

export type VisitDay = { key: string; label: string; visits: Array<DashboardVisit & { time: string; page: string }> };

/** Visits grouped by calendar day, newest first, each with its time and page name. */
export function groupVisitsByDate(visits: DashboardVisit[], timeZone?: string): VisitDay[] {
    const days: VisitDay[] = [];
    const sorted = [...visits].sort((a, b) => (b.createdAt ?? -Infinity) - (a.createdAt ?? -Infinity) || b.id - a.id);
    for (const visit of sorted) {
        const at = visit.createdAt === null ? null : new Date(visit.createdAt * 1000);
        const label = at ? at.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone }) : 'Unknown date';
        const time = at ? at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone }) : '';
        let day = days.at(-1);
        if (!day || day.label !== label) { day = { key: `${label}:${days.length}`, label, visits: [] }; days.push(day); }
        day.visits.push({ ...visit, time, page: dashboardPageName(visit.path) });
    }
    return days;
}

const PAGE_NAMES: Record<string, string> = {
    '/dashboard': 'Dashboard',
    '/dashboard/plan': 'Training Plan',
    '/dashboard/feedback': 'Submitted Feedback',
    '/dashboard/resources': 'Resources',
    '/dashboard/progress': 'Progress',
    '/dashboard/nutrition': 'Nutrition',
};

/** A dashboard path as a page name: a known name, else the path after /dashboard/ in sentence case. */
export function dashboardPageName(path: string): string {
    if (PAGE_NAMES[path]) return PAGE_NAMES[path];
    const slug = path.replace(/^\/dashboard\/?/, '') || 'Dashboard';
    return slug.charAt(0).toUpperCase() + slug.slice(1).replace(/-/g, ' ');
}
