import { useEffect, useState, type ReactNode } from 'react';
import { Share, MoreVertical, Menu, PlusSquare, CheckCircle2, Smartphone, Download } from 'lucide-react';
import type { CoachBranding } from '../../lib/coachBranding';
import { DashboardIslandProvider, useDashboardRuntime } from '../../lib/dashboardRuntime';
import { isInstalledApp } from '../../lib/webPushClient';
import PushNotificationsCard from './PushNotificationsCard';

/**
 * A plain, novice-level walkthrough for putting the dashboard on a phone's
 * home screen. There is no app store: the phone's own browser does it. The
 * page shows one phone at a time, guessed from the browser, and both are one
 * tap away. The install itself is wired up by the manifest and head tags in
 * DashboardLayout.astro.
 */
type Phone = 'iphone' | 'android';

function guessPhone(): Phone {
    if (typeof navigator === 'undefined') return 'iphone';
    return /android/i.test(navigator.userAgent) ? 'android' : 'iphone';
}

/** Chrome's deferred install prompt, which it fires before showing its own install bar. */
type InstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };

type Step = { title: string; body: ReactNode; icon?: ReactNode };

function Steps({ steps }: { steps: Step[] }) {
    return (
        <ol className="space-y-3">
            {steps.map((step, index) => (
                <li key={step.title} className="flex gap-4 rounded-xl border border-dash-line bg-white p-5">
                    <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-dash-accent text-sm font-bold text-white">{index + 1}</span>
                    <div className="min-w-0 flex-1">
                        <h3 className="flex items-center gap-2 text-base font-bold text-dash-ink">
                            {step.title}
                            {step.icon && <span aria-hidden="true" className="text-dash-muted">{step.icon}</span>}
                        </h3>
                        <div className="mt-1 space-y-2 text-[15px] leading-relaxed text-dash-muted">{step.body}</div>
                    </div>
                </li>
            ))}
        </ol>
    );
}

function Address({ address }: { address: string }) {
    return <strong className="font-semibold text-dash-ink">{address}</strong>;
}

function buildIphoneSteps(branding: Pick<CoachBranding, 'dashboardAddress' | 'shortName'>): Step[] {
    return [
        {
            title: 'Open Safari',
            body: (
                <>
                    <p>Safari is the blue compass icon that comes with every iPhone and iPad. It has to be Safari for this to work, not Chrome and not a link opened inside Messages, Instagram or email.</p>
                    <p>Type <Address address={branding.dashboardAddress} /> into the bar at the top and sign in the way you usually do.</p>
                </>
            ),
        },
        {
            title: 'Tap the Share button',
            icon: <Share size={18} />,
            body: (
                <>
                    <p>It is the square with an arrow pointing up. On an iPhone it sits at the bottom of the screen, in the middle. On an iPad it is at the top, near the address bar.</p>
                    <p>If you cannot see it, scroll up a little and it will reappear.</p>
                </>
            ),
        },
        {
            title: 'Choose "Add to Home Screen"',
            icon: <PlusSquare size={18} />,
            body: (
                <>
                    <p>A sheet slides up from the bottom. Scroll down the list of options until you see <strong className="font-semibold text-dash-ink">Add to Home Screen</strong>, then tap it.</p>
                    <p>Some newer iPhones show it as a button near the top of the sheet instead.</p>
                </>
            ),
        },
        {
            title: 'Tap "Add"',
            body: <p>You will see the app icon and the name "{branding.shortName}". Leave the name as it is and tap <strong className="font-semibold text-dash-ink">Add</strong> in the top right corner.</p>,
        },
        {
            title: 'Open it from your home screen',
            body: (
                <>
                    <p>Press the home button or swipe up to go to your home screen. The new icon is usually on the last page, or you can swipe down and search for "{branding.shortName}".</p>
                    <p>The first time it opens you may be asked to sign in again. That is normal and only happens once.</p>
                </>
            ),
        },
    ];
}

