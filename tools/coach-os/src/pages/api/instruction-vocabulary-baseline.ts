export const prerender = false;

import type { APIRoute } from 'astro';
import { count, eq } from 'drizzle-orm';
import { db } from '../../db';
import { instructionVocabularyBaselines, instructionVocabularyChanges } from '../../db/schema';
import { fetchInstructionVocabularySnapshot } from '../../lib/instructionVocabularyApi';
import {
  parseStoredInstructionVocabularyChange,
  rebaseInstructionVocabularyOperation,
  storeInstructionVocabularyOperation,
} from '../../lib/instructionVocabulary';
import { libraryApiErrorResponse } from '../../lib/libraryApi';

export const POST: APIRoute = async () => {
  let snapshot;
  try {
    snapshot = await fetchInstructionVocabularySnapshot();
  } catch (error) {
    return libraryApiErrorResponse(error, 'Instruction Vocabulary baseline pull failed');
  }

  try {
    const rows = await db.select().from(instructionVocabularyChanges);
    let conflicts = 0;
    const pulledAt = Date.now();
    const countAfterPull = db.transaction((transaction) => {
      transaction.insert(instructionVocabularyBaselines).values({
        version: snapshot.version,
        snapshotJson: JSON.stringify(snapshot),
        pulledAt,
      }).onConflictDoUpdate({
        target: instructionVocabularyBaselines.version,
        set: { snapshotJson: JSON.stringify(snapshot), pulledAt },
      }).run();

      for (const row of rows) {
        const rebased = rebaseInstructionVocabularyOperation(snapshot, parseStoredInstructionVocabularyChange(row));
        if (rebased.conflict) {
          conflicts += 1;
          continue;
        }
        const stored = storeInstructionVocabularyOperation(rebased.operation);
        transaction.update(instructionVocabularyChanges).set({
          action: stored.action,
          baselineDefinitionJson: stored.baselineDefinitionJson,
          proposedDefinitionJson: stored.proposedDefinitionJson,
          survivorStableId: stored.survivorStableId,
          baselineVersion: stored.baselineVersion,
        }).where(eq(instructionVocabularyChanges.stableId, stored.stableId)).run();
      }
      const [result] = transaction.select({ count: count() }).from(instructionVocabularyChanges).all();
      return result.count;
    });
    return Response.json({ version: snapshot.version, conflicts, count: countAfterPull });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Instruction Vocabulary baseline pull failed' }, { status: 502 });
  }
};
