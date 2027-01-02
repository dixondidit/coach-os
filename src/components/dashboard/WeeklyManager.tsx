import { Fragment, useContext, useId, useState, useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, MessageSquare, StickyNote } from 'lucide-react';
import { useLocalDayKey } from '../../lib/useLocalDayKey';
import { getWeekKeys, getReadableDate, formatDateKey, addWeeks, formatWeekMonthRange, parseDateKey, withDateParam } from '../../utils/date';
import ExerciseRow from './ExerciseRow';
import { WorkoutDateContext, WorkoutOwnerContext } from './workoutDateContext';
import FeedbackModal from './FeedbackModal';
import PrintManager from './PrintManager';
import SheetDialog from './SheetDialog';
import InstructionMarkers from '../InstructionMarkers';
import { BOTH_SIDES_FOLLOW, countPrescriptions, groupRamps, groupSequence, groupShape, hoistedBlock, isGroup, orderedSides, sidedPassWords, type Group, type Prescription, type ProgramDay, type ProgramNode } from '../../lib/programGroups';
import { allMarked, dayProgressStatus, groupSlots, markKey, occurrenceKeyOf, sectionSlots, type CompletionMark, type DayProgressStatus, type MarkSide, type Slot } from '../../lib/completionMarks';
import { nextScheduledWorkout, recentUnfinishedWorkout, type NextScheduledWorkout, type RecentUnfinishedWorkout } from '../../lib/restDayBridge';
import { useCompletionMarks, type SaveStatus } from './useCompletionMarks';
import { useLoggedSets, type LoggedSetEntry } from './useLoggedSets';
import { EMPTY_VALUES, type LoggedSetRecord } from '../../lib/loggedSets';
import { formatDuration, formatMiles, formatPacePerMile, formatRunHeartRate, type ClientRun } from '../../lib/clientRuns';
import { CompletionContext, LogContext, RestTimerContext, rowLog, type DayLog } from './workoutContext';
import RoundsWrittenOut from './RoundsWrittenOut';
import WorkoutStepThrough from './WorkoutStepThrough';
import RestTimerBar, { RestChip } from './RestTimerBar';
import { roundRest, writesOutRounds } from '../../lib/roundsWrittenOut';
import { adjustRestTimer, parseRestDuration, startRestTimer, type RestTimerState } from '../../lib/restTimer';
import { readStorageWithLegacy, storageKey as buildStorageKey, type CoachBranding } from '../../lib/coachBranding';
import { DashboardIslandProvider, useDashboardRuntime } from '../../lib/dashboardRuntime';
import { addDays, isDateKey, weekStart, type PlanWindow } from '../../lib/planWeeks';
import { usePlanWeeks } from './usePlanWeeks';
import SignedOutNotice from './SignedOutNotice';

export type DailySession = ProgramDay;

// Unit renders of one section supply these around `WorkoutSection`.
export { CompletionContext, LogContext, RestTimerContext, logSaveWrites, type DayLog, type RestTimerController } from './workoutContext';

type WeeklyManagerProps = {
    clientName: string;
    notesHtml?: string;
    plan: DailySession[];
    paused?: boolean;
    coachNote?: { date: string; sessionId: string; text: string } | null;
    /**
     * The date ranges `plan` covers, when it is only part of the plan (issue
     * #503): other weeks are fetched as the client reaches them. Absent, `plan`
     * is every day there is (the Coach OS preview).
     */
    loaded?: PlanWindow[];
    readOnly?: boolean;
    /** The client's saved Completion Marks: date → ticked mark keys (ADR 0045). */
    checks?: Record<string, string[]>;
    /** The client's non-empty Logged Sets, for the plan's days and "last time" (ADR 0046). */
    loggedSets?: LoggedSetRecord[];
    /** The client's Logged Runs in the loaded windows (ADR 0054). */
    runs?: ClientRun[];
    /** The page could not read `checks` or `loggedSets`, so they are empty rather than true (issue #517). */
    progressFailed?: boolean;
    /** The client's `rounds_written_out` setting: supersets and circuits drawn round by round (#419). */
    roundsWrittenOut?: boolean;
    /** The client's `auto_rest_timer` setting: auto-start countdown on "Round N done" (#485). */
    autoRestTimer?: boolean;
    /** The signed-in email, whose unsent ticks and numbers this device keeps (#516). Absent, nothing is saved. */
    owner?: string;
    branding?: CoachBranding;
};

/**
 * The Ledger — the client's reading of a built session, one section at a time.
 *
 * A session is an accordion of its top-level nodes: the open section shows its
 * exercises as rows, and its neighbours collapse to a status ring and a count,
 * so a phone shows a whole section without scrolling past the ones around it.
 * The header shows round progress, and a side-ordered group draws one
 * list with a Left/Right switch rather than two columns, and each exercise row
 * carries its own tick. Every tick is a Completion Mark (ADR 0045): one per
 * exercise, per round, per side, saved for the coach and kept across a reload;
 * rounds and sides read as done when every exercise under them is ticked.
 * Below the last section, "Mark whole workout done" ticks what is left of the
 * day in one tap (#319). For a client with `roundsWrittenOut` on, a superset or
 * circuit is drawn one round at a time instead (`RoundsWrittenOut`, #419),
 * writing the same marks.
 */


const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const DAY_STATUS_LABEL: Record<DayProgressStatus, string> = {
    done: 'workout done',
    'in-progress': 'workout in progress',
    scheduled: 'workout scheduled',
    rest: 'nothing scheduled',
};

/**
 * Subtitle under the session title: quiet counts before the client starts
 * ("3 sections · 9 exercises"), then section progress once any mark is ticked
 * ("1 of 3 sections done · 9 exercises", or "All 3 sections done · 9 exercises").
 */
export function formatSessionSubtitle(
    totalSections: number,
    completedSections: number,
    totalExercises: number,
    started: boolean,
): string {
    const exercisesText = plural(totalExercises, 'exercise');
    if (!started || totalSections === 0) {
        return `${plural(totalSections, 'section')} · ${exercisesText}`;
    }
    if (completedSections >= totalSections) {
        return totalSections === 1
            ? `1 section done · ${exercisesText}`
            : `All ${totalSections} sections done · ${exercisesText}`;
    }
    return `${completedSections} of ${plural(totalSections, 'section')} done · ${exercisesText}`;
}

function DayIndicator({ status, hasRun = false }: { status: DayProgressStatus; hasRun?: boolean }) {
    return (
        <span aria-hidden="true" className="flex h-3.5 items-center justify-center gap-1">
            {status === 'done' ? (
                <span className="flex h-3.5 w-3.5 items-center justify-center rounded-full bg-dash-ink text-white">
                    <Check size={9} strokeWidth={3.5} />
                </span>
            ) : status === 'in-progress' ? (
                <span className="flex h-3 w-3 items-center justify-center rounded-full border-[1.5px] border-dash-accent bg-white">
                    <span className="h-[5px] w-[5px] rounded-full bg-dash-accent" />
                </span>
            ) : status === 'scheduled' ? (
                <span className="h-[5px] w-[5px] rounded-full bg-dash-ink" />
            ) : null}
            {hasRun && <span className="h-[5px] w-[5px] rounded-full bg-dash-accent" />}
        </span>
    );
}

/** The first round not yet ticked, or `rounds + 1` once every round is. */
const firstUndone = (rounds: number, done: ReadonlySet<number>): number => {
    for (let round = 1; round <= rounds; round += 1) if (!done.has(round)) return round;
    return rounds + 1;
};

/**
 * When a finishing tap completes a round with at least one round left, returns
 * the bar transition label (e.g. "R1 → R2" or "S1 → S2"); otherwise null.
 */
function autoStartTransition(
    rounds: number,
    beforeDone: ReadonlySet<number>,
    slotsOf: (round: number) => CompletionMark[],
    willBeChecked: (slot: CompletionMark) => boolean,
    label: RoundLabel,
): string | null {
    const afterDone = new Set(
        Array.from({ length: rounds }, (_, offset) => offset + 1)
            .filter((round) => slotsOf(round).every(willBeChecked)),
    );
    let completedRound: number | undefined;
    for (let round = 1; round <= rounds; round += 1) {
        if (!beforeDone.has(round) && afterDone.has(round)) completedRound = round;
    }
    const nextRound = firstUndone(rounds, afterDone);
    if (completedRound === undefined || nextRound > rounds) return null;
    const prefix = label === 'Set' ? 'S' : 'R';
    return `${prefix}${completedRound} → ${prefix}${nextRound}`;
}

type RoundLabel = 'Round' | 'Set';

type Section = {
    key: string;
    /** Position in the day's nodes — the root of every mark path in it. */
    index: number;
    title: string;
    node: ProgramNode;
    rounds: number;
    /** The header tracks a block's rounds, or a straight-set block's sets. */
    label: RoundLabel;
    /** The one repeating block this section wraps, whose rounds the header tracks. */
    block: Group | null;
    exercises: number;
};

export const sectionsOf = (day: ProgramDay): Section[] => day.nodes.map((node, index) => {
    const block = hoistedBlock(node);
    const rounds = block ? block.rounds : isGroup(node) ? Math.max(1, node.rounds) : 1;
    return {
        key: `${day.date}:${index}`,
        index,
        title: isGroup(node) ? node.title || `Block ${index + 1}` : node.name,
        node,
        rounds,
        label: block && block.children.length === 1 ? 'Set' : 'Round',
        block,
        exercises: countPrescriptions(node),
    };
});

function StatusRing({ state }: { state: 'todo' | 'current' | 'done' }) {
    if (state === 'done') {
        return <span aria-hidden="true" className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-dash-ink text-white"><Check size={12} strokeWidth={3.5} /></span>;
    }
    if (state === 'current') {
        return <span aria-hidden="true" className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border-2 border-dash-accent"><span className="h-2 w-2 rounded-full bg-dash-accent" /></span>;
    }
    return <span aria-hidden="true" className="h-[22px] w-[22px] shrink-0 rounded-full border-[1.5px] border-dash-control-edge" />;
}

