import type { D1Database } from '@cloudflare/workers-types';
import { recordedSets, type DatedMark, type ExerciseProgress, type RecordedSet } from './clientProgress';
import { clientExerciseProgress, clientProgressSummary, WEEK_BARS, type ClientProgressSummary } from './clientProgressSummary';
import { loadClientRuns } from './clientRunsStore';
import { resolveClientDashboardTarget } from './clientDashboardData';
import { logEvent } from './logEvent';
import { clientTimeZone, localClock } from './clientTime';
import type { MarkSide } from './completionMarks';
import type { LoggedSetRecord } from './loggedSets';
import type { ProgramDay } from './programGroups';

/**
 * Reads one client's Completion Marks and Logged Sets from D1 and returns the
 * Progress page's summary (issue #466). Every query is bound to `email`, so
 * the summary can only ever hold that client's work. Today is the client's
 * own date, in the zone their dashboard last reported (the configured default
 * zone until then). Used by `/dashboard/progress` for the signed-in client and
 * by the Coach OS preview's `resource=progress` read; neither writes anything.
 */
export async function loadClientProgress(
    db: D1Database,
    email: string,
    plan: ProgramDay[] = [],
    now = new Date(),
    defaultTimeZone?: string,
): Promise<ClientProgressSummary> {
    const [{ recorded, today }, runs] = await Promise.all([
        loadRecorded(db, email, plan, now, defaultTimeZone),
        loadClientRuns(db, email),
    ]);
    return clientProgressSummary(recorded, today, WEEK_BARS, runs);
}

/**
 * One exercise's recorded days for the Progress page's exercise view (#524
 * L9), from the same reads as `loadClientProgress`, so its keys always match
 * the summary's index. Null when the client has no exercise with that key.
 */
export async function loadClientExerciseProgress(
    db: D1Database,
    email: string,
    plan: ProgramDay[],
    exerciseKey: string,
    now = new Date(),
    defaultTimeZone?: string,
): Promise<ExerciseProgress | null> {
    const { recorded, today } = await loadRecorded(db, email, plan, now, defaultTimeZone);
    const exercise = clientExerciseProgress(recorded, today, exerciseKey);
    if (!exercise) return null;
    const scheduled = new Set(plan.map(day => day.date));
    return { ...exercise, sessions: exercise.sessions.map(session => ({ ...session, hasWorkout: scheduled.has(session.date) })) };
}

/** Exercise keys are `id:<stable id>` or `name:<name>`. Published names have no length limit, so neither do keys. */
export const isExerciseKey = (value: string | null): value is string => !!value && /^(id|name):./.test(value);

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { 'Cache-Control': 'private, no-store' } });

/**
 * `GET /api/feedback/progress-exercise?exercise=<key>`: the signed-in
 * client's own days for one exercise, which the Progress page fetches when
 * they open it. The same clients get an answer as get the page: one that
 * exists and is not archived.
 */
export async function progressExerciseGet({
    db,
    locals,
    url,
    now = new Date(),
    defaultTimeZone,
}: {
    db: D1Database;
    locals: { user?: { email?: string } };
    url: URL;
    now?: Date;
    defaultTimeZone?: string;
}): Promise<Response> {
    const email = locals.user?.email?.trim().toLowerCase();
    if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
    const exerciseKey = url.searchParams.get('exercise');
    if (!isExerciseKey(exerciseKey)) return json({ error: 'Invalid exercise' }, { status: 400 });
    try {
        const target = await resolveClientDashboardTarget(db, email);
        if (!target.exists || target.archived) return json({ error: 'Not found' }, { status: 404 });
        const exercise = await loadClientExerciseProgress(db, target.email, target.clientData?.trainingPlan ?? [], exerciseKey, now, defaultTimeZone);
        return exercise ? json({ exercise }) : json({ error: 'Exercise not found' }, { status: 404 });
    } catch (error) {
        logEvent('progress-exercise.load-failed', { route: '/api/feedback/progress-exercise', status: 503 }, error);
        return json({ error: 'Progress could not be loaded' }, { status: 503 });
    }
}

async function loadRecorded(
    db: D1Database,
    email: string,
    plan: ProgramDay[],
    now: Date,
    defaultTimeZone?: string,
): Promise<{ recorded: RecordedSet[]; today: string }> {
    const key = email.trim().toLowerCase();
    const [marks, logged, profile] = await Promise.all([
        db.prepare(`
            SELECT workout_date, occurrence_key, round, side, exercise_name FROM workout_checks
            WHERE client_email = ? AND checked = 1
        `).bind(key).all<{ workout_date: string; occurrence_key: string; round: number; side: string; exercise_name: string }>(),
        db.prepare(`
            SELECT workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, level, rpm, exercise_stable_id, exercise_name FROM logged_sets
            WHERE client_email = ?
        `).bind(key).all<{ workout_date: string; occurrence_key: string; round: number; side: string; weight_lb: number | null; reps: number | null; hold_seconds: number | null; level: number | null; rpm?: number | null; exercise_stable_id: string | null; exercise_name: string }>(),
        db.prepare('SELECT time_zone FROM clients WHERE lower(email) = ?').bind(key).first<{ time_zone: string | null }>(),
    ]);
    const sideOf = (side: string): MarkSide => (side === 'left' || side === 'right' ? side : '');
    const numberOr = (value: number | null) => (value === null ? null : Number(value));
    const datedMarks: DatedMark[] = (marks.results ?? []).map((row) => ({
        date: row.workout_date, occurrence: row.occurrence_key, round: Number(row.round), side: sideOf(row.side), checked: true, exerciseName: row.exercise_name,
    }));
    const records: LoggedSetRecord[] = (logged.results ?? []).map((row) => ({
        date: row.workout_date, occurrence: row.occurrence_key, round: Number(row.round), side: sideOf(row.side),
        weightLb: numberOr(row.weight_lb), reps: numberOr(row.reps), holdSeconds: numberOr(row.hold_seconds), level: numberOr(row.level), rpm: numberOr(row.rpm ?? null),
        exerciseStableId: row.exercise_stable_id, exerciseName: row.exercise_name,
    }));
    // Cleared rows stay in: they add no work, but still name the Exercise of a ticked set (`recordedSets`).
    return { recorded: recordedSets(datedMarks, records, plan), today: localClock(now, clientTimeZone(profile?.time_zone, defaultTimeZone)).date };
}
