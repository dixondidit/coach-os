import { useId, useRef, useState, type ReactNode } from 'react';
import { Minus, Plus } from 'lucide-react';
import SheetDialog from './SheetDialog';
import { markKey, type MarkSide, type Slot } from '../../lib/completionMarks';
import type { RoundDetail } from '../../lib/programGroups';
import {
    EMPTY_VALUES,
    LIMITS,
    formatLoggedSet,
    formatPlannedSet,
    isEmptyValues,
    logFieldsFor,
    prescribedValues,
    sameValues,
    topSet,
    type LastTime,
    type LogFields,
    type LoggedValues,
} from '../../lib/loggedSets';

/**
 * What an Exercise row needs to show and enter Logged Sets (ADR 0046): the
 * slots this row's occurrence has on the day, in reading order, with what was
 * logged and what was prescribed for each, and what was logged last time.
 */
export type RowLog = {
    slots: Slot[];
    /** Logged values per slot, aligned with `slots`; null where nothing is logged. */
    values: Array<LoggedValues | null>;
    /** Completion state per slot, aligned with `slots`. */
    checked?: boolean[];
    /** The prescribed round detail per slot, aligned with `slots`. */
    details: Array<RoundDetail | undefined>;
    lastTime: LastTime | null;
    /** False in the Coach OS preview and while impersonating: values show, nothing is entered. */
    canLog: boolean;
    onSave: (entries: Array<{ slot: Slot; values: LoggedValues }>) => void;
};

type Draft = { weight: string; reps: string; hold: string; level: string; rpm: string };

export type SheetMode = 'whole' | 'round' | 'split';

export type SheetState = {
    /** One value for every slot, one value for the current round, or one line per slot. */
    mode: SheetMode;
    whole: Draft;
    /** Stepper values for the current round (and active side if applicable) in 'round' mode. */
    round: Draft;
    rows: Draft[];
    /** A weight the prescription does not give as pounds stays behind "Add weight" until asked for. */
    showWeight: boolean;
    /** Likewise a level stays behind "Add level" unless the exercise is a cardio machine or already has one. */
    showLevel: boolean;
};

const text = (value: number | null) => (value === null ? '' : String(value));

const draftOf = (values: LoggedValues): Draft => ({ weight: text(values.weightLb), reps: text(values.reps), hold: text(values.holdSeconds), level: text(values.level), rpm: text(values.rpm) });

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

/** A typed number, or null when the field is empty or not a number. Counts are whole. */
function parseField(raw: string, max: number, whole: boolean): number | null {
    const value = Number(raw.trim().replace(',', '.'));
    if (!raw.trim() || !Number.isFinite(value)) return null;
    const clamped = clamp(value, max);
    return whole ? Math.round(clamped) : Math.round(clamped * 10) / 10;
}

const valuesOf = (draft: Draft, fields: LogFields, showWeight: boolean, showLevel: boolean): LoggedValues => ({
    level: showLevel ? parseField(draft.level, LIMITS.level, true) : null,
    rpm: fields.rpm ? parseField(draft.rpm, LIMITS.rpm, true) : null,
    weightLb: showWeight ? parseField(draft.weight, LIMITS.weightLb, false) : null,
    reps: fields.reps ? parseField(draft.reps, LIMITS.reps, true) : null,
    holdSeconds: fields.hold ? parseField(draft.hold, LIMITS.holdSeconds, true) : null,
});

const allSame = (values: LoggedValues[]) => values.every((value) => sameValues(value, values[0]));

/**
 * Which slot indices belong to the current round (and active side, when sided).
 * Empty when there is only one slot, `currentRound` is outside `1..rounds`, or
 * the scope would cover every slot anyway.
 */
export function roundScopeIndices(slots: Slot[], currentRound?: number, currentSide?: MarkSide): number[] {
    if (slots.length <= 1 || currentRound === undefined || !Number.isInteger(currentRound)) return [];
    const maxRound = slots.reduce((max, slot) => Math.max(max, slot.round), 0);
    if (maxRound <= 1 || currentRound < 1 || currentRound > maxRound) return [];
    const hasSided = slots.some((slot) => slot.side !== '');
    const activeSide = hasSided && currentSide ? currentSide : '';
    const indices: number[] = [];
    slots.forEach((slot, index) => {
        if (slot.round === currentRound && (!activeSide || slot.side === activeSide)) indices.push(index);
    });
    return indices.length > 0 && indices.length < slots.length ? indices : [];
}