/** Progress is read-only. Undo is a separate action, never a tap on a round number. */
function RoundTracker({ rounds, done, onToggle, label = 'Round' }: { rounds: number; done: ReadonlySet<number>; onToggle: (round: number) => void; label?: RoundLabel }) {
    const { locked } = useContext(CompletionContext);
    const current = firstUndone(rounds, done);
    if (rounds <= 1) {
        const isDone = done.has(1);
        return (
            <button
                type="button"
                aria-pressed={isDone}
                onClick={() => onToggle(1)}
                disabled={locked}
                className="group -my-[7px] inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-40"
            >
                <span className={`flex h-[30px] items-center gap-1.5 rounded-full px-3 text-xs font-bold transition-colors ${isDone ? 'bg-dash-ink text-white' : 'border-[1.5px] border-dash-control-edge bg-white text-dash-muted group-hover:border-dash-ink group-hover:text-dash-ink'}`}>
                    {isDone && <Check size={13} strokeWidth={3} />}
                    Done
                </span>
            </button>
        );
    }
    const lastDone = done.size ? Math.max(...done) : null;
    return (
        <div className="flex min-w-28 flex-1 flex-wrap items-center justify-end gap-x-3">
            {lastDone && (
                <button type="button" disabled={locked} onClick={() => onToggle(lastDone)}
                    className="-my-1.5 min-h-11 text-xs font-semibold text-dash-muted hover:text-dash-ink disabled:opacity-40">
                    Undo {label.toLowerCase()} {lastDone}
                </button>
            )}
            <div role="group" aria-label="Rounds" className="min-w-24 text-right">
                <span className="text-xs font-semibold text-dash-accent">
                    {current > rounds ? `${rounds} of ${rounds} done` : `${label} ${current} of ${rounds}`}
                </span>
                <div className="mt-1 flex gap-0.5">
                    {Array.from({ length: rounds }, (_, index) => index + 1).map((round) => (
                        <span key={round} role="img"
                            aria-label={`${label} ${round}${done.has(round) ? ', done' : round === current ? ', in progress' : ''}`}
                            className={`h-1 flex-1 rounded-sm ${done.has(round) ? 'bg-dash-ink' : round === current ? 'bg-dash-accent' : 'bg-dash-line'}`} />
                    ))}
                </div>
            </div>
        </div>
    );
}

/**
 * Group rest is recovery between rounds, and a side-ordered round is both
 * sides, so beside "one side, then switch" it says the rest comes after both.
 */
const restLine = (group: Group, rest: string, rounds = group.rounds) => {
    if (!group.sideOrder) return `rest ${rest}`;
    return rounds > 1 ? `rest ${rest} between rounds, after both sides` : `rest ${rest} after both sides`;
};

/**
 * A group's markers and notes, drawn once wherever the group is drawn. A group
 * whose badge has no room for its recovery (`withRest`) says it here instead,
 * in the same compact line the badge row uses. `rounds` is how many times the
 * group is read as repeating here, when that is not its own count.
 */
function GroupPreamble({ group, className = '', withRest = false, rounds }: { group: Group; className?: string; withRest?: boolean; rounds?: number }) {
    const notes = group.notesHtml || group.notes;
    const rest = withRest ? group.rest : undefined;
    if (!notes && !rest && !(group.markers && group.markers.length)) return null;
    const text = rest ? restLine(group, rest, rounds) : '';
    const chipLabel = rest ? (group.sideOrder ? text : `Rest ${rest}`) : '';
    return (
        <div className={`space-y-2 ${className}`}>
            <InstructionMarkers markers={group.markers} density="full" ariaLabel="Group instructions" />
            {rest && (
                <div>
                    <RestChip
                        rest={rest}
                        label={chipLabel}
                        plain={<p className="text-xs text-dash-muted">{text}</p>}
                    />
                </div>
            )}
            {notes && <GroupNotes html={notes} />}
        </div>
    );
}

/** Coach notes on a group — a disclosure, closed until the client wants them. */
function GroupNotes({ html }: { html: string }) {
    const [open, setOpen] = useState(false);
    return (
        <div>
            <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="flex items-center gap-1.5 text-xs font-semibold text-dash-accent">
                <ChevronDown size={14} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
                Coach notes
            </button>
            {open && (
                <div className="prose prose-sm mt-2 max-w-none rounded-lg bg-dash-accent-tint/60 p-3 text-dash-ink" dangerouslySetInnerHTML={{ __html: html }} />
            )}
        </div>
    );
}

/**
 * Where a row's tick goes: the round of whatever counts rounds above it, and
 * the side being done when it sits in a side-ordered group. `counted` says a
 * round counter is already above, so a side-ordered group inside is one pass
 * of both sides per round (ADR 0044) rather than counting its own.
 */
type Track = { round: number; rounds: number; side: MarkSide; counted: boolean };

const UNCOUNTED: Track = { round: 1, rounds: 1, side: '', counted: false };

const markSideOf = (side: 'Left' | 'Right'): MarkSide => (side === 'Left' ? 'left' : 'right');

/** An exercise row wearing its tick for the current round and side. */
function TickedRow({ prescription, path, track, roundLabel, currentRound, rounds }: { prescription: Prescription; path: number[]; track: Track; roundLabel?: RoundLabel; currentRound?: number; rounds?: number }) {
    const completion = useContext(CompletionContext);
    const day = useContext(LogContext);
    const mark: CompletionMark = { occurrence: occurrenceKeyOf(prescription, path), round: track.round, side: track.side };
    const checked = completion.isChecked(mark);
    const slots = day ? day.slots.filter((slot) => slot.occurrence === mark.occurrence) : [];
    const log = day && slots.length ? rowLog(day, prescription, slots, completion) : undefined;
    return <ExerciseRow prescription={prescription} roundLabel={roundLabel} currentRound={currentRound} logRound={track.round} currentSide={track.side || undefined} rounds={rounds} check={{ checked, onToggle: () => completion.setMarks([mark], !checked), disabled: completion.locked }} log={log} />;
}

/**
 * A group's children, in order. `depth` counts the repeating groups above this
 * one, which decides whether a nested repeat reads "per round" or "total".
 * `currentRound` is the round of this group the client is on, when tracked.
 */
function GroupChildren({ group, path, depth, currentRound, track }: { group: Group; path: number[]; depth: number; currentRound?: number; track: Track }) {
    const childDepth = group.rounds > 1 ? depth + 1 : depth;
    // Inside a superset or circuit a ramp's rows are the block's rounds; alone, they are sets.
    const roundLabel: RoundLabel = group.children.length > 1 ? 'Round' : 'Set';
    return (
        <div className="divide-y divide-dash-line-soft">
            {group.children.map((child, index) => {
                const previous = index > 0 ? group.children[index - 1] : undefined;
                // The rows after a sided pair are for both sides at once (#311).
                const afterSides = previous !== undefined && isGroup(previous) && Boolean(previous.sideOrder) && !(isGroup(child) && child.sideOrder);
                const childPath = [...path, index];
                const node = isGroup(child)
                    ? <NestedGroup group={child} path={childPath} depth={childDepth} track={track} />
                    : <TickedRow prescription={child} path={childPath} track={track} roundLabel={roundLabel} currentRound={currentRound} rounds={group.rounds} />;
                return afterSides
                    ? <div key={index}><p className="px-4 pt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-dash-muted">{BOTH_SIDES_FOLLOW}</p>{node}</div>
                    : <Fragment key={index}>{node}</Fragment>;
            })}
        </div>
    );
}

/**
 * Compact shape caption for a repeating multi-exercise block. When a block
 * includes a sided pair inside a longer sequence, keep the explicit order
 * sentence so the Left → Right → Both sides flow is unambiguous (#311);
 * otherwise show a concise shape label instead of repeating every exercise name.
 */
function BlockCaption({ group, className = '', omitShape = false }: { group: Group; className?: string; omitShape?: boolean }) {
    const sequence = groupSequence(group);
    if (sequence.length < 2) return null;
    const hasSidedChild = group.children.some((child) => isGroup(child) && Boolean(child.sideOrder));
    if (hasSidedChild) {
        return (
            <p className={`mt-2 text-[13px] text-dash-muted ${className}`}>
                {sequence.join(', then ')}, back to back.{groupRamps(group) ? ' Each round changes.' : ''}
            </p>
        );
    }
    const label = omitShape ? 'Back to back' : `${groupShape(group)} · back to back`;
    return (
        <p className={`mt-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-dash-muted ${className}`}>
            {label}{groupRamps(group) ? ' · each round changes' : ''}
        </p>
    );
}

/**
 * A group inside a section. Anything that repeats draws a rail with its count
 * on a badge — a circuit of three and a straight set of five alike — and a
 * side-ordered group draws the side switch with its own round count, unless
 * something above it already counts rounds (`track.counted`), where it is one
 * pass of both sides per round of that block (#311). `currentRound` is this
 * group's own tracked round, when it is the block a section header tracks.
 */
