import { markKey, type CompletionMark, type Slot } from './completionMarks';
import { isGroup, prescriptionLeaves, type Prescription, type ProgramDay, type ProgramNode, type RoundDetail } from './programGroups';
import { normalizePrescriptionName } from './prescriptionResolution';
import { addDays } from './planWeeks';

/**
 * Logged Sets — what a client actually did, next to what the coach prescribed
 * (issue #330, ADR 0046).
 *
 * A Logged Set is saved at the grain of a Completion Mark: one per client,
 * workout date, occurrence, round and side. It holds numbers only, so Coach OS
 * can chart them later: weight in pounds, reps as a whole count, hold time in
 * seconds, level (a cardio machine's resistance, a whole number), and rpm (a
 * bike/cycling cadence, a whole number). Any of the five may be empty; a
 * Logged Set with all five empty is a cleared one,
 * and every reader treats it as not logged. Logging "one value for the whole
 * exercise" is written as that value on every slot it covers, so readers only
 * ever see per-slot rows.
 *
 * The prescription stays free text ("8-10", "20#", "BW"). This module reads a
 * number out of it only to prefill an input or to compare a logged value with
 * it, and never writes anything back to the plan.
 *
 * Everything here is pure and shared by the dashboard, the API and Coach OS.
 */

export type LoggedValues = {
    weightLb: number | null;
    reps: number | null;
    holdSeconds: number | null;
    /** A cardio machine's resistance level, whole number. */
    level: number | null;
    /** A bike/cycling cadence in revolutions per minute, whole number. */
    rpm: number | null;
};

/** One saved Logged Set as it travels to the dashboard and Coach OS. */
export type LoggedSetRecord = CompletionMark & LoggedValues & {
    /** Workout date, YYYY-MM-DD. */
    date: string;
    /** The Exercise this was logged against, when the Prescription named one. */
    exerciseStableId: string | null;
    /** The Prescription's name when logged; the fallback key for "last time". */
    exerciseName: string;
};

/** Which inputs an exercise asks for. `weight`/`level: 'optional'` hide behind "Add weight"/"Add level". */
export type LogFields = { weight: 'shown' | 'optional'; reps: boolean; hold: boolean; level: 'shown' | 'optional'; rpm: boolean };

export const EMPTY_VALUES: LoggedValues = { weightLb: null, reps: null, holdSeconds: null, level: null, rpm: null };

/** Upper bounds the API enforces, so a slipped thumb cannot store 25000 lb. */
export const LIMITS = { weightLb: 2000, reps: 1000, holdSeconds: 3600, level: 100, rpm: 300 } as const;

export const isEmptyValues = (values: LoggedValues): boolean =>
    values.weightLb === null && values.reps === null && values.holdSeconds === null && values.level === null && values.rpm === null;

export const sameValues = (a: LoggedValues, b: LoggedValues): boolean =>
    a.weightLb === b.weightLb && a.reps === b.reps && a.holdSeconds === b.holdSeconds && a.level === b.level && a.rpm === b.rpm;

// ---------------------------------------------------------------------------
// Reading numbers out of a free-text prescription.

const TIME_UNIT = /^(s|sec|secs|second|seconds|m|min|mins|minute|minutes)$/i;

/**
 * Seconds in a written time: ":05", "1:00", "30s", "45 sec", "90 seconds/side",
 * "2 min". A range ("1-2 mins") or anything else is null.
 */
export function parseHoldSeconds(text: string | undefined): number | null {
    const value = (text ?? '').trim().toLowerCase();
    if (!value) return null;
    const clock = /^(\d{1,2})?:(\d{2})\b/.exec(value);
    if (clock) return Number(clock[1] ?? 0) * 60 + Number(clock[2]);
    const unit = /^(\d+(?:\.\d+)?)\s*([a-z]+)\b/.exec(value);
    if (unit && TIME_UNIT.test(unit[2])) {
        const seconds = Number(unit[1]) * (unit[2].startsWith('m') ? 60 : 1);
        return Number.isFinite(seconds) ? Math.round(seconds) : null;
    }
    return null;
}

/**
 * Seconds in a hold duration. The duration field holds only a time, so a bare
 * number there ("30", which the Ledger shows as "Hold 30") is seconds too; in
 * the reps field a bare number stays a count.
 */
export function parseDurationSeconds(text: string | undefined): number | null {
    const bare = /^\s*(\d{1,4})\s*$/.exec(text ?? '');
    return bare ? Number(bare[1]) : parseHoldSeconds(text);
}