/**
 * What an open sheet logs to, read once when it opens: the round and side the
 * client was on, and the slots the row had then. Marks that arrive while it is
 * open (another tab, a late week fetch) must not move what Save writes.
 */
export type FrozenScope = { round?: number; side?: MarkSide; slots: string };

export const freezeScope = (slots: Slot[], round?: number, side?: MarkSide): FrozenScope => ({ round, side, slots: slots.map(markKey).join(',') });

/**
 * The frozen scope's slot indices on the row as it is now (see
 * `roundScopeIndices`), or null when the row's slots are no longer the ones
 * the sheet opened on, so nothing it holds can be saved until it starts again.
 */
export function frozenScopeIndices(slots: Slot[], scope: FrozenScope): number[] | null {
    return freezeScope(slots).slots === scope.slots ? roundScopeIndices(slots, scope.round, scope.side) : null;
}

/** One value for every slot when they agree (or there is only one), else one line each. */
function stateFrom(values: LoggedValues[], showWeight: boolean, showLevel: boolean, roundDraft?: Draft): SheetState {
    const rows = values.map(draftOf);
    const whole = values.length <= 1 || allSame(values);
    const first = rows[0] ?? draftOf(EMPTY_VALUES);
    return { mode: whole ? 'whole' : 'split', whole: first, round: roundDraft ?? first, rows, showWeight, showLevel };
}

/**
 * The inputs an exercise offers: what its prescription asks for, plus any
 * field that already holds a value, so reopening never hides a saved number.
 */
export function sheetFields(exerciseName: string, log: Pick<RowLog, 'details' | 'values'>): LogFields {
    const fields = logFieldsFor(exerciseName, log.details);
    const saved = log.values.filter((value): value is LoggedValues => value !== null);
    return {
        weight: fields.weight,
        level: fields.level === 'shown' || saved.some((value) => value.level !== null) ? 'shown' : 'optional',
        rpm: fields.rpm || saved.some((value) => value.rpm !== null),
        reps: fields.reps || saved.some((value) => value.reps !== null),
        hold: fields.hold || saved.some((value) => value.holdSeconds !== null),
    };
}

/**
 * Where the sheet starts: the day's logged values when there are any,
 * otherwise the prescription's numbers, so a client only changes what differed.
 * The single-round draft is prefilled from that round's logged values when
 * present, or its prescription when unlogged.
 */
export function initialSheet(exerciseName: string, log: Pick<RowLog, 'details' | 'values'>, roundIndices: number[] = []): SheetState {
    const fields = sheetFields(exerciseName, log);
    const logged = log.values.some((value) => value !== null);
    const values = log.details.map((detail, index) => (logged ? log.values[index] ?? EMPTY_VALUES : prescribedValues(detail)));
    const roundDraft = roundIndices.length > 0
        ? draftOf(roundIndices.map((index) => log.values[index]).find((value): value is LoggedValues => value !== null) ?? prescribedValues(log.details[roundIndices[0]]))
        : undefined;
    return stateFrom(values, fields.weight === 'shown' || values.some((value) => value.weightLb !== null), fields.level === 'shown', roundDraft);
}

/**
 * "Use these": last time's sets, one per slot when last time had exactly as
 * many, otherwise its heaviest set for every slot. In single-round mode it
 * stays on that round and fills its steppers from last time.
 */
export function sheetFromLastTime(last: LastTime, slotCount: number, current: SheetState, roundIndices: number[] = []): SheetState {
    const values = last.sets.length === slotCount
        ? last.sets.map(({ weightLb, reps, holdSeconds, level, rpm }) => ({ weightLb, reps, holdSeconds, level, rpm }))
        : Array.from({ length: slotCount }, () => topSet(last.sets) ?? EMPTY_VALUES);
    const roundValue = roundIndices.length > 0
        ? values[roundIndices[0]] ?? topSet(last.sets) ?? EMPTY_VALUES
        : values[0] ?? EMPTY_VALUES;
    const showWeight = current.showWeight || values.some((value) => value.weightLb !== null);
    const showLevel = current.showLevel || values.some((value) => value.level !== null);
    const next = stateFrom(values, showWeight, showLevel, draftOf(roundValue));
    return current.mode === 'round' ? { ...next, mode: 'round' } : next;
}

/** What saving the sheet writes in whole or split mode: one value per slot. */
export function sheetValues(state: SheetState, fields: LogFields, slotCount: number): LoggedValues[] {
    return Array.from({ length: slotCount }, (_, index) => valuesOf(state.mode === 'whole' ? state.whole : state.rows[index] ?? state.whole, fields, state.showWeight, state.showLevel));
}

