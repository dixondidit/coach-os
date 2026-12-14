import { z } from 'zod';
import { anatomyDemoSchema } from './anatomyDemo';
import { exerciseMediaCompositionSchema } from './exerciseMediaComposition';
import { isStableIdArrayJson, isVocabularyDecisionJson } from './libraryVocabulary';
import { isGuideLinkSlugListJson, isGuideSlugArrayJson } from './guideLinks';

// What the Library publish route accepts. It lives here rather than in the
// route so Node tests can exercise it without the Worker runtime.
export const libraryPublicationOperationSchema = z.discriminatedUnion('field', [
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('canonicalName'),
    baselineValue: z.string().trim().min(1),
    proposedValue: z.string().trim().min(1),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('exerciseMedia'),
    baselineValue: exerciseMediaCompositionSchema,
    proposedValue: exerciseMediaCompositionSchema,
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('primaryDemo'),
    baselineValue: z.string().url().nullable(),
    proposedValue: z.string().url().nullable(),
    baselineMediaAssetStableId: z.string().trim().min(1).nullable().optional(),
    proposedMediaAssetStableId: z.string().trim().min(1).nullable().optional(),
    baselineThumbnailTimeSeconds: z.number().nonnegative().nullable().optional(),
    proposedThumbnailTimeSeconds: z.number().nonnegative().nullable().optional(),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('tags'),
    baselineValue: z.string().refine(isStableIdArrayJson),
    proposedValue: z.string().refine(isStableIdArrayJson),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('modalities'),
    baselineValue: z.string().refine(isStableIdArrayJson),
    proposedValue: z.string().refine(isStableIdArrayJson),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  // Guide Links (ADR 0041): only anchorable Guides from the code registry may
  // be proposed; the baseline is whatever production held.
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('guides'),
    baselineValue: z.string().refine(isGuideSlugArrayJson),
    proposedValue: z.string().refine(isGuideLinkSlugListJson),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('anatomyDemo'),
    baselineValue: anatomyDemoSchema.nullable(),
    proposedValue: anatomyDemoSchema.nullable(),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('vocabulary'),
    baselineValue: z.string().nullable(),
    proposedValue: z.string().refine(isVocabularyDecisionJson),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('lifecycle'),
    baselineValue: z.boolean(),
    proposedValue: z.boolean(),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('newExercise'),
    baselineValue: z.null(),
    proposedValue: z.object({
      canonicalName: z.string().trim().min(1),
      primaryDemo: z.string().url().nullable(),
      primaryDemoMediaAssetStableId: z.string().trim().min(1).nullable().optional(),
      primaryDemoThumbnailTimeSeconds: z.number().nonnegative().nullable().optional(),
      media: exerciseMediaCompositionSchema.optional(),
      anatomyDemo: anatomyDemoSchema.nullable().optional(),
      tagStableIds: z.array(z.string().trim().min(1)),
      modalityStableIds: z.array(z.string().trim().min(1)),
    }).strict(),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('resolution'),
    baselineValue: z.string().nullable(),
    proposedValue: z.object({ action: z.enum(['not-duplicates', 'reverse']), subjectStableId: z.string().min(1), otherStableId: z.string().min(1), evidenceFingerprint: z.string().min(1) }).strict(),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('exerciseMerge'),
    baselineValue: z.string().min(1),
    proposedValue: z.object({ survivorStableId: z.string().min(1), losingStableId: z.string().min(1), primaryDemoSourceStableId: z.string() }).strict(),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
  z.object({
    stableId: z.string().trim().min(1),
    field: z.literal('prescriptionResolution'),
    baselineValue: z.string().min(1),
    proposedValue: z.discriminatedUnion('action', [
      z.object({ action: z.literal('alias'), unresolvedName: z.string().min(1), targetStableId: z.string().min(1) }).strict(),
      z.object({ action: z.literal('historical-only'), unresolvedName: z.string().min(1) }).strict(),
      z.object({ action: z.literal('create-exercise'), unresolvedName: z.string().min(1), exerciseStableId: z.string().min(1), primaryDemo: z.string().url(), tagStableIds: z.array(z.string().min(1)).min(1), modalityStableIds: z.array(z.string().min(1)).min(1) }).strict(),
    ]),
    baselineVersion: z.string().trim().min(1),
  }).strict(),
]);

/** One operation, or a Publication Batch of them. */
export const libraryPublicationRequestSchema = z.union([
  libraryPublicationOperationSchema,
  z.object({ operations: z.array(libraryPublicationOperationSchema).min(1).max(500) }).strict(),
]);