/** Is this text a time rather than a count? Holds are often written in the reps field. */
export const isTimeText = (text: string | undefined): boolean => parseHoldSeconds(text) !== null;

/** A whole rep count: "10", "8 per side", "10/side". A range or a time is null. */
export function parseReps(text: string | undefined): number | null {
    const match = /^\s*(\d{1,4})\s*(?:(?:per|each|\/)\s*side|each)?\s*$/i.exec(text ?? '');
    return match ? Number(match[1]) : null;
}

/**
 * Pounds in a written load: "20#", "12.5#", "25 lb", "60", "20# dumbbells".
 * Kilograms, ranges ("5-10#"), several loads ("45# | 55#"), bands and times are null.
 */
export function parseWeightLb(text: string | undefined): number | null {
    const value = (text ?? '').trim();
    const match = /^(\d+(?:\.\d+)?)\s*(#|lbs?\b|pounds?\b)?(.*)$/i.exec(value);
    if (!match) return null;
    const rest = match[3].trim();
    // A bare number is pounds; anything after it must not be another number or unit.
    if (!match[2] && rest) return null;
    if (/[\d|:\-–]/.test(rest) || /\b(kg|kgs|kilo|sec|min)/i.test(rest)) return null;
    const pounds = Number(match[1]);
    return Number.isFinite(pounds) ? pounds : null;
}

const BODYWEIGHT = /^(bw|body\s*weight|bodyweight|-|—|n\/a)$/i;

/** The numbers a round's prescription can prefill. */
export function prescribedValues(detail: RoundDetail | undefined): LoggedValues {
    if (!detail) return { ...EMPTY_VALUES };
    const repsAreTime = isTimeText(detail.reps);
    return {
        weightLb: parseWeightLb(detail.load),
        reps: repsAreTime ? null : parseReps(detail.reps),
        level: null,
        rpm: null,
        holdSeconds: repsAreTime ? parseHoldSeconds(detail.reps) : timedHold(detail) ? parseDurationSeconds(detail.duration) : null,
    };
}

/**
 * A timed hold is a time with no rep count: "Side Plank, Hold :30", or a time
 * written as the reps ("1:00"). A duration beside a count (":05" with 10 reps)
 * is a pause on every rep, not something the client logs.
 */
const timedHold = (detail: RoundDetail): boolean =>
    isTimeText(detail.reps) || (parseDurationSeconds(detail.duration) !== null && !detail.reps.trim());

const BIKE_EXERCISE = /\b(bike|airbike|cycle|cycling)\b/i;
const CARDIO_MACHINE = /\b(bike|airbike|cycle|cycling|elliptical|cross[- ]?trainer|rower|rowing|erg)\b/i;

/** Is this Prescription name a bike/cycling exercise? Such work logs RPM alongside level. */
export const isBikeExercise = (name: string | undefined): boolean => BIKE_EXERCISE.test(name ?? '');

/** Is this Prescription name a cardio machine (a bike, rower, elliptical)? Such work logs a level. */
export const isCardioMachine = (name: string | undefined): boolean => CARDIO_MACHINE.test(name ?? '');

/**
 * Which inputs to offer for an exercise, across the rounds being logged:
 * reps when a count is prescribed, hold when it is a timed hold, weight when a
 * load is a number of pounds, and level behind "Add level". With nothing to go
 * on, reps. A cardio machine (by name) logs level (plus RPM on bikes), and
 * level replaces hold and reps there: "1:00 hard, 1:00 easy" is intervals, not
 * a hold.
 */
export function logFieldsFor(name: string | undefined, details: Array<RoundDetail | undefined>): LogFields {
    if (isCardioMachine(name)) {
        const loaded = details.some((detail) => parseWeightLb(detail?.load) !== null);
        return { weight: loaded ? 'shown' : 'optional', reps: false, hold: false, level: 'shown', rpm: isBikeExercise(name) };
    }
    const present = details.filter((detail): detail is RoundDetail => Boolean(detail));
    const hold = present.some(timedHold);
    const reps = present.some((detail) => Boolean(detail.reps.trim()) && !isTimeText(detail.reps));
    const weight = present.some((detail) => parseWeightLb(detail.load) !== null) ? 'shown' : 'optional';
    return { weight, reps: reps || !hold, hold, level: 'optional', rpm: false };
}

/** True when a load is written but says there is no external weight. */
export const isBodyweightLoad = (load: string | undefined): boolean => BODYWEIGHT.test((load ?? '').trim());

// ---------------------------------------------------------------------------
// Where a slot's prescription is.

/** The Prescription at a child-index path from `day.nodes`, as `Slot.path` gives it. */
export function prescriptionAt(day: Pick<ProgramDay, 'nodes'>, path: number[]): Prescription | undefined {
    let nodes: ProgramNode[] = day.nodes ?? [];
    let node: ProgramNode | undefined;
    for (const index of path) {
        node = nodes[index];
        if (!node) return undefined;
        nodes = isGroup(node) ? node.children : [];
    }
    return node && !isGroup(node) ? node : undefined;
}

/** The round detail a slot prescribes: a uniform row repeats, a ramp row is its round's. */
export const slotDetail = (prescription: Prescription, slot: Pick<Slot, 'round'>): RoundDetail | undefined =>
    prescription.uniform ? prescription.perRound[0] : prescription.perRound[slot.round - 1];

// ---------------------------------------------------------------------------
// Exercise identity and "last time".

type ExerciseIdentity = { exerciseStableId?: string | null; name: string };

/**
 * Two logs are for the same Exercise when both carry its stable id and they
 * match; when either is from a plan published before Prescriptions named their
 * Exercise, the names are compared instead (trimmed, case folded).
 */
export function sameExercise(a: ExerciseIdentity, b: ExerciseIdentity): boolean {
    if (a.exerciseStableId && b.exerciseStableId) return a.exerciseStableId === b.exerciseStableId;
    return normalizePrescriptionName(a.name) === normalizePrescriptionName(b.name);
}

export type LastTime = { date: string; sets: LoggedSetRecord[] };

const sideRank = { left: 0, right: 1, '': 2 } as const;

const bySlot = (a: LoggedSetRecord, b: LoggedSetRecord) =>
    a.round - b.round || sideRank[a.side] - sideRank[b.side] || a.occurrence.localeCompare(b.occurrence);

/**
 * How far before a day "last time" looks: a year. The dashboard used to load
 * three months either side of today plus six months before that (ADR 0046), so
 * a year from each day keeps everything it could show (issue #503).
 */
export const LAST_TIME_LOOKBACK_DAYS = 367;

/**
 * What the client logged for this Exercise on the latest day before `before`,
 * within `LAST_TIME_LOOKBACK_DAYS` of it, so the answer is the same however
 * many weeks the page has loaded (issue #503).
 * Keyed by Exercise, not occurrence: every workout has new occurrences. When
 * the Exercise appears twice that day, its first occurrence (in slot order) is
 * the one shown.
 */
export function lastTimeFor(records: LoggedSetRecord[], exercise: ExerciseIdentity, before: string): LastTime | null {
    let latest: string | null = null;
    const earliest = addDays(before, -LAST_TIME_LOOKBACK_DAYS);
    for (const record of records) {
        if (record.date >= before || record.date < earliest || isEmptyValues(record)) continue;
        if (!sameExercise({ exerciseStableId: record.exerciseStableId, name: record.exerciseName }, exercise)) continue;
        if (latest === null || record.date > latest) latest = record.date;
    }
    if (latest === null) return null;
    const sets = records
        .filter((record) => record.date === latest && !isEmptyValues(record)
            && sameExercise({ exerciseStableId: record.exerciseStableId, name: record.exerciseName }, exercise))
        .sort(bySlot);
    const first = sets[0].occurrence;
    return { date: latest, sets: sets.filter((record) => record.occurrence === first) };
}

/**
 * The Logged Sets a dashboard showing `days` needs (issue #503): the sets
 * logged on those days, and each Exercise's last time before each day that
 * prescribes it. `lastTimeFor` answers the same for each of those days from
 * this list as from all of `records`.
 */
export function setsForDays(records: LoggedSetRecord[], days: readonly ProgramDay[]): LoggedSetRecord[] {
    const dates = new Set(days.map((day) => day.date));
    const kept = new Set(records.filter((record) => dates.has(record.date)));
    for (const day of days) {
        for (const { prescription } of prescriptionLeaves(day)) {
            for (const set of lastTimeFor(records, prescription, day.date)?.sets ?? []) kept.add(set);
        }
    }
    return records.filter((record) => kept.has(record));
}

/** The heaviest set from last time — the most weight, then the highest level, then the highest RPM, then the most reps or longest hold. */
export function topSet(sets: LoggedValues[]): LoggedValues | null {
    let best: LoggedValues | null = null;
    for (const set of sets) {
        if (isEmptyValues(set)) continue;
        if (!best) { best = set; continue; }
        const weight = (set.weightLb ?? -1) - (best.weightLb ?? -1);
        const level = (set.level ?? -1) - (best.level ?? -1);
        const rpm = (set.rpm ?? -1) - (best.rpm ?? -1);
        const effort = (set.reps ?? set.holdSeconds ?? -1) - (best.reps ?? best.holdSeconds ?? -1);
        if (weight > 0 || (weight === 0 && (level > 0 || (level === 0 && (rpm > 0 || (rpm === 0 && effort > 0)))))) best = set;
    }
    return best;
}

// ---------------------------------------------------------------------------
// Words. Weight is shown without its unit when reps follow ("30 × 10"); the
// column or sentence around it says lb.

export const formatNumber = (value: number): string =>
    Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);