/** What saving the sheet writes: only the current round's slot(s) in round mode, or every slot otherwise. */
export function sheetEntries(state: SheetState, fields: LogFields, slots: Slot[], roundIndices: number[] = []): Array<{ slot: Slot; values: LoggedValues }> {
    if (state.mode === 'round' && roundIndices.length > 0) {
        const value = valuesOf(state.round, fields, state.showWeight, state.showLevel);
        return roundIndices.map((index) => ({ slot: slots[index], values: value }));
    }
    const all = sheetValues(state, fields, slots.length);
    return slots.map((slot, index) => ({ slot, values: all[index] }));
}

/** "1", "2"; on a sided slot "1 L", "1 R". */
export const slotLabel = (slot: Pick<Slot, 'round' | 'side'>) =>
    `${slot.round}${slot.side === 'left' ? ' L' : slot.side === 'right' ? ' R' : ''}`;

const slotWords = (slot: Pick<Slot, 'round' | 'side'>, roundLabel: string) =>
    `${roundLabel} ${slot.round}${slot.side ? ` ${slot.side}` : ''}`;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** "Tue 3 Nov", read in UTC so the date never shifts a day. */
const shortDate = (date: string) =>
    new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`));

/** "25 × 10", "3 sets of 25 × 10", or each round of a ramp. */
function prescribedLine(details: Array<RoundDetail | undefined>): string {
    const planned = details.map(formatPlannedSet);
    if (planned.every((value) => value === planned[0])) return details.length > 1 ? `${plural(details.length, 'set')} of ${planned[0]}` : planned[0];
    return planned.join(', ');
}

type Props = {
    exerciseName: string;
    log: RowLog;
    roundLabel?: 'Set' | 'Round';
    /** The round the client is on (1..rounds) in the standard Ledger view. */
    currentRound?: number;
    /** Active side inside a side-ordered block, when applicable. */
    currentSide?: MarkSide;
    onClose: () => void;
};

/**
 * The bottom sheet a client logs an exercise from (mock 1A, #486). It opens on
 * the prescription's numbers, or on what was logged already, defaulting to one
 * value for every set (ADR 0046). On a multi-round exercise in the standard
 * Ledger view a 3-way segmented control offers "All N sets" | "Round N only" |
 * "Each set", so a client mid-workout can log and tick just the current round
 * without touching future sets. Last time's sets sit at the top with "Use
 * these" (mock 2C). Saving ticks every set in scope that got a number; saving
 * empty clears only the sets in scope and leaves ticks alone. The round and
 * side are those current when the sheet opened (`FrozenScope`); if the row's
 * slots change under it, Save waits until the client starts again.
 */
export default function LogSheet({ exerciseName, log, roundLabel = 'Set', currentRound, currentSide, onClose }: Props) {
    const titleId = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const closed = useRef(false);
    const fields = sheetFields(exerciseName, log);
    const [scope, setScope] = useState(() => freezeScope(log.slots, currentRound, currentSide));
    const scoped = frozenScopeIndices(log.slots, scope);
    const stale = scoped === null;
    const roundIndices = scoped ?? [];
    const hasSingleScope = roundIndices.length > 0;
    const [state, setState] = useState<SheetState>(() => initialSheet(exerciseName, log, roundIndices));
    // Starting again is the client's new choice: the row as it is now, and the round and side they are on now.
    const startAgain = () => {
        const next = freezeScope(log.slots, currentRound, currentSide);
        setScope(next);
        setState(initialSheet(exerciseName, log, frozenScopeIndices(log.slots, next) ?? []));
    };
    const count = log.slots.length;
    const entries = sheetEntries(state, fields, log.slots, roundIndices);
    const ticking = entries.filter(({ values }) => !isEmptyValues(values)).length;
    const hasLogged = log.values.some((value) => value !== null);
    const hasRoundLogged = roundIndices.some((index) => log.values[index] !== null);
    const roundAlreadyTicked = hasSingleScope && roundIndices.every((index) => Boolean(log.checked?.[index]));

    const hasSided = log.slots.some((slot) => slot.side !== '');
    const scopedSide = hasSided && scope.side ? scope.side : '';
    const roundScopeLabel = scopedSide
        ? `Round ${scope.round} ${scopedSide === 'left' ? 'L' : 'R'} only`
        : `Round ${scope.round} only`;
    const roundTargetLabel = scopedSide
        ? `Round ${scope.round} ${scopedSide}`
        : `Round ${scope.round}`;

    const finishClose = () => {
        if (closed.current) return;
        closed.current = true;
        onClose();
    };
    const requestClose = () => {
        if (dialog.current?.open) dialog.current.close();
        else finishClose();
    };
    const saveEntries = (next: Array<{ slot: Slot; values: LoggedValues }>) => {
        // Exit the top layer first so the background is no longer inert before focus returns,
        // and notify the parent immediately in case saving unmounts this row.
        if (dialog.current?.open) dialog.current.close();
        log.onSave(next);
        finishClose();
    };
    const setWhole = (field: keyof Draft, value: string) => setState((current) => ({ ...current, whole: { ...current.whole, [field]: value } }));
    const setRound = (field: keyof Draft, value: string) => setState((current) => ({ ...current, round: { ...current.round, [field]: value } }));
    const setRow = (row: number, field: keyof Draft, value: string) =>
        setState((current) => ({ ...current, rows: current.rows.map((draft, index) => (index === row ? { ...draft, [field]: value } : draft)) }));
    const selectWhole = () => setState((current) => ({
        ...current,
        mode: 'whole',
        whole: current.mode === 'split' ? (current.rows[0] ?? current.whole) : current.whole,
    }));
    const selectRound = () => setState((current) => ({ ...current, mode: 'round' }));
    const selectSplit = () => setState((current) => ({
        ...current,
        mode: 'split',
        rows: current.mode === 'whole' ? log.slots.map(() => ({ ...current.whole })) : current.rows,
    }));

    const isRoundMode = state.mode === 'round' && hasSingleScope;
    const activeDraft = isRoundMode ? state.round : state.whole;
    const setActiveDraft = isRoundMode ? setRound : setWhole;
    const submitLabel = isRoundMode
        ? ticking === 0
            ? 'Save'
            : roundAlreadyTicked
                ? `Save ${roundTargetLabel}`
                : `Save and tick ${roundTargetLabel}`
        : ticking
            ? `Save and tick ${plural(ticking, 'set')}`
            : 'Save';
    const showClear = isRoundMode ? hasRoundLogged : hasLogged;
    const clearEntries = () => saveEntries(
        isRoundMode
            ? roundIndices.map((index) => ({ slot: log.slots[index], values: { ...EMPTY_VALUES } }))
            : log.slots.map((slot) => ({ slot, values: { ...EMPTY_VALUES } })),
    );

    return (
        <SheetDialog open labelledBy={titleId} onClose={finishClose} dialogRef={dialog} initialFocus="container">
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h2 id={titleId} className="text-base font-bold text-dash-ink">{exerciseName}</h2>
                    <p className="mt-0.5 text-[13px] text-dash-muted">Prescribed <span className="font-mono tabular-nums">{prescribedLine(log.details)}</span></p>
                </div>
                <button type="button" onClick={requestClose} className="-mr-2 -mt-1 flex h-11 min-w-11 shrink-0 items-center justify-center px-2 text-sm font-semibold text-dash-muted hover:text-dash-ink">Cancel</button>
            </div>

            {stale ? (
                <div role="alert" className="mt-3">
                    <p className="text-sm text-dash-muted">This workout changed while the sheet was open. Start again to log to it as it is now.</p>
                    <button type="button" onClick={startAgain} className="mt-2 h-11 w-full rounded-[10px] bg-dash-ink text-sm font-bold text-white transition-colors hover:bg-dash-accent-deep">Start again</button>
                </div>
            ) : (
                <>
                    {log.lastTime && (
                        <div className="mt-3 flex items-center justify-between gap-3 rounded-[10px] bg-dash-ground px-3 py-2">
                            <div className="min-w-0 text-xs text-dash-muted">
                                Last time, {shortDate(log.lastTime.date)}
                                <p className="mt-0.5 font-mono text-[13px] font-semibold tabular-nums text-dash-ink">{log.lastTime.sets.map(formatLoggedSet).join(', ')}</p>
                            </div>
                            <button type="button" onClick={() => setState((current) => sheetFromLastTime(log.lastTime!, count, current, roundIndices))} className="min-h-11 shrink-0 rounded-full border-[1.5px] border-dash-control-edge bg-white px-3.5 text-xs font-bold text-dash-ink transition-colors hover:border-dash-ink">Use these</button>
                        </div>
                    )}

                    {count > 1 && (
                        <div
                            role="group"
                            aria-label="Log scope"
                            className={`mt-3 grid gap-1 rounded-[10px] bg-dash-line-soft p-1 ${hasSingleScope ? 'grid-cols-3' : 'grid-cols-2'}`}
                        >
                            <ScopeButton active={state.mode === 'whole'} onClick={selectWhole}>All {count} sets</ScopeButton>
                            {hasSingleScope && (
                                <ScopeButton active={isRoundMode} onClick={selectRound}>{roundScopeLabel}</ScopeButton>
                            )}
                            <ScopeButton active={state.mode === 'split'} onClick={selectSplit}>Each set</ScopeButton>
                        </div>
                    )}

                    <div className="mt-3">
                        {state.mode !== 'split' ? (
                            <>
                                {state.showLevel && <Stepper label="Level" accessible="Level" step={1} inputMode="numeric" value={activeDraft.level} onChange={(value) => setActiveDraft('level', value)} />}
                                {fields.rpm && <Stepper label="RPM" accessible="RPM" step={5} inputMode="numeric" value={activeDraft.rpm} onChange={(value) => setActiveDraft('rpm', value)} />}
                                {state.showWeight && <Stepper label="Weight" unit="lb" accessible="Weight in pounds" step={5} inputMode="decimal" value={activeDraft.weight} onChange={(value) => setActiveDraft('weight', value)} />}
                                {fields.reps && <Stepper label="Reps" accessible="Reps" step={1} inputMode="numeric" value={activeDraft.reps} onChange={(value) => setActiveDraft('reps', value)} />}
                                {fields.hold && <Stepper label="Hold" unit="s" accessible="Hold in seconds" step={5} inputMode="numeric" value={activeDraft.hold} onChange={(value) => setActiveDraft('hold', value)} />}
                            </>
                        ) : (
                            <table className="w-full border-collapse text-sm">
                                <thead>
                                    <tr className="text-[10px] font-bold uppercase tracking-[0.08em] text-dash-faint">
                                        <th className="px-1 pb-1 text-left font-bold">{roundLabel}</th>
                                        {state.showLevel && <th className="px-1 pb-1 text-left font-bold">Level</th>}
                                        {fields.rpm && <th className="px-1 pb-1 text-left font-bold">RPM</th>}
                                        {state.showWeight && <th className="px-1 pb-1 text-left font-bold">Weight lb</th>}
                                        {fields.reps && <th className="px-1 pb-1 text-left font-bold">Reps</th>}
                                        {fields.hold && <th className="px-1 pb-1 text-left font-bold">Hold s</th>}
                                        <th className="px-1 pb-1 text-left font-bold">Plan</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {log.slots.map((slot, index) => {
                                        const words = slotWords(slot, roundLabel);
                                        const row = state.rows[index] ?? state.whole;
                                        return (
                                            <tr key={index}>
                                                <td className="border-t border-dash-line-soft px-1 py-1 font-mono font-semibold tabular-nums text-dash-faint">{slotLabel(slot)}</td>
                                                {state.showLevel && <td className="border-t border-dash-line-soft px-1 py-1"><NumberInput label={`${words} level`} inputMode="numeric" value={row.level} onChange={(value) => setRow(index, 'level', value)} /></td>}
                                                {fields.rpm && <td className="border-t border-dash-line-soft px-1 py-1"><NumberInput label={`${words} RPM`} inputMode="numeric" value={row.rpm} onChange={(value) => setRow(index, 'rpm', value)} /></td>}
                                                {state.showWeight && <td className="border-t border-dash-line-soft px-1 py-1"><NumberInput label={`${words} weight in pounds`} inputMode="decimal" value={row.weight} onChange={(value) => setRow(index, 'weight', value)} /></td>}
                                                {fields.reps && <td className="border-t border-dash-line-soft px-1 py-1"><NumberInput label={`${words} reps`} inputMode="numeric" value={row.reps} onChange={(value) => setRow(index, 'reps', value)} /></td>}
                                                {fields.hold && <td className="border-t border-dash-line-soft px-1 py-1"><NumberInput label={`${words} hold in seconds`} inputMode="numeric" value={row.hold} onChange={(value) => setRow(index, 'hold', value)} /></td>}
                                                <td className="border-t border-dash-line-soft whitespace-nowrap px-1 py-1 font-mono text-xs tabular-nums text-dash-faint">{formatPlannedSet(log.details[index])}</td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                    </div>

                    {(!state.showWeight || !state.showLevel) && (
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-dash-muted">
                            {!state.showWeight && (
                                <button type="button" onClick={() => setState((current) => ({ ...current, showWeight: true }))} className="inline-flex min-h-11 items-center font-bold text-dash-accent hover:underline">Add weight</button>
                            )}
                            {!state.showLevel && (
                                <button type="button" onClick={() => setState((current) => ({ ...current, showLevel: true }))} className="inline-flex min-h-11 items-center font-bold text-dash-accent hover:underline">Add level</button>
                            )}
                        </div>
                    )}

                    <button type="button" onClick={() => saveEntries(entries)} className="mt-2 h-11 w-full rounded-[10px] bg-dash-ink text-sm font-bold text-white transition-colors hover:bg-dash-accent-deep">
                        {submitLabel}
                    </button>
                    {showClear && (
                        <button type="button" onClick={clearEntries} className="mt-1 h-11 w-full text-sm font-semibold text-dash-muted hover:text-dash-ink">
                            {isRoundMode ? `Clear ${roundTargetLabel}` : 'Clear logged numbers'}
                        </button>
                    )}
                </>
            )}
        </SheetDialog>
    );
}

function ScopeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
    return (
        <button
            type="button"
            aria-pressed={active}
            onClick={onClick}
            className={`flex min-h-11 items-center justify-center rounded-[7px] px-2 text-center text-xs leading-tight transition-colors ${active ? 'bg-dash-accent font-bold text-white shadow-sm' : 'font-semibold text-dash-muted hover:text-dash-ink'}`}
        >
            {children}
        </button>
    );
}

/** A typed number field, sized so iOS does not zoom (16px or more). */
function NumberInput({ label, value, onChange, inputMode, large = false }: { label: string; value: string; onChange: (value: string) => void; inputMode: 'decimal' | 'numeric'; large?: boolean }) {
    return (
        <input
            type="text"
            inputMode={inputMode}
            aria-label={label}
            value={value}
            placeholder="—"
            onChange={(event) => onChange(event.target.value.replace(inputMode === 'numeric' ? /[^\d]/g : /[^\d.,]/g, ''))}
            className={large
                ? 'min-h-11 w-[72px] bg-transparent text-center font-mono text-[22px] font-bold tabular-nums text-dash-ink outline-none placeholder:text-dash-faint'
                : 'h-11 w-full min-w-[52px] rounded-lg border-[1.5px] border-dash-control-edge bg-white px-1.5 text-center font-mono text-base font-bold tabular-nums text-dash-ink outline-none placeholder:font-medium placeholder:text-dash-faint focus:border-dash-accent focus:ring-[3px] focus:ring-dash-accent-tint'}
        />
    );
}

/** One number with − and + either side: 5 lb, 1 rep or 5 s a tap, never below zero. */
function Stepper({ label, unit, accessible, step, value, onChange, inputMode }: { label: string; unit?: string; accessible: string; step: number; value: string; onChange: (value: string) => void; inputMode: 'decimal' | 'numeric' }) {
    const nudge = (direction: 1 | -1) => {
        const current = Number(value.replace(',', '.'));
        const base = value.trim() && Number.isFinite(current) ? current : 0;
        const next = Math.max(0, Math.round((base + direction * step) * 10) / 10);
        onChange(String(next));
    };
    const button = 'flex h-11 w-11 items-center justify-center rounded-[10px] bg-dash-line-soft text-dash-ink transition-colors hover:bg-dash-line';
    return (
        <div className="mb-2 flex items-center justify-between rounded-xl border border-dash-line py-1.5 pl-3 pr-1.5">
            <span className="text-xs font-bold uppercase tracking-[0.06em] text-dash-muted">{label}</span>
            <span className="flex items-center gap-1.5">
                <button type="button" aria-label={`Decrease ${accessible.toLowerCase()}`} onClick={() => nudge(-1)} className={button}><Minus size={18} strokeWidth={2.5} aria-hidden="true" /></button>
                <span className="flex items-baseline">
                    <NumberInput large label={accessible} inputMode={inputMode} value={value} onChange={onChange} />
                    {unit && <span className="-ml-2 text-xs font-semibold text-dash-muted">{unit}</span>}
                </span>
                <button type="button" aria-label={`Increase ${accessible.toLowerCase()}`} onClick={() => nudge(1)} className={button}><Plus size={18} strokeWidth={2.5} aria-hidden="true" /></button>
            </span>
        </div>
    );
}