function NestedGroup({ group, path, depth, currentRound, track }: { group: Group; path: number[]; depth: number; currentRound?: number; track: Track }) {
    const rounds = Math.max(1, group.rounds);
    if (group.sideOrder && !track.side) {
        // Not keyed to the round: SideOrderBlock moves to the first side of a new round itself, and a
        // remount would close a log sheet left open when another tab's tick finishes the round (#524 L14).
        if (track.counted) return <SidedPass group={group} path={path} depth={depth} track={track} />;
        return (
            <div className="py-1">
                <GroupPreamble group={group} withRest className="px-4 pt-3" />
                <SideOrderBlock group={group} path={path} depth={depth} rounds={rounds} showRoundLabel />
            </div>
        );
    }
    if (rounds <= 1) {
        return (
            <div>
                <GroupPreamble group={group} withRest className="px-4 pt-3" />
                <GroupChildren group={group} path={path} depth={depth} track={track} />
            </div>
        );
    }
    const directSets = group.children.length === 1 && !isGroup(group.children[0]);
    // A straight set says its count; a superset or circuit says what it is.
    const badge = directSets
        ? `${rounds} sets${depth > 0 ? ' per round' : ' total'}`
        : `${groupShape(group)} · ${rounds} rounds${depth > 0 ? ' inside each round' : ''}`;
    const body = (round?: number, inner: Track = track, tracker?: ReactNode) => (
        <div className="px-4 py-3">
            <GroupPreamble group={group} className="mb-2" />
            <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-dash-ink px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-white">{badge}</span>
                {tracker}
                {group.rest && (
                    <RestChip
                        rest={group.rest}
                        label={`Rest ${group.rest}`}
                        plain={<span className="text-xs text-dash-muted">rest {group.rest}</span>}
                    />
                )}
            </div>
            <BlockCaption group={group} omitShape />
            <div className="-mr-4 mt-2 border-l-2 border-dash-control">
                <GroupChildren group={group} path={path} depth={depth} currentRound={round} track={inner} />
            </div>
        </div>
    );
    // Nothing above counts rounds, so this block tracks its own (daySlots does the same).
    return track.counted ? body(currentRound) : <TrackedBlock group={group} path={path} rounds={rounds} label={directSets ? 'Set' : 'Round'} body={body} />;
}

/**
 * A superset or straight set inside a one-pass section, such as one of the
 * supersets in a "Strength" section. It wears its own round tracker beside
 * its badge; its rows tick the first round not yet done, and a row's Log
 * covers every round of that exercise.
 */
function TrackedBlock({ group, path, rounds, label, body }: {
    group: Group;
    path: number[];
    rounds: number;
    label: RoundLabel;
    body: (round: number, track: Track, tracker: ReactNode) => ReactNode;
}) {
    const { isChecked, setMarks, locked } = useContext(CompletionContext);
    const restTimer = useContext(RestTimerContext);
    const slotsOf = (round: number) => groupSlots(group, path, path[0], { round, rounds, side: '', sectionRound: 1, counted: true });
    const done = new Set(Array.from({ length: rounds }, (_, index) => index + 1).filter((round) => allMarked(slotsOf(round), isChecked)));
    const current = firstUndone(rounds, done);
    const toggle = (round: number) => {
        const slots = slotsOf(round);
        setMarks(slots, !allMarked(slots, isChecked));
    };
    const setBlockMarks = (marks: CompletionMark[], checked: boolean, finishing = false) => {
        setMarks(marks, checked, finishing);
        if (!finishing || !checked || !restTimer?.autoStart) return;
        const seconds = parseRestDuration(group.rest);
        if (seconds === null) return;
        const marked = new Set(marks.map(markKey));
        const transition = autoStartTransition(rounds, done, slotsOf, (slot) => marked.has(markKey(slot)) || isChecked(slot), label);
        if (transition) restTimer.start(seconds, transition);
    };
    const track: Track = { round: Math.min(current, rounds), rounds, side: '', counted: true };
    return (
        <CompletionContext.Provider value={{ isChecked, setMarks: setBlockMarks, locked }}>
            {body(current, track, <RoundTracker rounds={rounds} done={done} onToggle={toggle} label={label} />)}
            {current <= rounds && (
                <button type="button" onClick={() => setBlockMarks(slotsOf(current), true, true)} disabled={locked}
                    className="mx-4 mb-3 min-h-11 rounded-lg border border-dash-control-edge px-4 text-sm font-semibold text-dash-ink disabled:opacity-40">
                    Mark {label} {current} done
                </button>
            )}
        </CompletionContext.Provider>
    );
}

/**
 * A sided group inside a repeating block, inset so the rail reads left, then
 * right, then whatever follows. The block's round is the only round: the pair
 * is one pass of both sides per round, so its own count is not shown; each
 * new round starts again on its first side not yet done.
 */
function SidedPass({ group, path, depth, track }: { group: Group; path: number[]; depth: number; track: Track }) {
    return (
        <div className="px-4 py-3">
            <div className="overflow-hidden rounded-[10px] border border-dash-line bg-dash-ground">
                <GroupPreamble group={group} withRest rounds={1} className="px-4 pt-3" />
                <SideOrderBlock group={group} path={path} depth={depth} rounds={1} pass={track} inset />
            </div>
        </div>
    );
}

type SideOrderBlockProps = {
    group: Group;
    /** Child-index path of `group` from the day's nodes; its marks hang off it. */
    path: number[];
    depth: number;
    rounds: number;
    /** One pass of both sides inside a counted round, rather than rounds of its own. */
    pass?: Track;
    /** Say which round this is here; a section header already does. */
    showRoundLabel?: boolean;
    /** Drawn as a pair inside a longer rail, so the copy names these rows, not "everything below". */
    inset?: boolean;
};

/**
 * One side, then the other. The list is drawn once and the side is state: a
 * segmented Left/Right switch says which side the client is on, and "Left side
 * done" ticks every exercise below for that side, then moves to the other side,
 * or on to the next round when both are done. Which sides and rounds are done
 * is read from the Completion Marks, so it survives a reload.
 */
function SideOrderBlock({ group, path, depth, rounds, pass, showRoundLabel = false, inset = false }: SideOrderBlockProps) {
    const { isChecked, setMarks, locked } = useContext(CompletionContext);
    const restTimer = useContext(RestTimerContext);
    const sides = orderedSides(group);
    const passWords = inset ? sidedPassWords(group) : null;
    const roundNumbers = pass ? [pass.round] : Array.from({ length: rounds }, (_, index) => index + 1);
    const slotsFor = (round: number, which: 'Left' | 'Right') =>
        groupSlots(group, path, path[0], { round, rounds: pass ? pass.rounds : rounds, side: markSideOf(which), sectionRound: round, counted: true });
    const sideDone = (round: number, which: 'Left' | 'Right') => allMarked(slotsFor(round, which), isChecked);
    const current = roundNumbers.find((round) => !sides.every((which) => sideDone(round, which)));
    const finished = current === undefined;
    const [side, setSide] = useState(sides[0]);

    // A new round starts on the first side not yet done in it.
    useEffect(() => {
        if (current !== undefined) setSide(sides.find((candidate) => !sideDone(current, candidate)) ?? sides[0]);
    }, [current]);

    const other = sides.find((candidate) => candidate !== side) ?? sides[0];
    const finishSide = () => {
        if (current === undefined) return;
        setMarks(slotsFor(current, side), true, true);
        if (!sideDone(current, other)) {
            setSide(other);
            return;
        }
        // Only a standalone nested side-ordered block (section.rounds === 1) handles its own auto-start here;
        // section-counted rounds (including SidedPass inside a repeating block) are handled in `setMarks`.
        if (!showRoundLabel || pass || !restTimer?.autoStart) return;
        const seconds = parseRestDuration(group.rest);
        if (seconds === null) return;
        const nextRound = roundNumbers.find((round) => round !== current && !sides.every((which) => sideDone(round, which)));
        if (nextRound !== undefined) restTimer.start(seconds, `R${current} → R${nextRound}`);
    };
    const shownRound = current ?? roundNumbers[roundNumbers.length - 1];
    const track: Track = { round: shownRound, rounds: pass ? pass.rounds : rounds, side: markSideOf(side), counted: true };

    return (
        <div className="pb-4">
            <div className="px-4 pt-3">
                {passWords && <p className="text-[11px] font-semibold uppercase tracking-[0.06em] text-dash-ink">{passWords.title}</p>}
                <p className={`text-[13px] text-dash-muted ${passWords ? 'mt-0.5' : ''}`}>
                    {passWords ? passWords.sentence : 'Do everything below on one side, then switch.'}
                </p>
                {showRoundLabel && rounds > 1 && (
                    <p className="mt-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-dash-muted">
                        {finished ? `All ${rounds} rounds done` : `Round ${current} of ${rounds}`}
                    </p>
                )}
                <div role="group" aria-label="Side" className="mt-2 grid grid-cols-2 gap-1 rounded-[10px] bg-dash-line-soft p-1">
                    {sides.map((candidate) => {
                        const isDone = finished || sideDone(shownRound, candidate);
                        // Still switchable once both are done, so a row on either side can be unticked.
                        const active = candidate === side;
                        return (
                            <button
                                key={candidate}
                                type="button"
                                aria-pressed={active}
                                onClick={() => setSide(candidate)}
                                className={`flex h-10 items-center justify-center gap-1.5 rounded-[7px] text-sm transition-colors ${active ? 'bg-dash-accent font-bold text-white shadow-sm' : 'font-semibold text-dash-muted hover:text-dash-ink'}`}
                            >
                                {isDone && <Check size={14} strokeWidth={3} aria-hidden="true" />}
                                {candidate}
                            </button>
                        );
                    })}
                </div>
            </div>
            <div className="mt-1">
                <GroupChildren group={group} path={path} depth={depth} track={track} />
            </div>
            <div className="px-4">
                {finished
                    ? <p role="status" className="mt-2 text-center text-sm font-semibold text-dash-muted">Both sides done{rounds > 1 ? `, all ${rounds} rounds` : ''}.</p>
                    : <button type="button" onClick={finishSide} disabled={locked} className="mt-2 h-11 w-full rounded-[10px] bg-dash-ink text-sm font-bold text-white transition-colors hover:bg-dash-accent-deep disabled:cursor-not-allowed disabled:opacity-40">{side} side done</button>}
            </div>
        </div>
    );
}

type WorkoutSectionProps = {
    section: Section;
    open: boolean;
    /** Section rounds whose every exercise is ticked. */
    done: ReadonlySet<number>;
    onOpen: () => void;
    onClose: () => void;
    onToggleRound: (round: number) => void;
    onRoundDone: (round: number) => void;
    /** Draw a superset or circuit round by round, for a client with the setting on (#419). */
    writtenOut?: boolean;
};

/** A group and every group under it, in tree order. */
const groupsIn = (group: Group): Group[] => [group, ...group.children.filter(isGroup).flatMap(groupsIn)];

