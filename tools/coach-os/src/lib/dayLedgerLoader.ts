/**
 * Reads behind the Day Ledger (issue #461). Today's week strip and Program
 * Peek read the local production mirror only, so they stay fast and work with
 * production down. The Client Cockpit asks the Worker first, with a short
 * timeout, and falls back to the mirror, which the payload says so the screen
 * can label it "as of" the last successful sync. Read-only.
 */
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../db';
import { exerciseAnatomyDemos, exerciseIdentities, exerciseMedia, exerciseMediaDetails, exercises, localDrafts, loggedSets, mediaAssets, workoutChecks } from '../db/schema';
import { currentAnatomyDemoByStableId, resolveCurrentAnatomyDemos, type CurrentAnatomyDemoRow } from '../../../../src/lib/currentAnatomyDemo';
import { currentExerciseMediaByStableId, resolveCurrentExerciseMedia, type CurrentExerciseMediaRow } from '../../../../src/lib/currentExerciseMedia';
import { prescriptionLeaves, type ProgramDay } from '../../../../src/lib/programGroups';
import type { ClientRun } from '../../../../src/lib/clientRuns';
import type { AttachedWorkoutVideo } from '../../../../src/lib/clientVideoViews';
import type { LoggedSetRow, WorkoutCheckRow } from './clientCompletion';
import { readLoggedSets, readPublishedDays, readWorkoutChecks } from './clientCompletionLoader';
import { readClientRuns } from './clientRunsLoader';
import { clientDashboardProxy } from './clientDashboardProxy';
import { buildLedgerDay, dayFacts, liveAvailability, liveCheckRows, liveLoggedRows, liveRunRows, liveVideoRows, type DayFacts, type LedgerAvailability, type LedgerDay, type LiveWorkout } from './dayLedger';
import { readProductionSyncStatus } from './productionSyncStatus';
import { addDays, buildWeek, draftState, weekStartOf, type DayCell, type DraftState } from './todayDashboard';
import { summarizeRunsByDate } from './todayDashboardLoader';

/** How long the Cockpit waits for the Worker before showing the mirror. */
export const LIVE_TIMEOUT_MS = 4000;

export type DayLedgerPayload = {
    email: string;
    date: string;
    today: string;
    source: 'live' | 'mirror';
    /** When a sync last replaced the mirror; null when no success is on record. Shown whenever the mirror is the source. */
    asOf: string | null;
    /** Why a live read was asked for and the mirror answered instead, or null. */
    liveNote: string | null;
    availability: LedgerAvailability;
    /** Whether the client reads supersets round by round (#419); null when that is not known. */
    roundsWrittenOut: boolean | null;
    /** The Monday-to-Sunday week holding `date`. */
    week: DayCell[];
    /** That week's ledgers by date: each published day with its recorded work. A date with neither has no entry. */
    days: Record<string, LedgerDay>;
    /** That week's logged runs by date (#570). A date with none has no entry. */
    runs: Record<string, ClientRun[]>;
    /** The client's local unpublished draft, if any. */
    draft: DraftState | null;
};

type ClientRow<Row> = Row & { clientEmail: string };

// A plan can hold anything, so each query reads a session's fields only once it knows the session is an object
// (CASE is what guarantees the order); one bad entry must not empty the strip for every client.
const SESSION_DATE = sql`CASE WHEN session.type = 'object' THEN json_extract(session.value, '$.date') END`;

/** Every client's published days dated `from` through `to`, without parsing the rest of each plan. An unreadable plan or entry is skipped. */
export function readPublishedWeek(from: string, to: string): Array<{ email: string; day: ProgramDay }> {
    const rows = db.all<{ email: string; day: string }>(sql`
        SELECT lower(plan.email) AS email, session.value AS day
        FROM (SELECT email, data FROM published_client_plans WHERE json_valid(data)) AS plan, json_each(plan.data, '$.trainingPlan') AS session
        WHERE ${SESSION_DATE} BETWEEN ${from} AND ${to}`);
    return rows.flatMap((row) => {
        try { return [{ email: row.email, day: JSON.parse(row.day) as ProgramDay }]; } catch { return []; }
    });
}

/** The latest date each client has a published day with anything on it. */
export function readLastPrescribed(email?: string): Array<{ email: string; last: string }> {
    return db.all<{ email: string; last: string }>(sql`
        SELECT lower(plan.email) AS email, max(${SESSION_DATE}) AS last
        FROM (SELECT email, data FROM published_client_plans WHERE json_valid(data)) AS plan, json_each(plan.data, '$.trainingPlan') AS session
        WHERE CASE WHEN session.type = 'object' THEN json_type(session.value, '$.nodes') = 'array' AND json_array_length(session.value, '$.nodes') > 0 END
        ${email ? sql`AND lower(plan.email) = ${email}` : sql``}
        GROUP BY lower(plan.email)
        HAVING last IS NOT NULL`);
}

