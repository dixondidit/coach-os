import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Timer } from 'lucide-react';
import {
    formatRestTime,
    isRestTimerFinished,
    parseRestDuration,
    remainingSeconds,
    type RestTimerState,
} from '../../lib/restTimer';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import { RestTimerContext } from './workoutContext';

type RestChipProps = {
    /** Raw authored `Group.rest` string to parse. */
    rest: string;
    /** Visible label shown on the pill, e.g. "Rest 90s". */
    label: string;
    /** Optional round transition context passed to the sticky bar, e.g. "R1 → R2". */
    context?: string;
    /** Plain-text rendering for Coach OS read-only preview, non-parseable prose, or standalone renders. */
    plain: ReactNode;
    className?: string;
};

/**
 * Tappable cobalt-tinted pill for any parseable `Group.rest` string (issue #485).
 * Expands transparently to at least 44px hit height while keeping layout height compact.
 * Falls back to `plain` in Coach OS `readOnly` preview or when `rest` is non-numeric prose.
 */
export function RestChip({ rest, label, context, plain, className = '-my-[7px]' }: RestChipProps) {
    const { readOnly } = useDashboardRuntime();
    const timer = useContext(RestTimerContext);
    const seconds = parseRestDuration(rest);
    if (readOnly || !timer || seconds === null) return <>{plain}</>;
    return (
        <button
            type="button"
            onClick={() => timer.start(seconds, context)}
            aria-label={`Start rest timer: ${label}`}
            className={`group inline-flex min-h-11 items-center text-left ${className}`}
        >
            <span className="inline-flex min-h-[26px] items-center gap-1 rounded-full bg-dash-accent-tint px-2.5 py-0.5 text-xs font-semibold text-dash-accent transition-colors group-hover:bg-dash-accent group-hover:text-white">
                <Timer size={13} strokeWidth={2.25} aria-hidden="true" className="shrink-0" />
                <span>{label}</span>
            </span>
        </button>
    );
}

type RestTimerBarProps = {
    timer: RestTimerState;
    onAdjust: (deltaSeconds: number) => void;
    onDismiss: () => void;
};

/**
 * Compact sticky dark Ledger rest countdown bar (issue #485).
 * Pinned above the mobile bottom tab bar (`bottom-[calc(4rem+env(safe-area-inset-bottom))]`)
 * and at the bottom on desktop (`sm:bottom-4`). Ticks off wall-clock `endsAt` so
 * screen locks and app switches never cause drift. Reaches a quiet "Rest over"
 * state (`role="status"` + optional gentle vibration) with 1-tap dismiss; never
 * plays loud audio or blocks workout interaction. Skip becomes Done in place, and
 * focus on -15s moves to Done when the countdown ends and removes it (#524 L3).
 */
