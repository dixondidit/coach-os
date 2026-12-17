import { createContext } from 'react';
import type { CompletionMark, Slot } from '../../lib/completionMarks';
import { isEmptyValues, lastTimeFor, slotDetail, type LoggedSetRecord, type LoggedValues } from '../../lib/loggedSets';
import type { Prescription } from '../../lib/programGroups';
import type { LoggedSetEntry } from './useLoggedSets';
import type { RowLog } from './LogSheet';

/**
 * The client's Completion Marks for the day on screen (ADR 0045). `finishing`
 * is a "Round 2 done" or "Left side done" tap, which may move the client on to
 * the next section; a single row's tick never does. Outside the Ledger (unit
 * renders of one section) nothing is ticked and taps go nowhere. `locked`
 * is true while the day's saved marks could not be read (issue #517): every
 * tick control is disabled, so nothing is ticked against marks not on screen.
 */
export type Completion = {
    isChecked: (mark: CompletionMark) => boolean;
    setMarks: (marks: CompletionMark[], checked: boolean, finishing?: boolean) => void;
    locked?: boolean;
};

export const CompletionContext = createContext<Completion>({ isChecked: () => false, setMarks: () => {} });

/**
 * The Logged Sets of the day on screen (ADR 0046). `slots` is the day's slots
 * (`daySlots`), worked out once for the day. Null outside the Ledger, where a
 * row shows no Log button and no Plan / Did table.
 */
export type DayLog = {
    date: string;
    slots: Slot[];
    valuesFor: (mark: CompletionMark) => LoggedValues | null;
    /** Every non-empty Logged Set the page knows, for "last time". */
    records: LoggedSetRecord[];
    canLog: boolean;
    setValues: (entries: LoggedSetEntry[], addedTicks: CompletionMark[]) => void;
    lastSave?: { entry: LoggedSetEntry; count: number; undo: () => void };
    nextSlot?: Slot;
    savePending?: boolean;
};

export const LogContext = createContext<DayLog | null>(null);

/**
 * The client dashboard's rest timer actions (issue #485). Null in Coach OS
 * read-only preview and in standalone section renders, where rest labels stay
 * plain text and never start a countdown.
 */
export type RestTimerController = {
    /** Start the countdown for `durationSeconds`, optionally showing a transition like "R1 → R2". */
    start: (durationSeconds: number, context?: string) => void;
    /** Whether finishing a round with rounds remaining auto-starts the timer. */
    autoStart: boolean;
};

export const RestTimerContext = createContext<RestTimerController | null>(null);

/**
 * What saving a row's log sheet writes: a Logged Set for every slot, and a
 * tick for each slot that got a number and is not ticked yet. Clearing never
 * unticks, and a set already ticked keeps the time it was ticked for the coach.
 */
export function logSaveWrites(
    prescription: Pick<Prescription, 'exerciseStableId' | 'name'>,
    entries: Array<{ slot: CompletionMark; values: LoggedValues }>,
    isChecked: (mark: CompletionMark) => boolean,
): { sets: LoggedSetEntry[]; tick: CompletionMark[] } {
    const sets = entries.map(({ slot, values }) => ({
        occurrence: slot.occurrence,
        round: slot.round,
        side: slot.side,
        ...values,
        exerciseStableId: prescription.exerciseStableId ?? null,
        exerciseName: prescription.name,
    }));
    const tick = entries
        .filter(({ slot, values }) => !isEmptyValues(values) && !isChecked(slot))
        .map(({ slot }) => ({ occurrence: slot.occurrence, round: slot.round, side: slot.side }));
    return { sets, tick };
}

/** The log sheet's view of `slots` of one prescription: what is logged, what was planned, last time, and the save. */
export function rowLog(day: DayLog, prescription: Prescription, slots: Slot[], { isChecked, setMarks }: Completion): RowLog {
    return {
        slots,
        values: slots.map((slot) => day.valuesFor(slot)),
        details: slots.map((slot) => slotDetail(prescription, slot)),
        lastTime: lastTimeFor(day.records, { exerciseStableId: prescription.exerciseStableId, name: prescription.name }, day.date),
        canLog: day.canLog,
        onSave: (entries) => {
            const writes = logSaveWrites(prescription, entries, isChecked);
            if (writes.tick.length) setMarks(writes.tick, true);
            day.setValues(writes.sets, writes.tick);
        },
    };
}
