export const prerender = false;

import 'dotenv/config';
import type { APIRoute } from 'astro';
import { db } from '../../db';
import { history, localDrafts, publishedClientPlans } from '../../db/schema';
import { eq, and, inArray, sql } from 'drizzle-orm';
import { isMediaPublicationFenceError, MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE } from '../../../../../src/lib/mediaPublicationFence';
import { resolvePrescriptionExerciseId } from '../../lib/prescriptionIdentity';
import { isDateKey, isWeekStartKey, savedWeekStart } from '../../lib/dateKeys';
import type { ProgramDay } from '../../../../../src/lib/programGroups';
import { fetchLibrarySnapshot } from '../../lib/libraryApi';
import { materializePrescribedHistory } from '../../lib/prescribedHistory';
import { composableExercises, composePlanMedia, type PlanMediaCoverage } from '../../lib/planMediaPublication';
import { productionD1 } from '../../lib/productionD1';
import { sessionToDay } from '../../lib/programGroups';
import { publishedPlanHash } from '../../lib/clientWorkspaceLoader';
import { mapPrescriptions, prescriptionLeaves } from '../../../../../src/lib/programGroups';

function draftMatchesPublication(weekPlan: string, trainingPlan: ProgramDay[]): boolean {
    try {
        // The builder omits empty placeholders and workshop-only highlights.
        // Match what was actually submitted, before current Library composition.
        const sessions = (JSON.parse(weekPlan) as ProgramDay[])
            .filter((day) => prescriptionLeaves(sessionToDay(day)).length > 0)
            .map((day) => mapPrescriptions(sessionToDay(day), ({ prescription }) => {
                const { draft, ...published } = prescription;
                return published;
            }));
        return JSON.stringify(sessions) === JSON.stringify(trainingPlan);
    } catch {
        return false;
    }
}

/**
 * Composition needs the Exercise Library snapshot, which the route fetches and
 * the pure function consumes. A snapshot the route cannot reach degrades to
 * today's behaviour — the plan publishes without identity — rather than
 * blocking a publication, and the coverage report says so.
 */
async function composeSessionMedia(sessions: ProgramDay[]) {
    try {
        const snapshot = await fetchLibrarySnapshot();
        const exercises = composableExercises(snapshot.exercises, snapshot.mediaAssetTypes, snapshot.mediaAssetSpokenInstruction);
        return { ...composePlanMedia({ sessions, exercises }), coverageError: null as string | null };
    } catch (error) {
        const coverageError = error instanceof Error ? error.message : 'Exercise Library snapshot is unavailable';
        console.error('Publishing without composing media identity:', coverageError);
        return { sessions, coverage: null as PlanMediaCoverage | null, coverageError };
    }
}