export function WorkoutSection({ section, open, done, onOpen, onClose, onToggleRound, onRoundDone, writtenOut = false }: WorkoutSectionProps) {
    const { title, node, rounds, label, block, exercises, index } = section;
    const { locked } = useContext(CompletionContext);
    const isDone = done.size >= rounds;
    const current = firstUndone(rounds, done);
    // A one-pass section around a single side-ordered group isn't hoisted, so
    // its header tracks nothing; the summary still says the group repeats.
    const only = isGroup(node) && node.children.length === 1 ? node.children[0] : null;
    const repeats = rounds > 1 ? rounds : only && isGroup(only) && only.rounds > 1 ? only.rounds : 1;
    const partly = !isDone && done.size > 0 && rounds > 1;
    const summary = partly
        ? `${done.size} of ${plural(rounds, label.toLowerCase())} done`
        : `${repeats > 1 ? `${plural(repeats, label.toLowerCase())} · ` : ''}${plural(exercises, 'exercise')}`;

    if (!open) {
        return (
            <button type="button" data-section-header={index} aria-expanded="false" onClick={onOpen} className="flex w-full items-center gap-3 rounded-xl border border-dash-line bg-white px-4 py-3.5 text-left transition-colors hover:border-dash-control">
                <StatusRing state={isDone ? 'done' : 'todo'} />
                <span className={`min-w-0 flex-1 truncate text-[15px] font-semibold ${isDone ? 'text-dash-muted' : 'text-dash-ink'}`}>{title}</span>
                <span className="shrink-0 text-xs text-dash-muted">{summary}</span>
                <ChevronDown size={16} className="shrink-0 text-dash-faint" aria-hidden="true" />
            </button>
        );
    }

    const depth = rounds > 1 ? 1 : 0;
    // Ticks and logs target the same set, including the last one when the block is complete.
    const track: Track = rounds > 1 ? { round: Math.min(current, rounds), rounds, side: '', counted: true } : UNCOUNTED;
    return (
        <section aria-label={title} className="overflow-hidden rounded-xl border border-dash-line bg-white">
            <div className={`flex items-center justify-between gap-x-3 border-b border-dash-line px-4 py-3 ${rounds > 1 ? 'flex-wrap gap-y-3.5' : ''}`}>
                {/* 44px tall to tap; the negative margin keeps the header the round tracker's height. */}
                <button type="button" data-section-header={index} aria-expanded="true" onClick={onClose} className={`-my-[7px] flex min-h-11 items-center gap-2.5 text-left ${rounds > 1 ? 'max-w-full shrink-0' : 'min-w-0'}`}>
                    <StatusRing state={isDone ? 'done' : 'current'} />
                    <h2 className={`min-w-0 truncate text-[17px] font-bold ${isDone ? 'text-dash-ink' : 'text-dash-accent'}`}>{title}</h2>
                </button>
                <RoundTracker rounds={rounds} done={done} onToggle={onToggleRound} label={label} />
            </div>
            {writtenOut && isGroup(node) && writesOutRounds(node) ? (
                <>
                    {/* The counted block's rest is in the intro line; any other group's notes, markers and rest say themselves. */}
                    {groupsIn(node).map((group, at) => <GroupPreamble key={at} group={group} withRest={group !== (block ?? node)} rounds={1} className="px-4 pt-3" />)}
                    <RoundsWrittenOut node={node} index={index} done={done} current={current} onRoundDone={onRoundDone} />
                </>
            ) : isGroup(node) ? (
                <>
                    <GroupPreamble group={node} withRest className="px-4 pt-3" />
                    {block
                        ? <NestedGroup group={block} path={[index, 0]} depth={0} currentRound={current} track={track} />
                        : node.sideOrder
                            ? <SideOrderBlock group={node} path={[index]} depth={depth} rounds={rounds} />
                            : <>
                                {rounds > 1 && <BlockCaption group={node} className="px-4 pb-1" />}
                                <GroupChildren group={node} path={[index]} depth={depth} currentRound={rounds > 1 ? current : undefined} track={track} />
                            </>}
                </>
            ) : (
                <TickedRow prescription={node} path={[index]} track={UNCOUNTED} />
            )}
            {rounds > 1 && !(isGroup(node) && node.sideOrder) && !(writtenOut && writesOutRounds(node)) && (
                <div className="px-4 pb-4 pt-1">
                    {isDone
                        ? <p role="status" className="text-center text-sm font-semibold text-dash-muted">All {rounds} {label.toLowerCase()}s done.</p>
                        : <button type="button" onClick={() => onRoundDone(current)} disabled={locked} className="h-11 w-full rounded-[10px] border border-dash-control-edge text-sm font-semibold text-dash-ink hover:bg-dash-ground disabled:cursor-not-allowed disabled:opacity-40">Mark {label} {current} done</button>}
                </div>
            )}
        </section>
    );
}

export default function WeeklyManager({ branding, ...props }: WeeklyManagerProps) {
    return (
        <DashboardIslandProvider branding={branding}>
            <WeeklyManagerInner {...props} />
        </DashboardIslandProvider>
    );
}

