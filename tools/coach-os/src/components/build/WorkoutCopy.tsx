import { useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ClipboardPaste, Copy, X } from 'lucide-react';
import type { ProgramDay } from '../../lib/programGroups';
import { applyWorkoutReuse, undoWorkoutReuse, type WorkoutReuseBatch } from '../../lib/workoutReuse';
import { dayPasteStamps, sessionHasContent, stampStaged, stampWeek, weekPasteStamps } from '../../lib/planBuilderDraft';
import { addDaysToKey, dateFromKey, weekdayOf } from '../../lib/dateKeys';
import type { WorkoutReuseRequest } from '../WorkoutHistoryDrawer';
import type { BuildMessage } from './types';

type Options = {
    weekPlan: ProgramDay[];
    setWeekPlan: Dispatch<SetStateAction<ProgramDay[]>>;
    setStagedSessionsByDate: Dispatch<SetStateAction<Record<string, ProgramDay>>>;
    weekDates: string[];
    weekStart: string;
    activeDayIndex: number;
    /** Every day the editor knows, by date: what workout reuse copies onto. */
    destinationDays: Record<string, ProgramDay>;
    setMessage: Dispatch<SetStateAction<BuildMessage | null>>;
    flash: (text: string) => void;
};

/**
 * Copying workouts between dates: a day onto chosen dates, a Mon→Sun week onto
 * other weeks (#67 §5), and Reuse workout's group copies with one undo.
 *
 * Every paste stamps fresh copies: dates in the week on screen replace its
 * days, dates off screen are staged so a save or publish keeps them. Sections
 * are copied on the Group canvas instead, as tree nodes.
 */
