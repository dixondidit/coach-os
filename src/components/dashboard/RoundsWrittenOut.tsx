import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { describeSlot } from '../../lib/completionMarks';
import { isEmptyValues } from '../../lib/loggedSets';
import type { Group } from '../../lib/programGroups';
import { formatDid, lineWords, roundRest, roundsIntro, writtenOutRounds, type WrittenLine } from '../../lib/roundsWrittenOut';
import { useDashboardRuntime } from '../../lib/dashboardRuntime';
import { FormCheckLink, LogConfirmation, LogIconButton, RowDetails, RowStill, rowMedia, stillIdentity, useFormCheck } from './ExerciseRow';
import LogSheet from './LogSheet';
import InstructionMarkers from '../InstructionMarkers';
import { RestChip } from './RestTimerBar';
import { CompletionContext, LogContext, rowLog } from './workoutContext';

type Props = {
    /** The section, which `writesOutRounds` accepted. */
    node: Group;
    /** Position in the day's nodes, the root of every mark path in it. */
    index: number;
    /** Section rounds whose every line is ticked. */
    done: ReadonlySet<number>;
    /** The round the header tracker is on, or `rounds + 1` once all are done. */
    current: number;
    onRoundDone: (round: number) => void;
};

/**
 * A superset or circuit written out round by round (issue #419), for a client
 * whose setting is on. Each round is a panel titled "Round N" holding every set
 * of it as a line, "15 Bench Press @ 100#", with its own tick. The round being
 * done carries the accent border, the exercise stills and Log buttons, and the
 * "Round N done" button; finished rounds are muted. A sided pair reads as Left
 * and Right sub-labels inside each round, then "Both sides", in place of the
 * side switch. Every line is one slot of `sectionSlots`, so ticks and Logged
 * Sets are the rows the exercise-first view writes.
 */
export default function RoundsWrittenOut({ node, index, done, current, onRoundDone }: Props) {
    const rounds = useMemo(() => writtenOutRounds(node, index), [node, index]);
    const rest = roundRest(node);
    const { locked } = useContext(CompletionContext);
    return (
        <div className="px-4 pb-4 pt-3">
            <p className="text-[13px] text-dash-muted">{roundsIntro(node)}</p>
            <ol className="mt-3">
                {rounds.map(({ round, lines }) => {
                    const state = done.has(round) ? 'done' : round === current ? 'current' : 'todo';
                    return (
                        <li key={round}>
                            {round > 1 && rest && (
                                <div className="py-1.5 text-center">
                                    <RestChip
                                        rest={rest}
                                        label={`Rest ${rest}`}
                                        context={`R${round - 1} → R${round}`}
                                        plain={<p className="text-xs font-semibold text-dash-muted">Rest {rest}</p>}
                                    />
                                </div>
                            )}
                            <section
                                aria-label={`Round ${round}`}
                                data-round-state={state}
                                className={`overflow-hidden rounded-[10px] bg-white ${round > 1 && !rest ? 'mt-2' : ''} ${state === 'current' ? 'border-2 border-dash-accent' : 'border border-dash-line'}`}
                            >
                                <h3 className={`flex items-baseline gap-2 px-4 pb-1 pt-2.5 text-[13px] font-bold uppercase tracking-[0.06em] ${state === 'current' ? 'text-dash-accent' : state === 'done' ? 'text-dash-faint' : 'text-dash-ink'}`}>
                                    Round {round}
                                    {state !== 'todo' && <span className="text-[11px] font-semibold normal-case tracking-normal">{state === 'done' ? 'done' : 'now'}</span>}
                                </h3>
                                <div className="pb-1">
                                    {lines.map((line) => (
                                        <div key={`${line.slot.occurrence}|${line.slot.side}`}>
                                            {line.label && <p className="px-4 pt-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-dash-muted">{line.label}</p>}
                                            <Line line={line} current={state === 'current'} />
                                        </div>
                                    ))}
                                </div>
                                {state === 'current' && (
                                    <div className="px-4 pb-3 pt-1">
                                        <button type="button" onClick={() => onRoundDone(round)} disabled={locked} className="h-11 w-full rounded-[10px] bg-dash-ink text-sm font-bold text-white transition-colors hover:bg-dash-accent-deep disabled:cursor-not-allowed disabled:opacity-40">Mark Round {round} done</button>
                                    </div>
                                )}
                            </section>
                        </li>
                    );
                })}
            </ol>
            {done.size >= rounds.length && <p role="status" className="pt-3 text-center text-sm font-semibold text-dash-muted">All {rounds.length} rounds done.</p>}
        </div>
    );
}

