import { Settings } from 'lucide-react';
/**
 * The client dashboard's chrome — one wordmark bar and one tab set — shared by
 * the Astro layout and the Coach OS preview so the two cannot drift. Both
 * render it statically: nothing here needs a browser.
 */
import { DEFAULT_COACH_BRANDING, normalizeCoachBranding, type CoachBranding } from '../../lib/coachBranding';

/** A dashboard tab. `phoneBar: false` keeps it in the top row only, off the phone's bottom bar. */
export type DashboardTab = { name: string; path: string; icon: string; phoneBar?: boolean };

type HeaderProps = {
    homeHref: string;
    /** Who is signed in, shown from the small breakpoint up. */
    identity?: string;
    settingsHref?: string;
    label?: string;
    branding?: Pick<CoachBranding, 'appName'>;
};

export function DashboardHeader({ homeHref, identity, settingsHref = '/dashboard/settings', label = 'Dashboard header', branding }: HeaderProps) {
    const appName = branding?.appName?.trim() || DEFAULT_COACH_BRANDING.appName;
    const resolvedBranding = normalizeCoachBranding(branding);
    return (
        <header aria-label={label} className="flex h-[calc(3.25rem+env(safe-area-inset-top))] items-center justify-between border-b border-dash-line bg-white px-4 pt-[env(safe-area-inset-top)]">
            <a href={homeHref} className="text-[15px] font-bold tracking-tight text-dash-ink">{branding ? appName : resolvedBranding.appName}</a>
            <div className="flex items-center gap-4">
                {identity && <span className="hidden text-[13px] text-dash-muted sm:inline">{identity}</span>}
                <a href={settingsHref} aria-label="Settings" className="-mr-2 inline-flex h-11 w-11 items-center justify-center rounded-lg text-dash-muted hover:text-dash-ink">
                    <Settings size={20} aria-hidden="true" />
                </a>
            </div>
        </header>
    );
}

type TabsProps = {
    tabs: readonly DashboardTab[];
    /** The page being shown, in `/dashboard/...` terms. */
    currentPath: string;
    /** Where `/dashboard` lives for this host — the preview mounts it under a client-local base. */
    basePath?: string;
    label?: string;
    /**
     * `adaptive` puts the tabs in a bottom bar on a phone and a top row from the
     * small breakpoint up. `top` keeps the row at the top everywhere, for full-
     * screen walkthroughs that need the whole phone screen below it.
     */
    placement?: 'adaptive' | 'top';
    /** Optional unread counts keyed by tab path (e.g. `'/dashboard/messages'`). */
    badges?: Record<string, number>;
};

export function DashboardTabs({ tabs, currentPath, basePath = '/dashboard', label = 'Dashboard', placement = 'adaptive', badges }: TabsProps) {
    const activePath = currentPath === '/dashboard/resources' || currentPath.startsWith('/dashboard/guides/') ? '/dashboard/library' : currentPath;
    const isSelected = (tab: DashboardTab) => activePath === tab.path || (tab.path === '/dashboard' && currentPath === '/dashboard/');
    const href = (tab: DashboardTab) => tab.path.replace('/dashboard', basePath);
    const badgeLabel = (count: number) => (count > 99 ? '99+' : String(count));
    const topRow = (
        <nav aria-label={label} className={`${placement === 'adaptive' ? 'hidden sm:block' : ''} border-b border-dash-line bg-white`}>
            <div className="mx-auto flex max-w-3xl justify-center-safe gap-1 overflow-x-auto px-2">
                {tabs.map((tab) => {
                    const selected = isSelected(tab);
                    const count = badges?.[tab.path] ?? 0;
                    return (
                        <a
                            key={tab.path}
                            href={href(tab)}
                            aria-current={selected ? 'page' : undefined}
                            className={`flex shrink-0 items-center gap-1 border-b-2 px-1.5 py-3.5 md:gap-2 md:px-3 text-[11px] font-bold uppercase tracking-[0.08em] transition-colors ${selected ? 'border-dash-accent text-dash-accent' : 'border-transparent text-dash-muted hover:text-dash-ink'}`}
                        >
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.25" d={tab.icon} /></svg>
                            {tab.name}
                            {count > 0 && (
                                <>
                                    <span
                                        data-tab-count={tab.path} aria-hidden="true"
                                        className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-dash-accent px-1.5 text-[10px] font-bold leading-none tracking-normal text-white tabular-nums"
                                    >
                                        {badgeLabel(count)}
                                    </span>
                                    <span data-tab-unread={tab.path} className="sr-only">{` (${count} unread)`}</span>
                                </>
                            )}
                        </a>
                    );
                })}
            </div>
        </nav>
    );
    if (placement === 'top') return topRow;
    return (
        <>
            {topRow}
            <nav aria-label={label} className="fixed inset-x-0 bottom-0 z-40 border-t border-dash-line bg-white pb-[env(safe-area-inset-bottom)] sm:hidden">
                <div className="grid h-16 auto-cols-fr grid-flow-col">
                    {tabs.filter((tab) => tab.phoneBar !== false).map((tab) => {
                        const selected = isSelected(tab);
                        const count = badges?.[tab.path] ?? 0;
                        return (
                            <a
                                key={tab.path}
                                href={href(tab)}
                                aria-current={selected ? 'page' : undefined}
                                className={`flex flex-col items-center justify-center gap-1 text-[10px] font-semibold uppercase tracking-[0.04em] ${selected ? 'text-dash-accent' : 'text-dash-muted'}`}
                            >
                                <span className="relative inline-flex">
                                    <svg className="h-[22px] w-[22px]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d={tab.icon} /></svg>
                                    {count > 0 && (
                                        <span
                                            data-tab-count={tab.path} aria-hidden="true"
                                            className="absolute -top-1.5 left-3.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-dash-accent px-1 text-[10px] font-bold leading-none tracking-normal text-white ring-2 ring-white tabular-nums"
                                        >
                                            {badgeLabel(count)}
                                        </span>
                                    )}
                                </span>
                                {tab.name}
                                {count > 0 && <span data-tab-unread={tab.path} className="sr-only">{` (${count} unread)`}</span>}
                            </a>
                        );
                    })}
                </div>
            </nav>
        </>
    );
}
