/**
 * Recent Completion for one client (#312, ADR 0045): how much of each recent
 * published workout the client ticked, worded once for the client view and the
 * client brief. Pure; `clientCompletionLoader.ts` reads the marks.
 *
 * Only ticks count. A slot the client never ticked is the one notion of
 * "skipped"; a tick whose exercise is no longer in the plan means the day was
 * republished after the client started, and is listed by the name it had.
 * A day finished with one "Mark whole workout done" tap (#319) says so: every
 * tick from one tap shares one `changedAt`.
 */
import { dayCompletion, daySlots, describeSlot, markKey, type DayCompletion, type MarkSide, type SavedMark, type Slot } from '../../../../src/lib/completionMarks';
import { compareToPlan, EMPTY_VALUES, formatLoggedSet, formatPlannedSet, isEmptyValues, prescriptionAt, slotDetail, type Direction, type LoggedValues } from '../../../../src/lib/loggedSets';
import type { ProgramDay } from '../../../../src/lib/programGroups';

/** How far back the view and the brief look: four weeks, today included. */
export const COMPLETION_WINDOW_DAYS = 28;
/** Unticked slots named before "+N more". */
export const MISSING_NAME_LIMIT = 4;

/** A `workout_checks` row as the mirror stores it. */
export type WorkoutCheckRow = {
    workoutDate: string;
    occurrenceKey: string;
    round: number;
    side: string;
    checked: number | boolean;
    exerciseName: string;
    changedAt: string;
};

/** A `logged_sets` row as the mirror stores it (#330). */
export type LoggedSetRow = LoggedValues & {
    workoutDate: string;
    occurrenceKey: string;
    round: number;
    side: string;
    exerciseStableId: string | null;
    exerciseName: string;
    changedAt: string;
};

/**
 * One exercise of a session that has logged values, prescribed next to done.
 * `logged` when any of its sets has numbers, `ticked` when it was ticked but
 * nothing was entered, `not-done` otherwise.
 */
export type LoggedExercise = {
    name: string;
    /** "3 sets · 25 × 10", "25 × 10", or the per-set values joined by ", " when they differ. Empty for a removed exercise. */
    prescribed: string;
    /** Per-set values joined by ", "; "—" for a set with none; sided sets start "L " or "R ". */
    done: string;
    status: 'logged' | 'ticked' | 'not-done';
    direction: Direction;
    /** True when the exercise is no longer in the published plan; `name` is the one stored with the log. */
    removed: boolean;
};

