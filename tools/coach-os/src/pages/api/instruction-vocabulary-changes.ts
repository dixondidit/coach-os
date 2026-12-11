export const prerender = false;

import type { APIRoute } from 'astro';
import { count, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { instructionVocabularyBaselines, instructionVocabularyChanges } from '../../db/schema';
import { readJsonBody } from '../../lib/apiRequest';
import { instructionVocabularyPublicationRequestSchema } from '../../../../../src/lib/instructionVocabulary';
import {
  applyInstructionVocabularyChanges,
  instructionVocabularyOperationSchema,
  parseInstructionVocabularySnapshot,
  parseStoredInstructionVocabularyChange,
  rebaseInstructionVocabularyOperation,
  storeInstructionVocabularyOperation,
  type InstructionVocabularyOperation,
} from '../../lib/instructionVocabulary';

const stableIdentitySchema = z.object({ stableId: z.string().trim().min(1) }).strict();
const keepLocalSchema = stableIdentitySchema.extend({ action: z.literal('keep-local') }).strict();

export const GET: APIRoute = async () => {
  const baseline = await latestBaseline();
  const rows = await db.select().from(instructionVocabularyChanges);
  const operations = rows.map(parseStoredInstructionVocabularyChange);
  const changes = operations.map((operation) => ({
    operation,
    conflict: baseline ? rebaseInstructionVocabularyOperation(baseline, operation).conflict : true,
  }));
  const baselineDefinitions = baseline?.definitions ?? [];
  return Response.json({
    version: baseline?.version ?? null,
    count: operations.length,
    baselineDefinitions,
    definitions: applyInstructionVocabularyChanges(baselineDefinitions, operations),
    changes,
  });
};

export const POST: APIRoute = async ({ request }) => {
  const parsed = instructionVocabularyPublicationRequestSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return invalidOperationResponse();
  const baseline = await latestBaseline();
  if (!baseline) return Response.json({ error: 'Pull the published Instruction Vocabulary before staging changes' }, { status: 409 });

  const normalized: InstructionVocabularyOperation[] = [];
  for (const operation of parsed.data.operations) {
    const rebased = rebaseInstructionVocabularyOperation(baseline, operation);
    if (rebased.conflict) return Response.json({ error: 'Publication Conflict: the published definition changed', code: 'publication_conflict' }, { status: 409 });
    normalized.push(rebased.operation);
  }

  const changedAt = Math.floor(Date.now() / 1_000);
  const stagedCount = db.transaction((transaction) => {
    for (const operation of normalized) {
      if (operation.action === 'revise' && JSON.stringify(operation.baselineDefinition) === JSON.stringify(operation.proposedDefinition)) {
        transaction.delete(instructionVocabularyChanges).where(eq(instructionVocabularyChanges.stableId, operation.stableId)).run();
        continue;
      }
      const stored = storeInstructionVocabularyOperation(operation);
      transaction.insert(instructionVocabularyChanges).values({ ...stored, updatedAt: changedAt }).onConflictDoUpdate({
        target: instructionVocabularyChanges.stableId,
        set: { ...stored, updatedAt: changedAt },
      }).run();
    }
    const [result] = transaction.select({ count: count() }).from(instructionVocabularyChanges).all();
    return result.count;
  });
  return Response.json({ status: 'saved', count: stagedCount });
};

export const DELETE: APIRoute = async ({ request }) => {
  const parsed = stableIdentitySchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return invalidOperationResponse();
  await db.delete(instructionVocabularyChanges).where(eq(instructionVocabularyChanges.stableId, parsed.data.stableId));
  return Response.json({ status: 'discarded', count: await stagedChangeCount() });
};

export const PATCH: APIRoute = async ({ request }) => {
  const parsed = keepLocalSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return invalidOperationResponse();
  const baseline = await latestBaseline();
  const [row] = await db.select().from(instructionVocabularyChanges)
    .where(eq(instructionVocabularyChanges.stableId, parsed.data.stableId)).limit(1);
  if (!baseline || !row) return Response.json({ error: 'Publication Conflict no longer exists' }, { status: 409 });
  const operation = parseStoredInstructionVocabularyChange(row);
  if (operation.action === 'create') return Response.json({ error: 'A colliding created identity cannot be kept locally' }, { status: 409 });
  const current = baseline.definitions.find((definition) => definition.stableId === operation.stableId);
  if (!current) return Response.json({ error: 'Published definition is unavailable' }, { status: 409 });
  const resolved = instructionVocabularyOperationSchema.safeParse({
    ...operation,
    baselineVersion: baseline.version,
    baselineDefinition: current,
  });
  if (!resolved.success) return Response.json({ error: 'The published lifecycle no longer permits this local operation' }, { status: 409 });
  const stored = storeInstructionVocabularyOperation(resolved.data);
  await db.update(instructionVocabularyChanges).set(stored)
    .where(eq(instructionVocabularyChanges.stableId, stored.stableId));
  return Response.json({ status: 'resolved', resolution: 'keep-local' });
};

async function latestBaseline() {
  const [row] = await db.select().from(instructionVocabularyBaselines)
    .orderBy(desc(instructionVocabularyBaselines.pulledAt), desc(instructionVocabularyBaselines.id)).limit(1);
  return row ? parseInstructionVocabularySnapshot(JSON.parse(row.snapshotJson)) : null;
}

async function stagedChangeCount() {
  const [result] = await db.select({ count: count() }).from(instructionVocabularyChanges);
  return result.count;
}

function invalidOperationResponse() {
  return Response.json({ error: 'Invalid Instruction Vocabulary Change Set operation' }, { status: 400 });
}
