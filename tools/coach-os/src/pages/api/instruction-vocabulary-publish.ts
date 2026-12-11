export const prerender = false;

import type { APIRoute } from 'astro';
import { count, eq } from 'drizzle-orm';
import { db } from '../../db';
import { instructionVocabularyBaselines, instructionVocabularyChanges } from '../../db/schema';
import { readJsonBody } from '../../lib/apiRequest';
import { instructionVocabularyPublicationRequestSchema } from '../../../../../src/lib/instructionVocabulary';
import {
  parseInstructionVocabularySnapshot,
  parseStoredInstructionVocabularyChange,
  rebaseInstructionVocabularyOperation,
  sameInstructionVocabularyOperation,
  storeInstructionVocabularyOperation,
} from '../../lib/instructionVocabulary';
import { instructionVocabularyProductionPath, instructionVocabularyServiceHeaders } from '../../lib/instructionVocabularyApi';

export const POST: APIRoute = async ({ request }) => {
  const parsed = instructionVocabularyPublicationRequestSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return Response.json({ error: 'Invalid Instruction Vocabulary publication' }, { status: 400 });

  const staged = (await db.select().from(instructionVocabularyChanges)).map(parseStoredInstructionVocabularyChange);
  const stagedById = new Map(staged.map((operation) => [operation.stableId, operation]));
  const selected = parsed.data.operations.map((operation) => stagedById.get(operation.stableId));
  if (selected.some((operation) => !operation)
    || parsed.data.operations.some((operation, index) => !sameInstructionVocabularyOperation(operation, selected[index]!))) {
    return Response.json({ error: 'Publication must match the staged Instruction Vocabulary Change Set' }, { status: 409 });
  }

  const libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!libraryApiUrl) return Response.json({ error: 'Instruction Vocabulary API is not configured' }, { status: 503 });
  let response: Response;
  try {
    response = await fetch(new URL(`${instructionVocabularyProductionPath}/publish`, libraryApiUrl), {
      method: 'POST',
      headers: instructionVocabularyServiceHeaders(),
      body: JSON.stringify({ operations: parsed.data.operations }),
      redirect: 'error',
    });
  } catch {
    return Response.json({ error: 'Instruction Vocabulary API request failed' }, { status: 502 });
  }
  const payload = await response.json().catch(() => ({})) as { error?: string; code?: string; publicationId?: string; snapshot?: unknown };
  if (!response.ok) return Response.json({ error: payload.error || 'Instruction Vocabulary publication failed', ...(payload.code ? { code: payload.code } : {}) }, { status: response.status });

  let snapshot;
  try {
    snapshot = parseInstructionVocabularySnapshot(payload.snapshot);
  } catch {
    return Response.json({ error: 'Publication succeeded but returned an invalid Instruction Vocabulary snapshot' }, { status: 502 });
  }

  try {
    const selectedIds = new Set(parsed.data.operations.map((operation) => operation.stableId));
    const remainingRows = await db.select().from(instructionVocabularyChanges);
    const pulledAt = Date.now();
    const remainingCount = db.transaction((transaction) => {
      transaction.insert(instructionVocabularyBaselines).values({
        version: snapshot.version,
        snapshotJson: JSON.stringify(snapshot),
        pulledAt,
      }).onConflictDoUpdate({
        target: instructionVocabularyBaselines.version,
        set: { snapshotJson: JSON.stringify(snapshot), pulledAt },
      }).run();
      for (const stableId of selectedIds) {
        transaction.delete(instructionVocabularyChanges).where(eq(instructionVocabularyChanges.stableId, stableId)).run();
      }
      for (const row of remainingRows.filter((candidate) => !selectedIds.has(candidate.stableId))) {
        const rebased = rebaseInstructionVocabularyOperation(snapshot, parseStoredInstructionVocabularyChange(row));
        if (rebased.conflict) continue;
        const stored = storeInstructionVocabularyOperation(rebased.operation);
        transaction.update(instructionVocabularyChanges).set(stored)
          .where(eq(instructionVocabularyChanges.stableId, stored.stableId)).run();
      }
      const [result] = transaction.select({ count: count() }).from(instructionVocabularyChanges).all();
      return result.count;
    });
    return Response.json({
      status: 'published',
      publicationId: payload.publicationId,
      count: remainingCount,
      version: snapshot.version,
    });
  } catch {
    return Response.json({ error: 'Publication succeeded but the local Instruction Vocabulary baseline could not be updated' }, { status: 502 });
  }
};