/** Every client's Completion Marks dated `from` through `to`. */
export function readWeekChecks(from: string, to: string): Array<ClientRow<WorkoutCheckRow>> {
    return db.select({
        clientEmail: workoutChecks.clientEmail,
        workoutDate: workoutChecks.workoutDate,
        occurrenceKey: workoutChecks.occurrenceKey,
        round: workoutChecks.round,
        side: workoutChecks.side,
        checked: workoutChecks.checked,
        exerciseName: workoutChecks.exerciseName,
        changedAt: workoutChecks.changedAt,
    }).from(workoutChecks).where(and(gte(workoutChecks.workoutDate, from), lte(workoutChecks.workoutDate, to))).all();
}

/** Every client's Logged Sets dated `from` through `to`. */
export function readWeekLoggedSets(from: string, to: string): Array<ClientRow<LoggedSetRow>> {
    return db.select({
        clientEmail: loggedSets.clientEmail,
        workoutDate: loggedSets.workoutDate,
        occurrenceKey: loggedSets.occurrenceKey,
        round: loggedSets.round,
        side: loggedSets.side,
        weightLb: loggedSets.weightLb,
        reps: loggedSets.reps,
        holdSeconds: loggedSets.holdSeconds,
        level: loggedSets.level,
        rpm: loggedSets.rpm,
        exerciseStableId: loggedSets.exerciseStableId,
        exerciseName: loggedSets.exerciseName,
        changedAt: loggedSets.changedAt,
    }).from(loggedSets).where(and(gte(loggedSets.workoutDate, from), lte(loggedSets.workoutDate, to))).all();
}

/**
 * What each date from `from` through `to` holds for one client: its published
 * day measured against that date's recorded work. Dates with neither are left
 * out, which a week strip reads as rest.
 */
export function weekFacts(from: string, to: string, days: ProgramDay[], checks: WorkoutCheckRow[], logged: LoggedSetRow[]): Map<string, DayFacts> {
    const facts = new Map<string, DayFacts>();
    for (let date = from; date <= to; date = addDays(date, 1)) {
        const day = days.find((candidate) => candidate?.date === date);
        const dayChecks = checks.filter((row) => row.workoutDate === date);
        const dayLogged = logged.filter((row) => row.workoutDate === date);
        if (day || dayChecks.length || dayLogged.length) facts.set(date, dayFacts(day, dayChecks, dayLogged));
    }
    return facts;
}

function readDraft(email: string): DraftState | null {
    try {
        return draftState(db.select().from(localDrafts).where(eq(localDrafts.clientEmail, email)).get());
    } catch {
        return null;
    }
}

type Evidence = { days: ProgramDay[]; checks: WorkoutCheckRow[]; logged: LoggedSetRow[]; runs: ClientRun[]; videos: AttachedWorkoutVideo[]; availability: LedgerAvailability; roundsWrittenOut: boolean | null };

function assemble(email: string, date: string, today: string, evidence: Evidence): Pick<DayLedgerPayload, 'availability' | 'roundsWrittenOut' | 'week' | 'days' | 'runs' | 'draft'> {
    const from = weekStartOf(date);
    const to = addDays(from, 6);
    const draft = readDraft(email);
    const facts = weekFacts(from, to, evidence.days, evidence.checks, evidence.logged);
    const days: Record<string, LedgerDay> = {};
    for (const on of facts.keys()) {
        // A date with recorded work and no published day is a workout removed after the client started.
        const published = evidence.days.find((day) => day?.date === on) ?? { date: on, title: '', nodes: [] };
        days[on] = buildLedgerDay(
            published,
            evidence.checks.filter((row) => row.workoutDate === on),
            evidence.logged.filter((row) => row.workoutDate === on),
            evidence.availability,
            today,
            evidence.videos.filter((row) => row.workoutDate === on),
        );
    }
    const weekRuns = evidence.runs.filter((run) => run.runDate >= from && run.runDate <= to);
    const runs: Record<string, ClientRun[]> = {};
    for (const run of weekRuns) {
        if (!runs[run.runDate]) runs[run.runDate] = [];
        runs[run.runDate].push(run);
    }
    return {
        availability: evidence.availability,
        roundsWrittenOut: evidence.roundsWrittenOut,
        week: buildWeek(today, facts, new Set(draft?.dates ?? []), date, summarizeRunsByDate(weekRuns)),
        days,
        runs,
        draft,
    };
}

