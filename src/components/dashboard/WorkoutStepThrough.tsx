import { useContext, useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { Check, ChevronLeft, ChevronRight, Play, Repeat, X } from 'lucide-react';
import InstructionMarkers from '../InstructionMarkers';
import { ExerciseDemo, LogConfirmation, LogIconButton, rowMedia } from './ExerciseRow';
import LogSheet from './LogSheet';
import { LogContext, rowLog, type Completion } from './workoutContext';
import { storageKey } from '../../lib/coachBranding';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import { formatLastTimeShort } from '../../lib/loggedSets';
import type { ProgramDay } from '../../lib/programGroups';
import { FINISHED, parseWorkoutPlace, placeIndex, workoutSteps, type WorkoutPlace, type WorkoutStep } from '../../lib/workoutSteps';

type Props = {
    day: ProgramDay;
    /** Sets of the day not ticked yet, and how many it has, for the last screen. */
    setsLeft: number;
    setsTotal: number;
    /** A section's Completion Marks, as its rows on the Ledger get them. */
    completionFor: (section: number) => Completion;
    /** Whose place this device keeps. Null keeps none (the Coach OS preview). */
    placeOwner: string | null;
    /** A reload may open the player again where it was left. */
    resume: boolean;
    isFuture: boolean;
    /** The player closed on an exercise in this section, or on the last screen (null). */
    onLeave: (section: number | null) => void;
};

/**
 * The workout one exercise at a time, for a phone propped up mid-set.
 *
 * The Ledger shows the whole plan and is where sets are ticked. This opens
 * over it from "Start workout" and shows one exercise per screen: its name,
 * its prescription in words, the coach's note, and its demo sized to the room
 * left between the text and two large buttons, Back and Next, which never
 * scroll away. From a laptop up the demo takes its own column. The place is
 * kept on the device, so a reload or a sleeping phone comes back to the same
 * exercise. Nothing is ticked by moving on; a set can be logged from a step
 * with the Ledger's own log sheet.
 */
export default function WorkoutStepThrough({ day, setsLeft, setsTotal, completionFor, placeOwner, resume, isFuture, onLeave }: Props) {
    const { branding } = useDashboardRuntime();
    const steps = useMemo(() => workoutSteps(day), [day]);
    const [open, setOpen] = useState(false);
    const [index, setIndex] = useState(0);
    const dialog = useRef<HTMLDialogElement>(null);
    const opener = useRef<HTMLButtonElement>(null);
    const body = useRef<HTMLDivElement>(null);
    const placeKey = placeOwner ? storageKey(`workout-place:${placeOwner}`, branding) : null;

    const keep = (at: number, shown: boolean) => {
        if (!placeKey) return;
        const place: WorkoutPlace = { date: day.date, at: at >= steps.length ? FINISHED : steps[at].key, open: shown };
        try { localStorage.setItem(placeKey, JSON.stringify(place)); } catch { /* storage blocked: the place lasts until a reload */ }
    };

    // The place this device kept for this day, read once the island is in the browser.
    useEffect(() => {
        if (!placeKey) return;
        let place: WorkoutPlace | null = null;
        try { place = parseWorkoutPlace(localStorage.getItem(placeKey)); } catch { /* storage blocked */ }
        const saved = placeIndex(place, day.date, steps);
        if (saved === null) return;
        setIndex(saved);
        if (resume && place?.open) setOpen(true);
    }, []);

    useEffect(() => {
        const element = dialog.current;
        if (!element) return;
        if (open && !element.open) element.showModal();
        else if (!open && element.open) element.close();
    }, [open]);

    useEffect(() => { body.current?.scrollTo(0, 0); }, [index]);

    if (steps.length === 0) return null;
    const finished = index >= steps.length;
    const midway = index > 0 && !finished;
    const go = (next: number) => {
        setIndex(next);
        keep(next, true);
    };
    const start = () => {
        const at = finished ? 0 : index;
        setIndex(at);
        keep(at, true);
        setOpen(true);
    };
    // Escape, the close button and the last screen's button all end up here.
    // The demo's fullscreen dialog sits inside this one and React reports its
    // close here too; leaving fullscreen must not end the workout.
    const closed = (event: SyntheticEvent<HTMLDialogElement>) => {
        if (event.target !== event.currentTarget) return;
        setOpen(false);
        keep(index, false);
        onLeave(finished ? null : steps[index].section);
        opener.current?.focus();
    };
    const step = finished ? null : steps[index];
    const nextName = index + 1 < steps.length ? steps[index + 1].prescription.name : null;

    return (
        <>
            <button
                ref={opener}
                type="button"
                aria-haspopup="dialog"
                onClick={start}
                className={`mb-3 flex min-h-14 w-full items-center justify-center gap-3 rounded-xl px-4 text-left transition-colors ${setsTotal > 0 && setsLeft === 0
                    ? 'border border-dash-control-edge bg-white text-dash-ink hover:border-dash-ink'
                    : 'bg-dash-accent text-white hover:bg-dash-accent-deep'}`}
            >
                <Play size={18} fill="currentColor" aria-hidden="true" className="shrink-0" />
                <span>
                    <span className="block text-base font-bold leading-tight">
                        {isFuture ? 'Preview workout' : midway ? 'Continue workout' : 'Start workout'}
                    </span>
                    <span className="block text-[13px] leading-tight opacity-85">
                        {midway ? `Exercise ${index + 1} of ${steps.length}` : 'One exercise at a time'}
                    </span>
                </span>
            </button>

            <dialog
                ref={dialog}
                aria-label={`${day.title || 'Workout'}, one exercise at a time`}
                onClose={closed}
                className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-hidden border-0 bg-dash-ground p-0 text-dash-ink open:flex open:flex-col lg:open:grid lg:grid-cols-[minmax(0,1fr)_minmax(22rem,28rem)] lg:grid-rows-[auto_minmax(0,1fr)_auto]"
            >
                {open && (
                    <>
                        <header className="shrink-0 border-b border-dash-line bg-white pt-[env(safe-area-inset-top)] lg:col-start-2 lg:row-start-1 lg:border-l">
                            <div className="flex items-center gap-1 pl-1 pr-4">
                                <button type="button" onClick={() => dialog.current?.close()} aria-label="Close and go back to the full workout"
                                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-dash-muted hover:bg-dash-ground hover:text-dash-ink">
                                    <X size={22} aria-hidden="true" />
                                </button>
                                <p className="min-w-0 flex-1 truncate py-2 text-[13px] font-semibold text-dash-muted">{day.title || 'Workout'}</p>
                                <p className="shrink-0 text-[15px] font-bold tabular-nums text-dash-ink">
                                    {finished ? 'Done' : <><span className="sr-only">Exercise </span>{index + 1} of {steps.length}</>}
                                </p>
                            </div>
                            <div aria-hidden="true" className="h-1 bg-dash-line-soft">
                                <div className="h-full bg-dash-accent transition-[width]" style={{ width: `${(Math.min(index + 1, steps.length) / steps.length) * 100}%` }} />
                            </div>
                            <p role="status" className="sr-only">
                                {step ? `Exercise ${index + 1} of ${steps.length}: ${step.prescription.name}` : 'End of the workout'}
                            </p>
                        </header>

                        <div ref={body} className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain lg:contents">
                            {step
                                ? <StepBody key={step.key} step={step} completion={completionFor(step.section)} />
                                : <Finished count={steps.length} setsLeft={setsLeft} setsTotal={setsTotal} />}
                        </div>

                        <footer className="shrink-0 border-t border-dash-line bg-white px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 lg:col-start-2 lg:row-start-3 lg:border-l lg:px-6">
                            <div className="mx-auto grid max-w-xl grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-2">
                                <button type="button" onClick={() => go(index - 1)} disabled={index === 0}
                                    aria-label={index > 0 ? `Back to ${steps[index - 1].prescription.name}` : undefined}
                                    className="flex h-14 items-center justify-center gap-1 rounded-xl border border-dash-control-edge bg-white text-base font-bold text-dash-ink transition-colors hover:border-dash-ink disabled:cursor-not-allowed disabled:opacity-40">
                                    <ChevronLeft size={20} aria-hidden="true" />Back
                                </button>
                                {/* One button through every step, so a keyboard's focus stays on it to the end. */}
                                <button type="button" onClick={finished ? () => dialog.current?.close() : () => go(index + 1)}
                                    aria-label={finished ? undefined : nextName ? `Next: ${nextName}` : 'Finish'}
                                    className="flex h-14 min-w-0 flex-col items-center justify-center rounded-xl bg-dash-accent px-3 text-white transition-colors hover:bg-dash-accent-deep">
                                    {finished ? <span className="text-base font-bold leading-tight">Back to full workout</span> : (
                                        <>
                                            <span className="flex items-center gap-1 text-base font-bold leading-tight">{nextName ? 'Next' : 'Finish'}<ChevronRight size={20} aria-hidden="true" /></span>
                                            {nextName && <span className="max-w-full truncate text-[13px] font-medium leading-tight text-white/85">{nextName}</span>}
                                        </>
                                    )}
                                </button>
                            </div>
                        </footer>
                    </>
                )}
            </dialog>
        </>
    );
}

const textCell = 'shrink-0 px-4 pb-3 pt-4 lg:col-start-2 lg:row-start-2 lg:min-h-0 lg:overflow-y-auto lg:border-l lg:border-dash-line lg:px-6 lg:pt-6';
const stageCell = 'flex-1 px-3 pb-3 lg:col-start-1 lg:row-span-3 lg:row-start-1 lg:min-h-0 lg:p-4';

function StepBody({ step, completion }: { step: WorkoutStep; completion: Completion }) {
    const { branding } = useDashboardRuntime();
    const { prescription } = step;
    const media = useMemo(() => rowMedia(prescription), [prescription]);
    const groupLine = [step.together, step.sides].filter(Boolean).join('. ');
    return (
        <>
            <div className={textCell}>
                <div className="mx-auto max-w-xl">
                    {step.sectionTitle && <p className="text-[13px] font-semibold uppercase tracking-[0.08em] text-dash-accent">{step.sectionTitle}</p>}
                    <h2 className="mt-0.5 text-[26px] font-bold leading-tight tracking-tight text-dash-ink wrap-anywhere sm:text-[32px]">{prescription.name}</h2>
                    {step.headline && <p className="mt-1.5 text-[21px] font-semibold leading-snug text-dash-ink sm:text-2xl">{step.headline}</p>}
                    {step.sets.length > 0 && (
                        <ol className="mt-1.5 space-y-0.5 text-[17px] leading-snug text-dash-ink">
                            {step.sets.map((set) => (
                                <li key={set.label}><span className="font-semibold text-dash-muted">{set.label}:</span> {set.words}</li>
                            ))}
                        </ol>
                    )}
                    {step.facts.length > 0 && (
                        <ul className="mt-1.5 flex flex-wrap gap-x-2 text-[17px] leading-snug text-dash-ink">
                            {step.facts.map((fact, at) => (
                                <li key={at} className="flex gap-x-2">{at > 0 && <span aria-hidden="true" className="text-dash-faint">·</span>}{fact}</li>
                            ))}
                        </ul>
                    )}
                    {groupLine && (
                        <p className="mt-2.5 flex items-start gap-2 rounded-lg bg-dash-accent-tint/60 px-3 py-2 text-[15px] font-semibold leading-snug text-dash-ink">
                            <Repeat size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-dash-accent" />{groupLine}
                        </p>
                    )}
                    <InstructionMarkers markers={prescription.markers} density="full" ariaLabel="Exercise instructions" className="mt-2.5" />
                    {prescription.notes && (
                        <div className="mt-2.5 border-l-[3px] border-dash-accent pl-3">
                            <h3 className="text-xs font-bold uppercase tracking-[0.08em] text-dash-accent-deep">Note from {branding.coachName}</h3>
                            <p className="whitespace-pre-wrap text-[17px] leading-snug text-dash-ink wrap-anywhere">{prescription.notes}</p>
                        </div>
                    )}
                    {step.groupNotes.map((note, at) => (
                        <div key={at} className="mt-2.5 border-l-[3px] border-dash-line pl-3">
                            <h3 className="text-xs font-bold uppercase tracking-[0.08em] text-dash-muted">{note.title ? `For ${note.title}` : 'For this part'}</h3>
                            {note.html
                                ? <div className="prose prose-sm max-w-none text-dash-ink prose-p:my-1 prose-ul:my-1" dangerouslySetInnerHTML={{ __html: note.html }} />
                                : <p className="whitespace-pre-wrap text-[15px] leading-snug text-dash-ink">{note.text}</p>}
                        </div>
                    ))}
                    <StepLog step={step} completion={completion} />
                    {!media.hasMedia && <p className="mt-3 text-sm text-dash-muted lg:hidden">No demo for this one.</p>}
                </div>
            </div>
            {media.hasMedia ? (
                <div data-step-demo className={`${stageCell} min-h-[max(24rem,50dvh)]`}>
                    <div className="mx-auto h-full max-w-3xl lg:max-w-none">
                        <ExerciseDemo name={prescription.name} media={media} fill />
                    </div>
                </div>
            ) : (
                <div className={`${stageCell} hidden lg:block`}>
                    <p className="flex h-full items-center justify-center rounded-xl border border-dashed border-dash-control text-sm text-dash-muted">No demo for this one.</p>
                </div>
            )}
        </>
    );
}

/** The Ledger's own Log button and sheet for this exercise, when the day can be logged to. */
function StepLog({ step, completion }: { step: WorkoutStep; completion: Completion }) {
    const day = useContext(LogContext);
    const [logging, setLogging] = useState(false);
    const button = useRef<HTMLButtonElement>(null);
    const slots = day ? day.slots.filter((slot) => slot.occurrence === step.key) : [];
    if (!day?.canLog || slots.length === 0) return null;
    const log = rowLog(day, step.prescription, slots, completion);
    const loggedCount = log.values.filter((values) => values !== null).length;
    // The sheet opens on the first set not done yet, as the row on the Ledger does.
    const current = slots.find((slot) => !completion.isChecked(slot)) ?? slots[slots.length - 1];
    const last = formatLastTimeShort(log.lastTime);
    const { name } = step.prescription;
    return (
        <div className="mt-2.5">
            <div className="flex flex-wrap items-center gap-x-4">
                <LogIconButton ref={button} label={`Log ${name}`} logged={loggedCount > 0} editing={Boolean(log.values[slots.indexOf(current)])} onClick={() => setLogging(true)} />
                {loggedCount > 0 && <span className="text-[13px] font-semibold text-dash-ink">{loggedCount} of {slots.length} logged</span>}
                {last && <span className="font-mono text-xs tabular-nums text-dash-muted">{last}</span>}
            </div>
            <div className="overflow-hidden rounded-lg"><LogConfirmation slot={slots[0]} /></div>
            {logging && (
                <LogSheet exerciseName={name} log={log} roundLabel={step.repeatLabel} currentRound={current.round} currentSide={current.side || undefined}
                    onClose={() => { setLogging(false); button.current?.focus(); }} />
            )}
        </div>
    );
}

function Finished({ count, setsLeft, setsTotal }: { count: number; setsLeft: number; setsTotal: number }) {
    return (
        <>
            <div className={`${textCell} flex flex-1 flex-col justify-center text-center lg:text-left`}>
                <div className="mx-auto max-w-xl">
                    <span aria-hidden="true" className="mx-auto flex size-14 items-center justify-center rounded-full bg-dash-ink text-white lg:mx-0"><Check size={28} strokeWidth={3} /></span>
                    <h2 className="mt-4 text-[26px] font-bold leading-tight tracking-tight text-dash-ink sm:text-[32px]">That is the whole workout</h2>
                    <p className="mt-2 text-[17px] leading-snug text-dash-ink">
                        You have been through {count === 1 ? 'the one exercise' : `all ${count} exercises`}.
                    </p>
                    {setsTotal > 0 && (
                        <p className="mt-2 text-[17px] leading-snug text-dash-muted">
                            {setsLeft === 0
                                ? 'Every set is ticked off.'
                                : `${setsLeft} of ${setsTotal} sets ${setsLeft === 1 ? 'is' : 'are'} not ticked off yet. Tick them off and log your numbers in the full workout.`}
                        </p>
                    )}
                </div>
            </div>
            <div aria-hidden="true" className={`${stageCell} hidden lg:block`} />
        </>
    );
}