function buildAndroidSteps(branding: Pick<CoachBranding, 'dashboardAddress' | 'shortName'>): Step[] {
    return [
        {
            title: 'Open Chrome',
            body: (
                <>
                    <p>Chrome is the round red, yellow and green icon. Most Android phones already have it. Use Chrome itself, not a link opened inside Messages, Instagram or email.</p>
                    <p>Type <Address address={branding.dashboardAddress} /> into the bar at the top and sign in the way you usually do.</p>
                </>
            ),
        },
        {
            title: 'Tap the three dots',
            icon: <MoreVertical size={18} />,
            body: <p>They are in the top right corner of Chrome, next to the address bar. A menu opens.</p>,
        },
        {
            title: 'Choose "Add to Home screen"',
            icon: <PlusSquare size={18} />,
            body: (
                <>
                    <p>Look for <strong className="font-semibold text-dash-ink">Add to Home screen</strong> in the menu. On some phones it says <strong className="font-semibold text-dash-ink">Install app</strong> instead. Either one is right.</p>
                    <p>Chrome may also pop up its own "Install" bar at the bottom of the screen. Tapping that works too.</p>
                </>
            ),
        },
        {
            title: 'Tap "Install" or "Add"',
            body: <p>A box shows the app icon and the name "{branding.shortName}". Tap <strong className="font-semibold text-dash-ink">Install</strong> (or <strong className="font-semibold text-dash-ink">Add</strong>) to confirm. Some phones ask a second time; tap it again.</p>,
        },
        {
            title: 'Open it from your home screen',
            body: (
                <>
                    <p>The new icon appears on your home screen, or in your app list with the rest of your apps. Tap it.</p>
                    <p>The first time it opens you may be asked to sign in again. That is normal and only happens once.</p>
                </>
            ),
        },
    ];
}

const phones: { id: Phone; label: string; detail: string }[] = [
    { id: 'iphone', label: 'iPhone', detail: 'or iPad, using Safari' },
    { id: 'android', label: 'Android', detail: 'using Chrome' },
];

export default function ClientInstallGuide({ branding }: { branding?: CoachBranding } = {}) {
    return (
        <DashboardIslandProvider branding={branding}>
            <ClientInstallGuideInner />
        </DashboardIslandProvider>
    );
}

