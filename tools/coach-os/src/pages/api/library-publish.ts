export const prerender = false;

import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { db } from '../../db';
import { libraryChangeFields, libraryPublicationRecovery } from '../../db/schema';
import { libraryChangeOperationSchema, parseStoredLibraryChange } from '../../lib/libraryChange';
import { coachGuides } from '../../lib/coachConfig';
import { parseLibraryBaselineSnapshot } from '../../lib/libraryBaseline';
import { libraryServiceHeaders } from '../../lib/libraryApi';
import { readJsonBody } from '../../lib/apiRequest';
import { z } from 'zod';
import { publicationDependencyClosure } from '../../lib/publicationBatch';
import { reconcileLibraryPublication, sameOperation, productionOperation, publicationRecoveryActivity } from '../../lib/libraryPublicationRecovery';

export const POST: APIRoute = async ({ request }) => {
  coachGuides();
  if (db.select().from(libraryPublicationRecovery).get()) return Response.json({ status: 'published-refresh-needed', error: 'A previous publication needs recovery before publishing again.' }, { status: 502 });
  const parsed = z.union([libraryChangeOperationSchema, z.object({ operations: z.array(libraryChangeOperationSchema).min(1).max(500) }).strict()]).safeParse(await readJsonBody(request));
  if (!parsed.success) return Response.json({ error: 'Invalid publication operation' }, { status: 400 });
  const requestedOperations = 'operations' in parsed.data ? parsed.data.operations : [parsed.data];
  const allStaged = (await db.select().from(libraryChangeFields)).map(parseStoredLibraryChange);
  const stagedByKey = new Map(allStaged.map((operation) => [`${operation.stableId}:${operation.field}`, operation]));
  const selectedStoredOperations = requestedOperations.map((requested) => stagedByKey.get(`${requested.stableId}:${requested.field}`)).filter((operation): operation is typeof allStaged[number] => Boolean(operation));
  if (selectedStoredOperations.length !== requestedOperations.length || requestedOperations.some((requested, index) => !sameOperation(requested, selectedStoredOperations[index]))) {
    return Response.json({ error: 'Publication Batch must match the staged Library Change Set' }, { status: 409 });
  }
  const { operations } = publicationDependencyClosure(allStaged, selectedStoredOperations);

  const libraryApiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!libraryApiUrl) return Response.json({ error: 'Library API is not configured' }, { status: 503 });

  try {
    db.insert(libraryPublicationRecovery).values({ id: 1, operationsJson: JSON.stringify(operations), createdAt: Date.now() }).run();
  } catch { return Response.json({ status: 'published-refresh-needed', error: 'A publication is already pending recovery.' }, { status: 502 }); }

  publicationRecoveryActivity.active = true;
  try {
  let response: Response;
  try {
    response = await fetch(new URL('/api/admin/library/publish', libraryApiUrl), {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: {
        'Content-Type': 'application/json',
        ...libraryServiceHeaders(),
      },
      body: JSON.stringify(operations.length === 1 ? productionOperation(operations[0]) : { operations: operations.map(productionOperation) }),
      redirect: 'error',
    });
  } catch {
    return Response.json({ status: 'published-refresh-needed', error: 'Publication outcome is uncertain. Recover before publishing again.' }, { status: 502 });
  }

  const payload = await response.json().catch(() => ({})) as {
    error?: string;
    publicationId?: string;
    snapshot?: unknown;
  };
  if (!response.ok) {
    if (response.status < 500) db.delete(libraryPublicationRecovery).where(eq(libraryPublicationRecovery.id, 1)).run();
    return Response.json({ error: payload.error || 'Publication failed', ...(response.status >= 500 ? { status: 'published-refresh-needed' } : {}) }, { status: response.status >= 500 ? 502 : response.status });
  }
  try {
  if (payload.publicationId) db.update(libraryPublicationRecovery).set({ publicationId: payload.publicationId }).where(eq(libraryPublicationRecovery.id, 1)).run();
    const snapshot = parseLibraryBaselineSnapshot(payload.snapshot);
    const stagedCount = reconcileLibraryPublication(snapshot, operations);
    return Response.json({ status: 'published', publicationId: payload.publicationId, count: stagedCount, version: snapshot.version });
  } catch {
    return Response.json({
      error: 'Publication succeeded but the local baseline could not be updated',
      status: 'published-refresh-needed',
      publicationId: payload.publicationId,
    }, { status: 502 });
  }
  } finally { publicationRecoveryActivity.active = false; }
};
