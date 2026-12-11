import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import type { ExerciseMediaSnapshot } from '../../../../src/lib/mediaModel';
import { exerciseMediaCompositionSchema } from '../../../../src/lib/exerciseMediaComposition';

/**
 * Staging one Exercise Media association from outside the Library (ADR 0012):
 * the association joins the Library Change Set and reaches clients only when
 * the Library is published. Same composition rules as the Exercise media
 * drawer and `LibraryManager.stageExerciseMedia`, which this does not replace.
 */

export type AssociableMediaAsset = Pick<MediaCatalogueItem, 'stableId' | 'associationUrl' | 'mediaType'>;

/** The Primary Demo comes first; order is explicit and contiguous. */
export function normalizeExerciseMediaOrder(items: ExerciseMediaSnapshot[]): ExerciseMediaSnapshot[] {
  return items.map((item, index) => ({ ...item, isPrimary: index === 0, displayOrder: index }));
}

/**
 * Append a Managed Media Asset to an Exercise's composition. It becomes the
 * Primary Demo only when the Exercise has no media; otherwise it is
 * Supplemental Media at the end.
 */
export function composeWithManagedAsset(current: ExerciseMediaSnapshot[], asset: AssociableMediaAsset, attachmentStableId: string): ExerciseMediaSnapshot[] {
  if (!asset.associationUrl) throw new Error('This Media Asset is not Association-Ready.');
  const ordered = [...current].sort((left, right) => left.displayOrder - right.displayOrder);
  if (ordered.some((item) => item.mediaAssetStableId === asset.stableId)) return normalizeExerciseMediaOrder(ordered);
  return normalizeExerciseMediaOrder([...ordered, {
    stableId: attachmentStableId,
    mediaAssetStableId: asset.stableId,
    url: asset.associationUrl,
    mediaType: asset.mediaType,
    isPrimary: ordered.length === 0,
    displayOrder: ordered.length,
    caption: null,
    accessibilityDescription: null,
    thumbnail: null,
  }]);
}

export function exerciseMediaChangeOperation(
  exercise: { stableId: string; baselineMedia: ExerciseMediaSnapshot[] },
  composition: ExerciseMediaSnapshot[],
  baselineVersion: string,
) {
  return {
    stableId: exercise.stableId,
    field: 'exerciseMedia' as const,
    baselineValue: JSON.stringify(exercise.baselineMedia),
    proposedValue: JSON.stringify(composition),
    baselineVersion,
  };
}

type LibraryExerciseDetail = {
  stableId: string;
  name: string;
  media: ExerciseMediaSnapshot[];
  baselineMedia: ExerciseMediaSnapshot[];
  isDraft?: boolean;
};

export type StageAssociationResult = { status: 'staged' | 'already-attached'; exerciseName: string };

/**
 * Read the Exercise's current working composition (baseline plus anything
 * already staged), append the asset, validate, and stage the result.
 */
export async function stageExerciseMediaAssociation({
  exerciseStableId,
  asset,
  uuid = () => crypto.randomUUID(),
  fetchImpl = fetch,
}: {
  exerciseStableId: string;
  asset: AssociableMediaAsset;
  uuid?: () => string;
  fetchImpl?: typeof fetch;
}): Promise<StageAssociationResult> {
  const response = await fetchImpl(`/api/library-exercise?stableId=${encodeURIComponent(exerciseStableId)}`);
  const payload = await response.json().catch(() => ({})) as { error?: string; baselineVersion?: string; exercise?: LibraryExerciseDetail };
  if (!response.ok || !payload.exercise) throw new Error(payload.error || 'Could not load the Exercise to stage this association.');
  const exercise = payload.exercise;
  if (exercise.isDraft) throw new Error('Attach media to a draft Exercise from the Library.');
  if (!payload.baselineVersion) throw new Error('Pull a Library Baseline before staging media.');
  if (exercise.media.some((item) => item.mediaAssetStableId === asset.stableId)) return { status: 'already-attached', exerciseName: exercise.name };

  const composition = composeWithManagedAsset(exercise.media, asset, `exercise-media:${uuid()}`);
  const valid = exerciseMediaCompositionSchema.safeParse(composition);
  if (!valid.success) throw new Error(valid.error.issues[0]?.message || 'The Exercise Media composition is invalid.');

  const staged = await fetchImpl('/api/library-changes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operations: [exerciseMediaChangeOperation(exercise, composition, payload.baselineVersion)] }),
  });
  if (!staged.ok) throw new Error('Exercise Media could not be staged.');
  return { status: 'staged', exerciseName: exercise.name };
}
