import { ChevronRight, LogOut, Smartphone } from 'lucide-react';
import { DashboardIslandProvider, useDashboardRuntime } from '../../lib/dashboardRuntime';
import type { CoachBranding } from '../../lib/coachBranding';
import PushNotificationsCard from './PushNotificationsCard';

export default function ClientSettings({ branding, logoutUrl }: { branding?: CoachBranding; logoutUrl?: string }) {
    const { dashboardUrl, readOnly } = useDashboardRuntime();
    const install = dashboardUrl('/dashboard/guides/install');
    return (
        <DashboardIslandProvider branding={branding}>
            <div className="mx-auto max-w-2xl space-y-5 px-4 py-5 sm:py-8">
                <h1 className="text-2xl font-bold tracking-tight text-dash-ink">Settings</h1>
                <section aria-labelledby="device-heading" className="space-y-3">
                    <h2 id="device-heading" className="text-[11px] font-bold uppercase tracking-wider text-dash-muted">This device</h2>
                    <a href={install} className="flex min-h-11 items-center gap-3 rounded-xl border border-dash-line bg-white p-4">
                        <Smartphone size={20} className="text-dash-accent" aria-hidden="true" />
                        <span className="flex-1"><strong className="block text-[15px]">Install the app</strong>
                            <span className="text-sm text-dash-muted">Add your dashboard to the home screen.</span>
                        </span>
                        <ChevronRight size={18} aria-hidden="true" />
                    </a>
                </section>
                {readOnly || !logoutUrl
                    ? <p className="text-sm text-dash-muted">Notifications, reminder preferences and sign-out are available on the client’s device.</p>
                    : <>
                        <PushNotificationsCard installGuideHref={install} />
                        <a href={logoutUrl} data-logout className="flex min-h-11 items-center justify-center gap-2 text-sm font-semibold text-dash-ink">
                            <LogOut size={16} aria-hidden="true" />Log out
                        </a>
                        <p className="text-center text-sm text-dash-muted">Logging out turns off notifications on this device.</p>
                    </>}
            </div>
        </DashboardIslandProvider>
    );
}