function ClientInstallGuideInner() {
    const { branding } = useDashboardRuntime();
    const [phone, setPhone] = useState<Phone>('iphone');
    const [installed, setInstalled] = useState(false);
    const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);

    useEffect(() => {
        setPhone(guessPhone());
        setInstalled(isInstalledApp());
        // Android Chrome offers a one-tap install; iOS has no equivalent, so the steps stay.
        const capture = (event: Event) => { event.preventDefault(); setInstallPrompt(event as InstallPromptEvent); };
        const done = () => { setInstalled(true); setInstallPrompt(null); };
        window.addEventListener('beforeinstallprompt', capture);
        window.addEventListener('appinstalled', done);
        return () => { window.removeEventListener('beforeinstallprompt', capture); window.removeEventListener('appinstalled', done); };
    }, []);

    async function installNow() {
        if (!installPrompt) return;
        await installPrompt.prompt();
        const { outcome } = await installPrompt.userChoice;
        if (outcome === 'accepted') setInstalled(true);
        setInstallPrompt(null);
    }

    const steps = phone === 'iphone' ? buildIphoneSteps(branding) : buildAndroidSteps(branding);

    return (
        <article className="mx-auto max-w-2xl px-4 py-6 sm:py-8">
            <header className="mb-6">
                <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-dash-muted">Guide</p>
                <h1 className="mt-1 text-2xl font-bold tracking-tight text-dash-ink">Install the app</h1>
                <p className="mt-1.5 text-[15px] leading-relaxed text-dash-muted">
                    Put your dashboard on your phone's home screen so it opens with one tap, just like any other app.
                    There is nothing to download from an app store. It takes about two minutes and your phone's own browser does the work.
                </p>
            </header>

            {installed && (
                <div role="status" className="mb-6 flex items-start gap-3 rounded-xl border border-green-200 bg-green-50 p-4 text-[15px] text-green-800">
                    <CheckCircle2 size={20} className="mt-0.5 shrink-0" aria-hidden="true" />
                    <p><strong className="font-semibold">You're already using the installed app.</strong> There is nothing more to do. Keep this guide handy for a new phone.</p>
                </div>
            )}

            {installPrompt && !installed && (
                <div className="mb-6 rounded-xl border border-dash-accent bg-dash-accent-tint p-5">
                    <h2 className="text-base font-bold text-dash-ink">Your phone can install it right now</h2>
                    <p className="mt-1 text-[15px] leading-relaxed text-dash-muted">Tap the button, then tap <strong className="font-semibold text-dash-ink">Install</strong> when your phone asks. No need to follow the steps below.</p>
                    <button type="button" onClick={() => void installNow()} className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-lg bg-dash-accent px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-dash-accent-deep">
                        <Download size={18} aria-hidden="true" />
                        Install now
                    </button>
                </div>
            )}

            <section aria-label="Choose your phone" className="mb-6">
                <h2 className="mb-2.5 text-[11px] font-bold uppercase tracking-[0.08em] text-dash-muted">Which phone do you have?</h2>
                <div role="group" aria-label="Phone" className="grid grid-cols-2 gap-3">
                    {phones.map((option) => {
                        const selected = option.id === phone;
                        return (
                            <button
                                key={option.id}
                                type="button"
                                aria-pressed={selected}
                                onClick={() => setPhone(option.id)}
                                className={`flex min-h-11 items-center gap-3 rounded-xl border p-4 text-left transition-colors ${selected ? 'border-dash-accent bg-dash-accent-tint text-dash-ink' : 'border-dash-line bg-white text-dash-muted hover:border-dash-control hover:text-dash-ink'}`}
                            >
                                <Smartphone size={22} className={selected ? 'text-dash-accent' : 'text-dash-faint'} aria-hidden="true" />
                                <span>
                                    <span className="block text-base font-bold">{option.label}</span>
                                    <span className="block text-sm text-dash-muted">{option.detail}</span>
                                </span>
                            </button>
                        );
                    })}
                </div>
            </section>

            <section aria-labelledby="install-steps" className="mb-8">
                <h2 id="install-steps" className="mb-3 text-lg font-bold text-dash-ink">
                    {phone === 'iphone' ? 'On an iPhone or iPad' : 'On an Android phone'}
                </h2>
                <Steps steps={steps} />
                {phone === 'android' && (
                    <div className="mt-3 rounded-xl border border-dash-line bg-white p-5 text-[15px] leading-relaxed text-dash-muted">
                        <h3 className="mb-1 flex items-center gap-2 text-base font-bold text-dash-ink">
                            Using Samsung Internet instead?
                            <Menu size={18} className="text-dash-muted" aria-hidden="true" />
                        </h3>
                        <p>Tap the three lines in the bottom right corner, then <strong className="font-semibold text-dash-ink">Add page to</strong>, then <strong className="font-semibold text-dash-ink">Home screen</strong>, then <strong className="font-semibold text-dash-ink">Add</strong>.</p>
                    </div>
                )}
            </section>

            <PushNotificationsCard className="mb-8" />

            <section aria-labelledby="after-install" className="mb-8">
                <h2 id="after-install" className="mb-3 text-lg font-bold text-dash-ink">What to expect afterwards</h2>
                <ul className="space-y-3 text-[15px] leading-relaxed text-dash-muted">
                    <li className="flex gap-3"><span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-dash-accent" /><span>It opens full screen, without the browser's address bar, so there is more room for your workout.</span></li>
                    <li className="flex gap-3"><span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-dash-accent" /><span>It always shows the latest version. There are no updates to install.</span></li>
                    <li className="flex gap-3"><span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-dash-accent" /><span>You still need an internet connection, the same as in the browser.</span></li>
                    <li className="flex gap-3"><span aria-hidden="true" className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-dash-accent" /><span>Everything is the same account. Anything you do in the app shows up in the browser, and the other way round.</span></li>
                </ul>
            </section>

            <section aria-labelledby="install-help">
                <h2 id="install-help" className="mb-3 text-lg font-bold text-dash-ink">If something looks different</h2>
                <dl className="space-y-3 text-[15px] leading-relaxed text-dash-muted">
                    <div className="rounded-xl border border-dash-line bg-white p-5">
                        <dt className="font-semibold text-dash-ink">I can't find "Add to Home Screen"</dt>
                        <dd className="mt-1">You are probably not in Safari or Chrome itself. Links tapped inside Messages, Instagram, Facebook or email open in a mini browser that cannot install apps. Close it, open Safari or Chrome on its own, and type the address in yourself. Private or Incognito browsing also hides the option.</dd>
                    </div>
                    <div className="rounded-xl border border-dash-line bg-white p-5">
                        <dt className="font-semibold text-dash-ink">It asked me to sign in again</dt>
                        <dd className="mt-1">That is expected the first time the installed app opens, and now and then afterwards. Sign in the same way you always do. Nothing has gone wrong.</dd>
                    </div>
                    <div className="rounded-xl border border-dash-line bg-white p-5">
                        <dt className="font-semibold text-dash-ink">I want to remove it</dt>
                        <dd className="mt-1">Press and hold the icon on your home screen, then choose <strong className="font-semibold text-dash-ink">Remove</strong> (iPhone) or <strong className="font-semibold text-dash-ink">Uninstall</strong> (Android). Your account and your training are not affected. You can add it again any time.</dd>
                    </div>
                    <div className="rounded-xl border border-dash-line bg-white p-5">
                        <dt className="font-semibold text-dash-ink">Still stuck?</dt>
                        <dd className="mt-1">Send {branding.coachName} a message from the Messages tab and say which phone you have. A screenshot of what you see helps.</dd>
                    </div>
                </dl>
            </section>
        </article>
    );
}
