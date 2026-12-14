import { z } from 'zod';
import { anatomyDemoSchema } from '../../../../src/lib/anatomyDemo';
import { isStableIdArrayJson, isVocabularyDecisionJson } from '../../../../src/lib/libraryVocabulary';
import { exerciseMediaCompositionSchema } from '../../../../src/lib/exerciseMediaComposition';
import { isGuideLinkSlugListJson, isGuideSlugArrayJson } from '../../../../src/lib/guideLinks';

const resolutionDecisionSchema = z.object({ action: z.enum(['not-duplicates', 'reverse']), subjectStableId: z.string().min(1), otherStableId: z.string().min(1), evidenceFingerprint: z.string().min(1) }).strict();
const exerciseMergeDecisionSchema = z.object({ survivorStableId: z.string().min(1), losingStableId: z.string().min(1), primaryDemoSourceStableId: z.string() }).strict();
const prescriptionResolutionDecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('alias'), unresolvedName: z.string().min(1), targetStableId: z.string().min(1) }).strict(),
  z.object({ action: z.literal('historical-only'), unresolvedName: z.string().min(1) }).strict(),
  z.object({ action: z.literal('create-exercise'), unresolvedName: z.string().min(1), exerciseStableId: z.string().min(1), primaryDemo: z.string().url(), tagStableIds: z.array(z.string().min(1)).min(1), modalityStableIds: z.array(z.string().min(1)).min(1) }).strict(),
]);
const jsonMatching = (schema: z.ZodType) => (value: string) => { try { return schema.safeParse(JSON.parse(value)).success; } catch { return false; } };

export const libraryChangeFieldSchema = z.enum(['canonicalName', 'primaryDemo', 'exerciseMedia', 'tags', 'modalities', 'guides', 'anatomyDemo', 'vocabulary', 'lifecycle', 'newExercise', 'resolution', 'exerciseMerge', 'prescriptionResolution']);

const operationIdentitySchema = z.object({
  stableId: z.string().trim().min(1),
  baselineVersion: z.string().trim().min(1),
}).strict();

function buildLibraryChangeOperationSchema(guidesProposedValidator: (value: string) => boolean) {
  return z.discriminatedUnion('field', [
    operationIdentitySchema.extend({
      field: z.literal('newExercise'),
      baselineValue: z.null(),
      proposedValue: z.string().refine(jsonMatching(z.object({
        canonicalName: z.string().min(1),
        primaryDemo: z.string().url().nullable(),
        primaryDemoMediaAssetStableId: z.string().min(1).nullable().optional(),
        primaryDemoThumbnailTimeSeconds: z.number().nonnegative().nullable().optional(),
        media: exerciseMediaCompositionSchema.optional(),
        anatomyDemo: anatomyDemoSchema.nullable().optional(),
        tagStableIds: z.array(z.string().min(1)).min(1),
        modalityStableIds: z.array(z.string().min(1)).min(1),
      }).strict().superRefine((value, context) => {
        if (!value.primaryDemo && !value.anatomyDemo?.motionId) {
          context.addIssue({ code: 'custom', message: 'New Exercise requires a Primary Demo or 3D Anatomy Demo' });
        }
      }))),
    }),
    operationIdentitySchema.extend({
      field: z.literal('exerciseMedia'),
      baselineValue: z.string().refine(jsonMatching(exerciseMediaCompositionSchema)),
      proposedValue: z.string().refine(jsonMatching(exerciseMediaCompositionSchema)),
    }),
    operationIdentitySchema.extend({
      field: z.literal('canonicalName'),
      baselineValue: z.string().trim().min(1),
      proposedValue: z.string().trim().min(1),
    }),
    operationIdentitySchema.extend({
      field: z.literal('primaryDemo'),
      baselineValue: z.string().url().nullable(),
      proposedValue: z.string().url().nullable(),
      baselineMediaAssetStableId: z.string().trim().min(1).nullable().optional(),
      proposedMediaAssetStableId: z.string().trim().min(1).nullable().optional(),
      baselineThumbnailTimeSeconds: z.number().nonnegative().nullable().optional(),
      proposedThumbnailTimeSeconds: z.number().nonnegative().nullable().optional(),
    }),
    operationIdentitySchema.extend({
      field: z.literal('tags'),
      baselineValue: z.string().refine(isStableIdArrayJson),
      proposedValue: z.string().refine(isStableIdArrayJson),
    }),
    operationIdentitySchema.extend({
      field: z.literal('modalities'),
      baselineValue: z.string().refine(isStableIdArrayJson),
      proposedValue: z.string().refine(isStableIdArrayJson),
    }),
    operationIdentitySchema.extend({
      field: z.literal('guides'),
      baselineValue: z.string().refine(isGuideSlugArrayJson),
      proposedValue: z.string().refine(guidesProposedValidator),
    }),
    operationIdentitySchema.extend({
      field: z.literal('anatomyDemo'),
      baselineValue: z.string().refine(jsonMatching(anatomyDemoSchema)).nullable(),
      proposedValue: z.string().refine(jsonMatching(anatomyDemoSchema)).nullable(),
    }),
    operationIdentitySchema.extend({
      field: z.literal('vocabulary'),
      baselineValue: z.string().nullable(),
      proposedValue: z.string().refine(isVocabularyDecisionJson),
    }),
    operationIdentitySchema.extend({
      field: z.literal('lifecycle'),
      baselineValue: z.enum(['true', 'false']),
      proposedValue: z.enum(['true', 'false']),
    }),
    operationIdentitySchema.extend({
      field: z.literal('resolution'),
      baselineValue: z.string().nullable(),
      proposedValue: z.string().min(1).refine(jsonMatching(resolutionDecisionSchema)),
    }),
    operationIdentitySchema.extend({
      field: z.literal('exerciseMerge'),
      baselineValue: z.string().min(1),
      proposedValue: z.string().min(1).refine(jsonMatching(exerciseMergeDecisionSchema)),
    }),
    operationIdentitySchema.extend({
      field: z.literal('prescriptionResolution'),
      baselineValue: z.string().min(1),
      proposedValue: z.string().min(1).refine(jsonMatching(prescriptionResolutionDecisionSchema)),
    }),
  ]);
}

export const libraryChangeOperationSchema = buildLibraryChangeOperationSchema(isGuideLinkSlugListJson);
const storedLibraryChangeOperationSchema = buildLibraryChangeOperationSchema(isGuideSlugArrayJson);

export type LibraryChangeOperation = z.infer<typeof libraryChangeOperationSchema>;

export function parseStoredLibraryChange(row: {
  stableId: string;
  field: string;
  baselineValue: string | null;
  proposedValue: string | null;
  baselineMediaAssetStableId?: string | null;
  proposedMediaAssetStableId?: string | null;
  baselineThumbnailTimeSeconds?: number | null;
  proposedThumbnailTimeSeconds?: number | null;
  baselineVersion: string;
}): LibraryChangeOperation {
  const operation = {
    stableId: row.stableId,
    field: row.field,
    baselineValue: row.baselineValue,
    proposedValue: row.proposedValue,
    baselineVersion: row.baselineVersion,
    ...(row.field === 'primaryDemo' ? {
      baselineMediaAssetStableId: row.baselineMediaAssetStableId,
      proposedMediaAssetStableId: row.proposedMediaAssetStableId,
      baselineThumbnailTimeSeconds: row.baselineThumbnailTimeSeconds,
      proposedThumbnailTimeSeconds: row.proposedThumbnailTimeSeconds,
    } : {}),
  };
  return storedLibraryChangeOperationSchema.parse(operation);
}
