export const prerender = false;

import type { APIRoute } from 'astro';
import { z } from 'zod';
import { db } from '../../db';
import { instructionVocabularyBaselines, instructionVocabularyChanges } from '../../db/schema';
import { readJsonBody } from '../../lib/apiRequest';
import { instructionVocabularyReversalRequestSchema } from '../../../../../src/lib/instructionVocabulary';
import {
  instructionVocabularyOperationSchema,
  storeInstructionVocabularyOperation,
} from '../../lib/instructionVocabulary';
import {
  fetchInstructionVocabularySnapshot,
  instructionVocabularyProductionPath,
  instructionVocabularyServiceHeaders,
} from '../../lib/instructionVocabularyApi';

const reversalReadySchema = z.object({
  status: z.literal('reversal-ready'),
  publicationId: z.string().uuid(),
  baselineVersion: z.string().trim().min(1),
  operations: z.array(instructionVocabularyOperationSchema).min(1).max(100),
}).strict().superRefine(({ baselineVersion, operations }, context) => {
  if (new Set(operations.map((operation) => operation.stableId)).size !== operations.length) {
    context.addIssue({ code: 'custom', message: 'A reversal can contain each Instruction Marker only once' });
  }
  if (operations.some((operation) => operation.baselineVersion !== baselineVersion)) {
    context.addIssue({ code: 'custom', message: 'Reversal operations must share the returned baseline version' });
  }
});

export const GET: APIRoute = async ({ url }) => {
  const parsed = z.object({ id: z.string().uuid().optional() }).strict().safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) return Response.json({ error: 'Invalid Instruction Vocabulary publication query' }, { status: 400 });
  const libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!libraryApiUrl) return Response.json({ error: 'Instruction Vocabulary API is not configured' }, { status: 503 });
  const target = new URL(`${instructionVocabularyProductionPath}/publications`, libraryApiUrl);
  target.search = url.search;
  try {
    const response = await fetch(target, { headers: instructionVocabularyServiceHeaders(), redirect: 'error' });
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': 'application/json' } });
  } catch {
    return Response.json({ error: 'Instruction Vocabulary publication history request failed' }, { status: 502 });
  }
};

export const POST: APIRoute = async ({ request }) => {
  const parsed = instructionVocabularyReversalRequestSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return Response.json({ error: 'Invalid Instruction Vocabulary Publication Record' }, { status: 400 });
  const libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!libraryApiUrl) return Response.json({ error: 'Instruction Vocabulary API is not configured' }, { status: 503 });

  let response: Response;
  try {
    response = await fetch(new URL(`${instructionVocabularyProductionPath}/publications`, libraryApiUrl), {
      method: 'POST',
      headers: instructionVocabularyServiceHeaders(),
      body: JSON.stringify(parsed.data),
      redirect: 'error',
    });
  } catch {
    return Response.json({ error: 'Instruction Vocabulary reversal request failed' }, { status: 502 });
  }
  const payload = await response.json().catch(() => ({})) as { error?: string; code?: string };
  if (!response.ok) return Response.json({ error: payload.error || 'Instruction Vocabulary reversal request failed', ...(payload.code ? { code: payload.code } : {}) }, { status: response.status });
  const reversal = reversalReadySchema.safeParse(payload);
  if (!reversal.success) return Response.json({ error: 'Instruction Vocabulary reversal returned an invalid operation set' }, { status: 502 });

  const existing = await db.select().from(instructionVocabularyChanges);
  if (reversal.data.operations.some((operation) => existing.some((row) => row.stableId === operation.stableId))) {
    return Response.json({ error: 'Existing local Instruction Vocabulary work blocks this reversal', code: 'local_change_conflict' }, { status: 409 });
  }

  let snapshot;
  try {
    snapshot = await fetchInstructionVocabularySnapshot(libraryApiUrl);
  } catch {
    return Response.json({ error: 'Instruction Vocabulary reversal readback failed' }, { status: 502 });
  }
  if (snapshot.version !== reversal.data.baselineVersion) {
    return Response.json({ error: 'Newer production data blocks this reversal', code: 'publication_conflict' }, { status: 409 });
  }

  const pulledAt = Date.now();
  const changedAt = Math.floor(pulledAt / 1_000);
  db.transaction((transaction) => {
    transaction.insert(instructionVocabularyBaselines).values({
      version: snapshot.version,
      snapshotJson: JSON.stringify(snapshot),
      pulledAt,
    }).onConflictDoUpdate({
      target: instructionVocabularyBaselines.version,
      set: { snapshotJson: JSON.stringify(snapshot), pulledAt },
    }).run();
    for (const operation of reversal.data.operations) {
      transaction.insert(instructionVocabularyChanges).values({
        ...storeInstructionVocabularyOperation(operation),
        updatedAt: changedAt,
      }).run();
    }
  });
  return Response.json({ status: 'staged', count: reversal.data.operations.length });
};