export const POST: APIRoute = async ({ request }) => {
    try {
        const { email, trainingPlan, coachNotes, weekStart, supersedesDraftSavedAt, clearedDates: clearedInput, basePlanHash } = await request.json();

        if (!email || !trainingPlan) {
            return new Response(JSON.stringify({ error: "Missing email or trainingPlan" }), { status: 400 });
        }
        // The week the editor publishes from, used to match its draft. Optional for
        // callers that publish without a draft, but never a shifted week (#351).
        if (weekStart !== undefined && weekStart !== null && !isWeekStartKey(weekStart)) {
            return Response.json({ error: 'weekStart must be a Monday written YYYY-MM-DD' }, { status: 400 });
        }
        // Published days the editor now holds empty (#350). Build sends only days
        // with content, so these are removed rather than replaced.
        if (clearedInput !== undefined && !(Array.isArray(clearedInput) && clearedInput.every((date) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)))) {
            return Response.json({ error: 'clearedDates must be a list of YYYY-MM-DD dates' }, { status: 400 });
        }
        const clearedDates = new Set<string>(clearedInput ?? []);
        if ((trainingPlan as ProgramDay[]).some((day) => clearedDates.has(day.date))) {
            return Response.json({ error: 'A date cannot be both published and cleared' }, { status: 400 });
        }
        // The saved_at of the latest draft the editor saved or loaded, or null.
        if (supersedesDraftSavedAt !== undefined && supersedesDraftSavedAt !== null && !(Number.isSafeInteger(supersedesDraftSavedAt) && supersedesDraftSavedAt >= 0)) {
            return Response.json({ error: 'supersedesDraftSavedAt must be a draft saved time or null' }, { status: 400 });
        }

        // The hash of the published plan the editor loaded (or last published),
        // null when it loaded none. Optional for callers that publish without one.
        if (basePlanHash !== undefined && basePlanHash !== null && typeof basePlanHash !== 'string') {
            return Response.json({ error: 'basePlanHash must be a string or null' }, { status: 400 });
        }

        // Capture the precise draft before any remote await. It belongs to this
        // publication when it is for the submitted week and either matches the
        // submitted payload/metadata exactly, or is the very draft the editor
        // built this publication on (its saved_at token): the editor superseded
        // it, including a legacy row whose NULL metadata inherited published
        // values. Another week, or a save the editor never saw, must survive.
        const candidateDraft = db.select().from(localDrafts).where(eq(localDrafts.clientEmail, email)).get();
        const exactMatch = (draft: typeof localDrafts.$inferSelect) => draftMatchesPublication(draft.weekPlan, trainingPlan) &&
            draft.coachNotes === (coachNotes ?? null);
        const superseded = (draft: typeof localDrafts.$inferSelect) => typeof supersedesDraftSavedAt === 'number' && draft.savedAt === supersedesDraftSavedAt;
        // A draft saved with a shifted week (#351) is the week Build opened it on.
        const draftWeek = (draft: typeof localDrafts.$inferSelect) => isDateKey(draft.weekStart) ? savedWeekStart(draft.weekStart) : draft.weekStart;
        const consumedDraft = candidateDraft && draftWeek(candidateDraft) === weekStart &&
            (exactMatch(candidateDraft) || superseded(candidateDraft)) ? candidateDraft : null;

        // 1. Fetch current data to preserve non-plan fields (like coachNotes, joined date, etc)
        const expectedData = await productionD1.loadPlan(email, { forPublication: true });
        // Build sends whole days from the plan it loaded, so publishing over a
        // plan changed since then would silently revert those changes.
        if (basePlanHash !== undefined && publishedPlanHash(expectedData) !== basePlanHash) {
            return Response.json({ error: 'This client\'s plan was published elsewhere (another tab or another publish) since Build loaded it. Nothing was published. Reload to see the current plan; edits on this screen that are not saved will be lost.' }, { status: 409 });
        }

        let clientData: any = {};
        if (expectedData !== null) {
            clientData = JSON.parse(expectedData);
        } else {
            // If no D1 entry, we might need more data to create a valid record, 
            // but for now let's assume we are updating existing ones.
            // Or use defaults.
            clientData = { name: email.split('@')[0], email, joined: new Date().toISOString().split('T')[0] };
        }

        // Update Coach Notes if provided
        if (coachNotes !== undefined) {
            clientData.coachNotes = coachNotes;
        }

        // 2. Compose Media Asset identity into every Prescription we can resolve,
        // so a client can request a signed link once the asset behind a demo is
        // adopted (ADR 0009). Additive — the legacy `demo` field is untouched.
        const composition = await composeSessionMedia(trainingPlan as ProgramDay[]);

        // 3. Merge new training plan (Smart Update)
        const currentPlan = clientData.trainingPlan || [];
        const newSessions = composition.sessions;

        // Identify the dates being updated
        const newDates = new Set(newSessions.map((s: any) => s.date));

        // Filter out existing sessions that match the new dates (overwrite
        // strategy), and the published days the coach cleared.
        const removedDates = currentPlan.filter((s: any) => clearedDates.has(s.date)).map((s: any) => s.date as string);
        const filteredPlan = currentPlan.filter((s: any) => !newDates.has(s.date) && !clearedDates.has(s.date));

        // Merge and Sort
        const mergedPlan = [...filteredPlan, ...newSessions].sort((a: any, b: any) => {
            return new Date(a.date).getTime() - new Date(b.date).getTime();
        });

        clientData.trainingPlan = mergedPlan;

        // 4. Publish through the configured transport, which first applies the
        // Worker's publication rules (schema, ramp rows, sided passes) whichever
        // transport carries it. The Wrangler path stages and validates chunks
        // before its one client-visible write.
        const data = JSON.stringify(clientData);
        await productionD1.publishPlan({ email, data, expectedData });

        const publishedDates = newSessions.map((s: any) => s.date);
        // History mirrors the published plan, so a cleared day's rows go too.
        const replacedHistoryDates = [...publishedDates, ...clearedDates];
        const historyRows: Array<typeof history.$inferInsert> = [];
        for (const session of newSessions) {
            for (const row of materializePrescribedHistory(session)) {
                const exerciseId = await resolvePrescriptionExerciseId(row.prescription);
                if (exerciseId !== null) historyRows.push({
                    client_email: email, date: row.date, exercise_id: exerciseId,
                    sets: row.sets, reps: row.reps, load: row.load, notes: row.notes,
                    prescription_occurrence_id: row.prescription_occurrence_id,
                    instruction_markers_json: row.instruction_markers_json,
                });
            }
        }
        db.transaction((transaction) => {
            // Remove stale local history for these dates so re-publish doesn't
            // duplicate, and so a cleared day leaves none behind.
            if (replacedHistoryDates.length > 0) transaction.delete(history).where(
                and(
                    eq(history.client_email, email),
                    inArray(history.date, replacedHistoryDates)
                )
            ).run();

            // History's shape and values do not change with the tree: the round
            // count that used to be stamped as `sets` comes off the group, and a
            // ramp still writes the joined "10→15→16" form. 1100 existing rows
            // use it, and changing it would make old and new rows mean different
            // things side by side in the coach's lookback (#131).
            for (const row of historyRows) transaction.insert(history).values(row).run();
            // Today's week strip and Program Peek read only this mirror, so
            // refresh it now rather than leaving the publication invisible
            // there until the next sync from production.
            transaction.delete(publishedClientPlans).where(sql`lower(${publishedClientPlans.email}) = lower(${email})`).run();
            transaction.insert(publishedClientPlans).values({ email, data, updatedAt: Math.floor(Date.now() / 1000) }).run();
            if (consumedDraft) transaction.delete(localDrafts).where(and(
                eq(localDrafts.id, consumedDraft.id),
                eq(localDrafts.clientEmail, email),
                eq(localDrafts.weekStart, consumedDraft.weekStart),
                eq(localDrafts.weekPlan, consumedDraft.weekPlan),
                sql`${localDrafts.coachNotes} IS ${consumedDraft.coachNotes}`,
                sql`${localDrafts.savedAt} IS ${consumedDraft.savedAt}`,
            )).run();
        });

        return new Response(JSON.stringify({
            success: true,
            removedDates,
            // The editor's baseline for its next publication.
            planHash: publishedPlanHash(data),
            mediaCoverage: composition.coverage,
            mediaCoverageError: composition.coverageError,
        }), { status: 200 });

    } catch (err: any) {
        console.error("Publish Error:", err);
        if (isMediaPublicationFenceError(err)) return Response.json({ error: MEDIA_PUBLICATION_UNAVAILABLE_MESSAGE }, { status: 409 });
        return new Response(JSON.stringify({ error: err.message }), { status: err.status === 400 || err.status === 409 || err.status === 428 || err.status === 503 ? err.status : 500 });
    }
};
