import { and, desc, eq } from 'drizzle-orm';
import type { ExerciseMediaSnapshot } from '../../../../src/lib/mediaModel';
import { replaceMediaIdentityInComposition } from '../../../../src/lib/mediaLifecycle';
import { db as defaultDb } from '../db';
import { libraryBaselines, libraryChangeFields, libraryDraftExercises } from '../db/schema';
import { parseLibraryBaselineSnapshot } from './libraryBaseline';

export interface MediaReplacementTarget {
  key: string;
  exerciseStableId: string;
  exerciseName: string;
  kind: 'published-or-staged' | 'exercise-draft';
  occurrences: number;
}

export async function mediaReplacementTargets(oldStableId: string, database = defaultDb): Promise<MediaReplacementTarget[]> {
  const state = await replacementState(database);
  const targets: MediaReplacementTarget[] = [];
  for (const exercise of state.baseline?.exercises || []) {
    const composition = stagedComposition(exercise.stableId, exercise.media, state.changes);
    const occurrences = countCompositionReferences(composition, oldStableId);
    if (occurrences) targets.push({ key: `exercise:${exercise.stableId}`, exerciseStableId: exercise.stableId, exerciseName: exercise.canonicalName, kind: 'published-or-staged', occurrences });
  }
  for (const draft of state.drafts) {
    const composition = parseComposition(draft.mediaJson);
    const occurrences = countCompositionReferences(composition, oldStableId);
    if (occurrences) targets.push({ key: `draft:${draft.stableId}`, exerciseStableId: draft.stableId, exerciseName: draft.canonicalName || 'New Exercise draft', kind: 'exercise-draft', occurrences });
  }
  return targets;
}

export async function stageMediaReplacement(input: {
  oldStableId: string;
  newStableId: string;
  newUrl: string;
  newMediaType: string;
  selectedTargetKeys: string[];
}, database = defaultDb) {
  const state = await replacementState(database);
  if (!state.baseline) throw new Error('Pull a Library Baseline before staging replacement associations');
  const selected = new Set(input.selectedTargetKeys);
  const changedAt = Math.floor(Date.now() / 1000);
  database.transaction((transaction) => {
    for (const exercise of state.baseline!.exercises) {
      if (!selected.has(`exercise:${exercise.stableId}`)) continue;
      const current = stagedComposition(exercise.stableId, exercise.media, state.changes);
      const proposed = replaceMediaIdentityInComposition(current, input);
      transaction.delete(libraryChangeFields).where(and(eq(libraryChangeFields.stableId, exercise.stableId), eq(libraryChangeFields.field, 'primaryDemo'))).run();
      transaction.insert(libraryChangeFields).values({
        stableId: exercise.stableId,
        field: 'exerciseMedia',
        baselineValue: JSON.stringify(exercise.media),
        proposedValue: JSON.stringify(proposed),
        baselineVersion: state.baseline!.version,
        updatedAt: changedAt,
      }).onConflictDoUpdate({
        target: [libraryChangeFields.stableId, libraryChangeFields.field],
        set: { baselineValue: JSON.stringify(exercise.media), proposedValue: JSON.stringify(proposed), baselineVersion: state.baseline!.version, updatedAt: changedAt },
      }).run();
    }
    for (const draft of state.drafts) {
      if (!selected.has(`draft:${draft.stableId}`)) continue;
      const proposed = replaceMediaIdentityInComposition(parseComposition(draft.mediaJson), input);
      const primary = proposed[0] || null;
      transaction.update(libraryDraftExercises).set({
        mediaJson: JSON.stringify(proposed),
        primaryDemoUrl: primary?.url || null,
        primaryDemoMediaAssetStableId: primary?.mediaAssetStableId || null,
        primaryDemoThumbnailTimeSeconds: primary?.thumbnail?.timeSeconds ?? null,
        updatedAt: changedAt,
      }).where(eq(libraryDraftExercises.stableId, draft.stableId)).run();
    }
  });
  const remainingTargets = await mediaReplacementTargets(input.oldStableId, database);
  return { stagedTargetCount: selected.size, remainingTargets };
}

async function replacementState(database: typeof defaultDb) {
  const [baselineRow] = await database.select().from(libraryBaselines).orderBy(desc(libraryBaselines.pulledAt)).limit(1);
  const [changes, drafts] = await Promise.all([
    database.select().from(libraryChangeFields),
    database.select().from(libraryDraftExercises),
  ]);
  return { baseline: baselineRow ? parseLibraryBaselineSnapshot(JSON.parse(baselineRow.snapshotJson)) : null, changes, drafts };
}

function stagedComposition(stableId: string, baseline: ExerciseMediaSnapshot[], changes: Array<typeof libraryChangeFields.$inferSelect>) {
  const composition = changes.find((change) => change.stableId === stableId && change.field === 'exerciseMedia');
  if (composition?.proposedValue) return parseComposition(composition.proposedValue);
  const primary = changes.find((change) => change.stableId === stableId && change.field === 'primaryDemo');
  if (!primary) return baseline;
  return baseline.map((media) => media.isPrimary ? {
    ...media,
    url: primary.proposedValue || media.url,
    mediaAssetStableId: primary.proposedMediaAssetStableId ?? media.mediaAssetStableId,
    thumbnail: primary.proposedThumbnailTimeSeconds === null ? null : primary.proposedThumbnailTimeSeconds === undefined ? media.thumbnail : { mediaAssetStableId: null, timeSeconds: primary.proposedThumbnailTimeSeconds },
  } : media);
}

function parseComposition(value: string): ExerciseMediaSnapshot[] {
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed as ExerciseMediaSnapshot[] : []; } catch { return []; }
}

function countCompositionReferences(composition: ExerciseMediaSnapshot[], stableId: string) {
  return composition.reduce((count, media) => count + Number(media.mediaAssetStableId === stableId) + Number(media.thumbnail?.mediaAssetStableId === stableId), 0);
}
