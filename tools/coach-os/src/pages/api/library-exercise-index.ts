export const prerender = false;

import type { APIRoute } from 'astro';
import { desc } from 'drizzle-orm';
import { db } from '../../db';
import { libraryBaselines, libraryChangeFields } from '../../db/schema';
import { applyStagedLibraryChanges, applyStagedVocabulary, baselineExercises, parseLibraryBaselineSnapshot } from '../../lib/libraryBaseline';
import { demoMedia } from '../../lib/dayLedger';
import type { LibraryExerciseIndex, LibraryExerciseIndexEntry } from '../../lib/mediaWalkthroughState';
import { prescriptionMediaFromSnapshot } from '../../lib/planMediaPublication';

/**
 * A compact read of the working Exercise Library (the latest Library Baseline
 * with staged changes applied) for the media walkthrough's Exercise matching:
 * names, aliases, tags and which Media Assets each Exercise shows. The live
 * pane's Show search (#601) reads it too, for each Exercise's primary demo.
 */
export const GET: APIRoute = async () => {
  const [latestBaseline] = await db.select().from(libraryBaselines).orderBy(desc(libraryBaselines.pulledAt)).limit(1);
  if (!latestBaseline) return indexResponse({ version: null, exercises: [] });
  const snapshot = parseLibraryBaselineSnapshot(JSON.parse(latestBaseline.snapshotJson));
  const stagedChanges = await db.select().from(libraryChangeFields);
  const vocabulary = applyStagedVocabulary(snapshot.vocabulary, stagedChanges);
  const exercises = applyStagedLibraryChanges(baselineExercises(snapshot), stagedChanges, vocabulary).map((exercise): LibraryExerciseIndexEntry => ({
    stableId: exercise.stableId,
    canonicalName: exercise.name,
    isActive: exercise.isActive,
    tags: exercise.tagTerms.map((term) => term.name),
    aliases: exercise.aliases,
    media: exercise.media
      .filter((item): item is typeof item & { mediaAssetStableId: string } => Boolean(item.mediaAssetStableId))
      .map((item) => ({ mediaAssetStableId: item.mediaAssetStableId, isPrimary: item.isPrimary })),
    demo: demoMedia({
      exerciseMedia: exercise.media.map((item) => prescriptionMediaFromSnapshot(item, snapshot.mediaAssetTypes, snapshot.mediaAssetSpokenInstruction)),
      ...(exercise.anatomyDemo ? { anatomyDemo: exercise.anatomyDemo } : {}),
    }),
  }));
  return indexResponse({ version: snapshot.version, exercises });
};

function indexResponse(body: LibraryExerciseIndex) {
  return Response.json(body, { headers: { 'Cache-Control': 'private, no-store' } });
}