function WeeklyManagerInner({ clientName, notesHtml, plan, paused = false, coachNote, loaded, readOnly: propReadOnly = false, checks, loggedSets, runs = [], progressFailed = false, roundsWrittenOut = false, autoRestTimer = false, owner }: Omit<WeeklyManagerProps, 'branding'>) {
    const runtime = useDashboardRuntime();
    const coachName = runtime.branding.coachName;
    const readOnly = runtime.readOnly || propReadOnly;
    // viewDate controls which week is visible in the strip
    const [viewDate, setViewDate] = useState(new Date('2000-01-03T12:00:00Z'));
    const [calendarReady, setCalendarReady] = useState(false);

    // selectedDate controls which specific day's content is shown
    const [selectedDate, setSelectedDate] = useState<string>("");

    const [entry, setEntry] = useState<URLSearchParams | null>(null);
    const [missingExercise, setMissingExercise] = useState(false);
    const pendingOccurrence = useRef<string | null>(null);

    // Feedback Modal State
    const [isFeedbackOpen, setIsFeedbackOpen] = useState(false);
    const feedbackButton = useRef<HTMLButtonElement>(null);

    // Active wall-clock rest countdown, client-only (never started in readOnly preview, #485).
    const [restTimer, setRestTimer] = useState<RestTimerState | null>(null);
    // The control that started the countdown, where focus returns when Skip or Done removes the bar (#524 L3).
    const restTrigger = useRef<HTMLElement | null>(null);
    const startRest = (timer: RestTimerState) => {
        const active = document.activeElement;
        restTrigger.current = active instanceof HTMLElement && active !== document.body && !active.closest('[data-rest-timer-state]') ? active : null;
        setRestTimer(timer);
    };
    const restTimerController = useMemo(
        () => (readOnly ? null : {
            start: (durationSeconds: number, context?: string) => startRest(startRestTimer(durationSeconds, Date.now(), context)),
            autoStart: autoRestTimer,
        }),
        [readOnly, autoRestTimer],
    );

    // Which section is open. The ticks themselves are Completion Marks, saved
    // as the client goes — except in the Coach OS preview and while a local
    // developer impersonates a client, where they stay on screen (ADR 0045).
    const [openSection, setOpenSection] = useState(0);
    // Opening, closing or finishing a section swaps the element that had focus
    // for another; this names the section header to focus once React commits.
    const focusHeader = useRef<number | null>(null);
    const sectionList = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (focusHeader.current === null) return;
        sectionList.current?.querySelector<HTMLElement>(`[data-section-header="${focusHeader.current}"]`)?.focus();
        focusHeader.current = null;
    });
    const showSection = (index: number, focus = index) => {
        focusHeader.current = focus;
        setOpenSection(index);
    };
    // A jump from a control that then disappears (rest-day Resume, the Today
    // pill) puts focus on the day's heading once React commits (#524 L3).
    const dayHeading = useRef<HTMLHeadingElement>(null);
    const focusDayHeading = useRef(false);
    useEffect(() => {
        if (!focusDayHeading.current) return;
        focusDayHeading.current = false;
        dayHeading.current?.focus();
    });
    // Read before the first save can run; nothing on screen depends on it, so hydration still matches.
    const [impersonating] = useState(() => typeof window !== 'undefined' && new URL(window.location.href).searchParams.has('impersonate'));
    // Saves queue under the signed-in client, so a shared phone never shows or sends one client's to another (#516).
    const queueOwner = !readOnly && !impersonating && owner ? owner : null;
    const writable = queueOwner !== null;
    const completion = useCompletionMarks(checks ?? {}, queueOwner);
    // Logged Sets are written by the same rule as ticks: never from a preview or while impersonating.
    const logged = useLoggedSets(loggedSets ?? [], queueOwner);
    const [loggedRuns, setLoggedRuns] = useState<ClientRun[]>(() => runs);
    useEffect(() => { setLoggedRuns(runs); }, [runs]);

    // The days this page has: the weeks it rendered with, and every week fetched since.
    const planWeeks = usePlanWeeks(plan, loaded, progressFailed, (fetched) => {
        completion.addSaved(fetched.checks);
        logged.addSaved(fetched.loggedSets);
        if (fetched.runs?.length) {
            setLoggedRuns((current) => {
                const byId = new Map(current.map((run) => [run.id, run]));
                for (const run of fetched.runs!) byId.set(run.id, run);
                return [...byId.values()];
            });
        }
    });
    const days = planWeeks.days;
    const runsByDate = useMemo(() => {
        const map = new Map<string, ClientRun[]>();
        for (const run of loggedRuns) {
            const list = map.get(run.runDate);
            if (list) list.push(run);
            else map.set(run.runDate, [run]);
        }
        return map;
    }, [loggedRuns]);
    // What the last "Mark whole workout done" tap ticked, so Undo can untick exactly that.
    const [bulk, setBulk] = useState<Slot[] | null>(null);
    const [lastSave, setLastSave] = useState<DayLog['lastSave']>();

    // Every "today" below reads this one key, which moves at local midnight and on resume (#524 L2).
    const todayKey = useLocalDayKey();
    // Calculate the 7 days to show in the strip based on viewDate
    const weekKeys = useMemo(() => getWeekKeys(viewDate, todayKey), [viewDate, todayKey]);
    // Keep first-match lookup per date to match completion and logged-set API validation.
    const planByDate = useMemo(() => {
        const map = new Map<string, DailySession>();
        for (const day of days) if (!map.has(day.date)) map.set(day.date, day);
        return map;
    }, [days]);

    // Initialize selectedDate and viewDate from ?date=YYYY-MM-DD on mount, falling back to today
    useEffect(() => {
        const query = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('date') : null;
        const requested = isDateKey(query) ? parseDateKey(query) : null;
        let initialDate = requested ?? new Date();
        // Offline, the service worker serves the last synced page (`data-last-synced`, #242).
        // When that page does not hold the day asked for, open its latest workout on or
        // before that day rather than a week it cannot fetch (#503), and point a
        // ?date= naming the other day at the one shown (#524 L15).
        const initialKey = formatDateKey(initialDate);
        if (document.documentElement.hasAttribute('data-last-synced') && !planWeeks.isLoaded(initialKey)) {
            const dates = days.map((day) => day.date).filter(isDateKey).sort();
            const fallback = dates.filter((date) => date <= initialKey).pop() ?? dates[0];
            initialDate = parseDateKey(fallback) ?? initialDate;
            if (requested && fallback && fallback !== initialKey) syncDateUrl(fallback);
        }
        if (requested && query === formatDateKey(initialDate)) setEntry(new URLSearchParams(window.location.search));
        setSelectedDate(formatDateKey(initialDate));
        setViewDate(initialDate);
        setCalendarReady(true);
    }, []);

    // Sync selected date to ?date=YYYY-MM-DD in place (preserving ?impersonate= and hash); never in readOnly previews.
    const syncDateUrl = (dateKey: string) => {
        if (readOnly || typeof window === 'undefined') return;
        const next = new URL(withDateParam(window.location.href, dateKey), window.location.origin);
        for (const key of ['occurrenceId', 'recap', 'history']) next.searchParams.delete(key);
        window.history.replaceState(window.history.state, '', next);
    };

    // Keep the week shown and both neighbours loaded, so stepping a week is instant and the rest-day bridge reads whole weeks.
    const viewKey = formatDateKey(viewDate);
    const { ensure: ensureWeeks } = planWeeks;
    useEffect(() => {
        if (calendarReady) void ensureWeeks(viewKey);
    }, [calendarReady, viewKey, ensureWeeks]);

    // Navigation Handlers
    const handlePrevWeek = () => setViewDate(d => addWeeks(d, -1));
    const handleNextWeek = () => setViewDate(d => addWeeks(d, 1));
    const selectDate = (dateKey: string) => {
        if (dateKey === selectedDate) return;
        setEntry(null);
        setSelectedDate(dateKey);
        syncDateUrl(dateKey);
    };
    const jumpToDate = (dateKey: string) => {
        const parsed = parseDateKey(dateKey);
        if (!parsed) return;
        focusDayHeading.current = true;
        setViewDate(parsed);
        selectDate(dateKey);
    };
    const jumpToToday = () => jumpToDate(todayKey);

    // The strip shows the current week when today is one of its days.
    const isCurrentWeek = weekKeys.some((day) => day.isToday);
    const showTodayPill = !isCurrentWeek || (selectedDate !== '' && selectedDate !== todayKey);

    // Filter plan for selected date
    const todaysSession = planByDate.get(selectedDate);
    const todaysRuns = selectedDate ? (runsByDate.get(selectedDate) ?? []) : [];
    // A day in a week still being fetched is neither a workout nor a rest day
    // yet; today or a past rest day also waits for the six days the bridge
    // looks back over (a future one shows no catch-up card).
    const lookback = !paused && selectedDate && selectedDate <= todayKey ? addDays(selectedDate, -6) : selectedDate;
    const dayLoaded = !selectedDate || Boolean(todaysSession) || (planWeeks.isLoaded(selectedDate) && planWeeks.isLoaded(lookback));
    const dayFailed = !dayLoaded && (planWeeks.hasFailed(selectedDate) || planWeeks.hasFailed(lookback));
    const sections = useMemo(() => (todaysSession ? sectionsOf(todaysSession) : []), [todaysSession]);
    const exerciseCount = sections.reduce((total, section) => total + section.exercises, 0);

    // Check if the selected date is in the future
    const isFuture = selectedDate > todayKey;

    const nextWorkout = useMemo(
        () => (paused || todaysSession || !selectedDate || !dayLoaded ? null : nextScheduledWorkout(days, selectedDate, todayKey)),
        [paused, days, selectedDate, todayKey, todaysSession, dayLoaded],
    );
    // Saved marks or sets the page could not read (issue #517): the day still
    // draws, but ticking and logging wait until a retry brings them.
    const progressMissing = Boolean(selectedDate) && planWeeks.progressMissing(selectedDate);
    const unfinishedWorkout = useMemo(
        () => (paused || todaysSession || !selectedDate || !dayLoaded || isFuture || planWeeks.progressMissing(selectedDate) || planWeeks.progressMissing(lookback)
            ? null
            : recentUnfinishedWorkout(days, selectedDate, completion.isChecked, todayKey)),
        [paused, days, selectedDate, lookback, todayKey, todaysSession, dayLoaded, isFuture, completion.isChecked, planWeeks.progressMissing],
    );

    const isChecked = (mark: CompletionMark) => completion.isChecked(selectedDate, mark);
    const slotsBySection = useMemo(() => sections.map((section) => sectionSlots(section.node, section.index)), [sections]);
    const allSlots = useMemo(() => slotsBySection.flat(), [slotsBySection]);
    const slotsLeft = allSlots.filter((slot) => !isChecked(slot));
    const workoutDone = allSlots.length > 0 && slotsLeft.length === 0;
    // `allSlots` is the day's `daySlots`; every row reads its own slots out of it.
    const dayLog: DayLog = {
        date: selectedDate,
        slots: allSlots,
        valuesFor: (mark) => logged.valuesFor(selectedDate, mark),
        records: logged.records(),
        canLog: writable && !progressMissing,
        nextSlot: slotsLeft.length < allSlots.length ? slotsLeft[0] : undefined,
        lastSave,
        savePending: logged.status !== 'idle',
        setValues: (entries, addedTicks) => {
            if (!entries.length) return;
            const before = entries.map((entry) => ({ ...entry, ...(logged.valuesFor(selectedDate, entry) ?? EMPTY_VALUES) }));
            logged.setValues(selectedDate, entries);
            setLastSave({
                entry: entries[0],
                count: entries.length,
                undo: () => {
                    logged.setValues(selectedDate, before);
                    if (addedTicks.length) completion.setMarks(selectedDate, addedTicks, false);
                    setLastSave(undefined);
                },
            });
        },
    };
    const roundSlots = (index: number, round: number) => slotsBySection[index].filter((slot) => slot.sectionRound === round);
    const roundsDone = (index: number) => new Set(
        Array.from({ length: sections[index].rounds }, (_, offset) => offset + 1).filter((round) => allMarked(roundSlots(index, round), isChecked)),
    );
    const roundsDoneBySection = sections.map((_, index) => roundsDone(index));
    const trackableSectionCount = slotsBySection.filter((slots) => slots.length > 0).length;
    const completedSections = sections.filter((section, index) => slotsBySection[index].length > 0 && roundsDoneBySection[index].size >= section.rounds).length;
    const sessionStarted = completedSections > 0 || slotsLeft.length < allSlots.length;

    // An explicit return from Messages wins over the first unfinished section.
    const source = entry?.get('date') === selectedDate ? entry : null;
    const targetOccurrence = source?.get('occurrenceId');
    const recap = source?.get('recap');
    const history = source?.get('history');
    const backLink = recap ? new URLSearchParams({ session: recap }) : history ? new URLSearchParams({ exercise: history }) : null;
    if (backLink && source?.has('impersonate')) backLink.set('impersonate', source.get('impersonate')!);

    useEffect(() => {
        const firstOpen = sections.findIndex((_, index) => roundsDone(index).size < sections[index].rounds);
        const target = targetOccurrence ? slotsBySection.findIndex(slots => slots.some(slot => slot.occurrence === targetOccurrence)) : -1;
        pendingOccurrence.current = target >= 0 ? targetOccurrence ?? null : null;
        setMissingExercise(Boolean(targetOccurrence && dayLoaded && target < 0));
        setOpenSection(target >= 0 ? target : Math.max(0, firstOpen));
        setLastSave(undefined);
        setBulk(null);
    }, [selectedDate, sections.length, targetOccurrence, dayLoaded]);

    useEffect(() => {
        const occurrence = pendingOccurrence.current;
        if (!occurrence) return;
        const rows = sectionList.current?.querySelectorAll<HTMLElement>('[data-exercise-occurrence]');
        const row = Array.from(rows ?? []).find(element => element.dataset.exerciseOccurrence === occurrence);
        if (!row) return;
        pendingOccurrence.current = null;
        row.tabIndex = -1;
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'center' });
    }, [openSection, selectedDate, sections.length, targetOccurrence, dayLoaded]);

    // A "done" tap that finishes a section opens the next one; a row's own tick never moves the client on.
    // When `autoRestTimer` is on, a finishing tap that completes a round with rounds remaining starts the block's rest (#485).
    const setMarks = (index: number, marks: CompletionMark[], checked: boolean, finishing = false) => {
        if (progressMissing) return;
        setLastSave(undefined);
        setBulk(null);
        completion.setMarks(selectedDate, marks, checked);
        if (!finishing || !checked) return;
        const now = new Set(marks.map(markKey));
        const willBeChecked = (slot: CompletionMark) => now.has(markKey(slot)) || isChecked(slot);
        const section = sections[index];
        if (autoRestTimer && !readOnly && section && section.rounds > 1) {
            const seconds = parseRestDuration(roundRest(section.node));
            if (seconds !== null) {
                const transition = autoStartTransition(section.rounds, roundsDoneBySection[index], (round) => roundSlots(index, round), willBeChecked, section.label);
                if (transition) startRest(startRestTimer(seconds, Date.now(), transition));
            }
        }
        const sectionDone = slotsBySection[index].every(willBeChecked);
        if (!sectionDone) return;
        // The finishing button is gone either way: the next section opens, or this one shows its summary.
        if (index + 1 < sections.length) showSection(index + 1);
        else focusHeader.current = index;
    };
    const toggleRound = (index: number, round: number) => {
        const slots = roundSlots(index, round);
        setMarks(index, slots, !allMarked(slots, isChecked));
    };
    const markRoundDone = (index: number, round: number) => setMarks(index, roundSlots(index, round), true, true);
    // Only what is left is ticked, so sets ticked one by one keep their own time for the coach.
    const markWorkoutDone = () => {
        completion.setMarks(selectedDate, slotsLeft, true);
        setLastSave(undefined);
        setBulk(slotsLeft);
        setOpenSection(-1);
    };
    // Slots are in reading order, so the first one undone is in the first unfinished section.
    const undoWorkoutDone = () => {
        if (!bulk) return;
        completion.setMarks(selectedDate, bulk, false);
        setOpenSection(bulk[0]?.section ?? 0);
        setLastSave(undefined);
        setBulk(null);
    };
    const clearAllTicks = () => {
        setLastSave(undefined);
        completion.setMarks(selectedDate, allSlots.filter(isChecked), false);
        setOpenSection(0);
    };

    if (!calendarReady) return <p role="status" className="p-6 text-dash-muted">Loading your workout…</p>;
    return (
        <div className={restTimer && !readOnly ? 'pb-24 sm:pb-20' : 'pb-8'}>
            {/* Week strip */}
            <div className="border-b border-dash-line bg-white px-3 pb-2.5 pt-1">
                <div className="flex items-center justify-between pb-0.5">
                    <button type="button" onClick={handlePrevWeek} aria-label="Previous Week" className="flex h-11 w-11 items-center justify-center rounded-full text-dash-muted hover:bg-dash-ground hover:text-dash-ink">
                        <ChevronLeft size={16} strokeWidth={2.5} />
                    </button>
                    <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-xs font-semibold uppercase tracking-[0.08em] text-dash-muted">
                            {formatWeekMonthRange(weekKeys[0].date, weekKeys[weekKeys.length - 1].date)}
                        </span>
                        {showTodayPill && (
                            // The button is the 44px tap area; the pill inside keeps its size.
                            <button type="button" onClick={jumpToToday} className="group inline-flex min-h-11 shrink-0 items-center">
                                <span className="rounded-full bg-dash-accent-tint px-2.5 py-0.5 text-[11px] font-bold text-dash-accent transition-colors group-hover:bg-dash-accent group-hover:text-white">Today</span>
                            </button>
                        )}
                    </div>
                    <button type="button" onClick={handleNextWeek} aria-label="Next Week" className="flex h-11 w-11 items-center justify-center rounded-full text-dash-muted hover:bg-dash-ground hover:text-dash-ink">
                        <ChevronRight size={16} strokeWidth={2.5} />
                    </button>
                </div>
                <div className="grid grid-cols-7 gap-1">
                    {weekKeys.map((day) => {
                        const isSelected = day.dateKey === selectedDate;
                        const session = planByDate.get(day.dateKey);
                        const dayRuns = runsByDate.get(day.dateKey) ?? [];
                        const dayStatus = dayProgressStatus(session, (mark) => completion.isChecked(day.dateKey, mark));
                        const hasTraining = dayStatus !== 'rest' || dayRuns.length > 0;
                        const dayLabel = [
                            getReadableDate(day.dateKey),
                            day.isToday ? 'today' : '',
                            session || planWeeks.isLoaded(day.dateKey) ? DAY_STATUS_LABEL[dayStatus] : planWeeks.hasFailed(day.dateKey) ? "couldn't load" : 'loading',
                            dayRuns.length > 0 ? plural(dayRuns.length, 'run') : '',
                            session && planWeeks.progressMissing(day.dateKey) ? "progress couldn't load" : '',
                        ].filter(Boolean).join(', ');
                        return (
                            <button
                                key={day.dateKey}
                                type="button"
                                onClick={() => selectDate(day.dateKey)}
                                aria-label={dayLabel}
                                aria-current={isSelected ? 'date' : undefined}
                                className="flex flex-col items-center gap-0.5 py-0.5"
                            >
                                <span className={`text-[11px] ${isSelected ? 'font-semibold text-dash-accent' : 'text-dash-faint'}`}>{day.label}</span>
                                <span className={`flex h-9 w-9 items-center justify-center rounded-full text-base transition-colors ${
                                    isSelected
                                        ? 'bg-dash-accent font-bold text-white'
                                        : day.isToday
                                            ? 'border-[1.5px] border-dash-control-edge font-semibold text-dash-ink'
                                            : hasTraining ? 'font-semibold text-dash-ink hover:bg-dash-ground' : 'font-semibold text-dash-muted hover:bg-dash-ground'
                                }`}>
                                    {day.date.getDate()}
                                </span>
                                <DayIndicator status={dayStatus} hasRun={dayRuns.length > 0} />
                            </button>
                        );
                    })}
                </div>
            </div>

            <div className="px-4 pt-4">
                {backLink && (
                    <a className="mb-2 inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-dash-accent"
                        href={runtime.dashboardUrl(`/dashboard/${recap ? 'sessions' : 'progress'}?${backLink}`)}>
                        <ChevronLeft size={16} aria-hidden="true" />{recap ? 'Back to recap' : 'Back to exercise history'}
                    </a>
                )}
                {missingExercise && <p role="status" className="mb-3 rounded-lg bg-dash-accent-tint p-3 text-sm text-dash-ink">
                    The exercise from your message is no longer on this day.
                </p>}
                {/* Session header */}
                <header className="mb-3.5 flex items-end justify-between gap-2.5">
                    <div className="min-w-0">
                        <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-dash-muted">
                            {selectedDate === todayKey && 'Today · '}{getReadableDate(selectedDate || todayKey)}
                        </p>
                        <h1 ref={dayHeading} tabIndex={-1} className="truncate text-[22px] font-bold tracking-tight text-dash-ink sm:text-2xl">{todaysSession ? todaysSession.title : !dayLoaded ? (dayFailed ? "Couldn't load" : 'Loading…') : todaysRuns.length > 0 ? (todaysRuns.length === 1 ? (todaysRuns[0].title || 'Logged run') : 'Logged runs') : paused ? 'Plan paused' : 'Nothing scheduled'}</h1>
                        {todaysSession && (
                            <p className="mt-0.5 text-[13px] text-dash-muted">
                                {formatSessionSubtitle(sessionStarted ? trackableSectionCount : sections.length, completedSections, exerciseCount, sessionStarted)}
                            </p>
                        )}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        {notesHtml && (
                            <NotesPill
                                notesHtml={notesHtml}
                                owner={queueOwner}
                                readOnly={readOnly}
                            />
                        )}
                        {todaysSession && (
                            <PrintManager
                                session={todaysSession}
                                clientName={clientName}
                            />
                        )}
                    </div>
                </header>

                {/* Per-day note — short coaching cue specific to the selected day */}
                {todaysSession && (todaysSession.notesHtml || todaysSession.notes?.trim()) && (
                    <DayNote
                        key={todaysSession.date}
                        notesHtml={todaysSession.notesHtml}
                        notesText={todaysSession.notes}
                        isToday={selectedDate === todayKey}
                    />
                )}

                {todaysRuns.length > 0 && <LoggedRunsSection runs={todaysRuns} showTitle={Boolean(todaysSession) || todaysRuns.length > 1} />}
                {todaysSession ? (
                    <WorkoutOwnerContext.Provider value={owner}>
                        <WorkoutDateContext.Provider value={readOnly ? null : todaysSession.date}>
                        <RestTimerContext.Provider value={restTimerController}>
                        <LogContext.Provider value={dayLog}>
                        {progressMissing && <ProgressMissing signedOut={planWeeks.signedOut} retrying={planWeeks.retrying} onRetry={() => void planWeeks.retryProgress()} />}
                        <SaveNotice status={completion.status} />
                        <SaveNotice status={logged.status} what="logged" />
                        <WorkoutStepThrough
                            key={todaysSession.date}
                            day={todaysSession}
                            setsLeft={slotsLeft.length}
                            setsTotal={allSlots.length}
                            completionFor={(index) => ({ isChecked, setMarks: (marks, checked) => setMarks(index, marks, checked), locked: progressMissing })}
                            placeOwner={readOnly ? null : owner ?? 'self'}
                            resume={!targetOccurrence}
                            isFuture={isFuture}
                            onLeave={(section) => { if (section !== null) setOpenSection(section); }}
                        />
                        <div ref={sectionList} className="space-y-2">
                            {sections.map((section, index) => (
                                <CompletionContext.Provider key={section.key} value={{ isChecked, setMarks: (marks, checked, finishing) => setMarks(index, marks, checked, finishing), locked: progressMissing }}>
                                    <WorkoutSection
                                        section={section}
                                        open={index === openSection}
                                        done={roundsDoneBySection[index]}
                                        onOpen={() => showSection(index)}
                                        onClose={() => showSection(-1, index)}
                                        onToggleRound={(round) => toggleRound(index, round)}
                                        onRoundDone={(round) => markRoundDone(index, round)}
                                        writtenOut={roundsWrittenOut}
                                    />
                                </CompletionContext.Provider>
                            ))}
                            {!isFuture && !progressMissing && allSlots.length > 0 && (
                                <WholeWorkout left={slotsLeft.length} undoCount={bulk?.length ?? null} onDone={markWorkoutDone} onUndo={undoWorkoutDone} onClear={clearAllTicks} />
                            )}
                            <button
                                ref={feedbackButton}
                                type="button"
                                onClick={() => setIsFeedbackOpen(true)}
                                className={workoutDone
                                    ? 'mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-dash-accent bg-dash-accent px-4 text-sm font-bold text-white transition-colors hover:bg-dash-accent-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-dash-accent'
                                    : 'mt-2 flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-dash-control text-sm font-semibold text-dash-muted transition-colors hover:border-dash-ink hover:text-dash-ink'}
                            >
                                <MessageSquare size={16} />
                                {workoutDone ? `How did this workout go? Tell ${coachName}` : 'Log feedback on this session'}
                            </button>
                        </div>
                        </LogContext.Provider>
                        </RestTimerContext.Provider>
                        </WorkoutDateContext.Provider>
                    </WorkoutOwnerContext.Provider>
                ) : !dayLoaded ? (
                    <WeekLoading failed={dayFailed} signedOut={planWeeks.signedOut} onRetry={() => void ensureWeeks(selectedDate)} />
                ) : (
                    <RestDayView
                        isFuture={isFuture}
                        selectedDate={selectedDate}
                        paused={paused}
                        coachNote={coachNote}
                        todayKey={todayKey}
                        nextWorkout={nextWorkout}
                        unfinishedWorkout={unfinishedWorkout}
                        hasRuns={todaysRuns.length > 0}
                        onJumpToDate={jumpToDate}
                    />
                )}
            </div>

            {todaysSession && (
                <FeedbackModal
                    isOpen={isFeedbackOpen}
                    onClose={() => setIsFeedbackOpen(false)}
                    clientName={clientName}
                    defaultDate={selectedDate}
                    readOnly={readOnly}
                    returnFocusTo={feedbackButton}
                />
            )}

            {!readOnly && restTimer && (
                <RestTimerBar
                    timer={restTimer}
                    onAdjust={(deltaSeconds) => setRestTimer((current) => (current ? adjustRestTimer(current, deltaSeconds, Date.now()) : null))}
                    onDismiss={() => {
                        // Skip or Done takes the bar and its focused button away; hand focus back to what started the rest.
                        const hadFocus = document.activeElement?.closest('[data-rest-timer-state]');
                        setRestTimer(null);
                        if (hadFocus) (restTrigger.current?.isConnected ? restTrigger.current : dayHeading.current)?.focus();
                    }}
                />
            )}
        </div>
    );
}

