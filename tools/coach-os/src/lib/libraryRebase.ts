import { serializeAnatomyDemo } from '../../../../src/lib/anatomyDemo';
import type { LibraryBaselineSnapshot } from './libraryBaseline';
import type { LibraryChangeOperation } from './libraryChange';
import { deserializeVocabularyDecision } from '../../../../src/lib/libraryVocabularyModel';
import { duplicateEvidenceFingerprint } from '../../../../src/lib/libraryQuality';
import { normalizePrescriptionName } from '../../../../src/lib/prescriptionResolution';

export function rebaseLibraryChange(snapshot: LibraryBaselineSnapshot, change: LibraryChangeOperation) {
  const productionValue = productionValueForChange(snapshot, change);
  const productionMediaAssetStableId = change.field === 'primaryDemo'
    ? snapshot.exercises.find((exercise) => exercise.stableId === change.stableId)?.primaryDemo?.mediaAssetStableId || null
    : undefined;
  const mediaConflict = change.field === 'primaryDemo'
    && change.baselineMediaAssetStableId !== undefined
    && productionMediaAssetStableId !== change.baselineMediaAssetStableId;
  const productionThumbnailTimeSeconds = change.field === 'primaryDemo'
    ? snapshot.exercises.find((exercise) => exercise.stableId === change.stableId)?.primaryDemo?.thumbnail?.timeSeconds ?? null
    : undefined;
  const thumbnailConflict = change.field === 'primaryDemo'
    && change.baselineThumbnailTimeSeconds !== undefined
    && productionThumbnailTimeSeconds !== change.baselineThumbnailTimeSeconds;
  const conflict = mediaConflict || thumbnailConflict || (productionValue !== undefined && productionValue !== change.baselineValue);
  return {
    conflict,
    baselineValue: conflict || productionValue === undefined ? change.baselineValue : productionValue,
    baselineMediaAssetStableId: conflict || change.field !== 'primaryDemo' || change.baselineMediaAssetStableId === undefined
      ? change.field === 'primaryDemo' ? change.baselineMediaAssetStableId : undefined
      : productionMediaAssetStableId,
    baselineThumbnailTimeSeconds: conflict || change.field !== 'primaryDemo' || change.baselineThumbnailTimeSeconds === undefined
      ? change.field === 'primaryDemo' ? change.baselineThumbnailTimeSeconds : undefined
      : productionThumbnailTimeSeconds,
    baselineVersion: conflict ? change.baselineVersion : snapshot.version,
  };
}

export function productionValueForChange(snapshot: LibraryBaselineSnapshot, change: LibraryChangeOperation): string | null | undefined {
  if (change.field === 'newExercise') return snapshot.exercises.some((exercise) => exercise.stableId === change.stableId) ? 'Exercise identity already exists' : null;
  if (change.field === 'resolution') return snapshot.resolutions.find((resolution) => resolution.id === change.stableId)?.detailsJson || null;
  if (change.field === 'exerciseMerge') {
    const decision = JSON.parse(change.proposedValue) as { survivorStableId: string; losingStableId: string };
    const survivor = snapshot.exercises.find((exercise) => exercise.stableId === decision.survivorStableId);
    const losing = snapshot.exercises.find((exercise) => exercise.stableId === decision.losingStableId);
    return survivor && losing ? duplicateEvidenceFingerprint(survivor, losing) : null;
  }
  if (change.field === 'prescriptionResolution') {
    const decision = JSON.parse(change.proposedValue) as { unresolvedName: string };
    const unresolved = snapshot.unresolvedPrescriptions.find((item) => normalizePrescriptionName(item.name) === normalizePrescriptionName(decision.unresolvedName));
    return unresolved ? JSON.stringify(unresolved.occurrences) : null;
  }
  if (change.field === 'vocabulary') {
    const decision = deserializeVocabularyDecision(change.proposedValue);
    if (decision.action === 'create') return null;
    const term = snapshot.vocabulary.find((candidate) => candidate.stableId === change.stableId);
    return term ? JSON.stringify(term) : undefined;
  }
  const exercise = snapshot.exercises.find((candidate) => candidate.stableId === change.stableId);
  if (!exercise) return undefined;
  if (change.field === 'canonicalName') return exercise.canonicalName;
  if (change.field === 'exerciseMedia') return JSON.stringify(exercise.media);
  if (change.field === 'primaryDemo') return exercise.primaryDemo?.url || null;
  if (change.field === 'tags') return JSON.stringify(exercise.tags.map((term) => term.stableId));
  if (change.field === 'modalities') return JSON.stringify(exercise.modalities.map((term) => term.stableId));
  if (change.field === 'guides') return JSON.stringify(exercise.guides);
  if (change.field === 'anatomyDemo') return serializeAnatomyDemo(exercise.anatomyDemo ?? null);
  if (change.field === 'lifecycle') return String(exercise.isActive);
  return undefined;
}
