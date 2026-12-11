/**
 * What a coach reply may carry (issue #287, ADR 0043): up to four images, or
 * one video of up to five minutes. Shared by the Coach OS composer, which
 * refuses a bad pick before any upload, and the Worker, which repeats the
 * check. Cloudflare Images takes these formats at up to 10 MB each.
 */
export const COACH_REPLY_MAX_IMAGES = 4;
/** Cloudflare's default direct-upload window: an image not uploaded within it after the reply is stored never can be. */
export const COACH_IMAGE_UPLOAD_WINDOW_MS = 30 * 60 * 1000;
export const COACH_IMAGE_MAX_SIZE_BYTES = 10 * 1024 ** 2;
export const COACH_IMAGE_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif'] as const;
export type CoachImageContentType = typeof COACH_IMAGE_CONTENT_TYPES[number];

export function isCoachImageContentType(value: unknown): value is CoachImageContentType {
  return (COACH_IMAGE_CONTENT_TYPES as readonly string[]).includes(String(value));
}

/**
 * Why these images may not be sent together, with the HTTP status the Worker
 * answers (413 only when size is the one thing wrong), or null when they may.
 */
export function coachImagesRefusal(images: ReadonlyArray<{ contentType: string; sizeBytes: number }>): { problem: string; status: 413 | 422 } | null {
  if (images.length === 0) return { problem: 'Choose at least one image.', status: 422 };
  if (images.length > COACH_REPLY_MAX_IMAGES) return { problem: `Attach up to ${COACH_REPLY_MAX_IMAGES} images to one reply. Send the rest in another.`, status: 422 };
  const wrongType = images.find(image => !isCoachImageContentType(image.contentType));
  if (wrongType) return { problem: 'That file is not an image this app can send. Use a JPEG, PNG, WebP, GIF or HEIC image.', status: 422 };
  const tooLarge = images.find(image => image.sizeBytes > COACH_IMAGE_MAX_SIZE_BYTES);
  if (tooLarge) return { problem: `An image is ${Math.max(1, Math.round(tooLarge.sizeBytes / 1024 ** 2))} MB. Images can be up to 10 MB each; export it smaller and try again.`, status: 413 };
  return null;
}

/** The message to show, or null when these images may be sent together. */
export function coachImagesProblem(images: ReadonlyArray<{ contentType: string; sizeBytes: number }>) {
  return coachImagesRefusal(images)?.problem ?? null;
}

/** What is staged in the composer: images and a video never go in the same reply. */
export const MIXED_ATTACHMENTS_PROBLEM = `Attach up to ${COACH_REPLY_MAX_IMAGES} images or one video to a reply, not both. Send the other in a second reply.`;
export const SECOND_VIDEO_PROBLEM = 'A reply carries one video. Send another video in a second reply.';