type WholeWorkoutProps = {
    /** Slots of the day not yet ticked. */
    left: number;
    /** How many slots the last whole-workout tap ticked, while it can still be undone; otherwise null. */
    undoCount: number | null;
    onDone: () => void;
    onUndo: () => void;
    onClear: () => void;
};

/**
 * The day-level tick under the last section (#319). Offers "Mark whole workout
 * done" while anything is left; right after that tap, an Undo in its place
 * instead of a confirm dialog; once the day is fully ticked, a way to clear it.
 */
function WholeWorkout({ left, undoCount, onDone, onUndo, onClear }: WholeWorkoutProps) {
    if (undoCount !== null) {
        return (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-[10px] bg-dash-ink px-4 py-3 text-sm text-white">
                <span role="status">Marked {plural(undoCount, 'set')} done</span>
                <button type="button" onClick={onUndo} className="font-bold text-dash-accent-tint underline underline-offset-2">Undo</button>
            </div>
        );
    }
    if (left === 0) {
        return (
            <p className="mt-3 text-center text-sm font-semibold text-dash-muted">
                Whole workout done.{' '}
                <button type="button" onClick={onClear} className="font-bold text-dash-accent hover:underline">Clear all ticks</button>
            </p>
        );
    }
    return <button type="button" onClick={onDone} className="mt-3 h-11 w-full rounded-[10px] border border-dash-control-edge bg-white text-sm font-semibold text-dash-ink transition-colors hover:border-dash-ink hover:bg-dash-ground">Mark whole workout done</button>;
}

