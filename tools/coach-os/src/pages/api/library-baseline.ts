export const prerender = false;

import type { APIRoute } from 'astro';
import { db } from '../../db';
import { libraryChangeFields } from '../../db/schema';
import { fetchLibrarySnapshot, libraryApiErrorResponse } from '../../lib/libraryApi';
import type { LibraryBaselineSnapshot } from '../../lib/libraryBaseline';
import { saveLibraryBaseline } from '../../lib/libraryBaselineStore';
import { parseStoredLibraryChange } from '../../lib/libraryChange';
import { rebaseLibraryChange } from '../../lib/libraryRebase';
import { and, eq } from 'drizzle-orm';

export const POST: APIRoute = async () => {
  let snapshot: LibraryBaselineSnapshot;

  try {
    snapshot = await fetchLibrarySnapshot();
  } catch (error) {
    return libraryApiErrorResponse(error, 'Library API request failed');
  }

  try {
    const pulledAt = Date.now();

    const changes = (await db.select().from(libraryChangeFields)).map(parseStoredLibraryChange);
    let conflicts = 0;
    db.transaction((transaction) => {
      saveLibraryBaseline(transaction, snapshot, pulledAt);
      for (const change of changes) {
        const rebased = rebaseLibraryChange(snapshot, change);
        if (rebased.conflict) conflicts += 1;
        transaction.update(libraryChangeFields).set({ baselineVersion: rebased.baselineVersion, baselineValue: rebased.baselineValue, baselineMediaAssetStableId: rebased.baselineMediaAssetStableId, baselineThumbnailTimeSeconds: rebased.baselineThumbnailTimeSeconds }).where(and(eq(libraryChangeFields.stableId, change.stableId), eq(libraryChangeFields.field, change.field))).run();
      }
    });

    return Response.json({ version: snapshot.version, conflicts });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Library baseline pull failed' }, { status: 502 });
  }
};
