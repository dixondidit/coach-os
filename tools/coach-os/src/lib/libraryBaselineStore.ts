import { desc, notInArray } from 'drizzle-orm';
import type { db } from '../db';
import { libraryBaselines } from '../db/schema';
import type { LibraryBaselineSnapshot } from './libraryBaseline';

/** Readers only use the newest baseline; a couple more are kept for inspection. */
const KEPT_BASELINES = 3;

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Store `snapshot` as the library baseline pulled at `pulledAt`, inside the caller's
 * transaction, and delete all but the newest few baselines so the table stays small.
 */
export function saveLibraryBaseline(transaction: Transaction, snapshot: LibraryBaselineSnapshot, pulledAt: number) {
  const snapshotJson = JSON.stringify(snapshot);
  transaction.insert(libraryBaselines).values({ version: snapshot.version, snapshotJson, pulledAt })
    .onConflictDoUpdate({ target: libraryBaselines.version, set: { snapshotJson, pulledAt } }).run();
  const newest = transaction.select({ id: libraryBaselines.id }).from(libraryBaselines)
    .orderBy(desc(libraryBaselines.pulledAt), desc(libraryBaselines.id)).limit(KEPT_BASELINES);
  transaction.delete(libraryBaselines).where(notInArray(libraryBaselines.id, newest)).run();
}