/** Seconds as a client reads them: "30 s", "1:30". */
export const formatHold = (seconds: number): string =>
    seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** One logged set, compactly: "30 × 10", "30 lb", "10 reps", "30 s", "25 lb · 30 s"; level and rpm lead: "L12", "80 rpm", "L10 · 80 rpm". */
export function formatLoggedSet(values: LoggedValues): string {
    const { weightLb, reps, holdSeconds, level, rpm } = values;
    const parts: string[] = [];
    if (level !== null) parts.push(`L${level}`);
    if (rpm !== null) parts.push(`${rpm} rpm`);
    const rest = formatWithoutCardio({ weightLb, reps, holdSeconds, level: null, rpm: null });
    if (rest !== '—') parts.push(rest);
    return parts.length ? parts.join(' · ') : '—';
}

const formatWithoutCardio = (values: LoggedValues): string => {
    const { weightLb, reps, holdSeconds } = values;
    const hold = holdSeconds !== null ? formatHold(holdSeconds) : '';
    if (weightLb !== null && reps !== null) return `${formatNumber(weightLb)} × ${reps}${hold ? ` · ${hold}` : ''}`;
    if (weightLb !== null) return [`${formatNumber(weightLb)} lb`, hold].filter(Boolean).join(' · ');
    if (reps !== null) return [`${reps} reps`, hold].filter(Boolean).join(' · ');
    return hold || '—';
};

