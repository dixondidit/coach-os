/**
 * Recent Completion from the local production mirror: the client's Completion
 * Marks (`workout_checks`) measured against the plan they were shown
 * (`published_client_plans`, never a draft), plus the Logged Sets (#330)
 * beside them. All are filled by sync:pull, so
 * marks and plan come from the same snapshot. Read-only.
 */
import { and, eq, gte, lte, sql } from 'drizzle-orm';
import { db } from '../db';
import { loggedSets, publishedClientPlans, workoutChecks } from '../db/schema';
import type { ProgramDay } from '../../../../src/lib/programGroups';
import { completionWindowStart, recentCompletion, type CompletionLine, type LoggedSetRow, type WorkoutCheckRow } from './clientCompletion';

const normalize = (email: string) => email.trim().toLowerCase();

export function readWorkoutChecks(email: string, from: string, to: string): WorkoutCheckRow[] {
    return db.select({
        workoutDate: workoutChecks.workoutDate,
        occurrenceKey: workoutChecks.occurrenceKey,
        round: workoutChecks.round,
        side: workoutChecks.side,
        checked: workoutChecks.checked,
        exerciseName: workoutChecks.exerciseName,
        changedAt: workoutChecks.changedAt,
    }).from(workoutChecks)
        .where(and(eq(workoutChecks.clientEmail, normalize(email)), gte(workoutChecks.workoutDate, from), lte(workoutChecks.workoutDate, to)))
        .all();
}

/** The client's Logged Sets for the same window, cleared ones included (the pure side skips them). */
export function readLoggedSets(email: string, from: string, to: string): LoggedSetRow[] {
    return db.select({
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
    }).from(loggedSets)
        .where(and(eq(loggedSets.clientEmail, normalize(email)), gte(loggedSets.workoutDate, from), lte(loggedSets.workoutDate, to)))
        .all();
}

/** The client's published days, matched on email case-insensitively. A missing or unreadable plan has none. */
export function readPublishedDays(email: string): ProgramDay[] {
    const row = db.select({ data: publishedClientPlans.data }).from(publishedClientPlans)
        .where(eq(sql`lower(${publishedClientPlans.email})`, normalize(email))).get();
    if (!row) return [];
    try {
        const plan = JSON.parse(row.data) as { trainingPlan?: unknown };
        return Array.isArray(plan?.trainingPlan) ? plan.trainingPlan as ProgramDay[] : [];
    } catch {
        return [];
    }
}

/** Published workouts dated `from` through `today` (default: the last four weeks), newest first. */
export function loadRecentCompletion(email: string, today: string, from = completionWindowStart(today)): CompletionLine[] {
    return recentCompletion(readPublishedDays(email), readWorkoutChecks(email, from, today), today, from, readLoggedSets(email, from, today));
}
