/**
 * Recorded history in Build (#532): what a client logged (Logged Sets, ADR
 * 0046) or ticked (Completion Marks, ADR 0045) for one Exercise, by date, so
 * Build can show it beside what was prescribed without a trip to Progress.
 * Pure. `loadRecordedHistory` (clientProgressLoader.ts) reads the mirror rows;
 * Build's canvas rows show `latestHint`, and the History panel shows
 * `historyCards` with `recordedRows` or `summarizeEntry` for each date.
 *
 * Like Client Progress (#464) it only says what was recorded: a date with
 * nothing recorded has no entry, never a missed or partial one, and Left and
 * Right are always kept apart.
 */
import type { RecordedSet } from '../../../../src/lib/clientProgress';
import type { MarkSide } from '../../../../src/lib/completionMarks';
import { formatLoggedSet, formatNumber, type LoggedValues } from '../../../../src/lib/loggedSets';
import { normalizePrescriptionName } from '../../../../src/lib/prescriptionResolution';
import { resolvePrescriptionHistoryTarget, type HistoryExercise, type PrescribedHistoryRecord } from './prescriptionHistory';

/** What Build loads with the workspace. Null in its place means the mirror could not be read. */
export type RecordedHistoryPayload = {
    /** When the mirror last synced from production, or null when unknown. */
    asOf: string | null;
    /** The client's recorded sets for the last year, oldest first (`recordedSets`). */
    recorded: RecordedSet[];
};

/** One Prescription occurrence's recorded sets on a day, in round order, Left before Right. */
export type RecordedEntry = { occurrence: string; sets: RecordedSet[] };

/** An Exercise's recorded work on one date. Most days hold one entry; an Exercise prescribed twice that day holds two. */
export type RecordedDay = { date: string; entries: RecordedEntry[] };

/** Whose history: a canvas Prescription or a Rail Exercise. */
export type RecordedIdentity = { exerciseStableId?: unknown; name?: unknown };

/**
 * Every date this Exercise was recorded on, newest first.
 *
 * A recorded set matches by stable id when both it and the Exercise have one.
 * Otherwise (a plan published before Prescriptions named their Exercise, or a
 * ticked set the published plan no longer names) it matches by name, against
 * the Prescription's name and, when it resolves to a Library Exercise the way
 * prescribed history does (`resolvePrescriptionHistoryTarget`), that Exercise's
 * canonical name and aliases.
 */
export function recordedHistoryFor(recorded: readonly RecordedSet[], identity: RecordedIdentity, exercises: readonly HistoryExercise[]): RecordedDay[] {
    const stableId = typeof identity.exerciseStableId === 'string' && identity.exerciseStableId ? identity.exerciseStableId : null;
    const target = resolvePrescriptionHistoryTarget(identity, exercises);
    const exercise = target ? exercises.find((candidate) => candidate.id === target.exerciseId) : undefined;
    const id = stableId ?? exercise?.stableId ?? null;
    const names = new Set(
        [typeof identity.name === 'string' ? identity.name : '', exercise?.name ?? '', ...(exercise?.aliases ?? [])]
            .filter((name) => name.trim())
            .map(normalizePrescriptionName),
    );
    const matches = (set: RecordedSet) =>
        set.exerciseStableId && id ? set.exerciseStableId === id : names.has(normalizePrescriptionName(set.exerciseName));

    // `recordedSets` is already in date, occurrence, round, side order.
    const days = new Map<string, Map<string, RecordedSet[]>>();
    for (const set of recorded) {
        if (!matches(set)) continue;
        const day = days.get(set.date) ?? new Map<string, RecordedSet[]>();
        day.set(set.occurrence, [...(day.get(set.occurrence) ?? []), set]);
        days.set(set.date, day);
    }
    return [...days]
        .map(([date, entries]) => ({ date, entries: [...entries].map(([occurrence, sets]) => ({ occurrence, sets })) }))
        .sort((a, b) => b.date.localeCompare(a.date));
}

const SIDES: readonly MarkSide[] = ['left', 'right', ''];

const hasNumbers = (sets: readonly RecordedSet[]) => sets.some((set) => set.values !== null);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * One side's logged sets in a line. The same weight across rounds is said
 * once: "40 lb × 10, 10, 8"; reps alone: "12, 12 reps"; anything else is each
 * set as Progress writes it (`formatLoggedSet`): "40 × 10, 45 × 8", "30 s, 25 s".
 */
