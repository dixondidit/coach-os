export const prerender = false;

import type { APIRoute } from 'astro';
import { and, count, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { libraryBaselines, libraryChangeFields } from '../../db/schema';
import { libraryChangeFieldSchema, libraryChangeOperationSchema, parseStoredLibraryChange } from '../../lib/libraryChange';
import { coachGuides } from '../../lib/coachConfig';
import { parseLibraryBaselineSnapshot } from '../../lib/libraryBaseline';
import { readJsonBody } from '../../lib/apiRequest';
import { productionValueForChange } from '../../lib/libraryRebase';

const changeSetSchema = z.object({
  operations: z.array(libraryChangeOperationSchema).min(1).max(500),
}).strict().superRefine(({ operations }, context) => {
  if (new Set(operations.map((operation) => `${operation.stableId}:${operation.field}`)).size !== operations.length) {
    context.addIssue({ code: 'custom', message: 'Each Exercise field can appear only once' });
  }
});
const discardSchema = z.object({
  stableId: z.string().trim().min(1),
  field: libraryChangeFieldSchema,
}).strict();
const conflictResolutionSchema = discardSchema.extend({ action: z.literal('keep-local') }).strict();

export const GET: APIRoute = async () => Response.json({ count: await stagedChangeCount() });

export const POST: APIRoute = async ({ request }) => {
  coachGuides();
  const parsed = changeSetSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return invalidOperationResponse();

  const changedAt = Math.floor(Date.now() / 1_000);
  const [baselineRow] = await db.select().from(libraryBaselines).orderBy(desc(libraryBaselines.pulledAt)).limit(1);
  const baseline = baselineRow ? parseLibraryBaselineSnapshot(JSON.parse(baselineRow.snapshotJson)) : null;
  const stagedCount = db.transaction((transaction) => {
    for (const operation of parsed.data.operations) {
      const malformedCleanup = (operation.field === 'tags' || operation.field === 'modalities')
        && operation.proposedValue === '[]'
        && baseline?.exercises.find((exercise) => exercise.stableId === operation.stableId)?.malformedLegacyFields.includes(operation.field);
      const primaryDemoIdentityChanged = operation.field === 'primaryDemo'
        && (operation.proposedMediaAssetStableId ?? null) !== (operation.baselineMediaAssetStableId ?? null);
      const thumbnailSelectionChanged = operation.field === 'primaryDemo'
        && (operation.proposedThumbnailTimeSeconds ?? null) !== (operation.baselineThumbnailTimeSeconds ?? null);
      if (operation.proposedValue === operation.baselineValue && !primaryDemoIdentityChanged && !thumbnailSelectionChanged && !malformedCleanup) {
        transaction.delete(libraryChangeFields).where(and(
          eq(libraryChangeFields.stableId, operation.stableId),
          eq(libraryChangeFields.field, operation.field),
        )).run();
        continue;
      }

      transaction.insert(libraryChangeFields).values({
        ...operation,
        updatedAt: changedAt,
      }).onConflictDoUpdate({
        target: [libraryChangeFields.stableId, libraryChangeFields.field],
        set: {
          proposedValue: operation.proposedValue,
          baselineValue: operation.baselineValue,
          baselineVersion: operation.baselineVersion,
          baselineMediaAssetStableId: operation.field === 'primaryDemo' ? operation.baselineMediaAssetStableId : null,
          proposedMediaAssetStableId: operation.field === 'primaryDemo' ? operation.proposedMediaAssetStableId : null,
          baselineThumbnailTimeSeconds: operation.field === 'primaryDemo' ? operation.baselineThumbnailTimeSeconds : null,
          proposedThumbnailTimeSeconds: operation.field === 'primaryDemo' ? operation.proposedThumbnailTimeSeconds : null,
          updatedAt: changedAt,
        },
      }).run();
    }

    const [result] = transaction.select({ count: count() }).from(libraryChangeFields).all();
    return result.count;
  });

  return Response.json({ status: 'saved', count: stagedCount });
};

export const DELETE: APIRoute = async ({ request }) => {
  const parsed = discardSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return invalidOperationResponse();

  await db.delete(libraryChangeFields).where(and(
    eq(libraryChangeFields.stableId, parsed.data.stableId),
    eq(libraryChangeFields.field, parsed.data.field),
  ));
  return Response.json({ status: 'discarded', count: await stagedChangeCount() });
};

export const PATCH: APIRoute = async ({ request }) => {
  const parsed = conflictResolutionSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return invalidOperationResponse();
  const [baselineRow] = await db.select().from(libraryBaselines).orderBy(desc(libraryBaselines.pulledAt)).limit(1);
  const [stored] = await db.select().from(libraryChangeFields).where(and(eq(libraryChangeFields.stableId, parsed.data.stableId), eq(libraryChangeFields.field, parsed.data.field))).limit(1);
  if (!baselineRow || !stored) return Response.json({ error: 'Publication Conflict no longer exists' }, { status: 409 });
  const snapshot = parseLibraryBaselineSnapshot(JSON.parse(baselineRow.snapshotJson));
  const operation = parseStoredLibraryChange(stored);
  const productionValue = productionValueForChange(snapshot, operation);
  if (productionValue === undefined) return Response.json({ error: 'Production value is unavailable' }, { status: 409 });
  const productionDemo = operation.field === 'primaryDemo' ? snapshot.exercises.find((exercise) => exercise.stableId === operation.stableId)?.primaryDemo : null;
  await db.update(libraryChangeFields).set({ baselineValue: productionValue, baselineMediaAssetStableId: operation.field === 'primaryDemo' ? productionDemo?.mediaAssetStableId || null : stored.baselineMediaAssetStableId, baselineThumbnailTimeSeconds: operation.field === 'primaryDemo' ? productionDemo?.thumbnail?.timeSeconds ?? null : stored.baselineThumbnailTimeSeconds, baselineVersion: snapshot.version }).where(and(eq(libraryChangeFields.stableId, stored.stableId), eq(libraryChangeFields.field, stored.field)));
  return Response.json({ status: 'resolved', resolution: 'keep-local' });
};

function invalidOperationResponse() {
  return Response.json({ error: 'Invalid Library Change Set operation' }, { status: 400 });
}

async function stagedChangeCount() {
  const [result] = await db.select({ count: count() }).from(libraryChangeFields);
  return result.count;
}
