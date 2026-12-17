import { useEffect, useState } from 'react';
import { BellRing } from 'lucide-react';
import { isSignedOut, useDashboardRuntime } from '../../lib/dashboardRuntime';
import { currentSubscription, isAppleMobile, pushSupport, subscribeDevice, unsubscribeDevice, type PushSupport } from '../../lib/webPushClient';
import SignedOutNotice from './SignedOutNotice';

type Props = {
    /** Where the "install first" note sends iPhone readers; omit on the install guide itself. */
    installGuideHref?: string;
    className?: string;
    /** Heading level for the card title (use 3 when nested inside an h2 section such as Resources). */
    headingLevel?: 2 | 3;
};

/**
 * "Get notified when Coach writes": one opt-in switch for push notifications on
 * this device. Permission is requested only from the tap. Once notifications
 * are on and the coach has reminders on for this client, a "Remind me" switch
 * under it mutes scheduled reminders only (#407). Hidden in Coach OS's
 * client-dashboard preview, which registers no service worker.
 */
export default function PushNotificationsCard(props: Props) {
    const { apiBase } = useDashboardRuntime();
    if (apiBase) return null;
    return <PushNotificationsToggle {...props} />;
}

type Status = 'loading' | 'off' | 'on' | 'denied' | 'unavailable';

function PushNotificationsToggle({ installGuideHref, className = '', headingLevel = 2 }: Props) {
    const { apiFetch, branding } = useDashboardRuntime();
    const [support, setSupport] = useState<PushSupport | null>(null);
    const [status, setStatus] = useState<Status>('loading');
    const [publicKey, setPublicKey] = useState('');
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<'error' | 'signed-out' | null>(null);

    const post = (path: string, body: unknown) => apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    useEffect(() => {
        const found = pushSupport();
        setSupport(found);
        if (found !== 'ready') return;
        let live = true;
        // The key is fetched up front so the tap goes straight to the permission prompt;
        // iOS only shows it while the tap still counts as the user's own action.
        void (async () => {
            try {
                const response = await apiFetch('/api/push/subscribe');
                const body = response.ok ? await response.json() as { publicKey?: string } : {};
                if (!live) return;
                if (!body.publicKey) { setStatus('unavailable'); return; }
                setPublicKey(body.publicKey);
                if (Notification.permission === 'denied') { setStatus('denied'); return; }
                const subscription = Notification.permission === 'granted' ? await currentSubscription() : null;
                if (live) setStatus(subscription ? 'on' : 'off');
            } catch (error) {
                if (!live) return;
                if (isSignedOut(error)) setFailure('signed-out');
                setStatus('unavailable');
            }
        })();
        return () => { live = false; };
    }, []);

    async function toggle() {
        setBusy(true);
        setFailure(null);
        try {
            if (status === 'on') {
                const subscription = await currentSubscription();
                if (subscription) await unsubscribeDevice(subscription, post);
                setStatus('off');
            } else {
                const permission = await Notification.requestPermission();
                if (permission !== 'granted') { setStatus(permission === 'denied' ? 'denied' : 'off'); return; }
                await subscribeDevice(publicKey, post);
                setStatus('on');
            }
        } catch (error) {
            setFailure(isSignedOut(error) ? 'signed-out' : 'error');
        } finally {
            setBusy(false);
        }
    }

    const on = status === 'on';
    const canToggle = support === 'ready' && (status === 'on' || status === 'off') && !busy;
    const Heading = headingLevel === 3 ? 'h3' : 'h2';

    return (
        <section aria-labelledby="push-notifications-title" className={`rounded-xl border border-dash-line bg-white p-4 sm:p-5 ${className}`}>
            <div className="flex items-start gap-3.5">
                <span aria-hidden="true" className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-dash-accent-tint text-dash-accent">
                    <BellRing size={18} />
                </span>
                <div className="min-w-0 flex-1">
                    <Heading id="push-notifications-title" className="text-[15px] font-semibold leading-snug text-dash-ink">Get notified when {branding.coachName} writes</Heading>
                    <p id="push-notifications-detail" className="mt-1 text-sm leading-relaxed text-dash-muted">
                        This device shows a notification when {branding.coachName} sends you a message, updates your plan or posts a session recap. It never shows what the message says.
                    </p>
                </div>
                {support === 'ready' && (
                    <button
                        type="button"
                        role="switch"
                        aria-checked={on}
                        aria-labelledby="push-notifications-title"
                        aria-describedby="push-notifications-detail"
                        disabled={!canToggle}
                        onClick={() => void toggle()}
                        className={`relative mt-0.5 inline-flex h-8 w-14 shrink-0 items-center rounded-full transition-colors before:absolute before:-inset-y-1.5 before:inset-x-0 disabled:opacity-50 ${on ? 'bg-dash-accent' : 'bg-dash-control'}`}
                    >
                        <span aria-hidden="true" className={`inline-block h-6 w-6 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-7' : 'translate-x-1'}`} />
                    </button>
                )}
            </div>
            <Note support={support} status={status} failure={failure} installGuideHref={installGuideHref} shortName={branding.shortName} />
            {status === 'on' && <ReminderToggle headingLevel={headingLevel === 3 ? 4 : 3} />}
        </section>
    );
}