function formatSets(values: readonly LoggedValues[]): string {
    const [first] = values;
    const repsOnly = values.every((set) => set.reps !== null && set.holdSeconds === null);
    if (repsOnly && first.weightLb !== null && values.every((set) => set.weightLb === first.weightLb && set.level === first.level && set.rpm === first.rpm)) {
        const prefix = [first.level !== null ? `L${first.level}` : '', first.rpm !== null ? `${first.rpm} rpm` : ''].filter(Boolean).join(' · ');
        return `${prefix ? `${prefix} · ` : ''}${formatNumber(first.weightLb)} lb × ${values.map((set) => set.reps).join(', ')}`;
    }
    if (repsOnly && values.every((set) => set.weightLb === null && set.level === null && set.rpm === null)) {
        return `${values.map((set) => set.reps).join(', ')} reps`;
    }
    return values.map(formatLoggedSet).join(', ');
}

const SIDE_PREFIX: Record<MarkSide, string> = { left: 'L ', right: 'R ', '': '' };

/**
 * An entry in one line, each side apart: "40 lb × 10, 10, 8",
 * "L 25 lb × 10 · R 25 lb × 9"; ticked sets beside logged ones on their side,
 * "40 lb × 10 +1 ticked"; nothing logged, "3 sets ticked (no numbers)" or
 * "L 2 sets ticked · R 1 set ticked (no numbers)".
 */
export function summarizeEntry(entry: RecordedEntry): { text: string; tickedOnly: boolean } {
    const tickedOnly = !hasNumbers(entry.sets);
    const sides = SIDES.flatMap((side) => {
        const sets = entry.sets.filter((set) => set.side === side);
        if (sets.length === 0) return [];
        const values = sets.flatMap((set) => (set.values ? [set.values] : []));
        const ticked = sets.length - values.length;
        const text = values.length ? `${formatSets(values)}${ticked ? ` +${ticked} ticked` : ''}` : `${plural(ticked, 'set')} ticked`;
        return [`${SIDE_PREFIX[side]}${text}`];
    });
    return { text: `${sides.join(' · ')}${tickedOnly ? ' (no numbers)' : ''}`, tickedOnly };
}

/** "Nov 24", with the year when it is not `today`'s. */
export function formatRecordedDate(date: string, today: string): string {
    const parsed = new Date(`${date}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) return date;
    const sameYear = date.slice(0, 4) === today.slice(0, 4);
    return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), timeZone: 'UTC' });
}

/**
 * The latest recorded date in one line, or null when nothing is recorded.
 * When the Exercise appears twice that day, its first entry with numbers
 * speaks for it (the first entry when none has numbers).
 */
export function latestSummary(days: readonly RecordedDay[]): { date: string; text: string; tickedOnly: boolean } | null {
    const latest = days[0];
    if (!latest) return null;
    const entry = latest.entries.find((candidate) => hasNumbers(candidate.sets)) ?? latest.entries[0];
    return { date: latest.date, ...summarizeEntry(entry) };
}

/**
 * The canvas row's quiet line: "Last Nov 24: 40 lb × 10, 10, 8", or
 * "✓ Nov 24: 3 sets ticked (no numbers)"; null when nothing is recorded.
 */
export function latestHint(days: readonly RecordedDay[], today: string): string | null {
    const latest = latestSummary(days);
    return latest ? `${latest.tickedOnly ? '✓' : 'Last'} ${formatRecordedDate(latest.date, today)}: ${latest.text}` : null;
}

/** One side's chips in the History panel: "R1 40 × 10", "R2 ✓" for a round only ticked. */
export type RecordedRow = { side: MarkSide; chips: string[] };

/** An entry's rounds as chips, one row per side (Left, Right, then both), or null when nothing was logged. */
export function recordedRows(entry: RecordedEntry): RecordedRow[] | null {
    if (!hasNumbers(entry.sets)) return null;
    return SIDES
        .map((side) => ({
            side,
            chips: entry.sets.filter((set) => set.side === side).map((set) => `R${set.round} ${set.values ? formatLoggedSet(set.values) : '✓'}`),
        }))
        .filter((row) => row.chips.length > 0);
}

/** One date in the History panel: what was prescribed, and what was recorded, either possibly absent. */
export type HistoryCard = { date: string; prescribed: PrescribedHistoryRecord[]; recorded: RecordedDay | null };

/**
 * Prescribed and recorded history merged by date, newest first, one card per
 * date. A date recorded but not in prescribed history (or past its snapshot)
 * gets a card of its own; a date only prescribed gets no recorded part.
 */
export function historyCards(prescribed: readonly PrescribedHistoryRecord[], recorded: readonly RecordedDay[]): HistoryCard[] {
    const cards = new Map<string, HistoryCard>();
    for (const record of prescribed) {
        const card = cards.get(record.date) ?? { date: record.date, prescribed: [], recorded: null };
        card.prescribed.push(record);
        cards.set(record.date, card);
    }
    for (const day of recorded) {
        const card = cards.get(day.date) ?? { date: day.date, prescribed: [], recorded: null };
        card.recorded = day;
        cards.set(day.date, card);
    }
    return [...cards.values()].sort((a, b) => b.date.localeCompare(a.date));
}
