import { anatomyDemoSchema, parseAnatomyDemoJson, type AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import type { LibrarySnapshot } from '../../../../src/lib/librarySnapshot';
import { legacyExerciseMediaSnapshot } from '../../../../src/lib/mediaModel';
import { applyVocabularyDecisionToAssignments, applyVocabularyDecisionToTerms, deserializeVocabularyDecision } from '../../../../src/lib/libraryVocabularyModel';
import { stagedGuideSlugs } from './libraryGuideLinks';

export type LibraryBaselineSnapshot = LibrarySnapshot;

export function parseLibraryBaselineSnapshot(value: unknown): LibraryBaselineSnapshot {
  if (!isRecord(value)
    || typeof value.version !== 'string'
    || !Array.isArray(value.exercises)
    || !value.exercises.every(isExercise)
    || !Array.isArray(value.vocabulary)
    || !value.vocabulary.every(isTerm)
    || !Array.isArray(value.unresolvedPrescriptions)
    || !Array.isArray(value.resolutions)
    || !value.resolutions.every(isResolution)) {
    throw new Error('Library API returned an invalid snapshot');
  }

  const snapshot = value as unknown as LibraryBaselineSnapshot;
  return {
    ...snapshot,
    // A deployment older than the Media Asset type map simply has none; every
    // media then composes from its projection, which is today's behaviour.
    mediaAssetTypes: snapshot.mediaAssetTypes || {},
    mediaAssetSpokenInstruction: snapshot.mediaAssetSpokenInstruction || {},
    // A deployment older than the media consequence surfaces no name for it, so
    // every name it does surface is simply undecided and blocks nothing known.
    unresolvedPrescriptions: snapshot.unresolvedPrescriptions.map((prescription) => ({
      ...prescription,
      historicalOnly: prescription.historicalOnly ?? false,
      rawMediaAssetCount: prescription.rawMediaAssetCount ?? 0,
      blockedMediaAssetCount: prescription.blockedMediaAssetCount ?? 0,
    })),
    exercises: snapshot.exercises.map((exercise) => ({
      ...exercise,
      // A deployment older than Guide Links or Anatomy Demos has none to report.
      guides: Array.isArray(exercise.guides) ? exercise.guides : [],
      anatomyDemo: exercise.anatomyDemo ?? null,
      media: Array.isArray(exercise.media)
        ? exercise.media
        : exercise.primaryDemo
          ? [legacyExerciseMediaSnapshot(`exercise-media:legacy:${exercise.stableId}`, exercise.primaryDemo.url)]
          : [],
    })),
  };
}

export function baselineExercises(snapshot: LibraryBaselineSnapshot) {
  return snapshot.exercises.map((exercise) => {
    const primaryMedia = exercise.media.find((item) => item.isPrimary) || exercise.media[0] || null;
    const primaryDemoSpokenInstruction = Boolean(
      primaryMedia?.mediaAssetStableId && snapshot.mediaAssetSpokenInstruction?.[primaryMedia.mediaAssetStableId],
    );
    return {
      id: exercise.sourceId,
      stableId: exercise.stableId,
      name: exercise.canonicalName,
      committedName: exercise.canonicalName,
      baselineName: exercise.canonicalName,
      tags: JSON.stringify(exercise.tags.map((tag) => tag.name)),
      tagTerms: exercise.tags,
      baselineTagIds: exercise.tags.map((term) => term.stableId),
      modality: exercise.modalities[0]?.name || null,
      modalityTerms: exercise.modalities,
      baselineModalityIds: exercise.modalities.map((term) => term.stableId),
      guides: exercise.guides,
      baselineGuides: exercise.guides,
      anatomyDemo: exercise.anatomyDemo ?? null,
      baselineAnatomyDemo: exercise.anatomyDemo ?? null,
      primaryDemoSpokenInstruction,
      default_demo_url: exercise.primaryDemo?.url || null,
      committedDemoUrl: exercise.primaryDemo?.url || null,
      baselineDemoUrl: exercise.primaryDemo?.url || null,
      primaryDemoMediaAssetStableId: exercise.primaryDemo?.mediaAssetStableId || null,
      committedMediaAssetStableId: exercise.primaryDemo?.mediaAssetStableId || null,
      baselineMediaAssetStableId: exercise.primaryDemo?.mediaAssetStableId || null,
      primaryDemoThumbnailTimeSeconds: exercise.primaryDemo?.thumbnail?.timeSeconds ?? null,
      committedThumbnailTimeSeconds: exercise.primaryDemo?.thumbnail?.timeSeconds ?? null,
      baselineThumbnailTimeSeconds: exercise.primaryDemo?.thumbnail?.timeSeconds ?? null,
      primaryDemoTitle: null as string | null,
      media: exercise.media,
      baselineMedia: exercise.media,
      isActive: exercise.isActive,
      baselineIsActive: exercise.isActive,
      historicalPrescriptionCount: exercise.historicalPrescriptionCount,
      directAssignmentCount: exercise.directAssignmentCount,
      aliasCount: exercise.aliases.length,
      aliases: exercise.aliases,
      malformedLegacyFields: exercise.malformedLegacyFields,
      baselineMalformedLegacyFields: exercise.malformedLegacyFields,
    };
  });
}

export function applyStagedVocabulary(vocabulary: LibrarySnapshot['vocabulary'], changes: Array<{ field: string; proposedValue: string | null }>) {
  return changes.filter((change) => change.field === 'vocabulary' && change.proposedValue).reduce((terms, change) => {
    return applyVocabularyDecisionToTerms(terms, deserializeVocabularyDecision(change.proposedValue!));
  }, vocabulary);
}

export function applyStagedLibraryChanges<T extends { stableId: string; name: string; default_demo_url: string | null; primaryDemoMediaAssetStableId: string | null; primaryDemoThumbnailTimeSeconds: number | null; media: LibrarySnapshot['exercises'][number]['media']; baselineMedia: LibrarySnapshot['exercises'][number]['media']; tagTerms: LibrarySnapshot['vocabulary']; modalityTerms: LibrarySnapshot['vocabulary']; guides: string[]; anatomyDemo?: AnatomyDemoSpec | null; primaryDemoSpokenInstruction?: boolean; malformedLegacyFields: Array<'tags' | 'modalities'>; isActive: boolean }>(
  exercises: T[],
  changes: Array<{ stableId: string; field: string; proposedValue: string | null; proposedMediaAssetStableId?: string | null; proposedThumbnailTimeSeconds?: number | null }>,
  vocabulary: LibrarySnapshot['vocabulary'],
  mediaAssetSpokenInstruction: Readonly<Record<string, boolean>> = {},
) {
  const byExercise = new Map(changes.map((change) => [`${change.stableId}:${change.field}`, change.proposedValue]));

  return exercises.map((exercise) => {
    const name = byExercise.has(`${exercise.stableId}:canonicalName`)
      ? byExercise.get(`${exercise.stableId}:canonicalName`)!
      : exercise.name;
    const demoUrl = byExercise.has(`${exercise.stableId}:primaryDemo`)
      ? byExercise.get(`${exercise.stableId}:primaryDemo`)!
      : exercise.default_demo_url;
    let tagIds = stagedTermIds(byExercise.get(`${exercise.stableId}:tags`), exercise.tagTerms);
    let modalityIds = stagedTermIds(byExercise.get(`${exercise.stableId}:modalities`), exercise.modalityTerms);
    ({ tagIds, modalityIds } = applyVocabularyAssignmentChanges(tagIds, modalityIds, changes));
    const tagTerms = tagIds.map((id) => vocabulary.find((term) => term.stableId === id)).filter((term): term is LibrarySnapshot['vocabulary'][number] => Boolean(term));
    const modalityTerms = modalityIds.map((id) => vocabulary.find((term) => term.stableId === id)).filter((term): term is LibrarySnapshot['vocabulary'][number] => Boolean(term));
    const guides = stagedGuideSlugs(byExercise.get(`${exercise.stableId}:guides`), exercise.guides);
    const malformedLegacyFields = exercise.malformedLegacyFields.filter((field) => !byExercise.has(`${exercise.stableId}:${field}`));
    const isActive = byExercise.has(`${exercise.stableId}:lifecycle`)
      ? byExercise.get(`${exercise.stableId}:lifecycle`) === 'true'
      : exercise.isActive;
    const demoChange = changes.find((change) => change.stableId === exercise.stableId && change.field === 'primaryDemo');
    const compositionChange = changes.find((change) => change.stableId === exercise.stableId && change.field === 'exerciseMedia');
    const anatomyChange = changes.find((change) => change.stableId === exercise.stableId && change.field === 'anatomyDemo');
    const media = compositionChange?.proposedValue ? JSON.parse(compositionChange.proposedValue) as typeof exercise.media : exercise.media;
    const primary = compositionChange ? media.find((item) => item.isPrimary) || null : null;
    const primaryDemoMediaAssetStableId = compositionChange ? primary?.mediaAssetStableId || null : demoChange ? demoChange.proposedMediaAssetStableId || null : exercise.primaryDemoMediaAssetStableId;
    const primaryDemoThumbnailTimeSeconds = compositionChange ? primary?.thumbnail?.timeSeconds ?? null : demoChange ? demoChange.proposedThumbnailTimeSeconds ?? null : exercise.primaryDemoThumbnailTimeSeconds;
    const resolvedDemoUrl = compositionChange ? primary?.url || null : demoUrl;
    const anatomyDemo = anatomyChange ? parseAnatomyDemoJson(anatomyChange.proposedValue) : (exercise.anatomyDemo ?? null);
    const primaryDemoSpokenInstruction = primaryDemoMediaAssetStableId
      ? Boolean(mediaAssetSpokenInstruction[primaryDemoMediaAssetStableId] ?? (compositionChange ? false : exercise.primaryDemoSpokenInstruction))
      : false;
    return { ...exercise, name, committedName: name, default_demo_url: resolvedDemoUrl, committedDemoUrl: resolvedDemoUrl, primaryDemoMediaAssetStableId, committedMediaAssetStableId: primaryDemoMediaAssetStableId, primaryDemoThumbnailTimeSeconds, committedThumbnailTimeSeconds: primaryDemoThumbnailTimeSeconds, media, anatomyDemo, primaryDemoSpokenInstruction, tagTerms, modalityTerms, tags: JSON.stringify(tagTerms.map((term) => term.name)), modality: modalityTerms[0]?.name || null, guides, malformedLegacyFields, isActive };
  });
}

function applyVocabularyAssignmentChanges(tagIds: string[], modalityIds: string[], changes: Array<{ field: string; proposedValue: string | null }>) {
  for (const change of changes.filter((item) => item.field === 'vocabulary' && item.proposedValue)) {
    ({ tagIds, modalityIds } = applyVocabularyDecisionToAssignments({ tagIds, modalityIds }, deserializeVocabularyDecision(change.proposedValue!)));
  }
  return { tagIds, modalityIds };
}

function stagedTermIds(value: string | null | undefined, baseline: LibrarySnapshot['vocabulary']) {
  if (value === undefined || value === null) return baseline.map((term) => term.stableId);
  try { return JSON.parse(value) as string[]; } catch { return baseline.map((term) => term.stableId); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isExercise(value: unknown): boolean {
  if (!isRecord(value)
    || typeof value.sourceId !== 'number'
    || typeof value.stableId !== 'string'
    || typeof value.canonicalName !== 'string'
    || typeof value.isActive !== 'boolean'
    || typeof value.historicalPrescriptionCount !== 'number'
    || typeof value.directAssignmentCount !== 'number'
    || !Array.isArray(value.malformedLegacyFields)
    || !Array.isArray(value.tags)
    || !value.tags.every(isTerm)
    || !Array.isArray(value.modalities)
    || !value.modalities.every(isTerm)
    || !Array.isArray(value.aliases)
    || !value.aliases.every((alias) => typeof alias === 'string')
    || (value.guides !== undefined && (!Array.isArray(value.guides) || !value.guides.every((slug) => typeof slug === 'string')))
    || (value.anatomyDemo !== undefined && value.anatomyDemo !== null && !anatomyDemoSchema.safeParse(value.anatomyDemo).success)
    || (value.media !== undefined && (!Array.isArray(value.media) || !value.media.every(isExerciseMedia)))) {
    return false;
  }

  return value.primaryDemo === null
    || (isRecord(value.primaryDemo) && typeof value.primaryDemo.url === 'string' && typeof value.primaryDemo.mediaType === 'string');
}

function isExerciseMedia(value: unknown): boolean {
  return isRecord(value)
    && typeof value.stableId === 'string'
    && (value.mediaAssetStableId === null || typeof value.mediaAssetStableId === 'string')
    && typeof value.url === 'string'
    && typeof value.mediaType === 'string'
    && typeof value.isPrimary === 'boolean'
    && typeof value.displayOrder === 'number'
    && (value.caption === null || typeof value.caption === 'string')
    && (value.accessibilityDescription === null || typeof value.accessibilityDescription === 'string')
    && (value.thumbnail === null || (isRecord(value.thumbnail)
      && (value.thumbnail.mediaAssetStableId === null || typeof value.thumbnail.mediaAssetStableId === 'string')
      && (value.thumbnail.timeSeconds === null || typeof value.thumbnail.timeSeconds === 'number')));
}

function isTerm(value: unknown): boolean {
  return isRecord(value) && typeof value.stableId === 'string' && (value.type === 'tag' || value.type === 'modality') && typeof value.name === 'string' && typeof value.governanceStatus === 'string';
}

function isResolution(value: unknown): boolean {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.resolutionType === 'string'
    && typeof value.subjectType === 'string'
    && typeof value.subjectStableId === 'string'
    && typeof value.detailsJson === 'string';
}
