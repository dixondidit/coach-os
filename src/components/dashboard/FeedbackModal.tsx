import { Check } from 'lucide-react';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useDashboardRuntime, isSignedOut } from '../../lib/dashboardRuntime';
import { getReadableDate } from '../../utils/date';
import SheetDialog from './SheetDialog';
import SignedOutNotice from './SignedOutNotice';

type FeedbackModalProps = {
    isOpen: boolean;
    onClose: () => void;
    clientName?: string; // Optional if not used, or remove. Keeping as optional for potential future use or prop consistency.
    defaultDate: string; // YYYY-MM-DD
    readOnly?: boolean;
    returnFocusTo?: RefObject<HTMLElement | null>;
};

// Well within communicationSendSchema's 4,000-character limit; the textarea stops input here, so the counter says why.
const MAX_LENGTH = 2000;

/**
 * Post-workout feedback bottom sheet / modal dialog (#354, #481, #489). Routes
 * feedback into Messages (`POST /api/communication`) so replies live in the
 * same workout thread. Every way out (Cancel, Done, Escape, the backdrop) goes
 * through SheetDialog's native <dialog>.close(), restoring focus to the opener.
 */
export default function FeedbackModal({ isOpen, onClose, defaultDate, readOnly: propsReadOnly = false, returnFocusTo }: FeedbackModalProps) {
    const runtime = useDashboardRuntime();
    const readOnly = runtime.readOnly || propsReadOnly;
    // One draft per workout, so a note started for one day never shows up in another day's sheet (#520).
    const [drafts, setDrafts] = useState<Record<string, string>>({});
    const message = drafts[defaultDate] ?? '';
    // Bumped on every edit, per workout, so a send's answer can tell whether the draft is still the text it sent.
    const revisions = useRef<Record<string, number>>({});
    const setMessage = (value: string) => {
        revisions.current[defaultDate] = (revisions.current[defaultDate] ?? 0) + 1;
        setDrafts(current => ({ ...current, [defaultDate]: value }));
    };
    // Only the sheet that sent is sending; a reopened sheet, for any workout, starts free.
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [submitStatus, setSubmitStatus] = useState<'idle' | 'success' | 'sent-earlier' | 'error' | 'signed-out'>('idle');
    const [sentConversationId, setSentConversationId] = useState<string | null>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const field = useRef<HTMLTextAreaElement>(null);
    const sent = useRef<HTMLDivElement>(null);
    // Each workout's unconfirmed send keeps its idempotency key, so a retry of the same text reuses it.
    const pendingSends = useRef<Record<string, { body: string; messageId: string }>>({});
    // Counts closes, so a send knows whether the sheet it started in is still the one showing (#520).
    const openInstance = useRef(0);
    const shownDate = useRef(defaultDate);
    shownDate.current = defaultDate;
    const titleId = useId();
    const fieldId = useId();
    const counterId = useId();

    const readableDate = /^\d{4}-\d{2}-\d{2}$/.test(defaultDate) ? getReadableDate(defaultDate) : defaultDate;

    // The focused Submit button disappears with the form; keep focus in the dialog, on the confirmation.
    useEffect(() => { if (submitStatus === 'success') sent.current?.focus(); }, [submitStatus]);

    const handleClosed = () => {
        openInstance.current += 1;
        setIsSubmitting(false);
        setSubmitStatus('idle');
        setSentConversationId(null);
        onClose();
    };

    const messagesHref = (() => {
        const params = new URLSearchParams();
        if (sentConversationId) params.set('conversationId', sentConversationId);
        if (typeof window !== 'undefined' && !runtime.dashboardBase) {
            const impersonate = new URL(window.location.href).searchParams.get('impersonate');
            if (impersonate) params.set('impersonate', impersonate);
        }
        const query = params.toString();
        return runtime.dashboardUrl(query ? `/dashboard/messages?${query}` : '/dashboard/messages');
    })();

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (readOnly) return;
        const workoutDate = defaultDate;
        const body = message.trim();
        if (!body) return;
        const instance = openInstance.current;
        const revision = revisions.current[workoutDate] ?? 0;
        // The answer only speaks to the sheet that sent it: closed or reopened since (maybe for another workout), it stays quiet.
        const stillShowing = () => instance === openInstance.current && Boolean(dialog.current?.open);
        setIsSubmitting(true);
        setSubmitStatus('idle');

        let pending = pendingSends.current[workoutDate];
        if (pending?.body !== body) {
            pending = { body, messageId: crypto.randomUUID() };
            pendingSends.current[workoutDate] = pending;
        }
        const { messageId } = pending;

        try {
            const url = new URL('/api/communication', window.location.origin);
            const impersonate = !runtime.apiBase ? new URL(window.location.href).searchParams.get('impersonate') : null;
            if (impersonate) url.searchParams.set('impersonate', impersonate);
            const response = await runtime.apiFetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    action: 'send',
                    messageId,
                    workoutDate,
                    body,
                }),
            });

            if (!response.ok) {
                throw new Error('Failed to submit feedback');
            }

            const payload = await response.json().catch(() => null) as { message?: { conversation_id?: unknown } } | null;
            const conversationId = typeof payload?.message?.conversation_id === 'string' && payload.message.conversation_id.trim()
                ? payload.message.conversation_id.trim()
                : null;
            if (!conversationId) {
                throw new Error('Failed to confirm saved feedback');
            }

            if (pendingSends.current[workoutDate]?.messageId === messageId) delete pendingSends.current[workoutDate];
            // Clear and confirm only the text that was sent; anything typed while it was sending stays, unsent.
            const edited = (revisions.current[workoutDate] ?? 0) !== revision;
            if (!edited) {
                setDrafts((all) => {
                    const next = { ...all };
                    delete next[workoutDate];
                    return next;
                });
            }
            if (!stillShowing()) {
                // A retry of this note from a reopened sheet may have failed first; the note landed, so drop that failure.
                if (!edited && dialog.current?.open && shownDate.current === workoutDate) setSubmitStatus(status => status === 'error' || status === 'signed-out' ? 'idle' : status);
                return;
            }
            if (edited) {
                setSubmitStatus('sent-earlier');
                return;
            }
            setSentConversationId(conversationId);
            setSubmitStatus('success');

        } catch (error) {
            console.error(error);
            // Its key gone means another attempt at the same note (from an earlier sheet) already landed.
            if (!stillShowing() || pendingSends.current[workoutDate]?.messageId !== messageId) return;
            setSubmitStatus(isSignedOut(error) ? 'signed-out' : 'error');
        } finally {
            if (instance === openInstance.current) setIsSubmitting(false);
        }
    };

    return (
        <SheetDialog
            open={isOpen}
            labelledBy={titleId}
            onClose={handleClosed}
            dialogRef={dialog}
            initialFocus={readOnly ? 'auto' : field}
            returnFocusTo={returnFocusTo}
        >
            {submitStatus === 'success' ? (
                <div ref={sent} tabIndex={-1} role="status" className="py-4 text-center outline-none">
                    <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-dash-ink text-white">
                        <Check size={22} strokeWidth={2.5} aria-hidden="true" />
                    </div>
                    <h2 className="text-base font-bold text-dash-ink" id={titleId}>Sent to {runtime.branding.coachName}</h2>
                    <p className="mt-1.5 text-sm text-dash-muted">Your note is saved in Messages for this workout. Replies show up there.</p>
                    <div className="mt-5 flex flex-col gap-2 sm:flex-row-reverse sm:justify-center">
                        <a
                            href={messagesHref}
                            className="inline-flex min-h-11 w-full items-center justify-center rounded-[10px] bg-dash-accent px-4 text-sm font-bold text-white transition-colors hover:bg-dash-accent-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dash-accent sm:w-auto"
                        >
                            View in Messages →
                        </a>
                        <button
                            type="button"
                            onClick={() => dialog.current?.close()}
                            className="inline-flex min-h-11 w-full items-center justify-center rounded-[10px] border border-dash-control-edge bg-white px-4 text-sm font-semibold text-dash-ink transition-colors hover:border-dash-ink hover:bg-dash-ground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dash-accent sm:w-auto"
                        >
                            Done
                        </button>
                    </div>
                </div>
            ) : (
                <>
                    <div className="min-w-0">
                        <h2 className="text-base font-bold text-dash-ink" id={titleId}>
                            Workout Feedback
                        </h2>
                        <p className="mt-0.5 text-[13px] text-dash-muted">
                            For {readableDate}
                        </p>
                    </div>
                    {readOnly && (
                        <p role="note" className="mt-3 rounded-[10px] border border-dash-line bg-dash-ground px-3 py-2 text-xs text-dash-muted">
                            Feedback is disabled in this read-only preview.
                        </p>
                    )}
                    <form onSubmit={handleSubmit} className="mt-3">
                        <label htmlFor={fieldId} className="mb-1.5 block text-xs font-bold uppercase tracking-[0.06em] text-dash-muted">
                            Your feedback
                        </label>
                        <textarea
                            id={fieldId}
                            disabled={readOnly}
                            ref={field}
                            value={message}
                            onChange={(e) => setMessage(e.target.value)}
                            rows={4}
                            className="block w-full rounded-[10px] border-[1.5px] border-dash-control-edge bg-white p-3 text-base text-dash-ink placeholder:text-dash-faint focus:border-dash-accent disabled:bg-dash-ground disabled:text-dash-muted"
                            placeholder="How did the session go? Any pain or issues?"
                            required
                            maxLength={MAX_LENGTH}
                            aria-describedby={counterId}
                        />
                        <p id={counterId} className={`mt-1 text-right text-xs tabular-nums ${message.length >= MAX_LENGTH ? 'font-semibold text-red-700' : 'text-dash-muted'}`}>
                            {message.length.toLocaleString('en-US')} / {MAX_LENGTH.toLocaleString('en-US')} characters
                        </p>
                        {submitStatus === 'sent-earlier' && (
                            <p role="status" className="mt-2 text-center text-sm text-dash-muted">Your earlier version reached {runtime.branding.coachName}. The edits above are not sent yet.</p>
                        )}
                        {submitStatus === 'error' && (
                            <p role="alert" className="mt-2 text-center text-sm font-medium text-red-700">Something went wrong. Please try again.</p>
                        )}
                        {submitStatus === 'signed-out' && (
                            <SignedOutNotice className="mt-3" message="Your sign-in expired before this was sent." />
                        )}
                        <div className="mt-4 flex flex-col gap-2 sm:flex-row-reverse">
                            <button
                                type="submit"
                                disabled={readOnly || isSubmitting || !message.trim()}
                                className="inline-flex min-h-11 w-full items-center justify-center rounded-[10px] bg-dash-ink px-4 text-sm font-bold text-white transition-colors hover:bg-dash-accent-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dash-accent disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
                            >
                                {isSubmitting ? 'Sending...' : 'Submit Feedback'}
                            </button>
                            <button
                                type="button"
                                onClick={() => dialog.current?.close()}
                                className="inline-flex min-h-11 w-full items-center justify-center rounded-[10px] border border-dash-control-edge bg-white px-4 text-sm font-semibold text-dash-ink transition-colors hover:border-dash-ink hover:bg-dash-ground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dash-accent sm:w-auto"
                            >
                                Cancel
                            </button>
                        </div>
                    </form>
                </>
            )}
        </SheetDialog>
    );
}
