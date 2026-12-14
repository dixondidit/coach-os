export const prerender = false;

import type { APIRoute } from 'astro';
import { z } from 'zod';
import { serializeAnatomyDemo, type AnatomyDemoSpec } from '../../../../../src/lib/anatomyDemo';
import { db } from '../../db';
import { libraryChangeFields } from '../../db/schema';
import { libraryChangeOperationSchema, type LibraryChangeOperation } from '../../lib/libraryChange';
import { coachGuides } from '../../lib/coachConfig';
import { fetchLibrarySnapshot, libraryServiceHeaders } from '../../lib/libraryApi';
import { saveLibraryBaseline } from '../../lib/libraryBaselineStore';
import { productionValueForChange } from '../../lib/libraryRebase';
import { readJsonBody } from '../../lib/apiRequest';

export const GET: APIRoute = async ({ url }) => {
  const libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!libraryApiUrl) return Response.json({ error: 'Library API is not configured' }, { status: 503 });
  const parsedQuery = z.object({ id: z.string().uuid().optional() }).strict().safeParse(Object.fromEntries(url.searchParams));
  if (!parsedQuery.success) return Response.json({ error: 'Invalid publication query' }, { status: 400 });
  const target = new URL('/api/admin/library/publications', libraryApiUrl);
  target.search = url.search;
  try {
    const response = await fetch(target, { headers: libraryServiceHeaders(), redirect: 'error' });
    return new Response(response.body, { status: response.status, headers: { 'Content-Type': 'application/json' } });
  } catch { return Response.json({ error: 'Publication history request failed' }, { status: 502 }); }
};

export const POST: APIRoute = async ({ request }) => {
  coachGuides();
  const parsed = z.object({ publicationId: z.string().uuid() }).strict().safeParse(await readJsonBody(request));
  if (!parsed.success) return Response.json({ error: 'Invalid Publication Record' }, { status: 400 });
  const libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!libraryApiUrl) return Response.json({ error: 'Library API is not configured' }, { status: 503 });
  const recordUrl = new URL('/api/admin/library/publications', libraryApiUrl);
  recordUrl.searchParams.set('id', parsed.data.publicationId);
  const [recordResponse, snapshot] = await Promise.all([
    fetch(recordUrl, { headers: libraryServiceHeaders(), redirect: 'error' }),
    fetchLibrarySnapshot(libraryApiUrl).catch(() => null),
  ]);
  if (!recordResponse.ok || !snapshot) return Response.json({ error: 'Publication reversal readback failed' }, { status: 502 });
  const recordPayload = await recordResponse.json() as { publications: PublicationRecord[] };
  const record = recordPayload.publications[0];
  if (!record) return Response.json({ error: 'Publication Record not found' }, { status: 404 });
  let inverse: LibraryChangeOperation[];
  try { inverse = inverseOperations(record, snapshot.version); }
  catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'Publication cannot be reversed safely' }, { status: 409 }); }
  for (const operation of inverse) {
    const current = productionValueForChange(snapshot, operation);
    if (current === undefined || current !== operation.baselineValue) return Response.json({ error: 'Newer production data blocks this reversal', code: 'publication_conflict' }, { status: 409 });
    if (operation.field === 'primaryDemo'
      && operation.baselineMediaAssetStableId !== undefined
      && (snapshot.exercises.find((exercise) => exercise.stableId === operation.stableId)?.primaryDemo?.mediaAssetStableId || null) !== operation.baselineMediaAssetStableId) {
      return Response.json({ error: 'Newer production Media Asset data blocks this reversal', code: 'publication_conflict' }, { status: 409 });
    }
    if (operation.field === 'primaryDemo'
      && operation.baselineThumbnailTimeSeconds !== undefined
      && (snapshot.exercises.find((exercise) => exercise.stableId === operation.stableId)?.primaryDemo?.thumbnail?.timeSeconds ?? null) !== operation.baselineThumbnailTimeSeconds) {
      return Response.json({ error: 'Newer production Thumbnail Selection data blocks this reversal', code: 'publication_conflict' }, { status: 409 });
    }
  }
  const existingChanges = await db.select().from(libraryChangeFields);
  const collisions = inverse.filter((operation) => existingChanges.some((existing) => existing.stableId === operation.stableId && existing.field === operation.field));
  if (collisions.length > 0) return Response.json({ error: 'Existing local work blocks this reversal', code: 'local_change_conflict' }, { status: 409 });
  const pulledAt = Date.now();
  db.transaction((transaction) => {
    saveLibraryBaseline(transaction, snapshot, pulledAt);
    for (const operation of inverse) transaction.insert(libraryChangeFields).values(operation).run();
  });
  return Response.json({ status: 'staged', count: inverse.length });
};

type PublicationRecord = { operationsJson: string; beforeJson: string; afterJson: string };
type AuditValue = { stableId: string; field: string; value: unknown; mediaAssetStableId?: string | null; thumbnailTimeSeconds?: number | null };

function inverseOperations(record: PublicationRecord, baselineVersion: string): LibraryChangeOperation[] {
  const operations = JSON.parse(record.operationsJson) as Array<{ stableId: string; field: string; proposedValue?: { action?: string; subjectStableId?: string; otherStableId?: string; evidenceFingerprint?: string } }>;
  const before = JSON.parse(record.beforeJson) as AuditValue[];
  const after = JSON.parse(record.afterJson) as AuditValue[];
  return operations.map((operation, index) => {
    const beforeValue = before[index]?.value;
    const afterValue = after[index]?.value;
    if (operation.field === 'primaryDemo') return libraryChangeOperationSchema.parse({ stableId: operation.stableId, field: operation.field, baselineValue: afterValue, proposedValue: beforeValue, baselineMediaAssetStableId: after[index]?.mediaAssetStableId, proposedMediaAssetStableId: before[index]?.mediaAssetStableId, baselineThumbnailTimeSeconds: after[index]?.thumbnailTimeSeconds ?? null, proposedThumbnailTimeSeconds: before[index]?.thumbnailTimeSeconds ?? null, baselineVersion });
    if (operation.field === 'exerciseMedia') return libraryChangeOperationSchema.parse({ stableId: operation.stableId, field: operation.field, baselineValue: JSON.stringify(afterValue), proposedValue: JSON.stringify(beforeValue), baselineVersion });
    if (operation.field === 'anatomyDemo') return libraryChangeOperationSchema.parse({ stableId: operation.stableId, field: 'anatomyDemo', baselineValue: serializeAnatomyDemo((afterValue ?? null) as AnatomyDemoSpec | null), proposedValue: serializeAnatomyDemo((beforeValue ?? null) as AnatomyDemoSpec | null), baselineVersion });
    if (['canonicalName', 'tags', 'modalities', 'guides'].includes(operation.field)) return libraryChangeOperationSchema.parse({ stableId: operation.stableId, field: operation.field, baselineValue: afterValue, proposedValue: beforeValue, baselineVersion });
    if (operation.field === 'lifecycle') return libraryChangeOperationSchema.parse({ stableId: operation.stableId, field: 'lifecycle', baselineValue: String(afterValue), proposedValue: String(beforeValue), baselineVersion });
    if (operation.field === 'newExercise') return libraryChangeOperationSchema.parse({ stableId: operation.stableId, field: 'lifecycle', baselineValue: 'true', proposedValue: 'false', baselineVersion });
    throw new Error(`Reversal for ${operation.field} requires manual review`);
  });
}
