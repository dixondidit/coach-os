import { z } from 'zod';

const optionalPresentationText = z.string().trim().min(1).max(1_000).nullable();
export const exerciseMediaTypeSchema = z.enum(['image', 'animation', 'video', 'external']);
export const mediaAssetStableIdSchema = z.string().trim().min(1).nullable();

export const thumbnailSelectionSchema = z.object({
  mediaAssetStableId: z.string().trim().min(1).nullable(),
  timeSeconds: z.number().nonnegative().nullable(),
}).strict().superRefine((selection, context) => {
  const selectedValues = Number(selection.mediaAssetStableId !== null) + Number(selection.timeSeconds !== null);
  if (selectedValues !== 1) context.addIssue({ code: 'custom', message: 'Thumbnail Selection must choose one managed asset or one video timestamp' });
});

export const exerciseMediaCompositionItemSchema = z.object({
  stableId: z.string().trim().min(1),
  mediaAssetStableId: mediaAssetStableIdSchema,
  url: z.string().url(),
  mediaType: exerciseMediaTypeSchema,
  isPrimary: z.boolean(),
  displayOrder: z.number().int().nonnegative(),
  caption: optionalPresentationText,
  accessibilityDescription: optionalPresentationText,
  thumbnail: thumbnailSelectionSchema.nullable(),
}).strict().superRefine((item, context) => {
  if (!hasValidExerciseMediaIdentity(item)) {
    context.addIssue({ code: 'custom', message: 'Managed Exercise Media requires a Media Asset identity' });
  }
  if (item.thumbnail?.timeSeconds !== null && item.thumbnail?.timeSeconds !== undefined && item.mediaType !== 'video') {
    context.addIssue({ code: 'custom', message: 'Only Stream video can use a timestamp Thumbnail Selection' });
  }
});

export const exerciseMediaCompositionSchema = z.array(exerciseMediaCompositionItemSchema).max(100).superRefine((items, context) => {
  const primaryCount = items.filter((item) => item.isPrimary).length;
  if (items.length > 0 && primaryCount !== 1) context.addIssue({ code: 'custom', message: 'Exercise Media must contain exactly one Primary Demo' });
  if (items.some((item, index) => item.displayOrder !== index)) context.addIssue({ code: 'custom', message: 'Exercise Media display order must be explicit and contiguous' });
  if (items[0] && !items[0].isPrimary) context.addIssue({ code: 'custom', message: 'The Primary Demo must be first in the ordered presentation' });
  if (new Set(items.map((item) => item.stableId)).size !== items.length) context.addIssue({ code: 'custom', message: 'Exercise Media identities must be unique' });
  if (new Set(items.map((item) => item.url)).size !== items.length) context.addIssue({ code: 'custom', message: 'A Media Asset can appear only once in an Exercise presentation' });
});

export type ExerciseMediaComposition = z.infer<typeof exerciseMediaCompositionSchema>;

export function hasValidExerciseMediaIdentity(media: {
  mediaType: z.infer<typeof exerciseMediaTypeSchema>;
  mediaAssetStableId: string | null;
}) {
  return media.mediaType === 'external' || media.mediaAssetStableId !== null;
}