/** "last 25 × 10" beside the Log button, from last time's heaviest set. */
export function formatLastTimeShort(last: LastTime | null): string | null {
    const top = last ? topSet(last.sets) : null;
    return top ? `last ${formatLoggedSet(top)}` : null;
}

/**
 * One round's prescription in the same compact shape as a logged set, keeping
 * the coach's words where they are not a single number: "25 × 10",
 * "20# × 8-10", "BW × 10", "30 s".
 */
export function formatPlannedSet(detail: RoundDetail | undefined): string {
    if (!detail) return '—';
    const values = prescribedValues(detail);
    const load = detail.load.trim();
    const weight = values.weightLb !== null ? formatNumber(values.weightLb) : load && !isBodyweightLoad(load) ? load : load ? 'BW' : '';
    const hold = values.holdSeconds !== null ? formatHold(values.holdSeconds) : '';
    const reps = isTimeText(detail.reps) ? '' : detail.reps.trim();
    if (weight && reps) return `${weight} × ${reps}${hold ? ` · ${hold}` : ''}`;
    if (reps) return [/^\d+$/.test(reps) ? `${reps} reps` : reps, hold].filter(Boolean).join(' · ');
    return [weight && (values.weightLb !== null ? `${weight} lb` : weight), hold].filter(Boolean).join(' · ') || '—';
}

/** Index records by date and mark, for the day on screen. */
export function indexLoggedSets(records: LoggedSetRecord[]): Record<string, Record<string, LoggedSetRecord>> {
    const index: Record<string, Record<string, LoggedSetRecord>> = {};
    for (const record of records) (index[record.date] ??= {})[markKey(record)] = record;
    return index;
}

/** Above or below a numeric prescription, field by field, for the coach's arrows. */
export type Direction = { weight?: 'up' | 'down' | 'both'; reps?: 'up' | 'down' | 'both'; hold?: 'up' | 'down' | 'both' };

export function compareToPlan(pairs: Array<{ planned: RoundDetail | undefined; done: LoggedValues }>): Direction {
    const direction: Direction = {};
    const fields = [['weight', 'weightLb'], ['reps', 'reps'], ['hold', 'holdSeconds']] as const;
    for (const [name, field] of fields) {
        let up = false;
        let down = false;
        for (const { planned, done } of pairs) {
            const target = prescribedValues(planned)[field];
            const actual = done[field];
            if (target === null || actual === null) continue;
            if (actual > target) up = true;
            if (actual < target) down = true;
        }
        if (up || down) direction[name] = up && down ? 'both' : up ? 'up' : 'down';
    }
    return direction;
}
