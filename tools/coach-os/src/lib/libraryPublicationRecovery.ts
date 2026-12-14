import { and, count, eq } from 'drizzle-orm';
import { db } from '../db';
import { clientExercises, exerciseIdentities, exercises, libraryChangeFields, libraryDraftExercises, libraryPublicationRecovery } from '../db/schema';
import { parseStoredLibraryChange, type LibraryChangeOperation } from './libraryChange';
import type { LibraryBaselineSnapshot } from './libraryBaseline';
import { saveLibraryBaseline } from './libraryBaselineStore';
import { rebaseLibraryChange } from './libraryRebase';

export const publicationRecoveryActivity = { active: false };

export function reconcileLibraryPublication(snapshot: LibraryBaselineSnapshot, operations: LibraryChangeOperation[], database = db) {
    const pulledAt = Date.now();
    const localIdentities = database.select().from(exerciseIdentities).all();
    const localExerciseIdByStableId = new Map(localIdentities.map((identity) => [identity.stableId, identity.exerciseId]));
    const localAssignments = database.select().from(clientExercises).all();
    const stagedCount = database.transaction((transaction) => {
      saveLibraryBaseline(transaction, snapshot, pulledAt);
      for (const operation of operations) {
        const current = transaction.select().from(libraryChangeFields).where(and(eq(libraryChangeFields.stableId, operation.stableId), eq(libraryChangeFields.field, operation.field))).get();
        if (!current || !samePublishedValue(operation, parseStoredLibraryChange(current))) continue;
        transaction.delete(libraryChangeFields).where(and(
          eq(libraryChangeFields.stableId, operation.stableId),
          eq(libraryChangeFields.field, operation.field),
        )).run();
        if (operation.field === 'newExercise') transaction.delete(libraryDraftExercises).where(eq(libraryDraftExercises.stableId, operation.stableId)).run();
        if (operation.field === 'lifecycle') {
          const exerciseId = localExerciseIdByStableId.get(operation.stableId);
          if (exerciseId !== undefined) transaction.update(exercises).set({ isActive: operation.proposedValue === 'true' }).where(eq(exercises.id, exerciseId)).run();
        }
        if (operation.field === 'exerciseMerge') {
          const decision = JSON.parse(operation.proposedValue) as { survivorStableId: string; losingStableId: string };
          const survivorId = localExerciseIdByStableId.get(decision.survivorStableId);
          const losingId = localExerciseIdByStableId.get(decision.losingStableId);
          const survivor = snapshot.exercises.find((exercise) => exercise.stableId === decision.survivorStableId);
          if (survivorId !== undefined && losingId !== undefined && survivor) {
            transaction.update(exercises).set({ name: survivor.canonicalName, isActive: true }).where(eq(exercises.id, survivorId)).run();
            transaction.update(exercises).set({ isActive: false }).where(eq(exercises.id, losingId)).run();
            for (const assignment of localAssignments.filter((item) => item.exerciseId === losingId)) {
              const duplicate = localAssignments.some((item) => item.exerciseId === survivorId && item.clientEmail === assignment.clientEmail);
              if (duplicate) transaction.delete(clientExercises).where(eq(clientExercises.id, assignment.id)).run();
              else transaction.update(clientExercises).set({ exerciseId: survivorId }).where(eq(clientExercises.id, assignment.id)).run();
            }
          }
        }
      }
      const remaining = transaction.select().from(libraryChangeFields).all();
      for (const change of remaining) {
        const operation = parseStoredLibraryChange(change);
        const rebased = rebaseLibraryChange(snapshot, operation);
        transaction.update(libraryChangeFields).set({
          baselineVersion: rebased.baselineVersion,
          baselineValue: rebased.baselineValue,
          baselineMediaAssetStableId: rebased.baselineMediaAssetStableId,
          baselineThumbnailTimeSeconds: rebased.baselineThumbnailTimeSeconds,
        }).where(and(eq(libraryChangeFields.stableId, change.stableId), eq(libraryChangeFields.field, change.field))).run();
      }
      const [result] = transaction.select({ count: count() }).from(libraryChangeFields).all();
      transaction.delete(libraryPublicationRecovery).where(eq(libraryPublicationRecovery.id, 1)).run();
      return result.count;
    });
    return stagedCount;
}

export function sameOperation(left: LibraryChangeOperation, right: LibraryChangeOperation) {
  return left.stableId === right.stableId
    && left.field === right.field
    && left.baselineValue === right.baselineValue
    && left.proposedValue === right.proposedValue
    && left.baselineVersion === right.baselineVersion
    && (left.field !== 'primaryDemo' || right.field !== 'primaryDemo' || (
      (left.baselineMediaAssetStableId ?? null) === (right.baselineMediaAssetStableId ?? null)
      && (left.proposedMediaAssetStableId ?? null) === (right.proposedMediaAssetStableId ?? null)
      && (left.baselineThumbnailTimeSeconds ?? null) === (right.baselineThumbnailTimeSeconds ?? null)
      && (left.proposedThumbnailTimeSeconds ?? null) === (right.proposedThumbnailTimeSeconds ?? null)
    ));
}

export function productionOperation(operation: LibraryChangeOperation) {
  if (operation.field === 'exerciseMedia') return { ...operation, baselineValue: JSON.parse(operation.baselineValue), proposedValue: JSON.parse(operation.proposedValue) };
  if (operation.field === 'anatomyDemo') return { ...operation, baselineValue: operation.baselineValue ? JSON.parse(operation.baselineValue) : null, proposedValue: operation.proposedValue ? JSON.parse(operation.proposedValue) : null };
  if (operation.field === 'newExercise' || operation.field === 'resolution' || operation.field === 'exerciseMerge' || operation.field === 'prescriptionResolution') return { ...operation, proposedValue: JSON.parse(operation.proposedValue) };
  return operation.field === 'lifecycle' ? {
    ...operation,
    baselineValue: operation.baselineValue === 'true',
    proposedValue: operation.proposedValue === 'true',
  } : operation;
}

function samePublishedValue(left: LibraryChangeOperation, right: LibraryChangeOperation) {
  return left.stableId === right.stableId && left.field === right.field && left.proposedValue === right.proposedValue
    && (left.field !== 'primaryDemo' || right.field !== 'primaryDemo' || (
      (left.proposedMediaAssetStableId ?? null) === (right.proposedMediaAssetStableId ?? null)
      && (left.proposedThumbnailTimeSeconds ?? null) === (right.proposedThumbnailTimeSeconds ?? null)
    ));
}