export type CompletionLine = {
    date: string;
    /** "Mon 27 Oct · Lower A" */
    heading: string;
    /** "9 of 11 exercises · 5 of 6 rounds", "All 12 exercises", "All 12 exercises · ticked all at once", "Not started" */
    summary: string;
    /** Exercises done over exercises prescribed, 0–1, for the progress bar. */
    fraction: number;
    /** "Not ticked: Bench Press round 3, … +2 more", or null when nothing is left or nothing started. */
    missing: string | null;
    /** True when a tick sits on an exercise the current plan no longer has. */
    planChanged: boolean;
    /** "1 tick on an exercise you removed (Bird Dog)", or null. */
    orphans: string | null;
    /** Prescribed against done per exercise, or empty when nothing was logged that day (#330). */
    logged: LoggedExercise[];
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-10-27" → "Mon 27 Oct". */
export function formatSessionDate(dateKey: string): string {
    const date = new Date(`${dateKey}T00:00:00Z`);
    if (Number.isNaN(date.valueOf())) return dateKey;
    return `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

function shiftDate(dateKey: string, days: number): string {
    const date = new Date(`${dateKey}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}

/** The first day of the window ending on `today`. */
export const completionWindowStart = (today: string, windowDays = COMPLETION_WINDOW_DAYS): string => shiftDate(today, -(windowDays - 1));

const sideOf = (side: string): MarkSide => (side === 'left' || side === 'right' ? side : '');

/** Mirror rows → saved marks, grouped by workout date. */
export function marksByDate(rows: WorkoutCheckRow[]): Map<string, SavedMark[]> {
    const byDate = new Map<string, SavedMark[]>();
    for (const row of rows) {
        const mark: SavedMark = {
            occurrence: row.occurrenceKey,
            round: Number(row.round),
            side: sideOf(row.side),
            checked: row.checked === true || row.checked === 1,
            changedAt: row.changedAt,
            exerciseName: row.exerciseName,
        };
        byDate.set(row.workoutDate, [...(byDate.get(row.workoutDate) ?? []), mark]);
    }
    return byDate;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * True when the day is fully ticked and every tick on it came from one tap,
 * which is what "Mark whole workout done" leaves. A single tick proves nothing,
 * so it takes at least two.
 */
export function tickedAllAtOnce(completion: DayCompletion, saved: SavedMark[]): boolean {
    const ticked = saved.filter((mark) => mark.checked);
    return completion.missing.length === 0 && completion.exercises.total > 0 && ticked.length > 1
        && ticked.every((mark) => mark.changedAt === ticked[0].changedAt);
}

const SIDE_PREFIX: Record<MarkSide, string> = { left: 'L ', right: 'R ', '': '' };

const sameAll = (values: string[]) => values.every((value) => value === values[0]);

/**
 * Prescribed against done for every exercise of a day, when the client logged
 * any numbers that day. Slots are grouped by exercise (their path). Logged
 * sets whose slot is gone are listed by the name stored with them.
 */
export function loggedExercises(day: ProgramDay, saved: SavedMark[], rows: LoggedSetRow[]): LoggedExercise[] {
    const entered = rows.filter((row) => !isEmptyValues(row));
    if (entered.length === 0) return [];
    const loggedAt = new Map(entered.map((row) => [markKey({ occurrence: row.occurrenceKey, round: Number(row.round), side: sideOf(row.side) }), row]));
    const checkedKeys = new Set(saved.filter((mark) => mark.checked).map(markKey));

    const slots = daySlots(day);
    const byExercise = new Map<string, Slot[]>();
    for (const slot of slots) byExercise.set(slot.path.join('.'), [...(byExercise.get(slot.path.join('.')) ?? []), slot]);

    const lines: LoggedExercise[] = [];
    for (const group of byExercise.values()) {
        const prescription = prescriptionAt(day, group[0].path);
        const details = group.map((slot) => (prescription ? slotDetail(prescription, slot) : undefined));
        const planned = details.map(formatPlannedSet);
        const done = group.map((slot) => {
            const values = loggedAt.get(markKey(slot));
            return values ? `${SIDE_PREFIX[slot.side]}${formatLoggedSet(values)}` : '—';
        });
        const anyLogged = group.some((slot) => loggedAt.has(markKey(slot)));
        lines.push({
            name: group[0].name,
            prescribed: group.length > 1 && sameAll(planned) ? `${group.length} sets · ${planned[0]}` : planned.join(', '),
            done: done.join(', '),
            status: anyLogged ? 'logged' : group.some((slot) => checkedKeys.has(markKey(slot))) ? 'ticked' : 'not-done',
            direction: compareToPlan(group.map((slot, index) => ({ planned: details[index], done: loggedAt.get(markKey(slot)) ?? EMPTY_VALUES }))),
            removed: false,
        });
    }

    const slotKeys = new Set(slots.map(markKey));
    const gone = new Map<string, LoggedSetRow[]>();
    for (const row of entered) {
        if (slotKeys.has(markKey({ occurrence: row.occurrenceKey, round: Number(row.round), side: sideOf(row.side) }))) continue;
        gone.set(row.occurrenceKey, [...(gone.get(row.occurrenceKey) ?? []), row]);
    }
    for (const removed of gone.values()) {
        lines.push({
            name: removed[0].exerciseName?.trim() || removed[0].occurrenceKey,
            prescribed: '',
            done: removed.map((row) => `${SIDE_PREFIX[sideOf(row.side)]}${formatLoggedSet(row)}`).join(', '),
            status: 'logged',
            direction: {},
            removed: true,
        });
    }
    return lines;
}

export function summarize(completion: DayCompletion, saved: SavedMark[] = []): string {
    if (!completion.started) return 'Not started';
    const { exercises, rounds } = completion;
    if (exercises.total === 0) return 'Workout removed';
    if (exercises.total > 0 && exercises.done === exercises.total) {
        return `All ${plural(exercises.total, 'exercise', 'exercises')}${tickedAllAtOnce(completion, saved) ? ' · ticked all at once' : ''}`;
    }
    return `${exercises.done} of ${plural(exercises.total, 'exercise', 'exercises')} · ${rounds.done} of ${plural(rounds.total, 'round', 'rounds')}`;
}

export function describeMissing(completion: DayCompletion, limit = MISSING_NAME_LIMIT): string | null {
    if (!completion.started || completion.missing.length === 0) return null;
    const names = completion.missing.map(describeSlot);
    const shown = names.slice(0, limit).join(', ');
    return `Not ticked: ${shown}${names.length > limit ? ` +${names.length - limit} more` : ''}`;
}

export function describeOrphans(completion: DayCompletion): string | null {
    const { orphans } = completion;
    if (orphans.length === 0) return null;
    const names = [...new Set(orphans.map((mark) => mark.exerciseName?.trim() || mark.occurrence))];
    const where = names.length === 1 ? 'an exercise' : 'exercises';
    return `${plural(orphans.length, 'tick', 'ticks')} on ${where} you removed (${names.join(', ')})`;
}

/** `saved` is the day's marks as stored; it only tells a one-tap day apart. */
export function completionLine(completion: DayCompletion, saved: SavedMark[] = [], logged: LoggedExercise[] = []): CompletionLine {
    const { exercises } = completion;
    return {
        date: completion.date,
        heading: completion.title?.trim() ? `${formatSessionDate(completion.date)} · ${completion.title.trim()}` : formatSessionDate(completion.date),
        summary: summarize(completion, saved),
        fraction: exercises.total > 0 ? exercises.done / exercises.total : 0,
        missing: describeMissing(completion),
        planChanged: completion.orphans.length > 0,
        orphans: describeOrphans(completion),
        logged,
    };
}

/**
 * One line per published workout dated `from` through `today` (default: the
 * last four weeks), newest first. A day with nothing to tick is left out; so
 * is a workout dated after today, which the client cannot have done yet.
 */
export function recentCompletion(publishedDays: ProgramDay[], rows: WorkoutCheckRow[], today: string, from = completionWindowStart(today), loggedRows: LoggedSetRow[] = []): CompletionLine[] {
    const marks = marksByDate(rows);
    const loggedByDate = new Map<string, LoggedSetRow[]>();
    for (const row of loggedRows) loggedByDate.set(row.workoutDate, [...(loggedByDate.get(row.workoutDate) ?? []), row]);
    const inWindow = (date: unknown): date is string => typeof date === 'string' && date >= from && date <= today;
    const days = publishedDays.filter((day) => inWindow(day?.date) && daySlots(day).length > 0);
    // A workout the coach emptied or removed after the client ticked it still shows, so its ticks stay visible as orphans.
    const shown = new Set(days.map((day) => day.date));
    for (const [date, saved] of marks) {
        if (inWindow(date) && !shown.has(date) && saved.some((mark) => mark.checked)) {
            days.push({ date, title: publishedDays.find((day) => day?.date === date)?.title ?? '', nodes: [] });
        }
    }
    // Logged values always tick their set, but an untick can leave them on a removed day.
    for (const [date, logged] of loggedByDate) {
        if (inWindow(date) && !days.some((day) => day.date === date) && logged.some((row) => !isEmptyValues(row))) {
            days.push({ date, title: publishedDays.find((day) => day?.date === date)?.title ?? '', nodes: [] });
        }
    }
    return days
        .sort((a, b) => b.date.localeCompare(a.date))
        .map((day) => {
            const saved = marks.get(day.date) ?? [];
            return completionLine(dayCompletion(day, saved), saved, loggedExercises(day, saved, loggedByDate.get(day.date) ?? []));
        });
}

/** The brief's plain-text form: heading — summary, then the detail lines indented. */
export function renderCompletionLines(lines: CompletionLine[]): string[] {
    return lines.flatMap((line) => [
        `- ${line.heading} — ${line.summary}${line.planChanged ? ' (plan changed after start)' : ''}`,
        ...(line.missing ? [`  ${line.missing}`] : []),
        ...(line.orphans ? [`  ${line.orphans}`] : []),
    ]);
}

/**
 * The brief's Logged Sets lines: each session with entered numbers, then its
 * exercises as "Name: prescribed → done". Ticked-only and not-done exercises
 * are left out (the ticked section already has them); a removed one is named
 * as such.
 */
export function renderLoggedLines(lines: CompletionLine[]): string[] {
    return lines.flatMap((line) => {
        const exercises = line.logged.filter((exercise) => exercise.status === 'logged');
        if (!exercises.length) return [];
        return [
            `- ${line.heading}`,
            ...exercises.map((exercise) => exercise.removed
                ? `  ${exercise.name}: ${exercise.done} (removed from plan)`
                : `  ${exercise.name}: ${exercise.prescribed} → ${exercise.done}`),
        ];
    });
}