/** One lookup against the mirror: a failure is an unavailable lookup, not a failed page. */
function lookup<Row>(what: string, read: () => Row[]): { rows: Row[]; availability: 'ok' | 'unavailable' } {
    try {
        return { rows: read(), availability: 'ok' };
    } catch (error) {
        console.error(`Day ledger: ${what} unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return { rows: [], availability: 'unavailable' };
    }
}

function resolveMirrorMedia(days: ProgramDay[]): ProgramDay[] {
    const stableIds = [...new Set(days.flatMap((day) => prescriptionLeaves(day)
        .map(({ prescription }) => prescription.exerciseStableId)
        .filter((stableId): stableId is string => Boolean(stableId))))];
    if (stableIds.length === 0) return days;

    try {
        const mediaRows: CurrentExerciseMediaRow[] = [];
        const anatomyRows: CurrentAnatomyDemoRow[] = [];
        for (let offset = 0; offset < stableIds.length; offset += 90) {
            const batch = stableIds.slice(offset, offset + 90);
            const selectedMedia = db.select({
                exerciseStableId: exerciseIdentities.stableId,
                exerciseMediaStableId: sql<string>`COALESCE(${exerciseMediaDetails.stableId}, '')`,
                mediaAssetStableId: mediaAssets.stableId,
                url: exerciseMedia.url,
                mediaType: exerciseMedia.mediaType,
                isPrimary: sql<number>`CASE WHEN ${exerciseMedia.isPrimary} THEN 1 ELSE 0 END`,
                displayOrder: exerciseMedia.displayOrder,
                caption: exerciseMediaDetails.caption,
                accessibilityDescription: exerciseMediaDetails.accessibilityDescription,
                thumbnailMediaAssetStableId: sql<string | null>`(SELECT ta.stable_id FROM media_assets AS ta WHERE ta.id = ${exerciseMediaDetails.thumbnailMediaAssetId})`,
                thumbnailTimeSeconds: exerciseMediaDetails.thumbnailTimeSeconds,
                mediaManagementStatus: mediaAssets.managementStatus,
                mediaAccessPolicy: mediaAssets.accessPolicy,
                mediaLifecycleStatus: mediaAssets.lifecycleStatus,
                containsSpokenInstruction: sql<number>`CASE WHEN ${mediaAssets.containsSpokenInstruction} THEN 1 ELSE 0 END`,
                thumbnailManagementStatus: sql<string | null>`(SELECT ta.management_status FROM media_assets AS ta WHERE ta.id = ${exerciseMediaDetails.thumbnailMediaAssetId})`,
                thumbnailAccessPolicy: sql<string | null>`(SELECT ta.access_policy FROM media_assets AS ta WHERE ta.id = ${exerciseMediaDetails.thumbnailMediaAssetId})`,
                thumbnailLifecycleStatus: sql<string | null>`(SELECT ta.lifecycle_status FROM media_assets AS ta WHERE ta.id = ${exerciseMediaDetails.thumbnailMediaAssetId})`,
            })
                .from(exercises)
                .innerJoin(exerciseIdentities, eq(exerciseIdentities.exerciseId, exercises.id))
                .innerJoin(exerciseMedia, eq(exerciseMedia.exerciseId, exercises.id))
                .leftJoin(exerciseMediaDetails, eq(exerciseMediaDetails.exerciseMediaId, exerciseMedia.id))
                .leftJoin(mediaAssets, eq(mediaAssets.id, exerciseMediaDetails.mediaAssetId))
                .where(and(eq(exercises.isActive, true), inArray(exerciseIdentities.stableId, batch)))
                .orderBy(exerciseIdentities.stableId, exerciseMedia.displayOrder, exerciseMedia.id)
                .all();
            mediaRows.push(...selectedMedia);

            const selectedAnatomy = db.select({
                exerciseStableId: exerciseIdentities.stableId,
                motionId: exerciseAnatomyDemos.motionId,
                cameraPreset: exerciseAnatomyDemos.cameraPreset,
                defaultPhase: exerciseAnatomyDemos.defaultPhase,
                playbackConfigJson: exerciseAnatomyDemos.playbackConfigJson,
                posterMediaAssetStableId: mediaAssets.stableId,
                posterManagementStatus: mediaAssets.managementStatus,
                posterAccessPolicy: mediaAssets.accessPolicy,
                posterLifecycleStatus: mediaAssets.lifecycleStatus,
            })
                .from(exercises)
                .innerJoin(exerciseIdentities, eq(exerciseIdentities.exerciseId, exercises.id))
                .innerJoin(exerciseAnatomyDemos, eq(exerciseAnatomyDemos.exerciseId, exercises.id))
                .leftJoin(mediaAssets, eq(mediaAssets.id, exerciseAnatomyDemos.posterMediaAssetId))
                .where(and(eq(exercises.isActive, true), inArray(exerciseIdentities.stableId, batch)))
                .all();
            anatomyRows.push(...selectedAnatomy);
        }

        const currentMedia = currentExerciseMediaByStableId(mediaRows);
        const currentAnatomy = currentAnatomyDemoByStableId(anatomyRows);
        let resolved = currentMedia.size > 0 ? resolveCurrentExerciseMedia(days, currentMedia) : days;
        if (currentAnatomy.size > 0) resolved = resolveCurrentAnatomyDemos(resolved, currentAnatomy);
        return resolved;
    } catch {
        return days;
    }
}

function mirrorEvidence(email: string, date: string): Evidence {
    const from = weekStartOf(date);
    const to = addDays(from, 6);
    const checks = lookup('ticks', () => readWorkoutChecks(email, from, to));
    const logged = lookup('logged sets', () => readLoggedSets(email, from, to));
    const runs = lookup('logged runs', () => readClientRuns(email, from, to));
    return {
        days: resolveMirrorMedia(readPublishedDays(email)),
        checks: checks.rows,
        logged: logged.rows,
        runs: runs.rows,
        videos: [],
        // The mirror has no rounds_written_out column or client_message_videos table, so only a live read knows them.
        availability: { checks: checks.availability, loggedSets: logged.availability, roundsWrittenOut: 'unavailable', runs: runs.availability, videos: 'unavailable' },
        roundsWrittenOut: null,
    };
}

/**
 * The Worker's `resource=week-ledger` read (issue #521): the week's published
 * days, and the marks and sets recorded on its dates whether or not the plan
 * still holds a day there, so a workout removed after the client did it is
 * never read as rest.
 */
async function liveEvidence(email: string, date: string): Promise<{ evidence: Evidence } | { note: string }> {
    const from = weekStartOf(date);
    const week = new URL('http://coach-os.invalid/');
    week.searchParams.set('from', from);
    week.searchParams.set('to', addDays(from, 6));
    const response = await clientDashboardProxy(`${encodeURIComponent(email)}/week-ledger`, week, { timeoutMs: LIVE_TIMEOUT_MS });
    if (response.status === 503) return { note: 'The production connection is not set up on this machine.' };
    if (response.status === 404) return { note: 'Production does not have this client.' };
    if (!response.ok) return { note: 'Production did not answer.' };
    const payload = await response.json().catch(() => null) as LiveWorkout | null;
    if (!payload || !Array.isArray(payload.plan)) return { note: 'Production sent an answer this page could not read.' };
    const availability = liveAvailability(payload);
    // An older Worker predating #570 sends no `runs`; fall back to the local mirror so runs still appear.
    const runs = availability.runs === 'ok' ? liveRunRows(payload.runs) : lookup('logged runs', () => readClientRuns(email, from, addDays(from, 6))).rows;
    return {
        evidence: {
            days: payload.plan as ProgramDay[],
            checks: liveCheckRows(payload.checks),
            logged: liveLoggedRows(payload.loggedSets),
            runs,
            videos: liveVideoRows(payload.videos),
            availability,
            roundsWrittenOut: availability.roundsWrittenOut === 'ok' ? payload.roundsWrittenOut === true : null,
        },
    };
}

/**
 * One client's week of ledgers: the Monday-to-Sunday week holding `date`, so
 * a screen switches days without asking again. `live` asks the Worker first
 * (the Cockpit); without it only the mirror is read (Program Peek). Throws
 * only when the mirror itself cannot be read.
 */
export async function loadDayLedger(email: string, date: string, today: string, { live = false }: { live?: boolean } = {}): Promise<DayLedgerPayload> {
    const asOf = readProductionSyncStatus()?.lastSucceededAt ?? null;
    let liveNote: string | null = null;
    if (live) {
        const answer = await liveEvidence(email, date);
        if ('evidence' in answer) return { email, date, today, source: 'live', asOf, liveNote: null, ...assemble(email, date, today, answer.evidence) };
        liveNote = answer.note;
    }
    return { email, date, today, source: 'mirror', asOf, liveNote, ...assemble(email, date, today, mirrorEvidence(email, date)) };
}
