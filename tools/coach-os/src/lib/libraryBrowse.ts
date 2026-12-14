import type { AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import type { LibraryCardExercise } from '../components/ExerciseLibraryCard';
import { legacyExerciseMediaSnapshot, type ExerciseMediaSnapshot } from '../../../../src/lib/mediaModel';

/**
 * The Library browser deliberately carries only the facts needed to search,
 * filter, score and render a tile.  In particular, it does not contain the
 * editor's full media composition or its baseline composition.
 */
export type LibraryBrowseExercise = Omit<LibraryCardExercise,
  | 'committedName'
  | 'baselineName'
  | 'tags'
  | 'committedDemoUrl'
  | 'baselineDemoUrl'
  | 'primaryDemoMediaAssetStableId'
  | 'committedMediaAssetStableId'
  | 'baselineMediaAssetStableId'
  | 'primaryDemoThumbnailTimeSeconds'
  | 'committedThumbnailTimeSeconds'
  | 'baselineThumbnailTimeSeconds'
  | 'primaryDemoTitle'
  | 'media'
  | 'baselineMedia'
  | 'baselineAnatomyDemo'
  | 'baselineMalformedLegacyFields'
> & {
  primaryDemo: ExerciseMediaSnapshot | null;
  anatomyDemo?: AnatomyDemoSpec | null;
};

export function toLibraryBrowseExercise(exercise: LibraryCardExercise): LibraryBrowseExercise {
  const sourcePrimary = exercise.media.find((item) => item.isPrimary) || exercise.media[0]
    || (exercise.default_demo_url ? legacyExerciseMediaSnapshot(`exercise-media:working:${exercise.stableId}`, exercise.default_demo_url) : null);
  const primary = sourcePrimary ? {
    stableId: sourcePrimary.stableId,
    mediaAssetStableId: exercise.primaryDemoMediaAssetStableId,
    url: sourcePrimary.url,
    mediaType: sourcePrimary.mediaType,
    isPrimary: true,
    displayOrder: 0,
    caption: null,
    accessibilityDescription: null,
    thumbnail: exercise.primaryDemoThumbnailTimeSeconds === null
      ? sourcePrimary.thumbnail ? { mediaAssetStableId: sourcePrimary.thumbnail.mediaAssetStableId, timeSeconds: sourcePrimary.thumbnail.timeSeconds } : null
      : { mediaAssetStableId: sourcePrimary.thumbnail?.mediaAssetStableId || null, timeSeconds: exercise.primaryDemoThumbnailTimeSeconds },
  } satisfies ExerciseMediaSnapshot : null;
  return {
    id: exercise.id,
    stableId: exercise.stableId,
    name: exercise.name,
    tagTerms: exercise.tagTerms,
    baselineTagIds: exercise.baselineTagIds,
    modality: exercise.modality,
    modalityTerms: exercise.modalityTerms,
    baselineModalityIds: exercise.baselineModalityIds,
    guides: exercise.guides,
    baselineGuides: exercise.baselineGuides,
    anatomyDemo: exercise.anatomyDemo ?? null,
    ...(exercise.primaryDemoSpokenInstruction ? { primaryDemoSpokenInstruction: true } : {}),
    default_demo_url: exercise.default_demo_url,
    primaryDemo: primary,
    isActive: exercise.isActive,
    baselineIsActive: exercise.baselineIsActive,
    historicalPrescriptionCount: exercise.historicalPrescriptionCount,
    directAssignmentCount: exercise.directAssignmentCount,
    aliasCount: exercise.aliasCount,
    aliases: exercise.aliases,
    malformedLegacyFields: exercise.malformedLegacyFields,
    isDraft: exercise.isDraft,
  };
}
