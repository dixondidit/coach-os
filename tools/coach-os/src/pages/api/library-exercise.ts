export const prerender = false;

import type { APIRoute } from 'astro';
import { desc, eq } from 'drizzle-orm';
import { parseAnatomyDemoJson } from '../../../../../src/lib/anatomyDemo';
import { db } from '../../db';
import { libraryBaselines, libraryChangeFields, libraryDraftExercises } from '../../db/schema';
import { applyStagedLibraryChanges, applyStagedVocabulary, baselineExercises, parseLibraryBaselineSnapshot } from '../../lib/libraryBaseline';

export const GET: APIRoute = async ({ url }) => {
  const stableId = url.searchParams.get('stableId');
  if (!stableId || stableId.length > 200) return detailResponse({ error: 'A valid exercise identity is required.' }, 400);

  const [latestBaseline] = await db.select().from(libraryBaselines).orderBy(desc(libraryBaselines.pulledAt)).limit(1);
  const snapshot = latestBaseline ? parseLibraryBaselineSnapshot(JSON.parse(latestBaseline.snapshotJson)) : undefined;
  const stagedChanges = await db.select().from(libraryChangeFields);
  const vocabulary = snapshot ? applyStagedVocabulary(snapshot.vocabulary, stagedChanges) : [];

  if (snapshot) {
    const sourceExercise = snapshot.exercises.find((exercise) => exercise.stableId === stableId);
    // The cached snapshot remains one JSON blob, but an editor request should
    // not rebuild every media composition merely to open one exercise.
    const exercise = sourceExercise
      ? applyStagedLibraryChanges(baselineExercises({ ...snapshot, exercises: [sourceExercise] }), stagedChanges, vocabulary, snapshot.mediaAssetSpokenInstruction || {})[0]
      : undefined;
    if (exercise) return detailResponse({ baselineVersion: snapshot.version, exercise });
  }

  if (!stableId.startsWith('draft-')) return detailResponse({ error: 'Exercise not found.' }, 404);
  const draft = await db.select().from(libraryDraftExercises).where(eq(libraryDraftExercises.stableId, stableId)).get();
  if (!draft) return detailResponse({ error: 'Exercise not found.' }, 404);
  const resolveTerms = (json: string) => (JSON.parse(json) as string[])
    .map((id) => vocabulary.find((term) => term.stableId === id))
    .filter((term): term is typeof vocabulary[number] => Boolean(term));
  const tagTerms = resolveTerms(draft.tagStableIds);
  const modalityTerms = resolveTerms(draft.modalityStableIds);
  return detailResponse({ baselineVersion: snapshot?.version, exercise: {
    id: -1,
    stableId: draft.stableId,
    name: draft.canonicalName,
    committedName: draft.canonicalName,
    baselineName: '',
    tags: JSON.stringify(tagTerms.map((term) => term.name)),
    tagTerms,
    baselineTagIds: [],
    modality: null,
    modalityTerms,
    baselineModalityIds: [],
    guides: [],
    baselineGuides: [],
    anatomyDemo: parseAnatomyDemoJson(draft.anatomyDemoJson),
    baselineAnatomyDemo: null,
    primaryDemoSpokenInstruction: Boolean(
      draft.primaryDemoMediaAssetStableId && snapshot?.mediaAssetSpokenInstruction?.[draft.primaryDemoMediaAssetStableId],
    ),
    default_demo_url: draft.primaryDemoUrl,
    committedDemoUrl: draft.primaryDemoUrl,
    baselineDemoUrl: null,
    primaryDemoMediaAssetStableId: draft.primaryDemoMediaAssetStableId,
    committedMediaAssetStableId: draft.primaryDemoMediaAssetStableId,
    baselineMediaAssetStableId: null,
    primaryDemoThumbnailTimeSeconds: draft.primaryDemoThumbnailTimeSeconds,
    committedThumbnailTimeSeconds: draft.primaryDemoThumbnailTimeSeconds,
    baselineThumbnailTimeSeconds: null,
    primaryDemoTitle: null,
    media: JSON.parse(draft.mediaJson),
    baselineMedia: [],
    isActive: true,
    baselineIsActive: true,
    historicalPrescriptionCount: 0,
    directAssignmentCount: 0,
    aliasCount: 0,
    aliases: [],
    malformedLegacyFields: [],
    baselineMalformedLegacyFields: [],
    isDraft: true,
  } });
};

function detailResponse(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