/** Deterministic FNV-1a hash of the rendered program notes, used to flag updated notes locally. */
export function notesDigest(html: string): string {
    let hash = 2166136261;
    const text = html.trim();
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
}

/**
 * Header pill for program-wide Notes from Coach, opening in SheetDialog so a
 * long weekly brief never blocks the workout. Lights up in solid cobalt with a
 * bright badge whenever the note content has changed since the client last
 * opened it; settles to a calm bordered pill once read.
 */
function NotesPill({ notesHtml, owner, readOnly }: { notesHtml: string; owner: string | null; readOnly: boolean }) {
    const { branding } = useDashboardRuntime();
    const [open, setOpen] = useState(false);
    const [unread, setUnread] = useState(false);
    const dialogRef = useRef<HTMLDialogElement>(null);
    const openerRef = useRef<HTMLButtonElement>(null);
    const titleId = useId();
    const digest = useMemo(() => notesDigest(notesHtml), [notesHtml]);
    const storageSuffix = owner ? `notes-read:${owner}` : 'notes-read:self';
    const notesReadKey = buildStorageKey(storageSuffix, branding);

    useEffect(() => {
        if (readOnly) {
            setUnread(false);
            return;
        }
        try {
            setUnread(readStorageWithLegacy(localStorage, storageSuffix, branding) !== digest);
        } catch {
            setUnread(false);
        }
    }, [digest, storageSuffix, branding, readOnly]);

    const handleOpen = () => {
        setOpen(true);
        if (!readOnly && unread) {
            setUnread(false);
            try { localStorage.setItem(notesReadKey, digest); } catch { /* storage blocked */ }
        }
    };

    return (
        <>
            <button
                ref={openerRef}
                type="button"
                onClick={handleOpen}
                aria-label={unread ? `Notes from ${branding.coachName} (new)` : `Notes from ${branding.coachName}`}
                aria-haspopup="dialog"
                data-notes-unread={unread ? 'true' : 'false'}
                className={unread
                    ? 'relative inline-flex h-11 items-center gap-1.5 rounded-full border border-dash-accent bg-dash-accent px-3.5 text-xs font-bold text-white shadow-sm transition-colors hover:bg-dash-accent-deep'
                    : 'inline-flex h-11 items-center gap-1.5 rounded-full border border-dash-line bg-white px-3.5 text-xs font-semibold text-dash-ink transition-colors hover:border-dash-ink'}
            >
                <StickyNote size={14} strokeWidth={2.25} aria-hidden="true" />
                <span>{unread ? 'New note' : 'Notes'}</span>
                {unread && (
                    <span
                        aria-hidden="true"
                        className="absolute -right-0.5 -top-0.5 h-3 w-3 rounded-full bg-amber-300 ring-2 ring-white"
                    />
                )}
            </button>

            <SheetDialog
                open={open}
                labelledBy={titleId}
                onClose={() => setOpen(false)}
                dialogRef={dialogRef}
                returnFocusTo={openerRef}
                initialFocus="container"
            >
                <div className="mb-3 flex items-center justify-between gap-3">
                    <h2 id={titleId} className="text-xs font-bold uppercase tracking-[0.08em] text-dash-muted">Notes from {branding.coachName}</h2>
                    <button
                        type="button"
                        onClick={() => dialogRef.current?.close()}
                        className="inline-flex min-h-11 items-center rounded-full bg-dash-ground px-3.5 text-xs font-bold text-dash-ink transition-colors hover:bg-dash-line"
                    >
                        Done
                    </button>
                </div>
                <div className="prose prose-sm max-w-none text-dash-ink" dangerouslySetInnerHTML={{ __html: notesHtml }} />
            </SheetDialog>
        </>
    );
}

const LONG_DAY_NOTE_CHARS = 240;

/** Per-day coaching note shown inline directly above the workout sections. */
function DayNote({ notesHtml, notesText, isToday }: { notesHtml?: string; notesText?: string; isToday: boolean }) {
    const [expanded, setExpanded] = useState(false);
    const plain = (notesText ?? notesHtml?.replace(/<[^>]+>/g, ' ') ?? '').trim();
    const isLong = plain.length > LONG_DAY_NOTE_CHARS || (notesText?.split('\n').length ?? 0) > 3;

    return (
        <aside aria-label={isToday ? "Today's note" : 'Day note'} className="mb-3.5 rounded-r-xl border-l-[3px] border-dash-accent bg-dash-accent-tint/60 px-3.5 py-2.5">
            <p className="mb-1 text-[10.5px] font-bold uppercase tracking-[0.08em] text-dash-accent-deep">
                {isToday ? "Today's note" : 'Day note'}
            </p>
            {notesHtml ? (
                <div
                    className={`prose prose-sm max-w-none text-dash-ink prose-p:my-1 prose-ul:my-1 ${isLong && !expanded ? 'line-clamp-3' : ''}`}
                    dangerouslySetInnerHTML={{ __html: notesHtml }}
                />
            ) : (
                <p className={`whitespace-pre-wrap text-sm leading-relaxed text-dash-ink ${isLong && !expanded ? 'line-clamp-3' : ''}`}>
                    {notesText}
                </p>
            )}
            {isLong && (
                <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((value) => !value)}
                    className="mt-1 inline-flex min-h-9 items-center text-xs font-bold text-dash-accent hover:underline"
                >
                    {expanded ? 'Show less' : 'Read more'}
                </button>
            )}
        </aside>
    );
}

/**
 * Said only when a tick, or a logged number, has not reached the coach yet; a
 * saved one needs no word. Ticks and Logged Sets are sent separately, so each
 * says its own. The status region stays mounted while empty, so a screen
 * reader announces the message when it appears.
 */
function SaveNotice({ status, what = 'ticks' }: { status: SaveStatus; what?: 'ticks' | 'logged' }) {
    const { branding } = useDashboardRuntime();
    return <div role="status">{status !== 'idle' && <p className="mb-2 rounded-lg bg-dash-accent-tint/60 px-3 py-2 text-[13px] text-dash-ink">{saveMessage(status, what, branding.coachName)}</p>}</div>;
}