export default function RestTimerBar({ timer, onAdjust, onDismiss }: RestTimerBarProps) {
    const [now, setNow] = useState(() => Date.now());
    const vibratedForEndsAt = useRef<number | null>(null);
    const dismissButton = useRef<HTMLButtonElement>(null);
    // Set when -15s is removed while it holds focus; read once the Done state commits.
    const minusHadFocus = useRef(false);
    const trackMinus = useCallback((node: HTMLButtonElement | null) => () => {
        if (node && document.activeElement === node) minusHadFocus.current = true;
    }, []);

    // Sync immediately whenever a new timer starts or is adjusted.
    useEffect(() => {
        setNow(Date.now());
    }, [timer.endsAt]);

    const finished = isRestTimerFinished(timer, now);
    const secondsLeft = remainingSeconds(timer, now);

    // Wall-clock tick while running, plus instant resync after screen lock or tab switch.
    useEffect(() => {
        if (finished) return;
        const sync = () => setNow(Date.now());
        const interval = window.setInterval(sync, 250);
        document.addEventListener('visibilitychange', sync);
        window.addEventListener('focus', sync);
        return () => {
            window.clearInterval(interval);
            document.removeEventListener('visibilitychange', sync);
            window.removeEventListener('focus', sync);
        };
    }, [finished, timer.endsAt]);

    useLayoutEffect(() => {
        if (!finished || !minusHadFocus.current) return;
        minusHadFocus.current = false;
        dismissButton.current?.focus();
    }, [finished]);

    // Gentle haptic pulse once per completed countdown, where supported.
    useEffect(() => {
        if (!finished || vibratedForEndsAt.current === timer.endsAt) return;
        vibratedForEndsAt.current = timer.endsAt;
        try {
            if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
                navigator.vibrate(150);
            }
        } catch {
            // Vibration is optional and may be disallowed by browser policy.
        }
    }, [finished, timer.endsAt]);

    return (
        <div
            role="region"
            aria-label="Rest timer"
            data-rest-timer-state={finished ? 'done' : 'running'}
            className="pointer-events-none fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-40 px-3 pb-2 print:hidden sm:bottom-4 sm:px-4 sm:pb-0"
        >
            <div className="pointer-events-auto mx-auto flex max-w-3xl items-center justify-between gap-2 rounded-xl bg-dash-ink px-3.5 py-1.5 text-white shadow-lg ring-1 ring-white/10">
                <div className="flex min-w-0 items-center gap-2.5">
                    <Timer size={16} strokeWidth={2.25} aria-hidden="true" className="shrink-0 text-dash-accent-tint" />
                    <div className="min-w-0">
                        {!finished && (
                            timer.context ? (
                                <>
                                    <p className="truncate text-[11px] font-semibold leading-tight text-white/75">Rest · {timer.context}</p>
                                    <p data-testid="rest-timer-remaining" className="font-mono text-base font-bold leading-tight tabular-nums text-white">
                                        {formatRestTime(secondsLeft)}
                                    </p>
                                </>
                            ) : (
                                <p className="flex items-baseline gap-1.5">
                                    <span className="text-xs font-semibold text-white/80">Rest</span>
                                    <span data-testid="rest-timer-remaining" className="font-mono text-base font-bold tabular-nums text-white">
                                        {formatRestTime(secondsLeft)}
                                    </span>
                                </p>
                            )
                        )}
                        {/* Kept mounted while empty so screen readers announce "Rest over" cleanly once at 0:00. */}
                        <div role="status" aria-live="polite" aria-atomic="true">
                            {finished && (
                                <p className="truncate text-sm font-bold text-white">
                                    Rest over{timer.context ? <span className="font-semibold text-white/75"> · {timer.context}</span> : null}
                                </p>
                            )}
                        </div>
                    </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                    {!finished && (
                        <button
                            ref={trackMinus}
                            type="button"
                            onClick={() => onAdjust(-15)}
                            aria-label="Subtract 15 seconds"
                            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg bg-white/10 px-2.5 font-mono text-xs font-bold tabular-nums text-white transition-colors hover:bg-white/20"
                        >
                            -15s
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => onAdjust(15)}
                        aria-label="Add 15 seconds"
                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg bg-white/10 px-2.5 font-mono text-xs font-bold tabular-nums text-white transition-colors hover:bg-white/20"
                    >
                        +15s
                    </button>
                    <button
                        ref={dismissButton}
                        type="button"
                        onClick={onDismiss}
                        aria-label={finished ? 'Dismiss rest timer' : 'Skip rest timer'}
                        className={finished
                            ? 'inline-flex min-h-11 items-center justify-center rounded-lg bg-white px-3.5 text-xs font-bold text-dash-ink transition-colors hover:bg-dash-accent-tint'
                            : 'inline-flex min-h-11 items-center justify-center rounded-lg bg-white/15 px-3 text-xs font-bold text-white transition-colors hover:bg-white/25'}
                    >
                        {finished ? 'Done' : 'Skip'}
                    </button>
                </div>
            </div>
        </div>
    );
}