/**
 * One set: its tick, then the reps when they are a bare count, the exercise
 * name as authored, and the load. On the current round it also carries the
 * exercise's instruction markers, the still (which opens the row's notes and
 * media) and the Log button for this one set, so each appears once on screen;
 * a logged set says "did 15 × 105" under its line on any round.
 */
function Line({ line, current }: { line: WrittenLine; current: boolean }) {
    const completion = useContext(CompletionContext);
    const day = useContext(LogContext);
    const { apiUrl } = useDashboardRuntime();
    const { slot, prescription, detail } = line;
    const checked = completion.isChecked(slot);
    const media = useMemo(() => rowMedia(prescription), [prescription]);
    const formCheck = useFormCheck(prescription.occurrenceId);
    const [open, setOpen] = useState(false);
    const [logging, setLogging] = useState(false);
    const logButton = useRef<HTMLButtonElement>(null);
    const tickButton = useRef<HTMLButtonElement>(null);
    const words = lineWords(detail);
    const logged = day?.valuesFor(slot) ?? null;
    // An open sheet keeps its set even when a tick from elsewhere moves the current round on (#524 L14).
    const log = (current || logging) && day?.canLog ? rowLog(day, prescription, [slot], completion) : undefined;
    const tone = checked ? 'text-dash-faint' : 'text-dash-ink';
    const showStill = current && media.hasExpandableContent;
    const showFormCheck = current && Boolean(formCheck);
    // Focus returns once the sheet has closed and the save has rendered: to the Log button, or to the
    // set's tick when the round has moved on (by this save or a tick from elsewhere) and taken the Log button.
    const refocus = useRef(false);
    useEffect(() => {
        if (!refocus.current) return;
        refocus.current = false;
        (logButton.current ?? tickButton.current)?.focus();
    });
    const closeLog = () => { refocus.current = true; setLogging(false); };

    return (
        <div data-exercise-occurrence={slot.occurrence}>
            <div className="flex items-start gap-3 py-1.5 pl-2 pr-2.5">
                <button
                    ref={tickButton}
                    type="button"
                    aria-pressed={checked}
                    aria-label={`${describeSlot(slot)} done`}
                    onClick={() => completion.setMarks([slot], !checked)}
                    disabled={completion.locked}
                    className="group -mx-1 -my-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-40"
                >
                    <span aria-hidden="true" className={`flex h-[22px] w-[22px] items-center justify-center rounded-full transition-colors ${checked ? 'bg-dash-ink text-white' : 'border-[1.5px] border-dash-control-edge bg-white group-hover:border-dash-ink'}`}>
                        {checked && <Check size={12} strokeWidth={3.5} />}
                    </span>
                </button>
                <div className="min-w-0 flex-1 pt-1.5">
                    <p className={`text-base leading-snug ${tone}`}>
                        {words.count && <span className="font-mono font-bold tabular-nums">{words.count} </span>}
                        <span className="font-semibold">{prescription.name}</span>
                        {words.after.map((text) => <span key={text} className="font-mono font-bold tabular-nums"> {text}</span>)}
                        {words.load && <span className="font-mono tabular-nums text-dash-muted"> {words.load}</span>}
                        {words.rpe && <span className="font-mono text-sm tabular-nums text-dash-muted"> · {words.rpe}</span>}
                    </p>
                    {current && <InstructionMarkers markers={prescription.markers} density="full" ariaLabel="Exercise instructions" className="mt-1.5" />}
                    {logged && !isEmptyValues(logged) && <p className="mt-0.5 font-mono text-xs font-semibold tabular-nums text-dash-muted">did {formatDid(logged)}</p>}
                    {(log || showFormCheck) && (
                        <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                                {log && (
                                    <LogIconButton
                                        ref={logButton}
                                        label={`Log ${describeSlot(slot)}`}
                                        logged={Boolean(logged && !isEmptyValues(logged))}
                                        onClick={() => setLogging(true)}
                                    />
                                )}
                            </div>
                            {showFormCheck && formCheck && <FormCheckLink formCheck={formCheck} exerciseName={prescription.name} />}
                        </div>
                    )}
                </div>
                {showStill && (
                    <RowStill
                        key={media.still ? stillIdentity(media.still) : media.hasAnatomy ? 'anatomy' : 'none'}
                        still={media.still}
                        name={prescription.name}
                        playable={media.playable}
                        hasAnatomy={media.hasAnatomy}
                        anatomyLeads={media.anatomyLeads}
                        isExpanded={open}
                        onToggle={() => setOpen((value) => !value)}
                        apiUrl={apiUrl}
                    />
                )}
            </div>
            {open && showStill && <RowDetails prescription={prescription} media={media} />}
            <LogConfirmation slot={slot} exact />
            {logging && log && <LogSheet exerciseName={prescription.name} log={log} roundLabel="Round" onClose={closeLog} />}
        </div>
    );
}
