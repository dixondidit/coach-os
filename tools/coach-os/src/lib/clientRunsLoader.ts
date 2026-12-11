import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import type { ClientRun, RunSource } from '../../../../src/lib/clientRuns';
import { db } from '../db';
import { clientRuns } from '../db/schema';

/**
 * Local mirror reads and post-write mirror updates for Logged Runs (#570, ADR 0054).
 * Reads gracefully return [] when the local coach.db has not been upgraded yet.
 */

const normalize = (email: string) => email.trim().toLowerCase();

const isMissingTable = (error: unknown) =>
  /no such table:\s*client_runs\b/i.test(error instanceof Error ? error.message : String(error));

function toRun(row: typeof clientRuns.$inferSelect): ClientRun {
  const source: RunSource = row.source === 'garmin' ? 'garmin' : 'manual';
  return {
    id: row.id,
    clientEmail: row.clientEmail.toLowerCase(),
    runDate: row.runDate,
    distanceMeters: Number(row.distanceMeters),
    durationSeconds: Number(row.durationSeconds),
    avgHr: row.avgHr ?? null,
    maxHr: row.maxHr ?? null,
    avgCadence: row.avgCadence ?? null,
    title: row.title ?? null,
    clientNote: row.clientNote ?? null,
    source,
    sourceUrl: row.sourceUrl ?? null,
    externalId: row.externalId ?? null,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

/** One client's logged runs from the local mirror, newest first. */
export function readClientRuns(email: string, from?: string, to?: string): ClientRun[] {
  const conditions = [eq(sql`lower(${clientRuns.clientEmail})`, normalize(email))];
  if (from) conditions.push(gte(clientRuns.runDate, from));
  if (to) conditions.push(lte(clientRuns.runDate, to));
  try {
    return db
      .select()
      .from(clientRuns)
      .where(and(...conditions))
      .orderBy(desc(clientRuns.runDate), desc(clientRuns.createdAt), desc(clientRuns.id))
      .all()
      .map(toRun);
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

/** Every client's logged runs in a week window (for Today's week board). */
export function readWeekRuns(from: string, to: string): ClientRun[] {
  try {
    return db
      .select()
      .from(clientRuns)
      .where(and(gte(clientRuns.runDate, from), lte(clientRuns.runDate, to)))
      .orderBy(desc(clientRuns.runDate), desc(clientRuns.createdAt), desc(clientRuns.id))
      .all()
      .map(toRun);
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

/** Mirrors a confirmed production create/update into local coach.db immediately. */
export function upsertLocalClientRun(run: ClientRun): void {
  try {
    db.insert(clientRuns).values({
      id: run.id,
      clientEmail: normalize(run.clientEmail),
      runDate: run.runDate,
      distanceMeters: run.distanceMeters,
      durationSeconds: run.durationSeconds,
      avgHr: run.avgHr,
      maxHr: run.maxHr,
      avgCadence: run.avgCadence,
      title: run.title,
      clientNote: run.clientNote,
      source: run.source,
      sourceUrl: run.sourceUrl,
      externalId: run.externalId,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    }).onConflictDoUpdate({
      target: clientRuns.id,
      set: {
        runDate: run.runDate,
        distanceMeters: run.distanceMeters,
        durationSeconds: run.durationSeconds,
        avgHr: run.avgHr,
        maxHr: run.maxHr,
        avgCadence: run.avgCadence,
        title: run.title,
        clientNote: run.clientNote,
        source: run.source,
        sourceUrl: run.sourceUrl,
        externalId: run.externalId,
        updatedAt: run.updatedAt,
      },
    }).run();
  } catch (error) {
    if (isMissingTable(error)) return;
    console.error('Could not mirror logged run locally:', error);
  }
}

/** Removes a confirmed production deletion from local coach.db immediately. */
export function deleteLocalClientRun(email: string, id: string): void {
  try {
    db.delete(clientRuns)
      .where(and(eq(clientRuns.id, id), eq(sql`lower(${clientRuns.clientEmail})`, normalize(email))))
      .run();
  } catch (error) {
    if (isMissingTable(error)) return;
    console.error('Could not delete mirrored logged run locally:', error);
  }
}