function saveMessage(status: Exclude<SaveStatus, 'idle'>, what: 'ticks' | 'logged', coachName: string) {
    const words = what === 'ticks'
        ? { changed: 'ticks on changed exercises', yours: 'your ticks', subject: 'Your ticks' }
        : { changed: 'numbers logged on changed exercises', yours: 'your logged numbers', subject: 'Your logged numbers' };
    const message = status === 'plan-changed'
        ? `${coachName} updated this workout since you opened it. Reload to see the latest; ${words.changed} were not saved.`
        : status === 'signed-out'
            ? `Your sign-in has expired. Reload the page to sign in again; ${words.yours} are kept on this device until then.`
            : `${words.subject} are not saved yet. They will send when you are back online.`;
    return message;
}

export type RestDayViewProps = Pick<WeeklyManagerProps, 'paused' | 'coachNote'> & {
    selectedDate: string;
    isFuture: boolean;
    todayKey: string;
    nextWorkout: NextScheduledWorkout | null;
    unfinishedWorkout: RecentUnfinishedWorkout | null;
    hasRuns?: boolean;
    onJumpToDate: (dateKey: string) => void;
};

/**
 * Over a workout whose saved ticks and logged numbers could not be read
 * (issue #517). The prescription stays readable below it; its tick and Log
 * controls are off until "Try again" brings the progress back.
 */
function ProgressMissing({ signedOut, retrying, onRetry }: { signedOut: boolean; retrying: boolean; onRetry: () => void }) {
    if (signedOut) return <SignedOutNotice className="mb-2" message="Your sign-in has expired, so your saved ticks and logged numbers couldn't load." />;
    return (
        <div role="alert" className="mb-2 rounded-lg bg-dash-accent-tint/60 px-3 py-2 text-[13px] text-dash-ink">
            <p>Your saved ticks and logged numbers couldn't load, so ticking and logging are paused for now.</p>
            <button type="button" onClick={onRetry} disabled={retrying} className="mt-2 min-h-11 rounded-full border-[1.5px] border-dash-control-edge bg-white px-4 text-xs font-bold text-dash-ink transition-colors hover:border-dash-ink disabled:opacity-60">
                {retrying ? 'Trying again…' : 'Try again'}
            </button>
        </div>
    );
}

/** A day whose week is still being fetched, or could not be (offline, a server error, or a sign-in that expired). */
function WeekLoading({ failed, signedOut, onRetry }: { failed: boolean; signedOut: boolean; onRetry: () => void }) {
    if (failed && signedOut) return <SignedOutNotice message="Your sign-in has expired, so this week couldn't load." />;
    return failed ? (
        <div role="alert" className="rounded-xl border border-dashed border-dash-control px-6 py-12 text-center">
            <p className="text-sm text-dash-muted">This week couldn't load. Check your connection and try again.</p>
            <button type="button" onClick={onRetry} className="mt-3 min-h-11 rounded-full border-[1.5px] border-dash-control-edge bg-white px-4 text-xs font-bold text-dash-ink transition-colors hover:border-dash-ink">
                Try again
            </button>
        </div>
    ) : (
        <p role="status" className="rounded-xl border border-dashed border-dash-control px-6 py-12 text-center text-sm text-dash-muted">Loading this week…</p>
    );
}

function LoggedRunsSection({ runs, showTitle = true }: { runs: ClientRun[]; showTitle?: boolean }) {
    return (
        <section aria-label={runs.length === 1 ? 'Logged run' : 'Logged runs'} className="mb-4 space-y-2">
            {runs.map((run) => {
                const pace = formatPacePerMile(run.distanceMeters, run.durationSeconds);
                const hr = formatRunHeartRate(run.avgHr, run.maxHr);
                return (
                    <article key={run.id} className="rounded-xl border border-dash-line bg-white px-4 py-3">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                            <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-dash-accent">
                                {showTitle ? (run.title || 'Logged run') : 'Logged run'}
                            </p>
                            {run.sourceUrl && (
                                <a
                                    href={run.sourceUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-xs font-semibold text-dash-accent underline underline-offset-2 hover:text-dash-accent-deep"
                                >
                                    View on Garmin ↗
                                </a>
                            )}
                        </div>
                        <p className="mt-1 font-mono text-[15px] font-bold tabular-nums text-dash-ink">
                            {formatMiles(run.distanceMeters)} · {formatDuration(run.durationSeconds)}{pace ? ` · ${pace}` : ''}
                        </p>
                        {(hr || run.avgCadence !== null) && (
                            <p className="mt-0.5 text-[13px] tabular-nums text-dash-muted">
                                {[hr, run.avgCadence !== null ? `${run.avgCadence} spm` : null].filter(Boolean).join(' · ')}
                            </p>
                        )}
                        {run.clientNote && (
                            <p className="mt-1.5 text-[13px] text-dash-ink">{run.clientNote}</p>
                        )}
                    </article>
                );
            })}
        </section>
    );
}

export function RestDayView({ isFuture, todayKey, selectedDate, paused, coachNote, nextWorkout, unfinishedWorkout, hasRuns = false, onJumpToDate }: RestDayViewProps) {
    const { dashboardUrl, dashboardBase } = useDashboardRuntime();
    const href = (path: string) => {
        const impersonate = !dashboardBase && typeof window !== 'undefined' && new URL(window.location.href).searchParams.get('impersonate');
        if (!impersonate) return dashboardUrl(path);
        const url = new URL(path, window.location.origin);
        url.searchParams.set('impersonate', impersonate);
        return url.pathname + url.search;
    };
    const secondary = 'inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-dash-accent hover:underline';
    const primary = 'mt-3 inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-[10px] bg-dash-accent px-4 text-sm font-bold text-white hover:bg-dash-accent-deep sm:w-auto';
    const eyebrow = 'text-[11px] font-semibold uppercase tracking-[0.08em] text-dash-muted';
    const message = <a className={secondary} href={href('/dashboard/messages?compose=1')}><MessageSquare size={16} aria-hidden="true" />Message coach</a>;
    if (paused) {
        return (
            <div className="space-y-3">
                <section className="rounded-xl border border-dash-line bg-white px-4 pt-4 pb-1">
                    <p className="text-sm text-dash-muted">Your workouts are on hold. You can still view your history and message your coach.</p>
                    {message}
                </section>
                <a className={secondary} href={href('/dashboard/progress')}>View past workouts <ChevronRight size={16} aria-hidden="true" /></a>
            </div>
        );
    }

    const previous = isFuture ? null : unfinishedWorkout;
    const note = coachNote && coachNote.date <= selectedDate && coachNote.date <= todayKey ? coachNote : null;
    const nextDateLabel = nextWorkout && (nextWorkout.relativeLabel !== nextWorkout.readableDate
        ? `${nextWorkout.relativeLabel} · ${nextWorkout.readableDate}`
        : nextWorkout.readableDate);
    return (
        <div className="space-y-3">
            {nextWorkout ? (
                <section aria-label="Up next" className="rounded-xl border border-dash-line bg-white p-4">
                    <p className={eyebrow}>Up next · {nextDateLabel}</p>
                    <h2 className="mt-1.5 text-[17px] font-bold text-dash-ink">{nextWorkout.title || 'Scheduled workout'}</h2>
                    <p className="mt-0.5 text-[13px] text-dash-muted">
                        {plural(nextWorkout.sectionCount, 'section')} · {plural(nextWorkout.exerciseCount, 'exercise')}
                    </p>
                    {nextWorkout.exerciseNames.length > 0 && (
                        <p className="mt-2 text-sm text-dash-ink">
                            {nextWorkout.exerciseNames.join(', ')}{nextWorkout.exerciseCount > 2 && ` + ${nextWorkout.exerciseCount - 2}`}
                        </p>
                    )}
                    <button type="button" onClick={() => onJumpToDate(nextWorkout.date)} className={primary}>
                        {nextWorkout.date > todayKey ? 'Preview workout' : nextWorkout.date === todayKey ? "Open today's workout" : 'Open workout'}
                        <ChevronRight size={16} aria-hidden="true" />
                    </button>
                </section>
            ) : !hasRuns && (
                <section className="rounded-xl border border-dash-line bg-white p-4">
                    <h2 className="font-bold text-dash-ink">No more workouts this week</h2>
                    <p className="mt-1 text-sm text-dash-muted">Check next week or ask your coach about the plan.</p>
                    <button type="button" onClick={() => onJumpToDate(addDays(weekStart(selectedDate), 7))} className={primary}>
                        View next week <ChevronRight size={16} aria-hidden="true" />
                    </button>
                </section>
            )}
            {note && (
                <aside aria-label="Coach note" className="rounded-xl border border-dash-line bg-white px-4 pt-3 pb-1">
                    <p className={eyebrow}>From your {getReadableDate(note.date)} recap</p>
                    <p className="mt-1.5 line-clamp-3 break-words text-[15px] font-medium text-dash-ink">{note.text}</p>
                    <a className={secondary} href={href(`/dashboard/sessions?session=${encodeURIComponent(note.sessionId)}`)}>Read full recap</a>
                </aside>
            )}
            {previous && (
                <section aria-label={previous.started ? 'In progress' : 'Previous workout'} className="border-t border-dash-line pt-3">
                    <p className={eyebrow}>{previous.started ? 'In progress' : 'Previous workout'} · {previous.readableDate}</p>
                    <h2 className="mt-1 text-base font-bold text-dash-ink">{previous.title || 'Previous workout'}</h2>
                    {previous.started && (
                        <p className="mt-0.5 text-[13px] text-dash-muted">
                            {previous.sectionsDone > 0 && `${previous.sectionsDone} of ${plural(previous.sectionsTotal, 'section')} done · `}
                            {previous.nextExercise} next
                        </p>
                    )}
                    <button type="button" onClick={() => onJumpToDate(previous.date)} className={secondary}>
                        {previous.started ? 'Resume workout' : `View ${previous.weekday}’s workout`} <ChevronRight size={16} aria-hidden="true" />
                    </button>
                </section>
            )}
            {!nextWorkout && !hasRuns && message}
        </div>
    );
}