type Reminders = { offered: boolean; muted: boolean };

/**
 * "Remind me": the client's mute for scheduled reminders, saved for the client
 * (every device), not this device. Shown only while the coach offers reminders
 * (workout days or a habit prompt, #409); messages, plan updates and recaps
 * still notify while it is off.
 */
function ReminderToggle({ headingLevel = 3 }: { headingLevel?: 3 | 4 }) {
    const { apiFetch } = useDashboardRuntime();
    const [reminders, setReminders] = useState<Reminders | null>(null);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<'error' | 'signed-out' | null>(null);

    useEffect(() => {
        let live = true;
        void apiFetch('/api/push/reminders')
            .then(async (response) => { if (live && response.ok) setReminders(await response.json() as Reminders); })
            .catch(() => {});
        return () => { live = false; };
    }, []);

    if (!reminders?.offered) return null;

    async function toggle() {
        if (!reminders) return;
        setBusy(true);
        setFailure(null);
        try {
            const response = await apiFetch('/api/push/reminders', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ muted: !reminders.muted }),
            });
            if (!response.ok) throw new Error(`Reminder setting not saved: ${response.status}`);
            setReminders(await response.json() as Reminders);
        } catch (error) {
            setFailure(isSignedOut(error) ? 'signed-out' : 'error');
        } finally {
            setBusy(false);
        }
    }

    const on = !reminders.muted;
    const Heading = headingLevel === 4 ? 'h4' : 'h3';
    return (
        <div className="mt-4 border-t border-dash-line-soft pt-4">
            <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-dash-muted">All devices</p>
            <div className="flex items-start gap-3.5">
                <div className="min-w-0 flex-1">
                    <Heading id="workout-reminders-title" className="text-[15px] font-semibold text-dash-ink">Workout reminders</Heading>
                    <p id="workout-reminders-detail" className="mt-1 text-sm leading-relaxed text-dash-muted">
                        Get at most one reminder a day for a planned workout or habit. Turning reminders off keeps messages, plan updates and recaps on.
                    </p>
                </div>
                <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-labelledby="workout-reminders-title"
                    aria-describedby="workout-reminders-detail"
                    disabled={busy}
                    onClick={() => void toggle()}
                    className={`relative mt-0.5 inline-flex h-8 w-14 shrink-0 items-center rounded-full transition-colors before:absolute before:-inset-y-1.5 before:inset-x-0 disabled:opacity-50 ${on ? 'bg-dash-accent' : 'bg-dash-control'}`}
                >
                    <span aria-hidden="true" className={`inline-block h-6 w-6 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-7' : 'translate-x-1'}`} />
                </button>
            </div>
            {failure === 'signed-out' && <SignedOutNotice className="mt-3" />}
            {failure === 'error' && <p role="alert" className="mt-3 text-sm leading-relaxed text-red-700">That didn't save. Check your connection and try again.</p>}
        </div>
    );
}

function Note({ support, status, failure, installGuideHref, shortName }: { support: PushSupport | null; status: Status; failure: 'error' | 'signed-out' | null; installGuideHref?: string; shortName: string }) {
    const note = 'mt-3 text-sm leading-relaxed';
    if (failure === 'signed-out') return <SignedOutNotice className="mt-3" />;
    if (support === 'install-first') {
        return (
            <p className={`${note} text-dash-muted`}>
                On an iPhone or iPad, notifications only work in the installed app. Add it to your home screen first, open it from there, and turn this on.
                {installGuideHref && <> <a href={installGuideHref} className="font-semibold text-dash-accent underline hover:text-dash-accent-deep">How to install the app</a></>}
            </p>
        );
    }
    if (support === 'unsupported') {
        // An installed iPhone app without Web Push is on iOS older than 16.4.
        const message = isAppleMobile(navigator)
            ? 'Notifications need iOS 16.4 or later. Update your iPhone or iPad in Settings, then open the app and turn this on.'
            : "This browser can't show notifications. Try the app on your phone instead.";
        return <p className={`${note} text-dash-muted`}>{message}</p>;
    }
    if (failure === 'error') return <p role="alert" className={`${note} text-red-700`}>That didn't work. Check your connection and try again.</p>;
    if (status === 'denied') return <p className={`${note} text-dash-muted`}>Notifications are blocked for this app. Allow them for {shortName} in your phone's Settings, then come back and turn this on.</p>;
    if (status === 'unavailable') return <p className={`${note} text-dash-muted`}>Notifications aren't available right now.</p>;
    if (status === 'on') return <p role="status" className={`${note} text-green-800`}>Notifications are on for this device.</p>;
    return null;
}
