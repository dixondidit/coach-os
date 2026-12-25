import { mapPrescriptions, prescriptionLeaves } from '../../../../src/lib/programGroups';
import { prescriptionExerciseFrom, sessionToDay, type Prescription, type ProgramDay } from './programGroups';
import { copyDayForDate } from './programWeek';
import { addDaysToKey, isDateKey, savedWeekStart } from './dateKeys';

/**
 * The pure state transitions behind Build's working draft (#506). The
 * `PlanBuilder` hooks hold the React state; everything here takes plain values
 * and returns new ones, so the draft, copy and template rules run in Node tests.
 *
 * A session *is* a `ProgramDay` (#131): the tree is the stored, drafted and
 * published shape alike.
 */

export const BUILD_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/**
 * Is there anything on this day? An empty section is still an empty day,
 * exactly as an empty `sections` array used to be.
 */
export const sessionHasContent = (session: ProgramDay): boolean =>
    prescriptionLeaves(sessionToDay(session)).length > 0;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** The seven dates of the week that starts on `weekStart`. */
export function weekDatesFrom(weekStart: string): string[] {
    return BUILD_DAYS.map((_, i) => addDaysToKey(weekStart, i));
}

/** The draft as the editor holds it: staged sessions under the week on screen, by date. */
export function mergeDraftSessions(staged: Record<string, ProgramDay>, weekPlan: ProgramDay[]): ProgramDay[] {
    const sessionsByDate = new Map<string, ProgramDay>();
    for (const session of Object.values(staged)) sessionsByDate.set(session.date, session);
    for (const session of weekPlan) sessionsByDate.set(session.date, session);
    return Array.from(sessionsByDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/** What the dirty check compares: the draft, its week and the client-wide notes. */
export function draftSignature(sessions: ProgramDay[], weekStart: string, coachNotes: string) {
    return JSON.stringify({
        weekStart,
        weekPlan: sessions,
        coachNotes,
    });
}

/**
 * The saved draft's days outside the week Build opens on are staged, so a save
 * or publication keeps them: a pasted week, or the days of a week saved shifted
 * before #351 that fall outside its nearest Monday week.
 */
export function initialStagedSessions(
    initialWeekStart: string | null | undefined,
    draftDates: string[],
    trainingPlan: ProgramDay[],
): Record<string, ProgramDay> {
    if (!isDateKey(initialWeekStart)) return {};
    const start = savedWeekStart(initialWeekStart), end = addDaysToKey(start, 6);
    const outside = new Set(draftDates.filter(date => date < start || date > end));
    const staged: Record<string, ProgramDay> = {};
    for (const session of trainingPlan) {
        if (outside.has(session.date)) staged[session.date] = clone(session);
    }
    return staged;
}

/**
 * The week the editor shows for `weekDates`: a staged session first, then what
 * this editor published, then the load-time plan, else an empty default day.
 * Every session is a fresh copy, so editing never reaches the sources.
 */
export function weekSessionsFor(
    weekDates: string[],
    sources: { staged: Record<string, ProgramDay>; published: Record<string, ProgramDay>; trainingPlan: ProgramDay[] },
): ProgramDay[] {
    return weekDates.map(date => {
        const staged = sources.staged[date] || sources.published[date];
        if (staged) return clone(staged);
        const existing = sources.trainingPlan.find(p => p.date === date);
        return existing ? clone(existing) : {
            date,
            title: `${BUILD_DAYS[weekDates.indexOf(date)]} Workout`,
            nodes: [],
        };
    });
}

/**
 * The staged map as Build leaves a week: the week on screen is
 * held only in the editor, so every day that reopening the week, or saving and
 * publishing from another week, would otherwise lose is staged.
 *
 * A day is left out only when it matches both what the week would reopen with
 * and what the client has. The second check keeps an untouched day of a loaded
 * draft: `trainingPlan` already carries it, but the next save would drop it.
 */
export function stageWeek(
    staged: Record<string, ProgramDay>,
    weekPlan: ProgramDay[],
    sources: { published: Record<string, ProgramDay>; trainingPlan: ProgramDay[]; draftDates: string[]; draftOriginals: ProgramDay[] },
): Record<string, ProgramDay> {
    const dates = weekPlan.map(day => day.date);
    const { published, trainingPlan, draftDates, draftOriginals } = sources;
    const reopened = weekSessionsFor(dates, { staged: {}, published, trainingPlan });
    const client = weekSessionsFor(dates, { staged: {}, published, trainingPlan: [...trainingPlan.filter(day => !draftDates.includes(day.date)), ...draftOriginals] });
    const next = { ...staged };
    weekPlan.forEach((day, i) => {
        const current = JSON.stringify(day);
        if (current === JSON.stringify(reopened[i]) && current === JSON.stringify(client[i])) delete next[day.date];
        else next[day.date] = clone(day);
    });
    return next;
}

/**
 * Dates that hold a workout, for the calendar: the load-time plan, overridden
 * by what this editor published (a cleared day is stored empty).
 */
export function datesWithContent(trainingPlan: ProgramDay[], published: Record<string, ProgramDay>): Set<string> {
    const dates = new Set<string>();
    for (const session of trainingPlan) {
        if (sessionHasContent(session)) dates.add(session.date);
    }
    for (const session of Object.values(published)) {
        if (sessionHasContent(session)) dates.add(session.date);
        else dates.delete(session.date);
    }
    return dates;
}

/** Every day the editor knows, by date, latest source winning: load, published, staged, on screen. */
export function destinationDays(
    trainingPlan: ProgramDay[],
    published: Record<string, ProgramDay>,
    staged: Record<string, ProgramDay>,
    weekPlan: ProgramDay[],
): Record<string, ProgramDay> {
    const days: Record<string, ProgramDay> = {};
    for (const day of trainingPlan) days[day.date] = day;
    for (const day of Object.values(published)) days[day.date] = day;
    for (const day of Object.values(staged)) days[day.date] = day;
    for (const day of weekPlan) days[day.date] = day;
    return days;
}

/**
 * What a publication carries (#131). The only thing stripped is the workshop's
 * `draft` flag, a builder highlight that means nothing to a client. Normalise
 * first: a draft saved before the cutover is still flat, and publishing it as a
 * tree with no nodes would quietly ship an empty day.
 */
export function publishSessions(sessions: ProgramDay[]): ProgramDay[] {
    return sessions
        .filter(sessionHasContent)
        .map((day) => mapPrescriptions(sessionToDay(day), ({ prescription }) => {
            const { draft, ...published } = prescription;
            return published;
        }));
}

/** A Rail exercise as a new prescription: ten reps, uniform, no notes yet. */
export function railPrescription(exercise: Parameters<typeof prescriptionExerciseFrom>[0]): Prescription {
    return {
        kind: 'prescription',
        ...prescriptionExerciseFrom(exercise),
        perRound: [{ reps: '10', load: '', rpe: '' }],
        uniform: true,
        notes: '',
    };
}

// ---- Stamping days: paste, week paste, workout reuse ----------------------

/** A copied day stamped onto each target date, with fresh occurrence ids per date. */
export function dayPasteStamps(source: ProgramDay, targetDates: Iterable<string>): Map<string, ProgramDay> {
    const stamped = new Map<string, ProgramDay>();
    for (const date of targetDates) stamped.set(date, copyDayForDate(source, date));
    return stamped;
}

/** A copied Mon→Sun week stamped onto each target Monday's seven dates. */
export function weekPasteStamps(sessions: ProgramDay[], mondays: Iterable<string>): Map<string, ProgramDay> {
    const stamped = new Map<string, ProgramDay>();
    for (const monday of mondays) {
        sessions.forEach((session, offset) => {
            const date = addDaysToKey(monday, offset);
            stamped.set(date, copyDayForDate(session, date));
        });
    }
    return stamped;
}

/** The week on screen with the stamped dates replaced. */
export function stampWeek(weekPlan: ProgramDay[], stamped: ReadonlyMap<string, ProgramDay>): ProgramDay[] {
    return weekPlan.map(day => stamped.get(day.date) ?? day);
}

/**
 * The staged map after a stamp: a date on screen lives in the week (its stale
 * staged copy goes), a date off screen is staged so a save or publish keeps it.
 */
export function stampStaged(
    staged: Record<string, ProgramDay>,
    stamped: ReadonlyMap<string, ProgramDay>,
    weekDates: string[],
): Record<string, ProgramDay> {
    const next = { ...staged };
    for (const [date, session] of stamped) {
        if (weekDates.includes(date)) delete next[date];
        else next[date] = session;
    }
    return next;
}

// ---- Templates ------------------------------------------------------------

/**
 * A template is a detached, undated shape (#67 §5). One field carries the tree,
 * so circuits and ramps survive being templated.
 */
export function templateFromDay(day: ProgramDay): { title: string; notes?: string; nodes: ProgramDay['nodes'] } {
    return { title: day.title, ...(day.notes?.trim() ? { notes: day.notes } : {}), nodes: day.nodes };
}

/**
 * Applying a template stamps its shape onto `date`. Templates saved before the
 * cutover are flat and land through `sessionToDay`; every leaf gets a fresh
 * occurrence id, because a template is never the original prescriptions.
 * Throws when the stored template is not JSON.
 */
export function dayFromTemplate(templateData: string, date: string): ProgramDay {
    const template = JSON.parse(templateData);
    return copyDayForDate(sessionToDay({ ...template, date }), date);
}