export function useWorkoutCopy({ weekPlan, setWeekPlan, setStagedSessionsByDate, weekDates, weekStart, activeDayIndex, destinationDays, setMessage, flash }: Options) {
    const [dayClipboard, setDayClipboard] = useState<ProgramDay | null>(null);
    const [weekClipboard, setWeekClipboard] = useState<{ label: string; sessions: ProgramDay[] } | null>(null);
    const [showDayPaste, setShowDayPaste] = useState(false);
    const [dayPasteTargets, setDayPasteTargets] = useState<Set<string>>(new Set());
    const [showWeekPaste, setShowWeekPaste] = useState(false);
    const [weekPasteTargets, setWeekPasteTargets] = useState<Set<string>>(new Set());
    const [reuseBatch, setReuseBatch] = useState<WorkoutReuseBatch | null>(null);
    const reuseBatchRef = useRef(reuseBatch);
    reuseBatchRef.current = reuseBatch;
    const [reuseError, setReuseError] = useState<string | null>(null);

    const stamp = (stamped: ReadonlyMap<string, ProgramDay>) => {
        setWeekPlan(prev => stampWeek(prev, stamped));
        setStagedSessionsByDate(prev => stampStaged(prev, stamped, weekDates));
    };

    const dayPasteDates = useMemo(() => {
        return Array.from({ length: 28 }, (_, i) => addDaysToKey(weekStart, i));
    }, [weekStart]);

    // The Mondays offered as paste targets — the surrounding weeks, minus the one
    // already on screen (copying a week onto itself is a no-op).
    const weekPasteOptions = useMemo(() => {
        return Array.from({ length: 8 }, (_, i) => addDaysToKey(weekStart, (i - 1) * 7))
            .filter(monday => monday !== weekDates[0]);
    }, [weekStart, weekDates]);

    const toggle = (setter: Dispatch<SetStateAction<Set<string>>>) => (key: string) => {
        setter(prev => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    const copyDay = () => {
        setDayClipboard(JSON.parse(JSON.stringify(weekPlan[activeDayIndex])));
        setShowDayPaste(false);
        setDayPasteTargets(new Set());
        flash('Day copied!');
    };

    const openDayPaste = () => {
        if (!dayClipboard) return;
        setDayPasteTargets(new Set([weekPlan[activeDayIndex].date]));
        setShowDayPaste(true);
    };

    const applyDayPaste = () => {
        if (!dayClipboard || dayPasteTargets.size === 0) return;
        const count = dayPasteTargets.size;
        stamp(dayPasteStamps(dayClipboard, dayPasteTargets));
        setShowDayPaste(false);
        setDayPasteTargets(new Set());
        flash(`Day pasted to ${count} ${count === 1 ? 'date' : 'dates'}!`);
    };

    // The whole Mon→Sun window as a detached shape; sessions are snapshotted
    // content-only, and the target week's dates are the spine they land on.
    const copyWeek = () => {
        setWeekClipboard({
            label: `Week of ${weekDates[0]}`,
            sessions: weekPlan.map(session => JSON.parse(JSON.stringify(session))),
        });
        setShowWeekPaste(false);
        setWeekPasteTargets(new Set());
        flash('Week copied!');
    };

    const toggleWeekPaste = () => {
        if (!weekClipboard) return;
        setWeekPasteTargets(new Set());
        setShowWeekPaste(v => !v);
    };

    const applyWeekPaste = () => {
        if (!weekClipboard || weekPasteTargets.size === 0) return;
        const count = weekPasteTargets.size;
        stamp(weekPasteStamps(weekClipboard.sessions, weekPasteTargets));
        setShowWeekPaste(false);
        setWeekPasteTargets(new Set());
        flash(`Week pasted to ${count} ${count === 1 ? 'week' : 'weeks'}!`);
    };

    const commitReusedDays = (days: Record<string, ProgramDay>, dates: string[]) => {
        stamp(new Map(dates.map(date => [date, days[date]])));
    };

    const applyReuse = (request: WorkoutReuseRequest) => {
        try {
            const result = applyWorkoutReuse({ ...request, destinations: destinationDays });
            commitReusedDays(result.days, request.destinationDates);
            setReuseBatch(result.batch);
            setReuseError(null);
            setMessage({ text: `Copied workout groups to ${request.destinationDates.length} ${request.destinationDates.length === 1 ? 'day' : 'days'} as a draft.`, type: 'success' });
        } catch (error) {
            setReuseError(error instanceof Error ? error.message : 'Workout could not be copied.');
        }
    };

    const undoReuse = () => {
        if (!reuseBatch) return;
        const result = undoWorkoutReuse(destinationDays, reuseBatch);
        if (!result.ok) { setReuseError(result.reason); return; }
        commitReusedDays(result.days, reuseBatch.targets.map(({ date }) => date));
        setReuseBatch(null);
        setReuseError(null);
        setMessage({ text: 'Workout copy batch undone. Later unrelated edits were kept.', type: 'success' });
    };

    /**
     * Call when a publication starts; run what it returns once it succeeds. A
     * publication supersedes the reuse batch it carried, so undo ends then,
     * unless another copy replaced the batch while the request was pending.
     */
    const settleOnPublish = () => {
        const atStart = reuseBatch;
        return () => {
            if (reuseBatchRef.current !== atStart) return;
            setReuseBatch(null);
            setReuseError(null);
        };
    };

    return {
        dayClipboard, copyDay, openDayPaste, applyDayPaste,
        showDayPaste, closeDayPaste: () => setShowDayPaste(false),
        dayPasteDates, dayPasteTargets, setDayPasteTargets, toggleDayPasteTarget: toggle(setDayPasteTargets),
        weekClipboard, copyWeek, toggleWeekPaste, applyWeekPaste,
        showWeekPaste, closeWeekPaste: () => setShowWeekPaste(false),
        weekPasteOptions, weekPasteTargets, toggleWeekPasteTarget: toggle(setWeekPasteTargets),
        reuseUndoAvailable: Boolean(reuseBatch), reuseError, applyReuse, undoReuse, settleOnPublish,
    };
}

type WorkoutCopyState = ReturnType<typeof useWorkoutCopy>;

/** Copy-week / paste-week controls (#67 §5): stamp this Mon→Sun onto other weeks. */
export function WeekCopyControls({ copy }: { copy: WorkoutCopyState }) {
    const { weekClipboard } = copy;
    return (
        <div className="flex bg-coach-card rounded-lg border border-coach-border p-1">
            <button
                onClick={copy.copyWeek}
                className="p-1 hover:bg-coach-accent-soft rounded text-coach-muted hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                title="Copy this week"
            >
                <Copy size={16} />
            </button>
            <div className="relative">
                <button
                    onClick={copy.toggleWeekPaste}
                    disabled={!weekClipboard}
                    className="p-1 hover:bg-coach-accent-soft rounded text-coach-muted hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-30 disabled:cursor-not-allowed"
                    title={weekClipboard ? `Paste ${weekClipboard.label}` : 'Copy a week first'}
                >
                    <ClipboardPaste size={16} />
                </button>
                {copy.showWeekPaste && weekClipboard && (
                    <div className="absolute top-full left-0 mt-2 z-50 w-64 rounded-xl border border-coach-border bg-coach-card p-4 shadow-lg">
                        <div className="flex items-start justify-between gap-3 mb-3">
                            <div className="min-w-0">
                                <p className="text-[10px] font-black uppercase tracking-widest text-coach-muted">Paste Week</p>
                                <p className="text-sm font-black text-coach-ink truncate">{weekClipboard.label}</p>
                            </div>
                            <button onClick={copy.closeWeekPaste} className="p-1 text-coach-faint hover:text-coach-ink hover:bg-coach-surface rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" title="Close">
                                <X size={16} />
                            </button>
                        </div>
                        <div className="space-y-1 max-h-56 overflow-y-auto">
                            {copy.weekPasteOptions.map(monday => {
                                const isSelected = copy.weekPasteTargets.has(monday);
                                return (
                                    <button
                                        key={monday}
                                        onClick={() => copy.toggleWeekPasteTarget(monday)}
                                        className={`w-full text-left px-2 py-1.5 rounded-lg text-xs font-bold tabular-nums transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                            isSelected ? 'bg-coach-accent text-white' : 'text-coach-muted hover:bg-coach-surface hover:text-coach-ink'
                                        }`}
                                    >
                                        Week of {monday}
                                    </button>
                                );
                            })}
                        </div>
                        <div className="mt-3 flex items-center justify-end border-t border-coach-border pt-3">
                            <button
                                onClick={copy.applyWeekPaste}
                                disabled={copy.weekPasteTargets.size === 0}
                                className="bg-coach-accent text-white px-3 py-1.5 rounded-lg text-xs font-bold shadow-sm hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                                Paste {copy.weekPasteTargets.size || ''}
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

/**
 * Copy Day and Paste Day for the day toolbar. Paste opens a four-week calendar
 * from the week on screen; a dot marks a date that already holds a workout.
 */
export function DayCopyControls({ copy, activeDate, weekPlan, stagedSessionsByDate, datesWithContent }: {
    copy: WorkoutCopyState;
    activeDate: string;
    weekPlan: ProgramDay[];
    stagedSessionsByDate: Record<string, ProgramDay>;
    datesWithContent: Set<string>;
}) {
    const { dayClipboard } = copy;
    return (
        <>
            <button
                onClick={copy.copyDay}
                className="p-1.5 text-coach-faint hover:text-coach-accent hover:bg-coach-accent-soft rounded-lg transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                title="Copy Day"
            >
                <Copy size={16} />
            </button>
            <div className="relative">
                <button
                    onClick={copy.openDayPaste}
                    disabled={!dayClipboard}
                    className="p-1.5 text-coach-faint hover:text-coach-accent hover:bg-coach-accent-soft rounded-lg transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-30 disabled:cursor-not-allowed"
                    title={dayClipboard ? `Paste day (from ${dayClipboard.title})` : 'Copy a day first'}
                >
                    <ClipboardPaste size={16} />
                </button>

                {copy.showDayPaste && dayClipboard && (
                    <div className="absolute top-full right-0 mt-2 z-50 w-[min(21rem,calc(100vw-2rem))] rounded-xl border border-coach-border bg-coach-card p-4 shadow-lg">
                        <div className="flex items-start justify-between gap-3 mb-3">
                            <div className="min-w-0">
                                <p className="text-[10px] font-black uppercase tracking-widest text-coach-muted">Paste Day</p>
                                <p className="text-sm font-black text-coach-ink truncate">{dayClipboard.title}</p>
                            </div>
                            <button
                                onClick={copy.closeDayPaste}
                                className="p-1 text-coach-faint hover:text-coach-ink hover:bg-coach-surface rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                title="Close"
                            >
                                <X size={16} />
                            </button>
                        </div>

                        <div className="grid grid-cols-7 gap-1 mb-2">
                            {['M','T','W','T','F','S','S'].map((day, i) => (
                                <div key={i} className="text-center text-[10px] font-black uppercase text-coach-faint">{day}</div>
                            ))}
                        </div>

                        <div className="grid grid-cols-7 gap-1">
                            {copy.dayPasteDates.map(dateStr => {
                                const isSelected = copy.dayPasteTargets.has(dateStr);
                                const isActiveDate = dateStr === activeDate;
                                const visibleWeekSession = weekPlan.find(day => day.date === dateStr);
                                const hasContent = Boolean(
                                    stagedSessionsByDate[dateStr] ||
                                    (visibleWeekSession && sessionHasContent(visibleWeekSession)) ||
                                    datesWithContent.has(dateStr)
                                );
                                return (
                                    <button
                                        key={dateStr}
                                        onClick={() => copy.toggleDayPasteTarget(dateStr)}
                                        className={`relative h-10 rounded-lg border text-xs font-black tabular-nums transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${
                                            isSelected
                                                ? 'border-coach-accent bg-coach-accent text-white shadow-sm'
                                                : isActiveDate
                                                ? 'border-coach-accent/30 bg-coach-accent-soft text-coach-accent hover:bg-coach-accent-soft/80'
                                                : 'border-transparent text-coach-muted hover:bg-coach-surface hover:text-coach-ink'
                                        }`}
                                        title={dateFromKey(dateStr).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' })}
                                    >
                                        {Number(dateStr.slice(8))}
                                        {hasContent && !isSelected && (
                                            <span className="absolute top-1 right-1 h-1 w-1 rounded-full bg-coach-ink"></span>
                                        )}
                                    </button>
                                );
                            })}
                        </div>

                        <div className="mt-3 flex items-center justify-between gap-2 border-t border-coach-border pt-3">
                            <div className="flex items-center gap-2">
                                <button
                                    onClick={() => {
                                        copy.setDayPasteTargets(new Set(copy.dayPasteDates
                                            .filter(date => {
                                                const day = weekdayOf(date);
                                                return day >= 1 && day <= 5;
                                            })
                                        ));
                                    }}
                                    className="px-2 py-1 text-[10px] font-black uppercase tracking-wider text-coach-muted hover:bg-coach-surface hover:text-coach-ink rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                >
                                    Weekdays
                                </button>
                                <button
                                    onClick={() => copy.setDayPasteTargets(new Set())}
                                    className="px-2 py-1 text-[10px] font-black uppercase tracking-wider text-coach-muted hover:bg-coach-surface hover:text-coach-ink rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                >
                                    Clear
                                </button>
                            </div>
                            <button
                                onClick={copy.applyDayPaste}
                                disabled={copy.dayPasteTargets.size === 0}
                                className="bg-coach-accent text-white px-3 py-1.5 rounded-lg text-xs font-bold shadow-sm hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                                Paste {copy.dayPasteTargets.size || ''}
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </>
    );
}
