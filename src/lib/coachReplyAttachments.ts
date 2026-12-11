import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import type { CloudflareImagesManagementAdapter } from './cloudflareImagesManagement';
import { logEvent } from './logEvent';
import { signCloudflareImagePreview, signCloudflareImageStill } from './cloudflareImagesManagement';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { MediaWorkflowError } from './mediaImageWorkflow';
import { CommunicationError, communicationMessage, notifyCommunication, resolveSendContext, sendCommunication, type CommunicationEmailOptions, type CommunicationMessage } from './clientCommunication';
import { COACH_REPLY_KIND } from './clientSubmissionKind';
import { COACH_IMAGE_UPLOAD_WINDOW_MS, COACH_REPLY_MAX_IMAGES, coachImagesRefusal } from './coachReplyLimits';
import { coachImageView, type CoachImageRow } from './coachReplyImageViews';

/**
 * Coach reply attachments (issue #287, ADR 0043).
 *
 * The coach attaches up to four images to a reply in Coach OS. The browser sends
 * each image straight to Cloudflare Images through a one-time direct upload;
 * this module owns everything else: the limits, the message and image rows,
 * confirming the bytes arrived, who may see an image, and what happens once a
 * reply's attachment has landed (the push, and the optional email). A reply's
 * video is a message video with a coach sender, in clientMessageVideos. Images
 * and videos alike are message attachments, not Media Assets, so nothing here
 * touches the media tables.
 */

// Images are small; a stalled upload is retried, not resumed.
export { COACH_IMAGE_UPLOAD_WINDOW_MS };
/** ADR 0017's signed-delivery lifetime. */
const DELIVERY_LIFETIME_SECONDS = 4 * 60 * 60;

/** No message video runs a day; the bound only keeps nonsense out of the column. */
const SOURCE_TIME_MAX_MS = 24 * 60 * 60 * 1000;

const imageInput = z.object({
  contentType: z.string().min(1).max(100),
  sizeBytes: z.number().int().positive(),
  width: z.number().int().positive().nullable().default(null),
  height: z.number().int().positive().nullable().default(null),
  // A still grabbed from a client's Message Video (issue #289): which video and the frame's moment. Both or neither.
  sourceVideoMessageId: z.string().uuid().optional(),
  sourceTimeMs: z.number().int().min(0).max(SOURCE_TIME_MAX_MS).optional(),
}).strict().refine(image => (image.sourceVideoMessageId === undefined) === (image.sourceTimeMs === undefined));

export const coachImagesUploadSchema = z.object({
  messageId: z.string().uuid(),
  conversationId: z.string().min(1).max(100).optional(),
  workoutDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  occurrenceId: z.string().min(1).max(200).optional(),
  body: z.string().trim().max(4000).default(''),
  notify: z.boolean().default(false),
  // More than the limit is refused with the composer's own message, not as "invalid".
  images: z.array(imageInput).min(1).max(COACH_REPLY_MAX_IMAGES * 4),
}).strict();
export type CoachImagesUpload = z.infer<typeof coachImagesUploadSchema>;

export type CoachImagesStore = Pick<CloudflareImagesManagementAdapter, 'createDirectUpload' | 'inspectDetails' | 'setAccessPolicy'>;

async function imagesFor(db: D1Database, email: string, messageId: string) {
  const result = await db.prepare('SELECT * FROM client_message_images WHERE message_id = ? AND client_email = ? ORDER BY position').bind(messageId, email).all<CoachImageRow>();
  return result.results || [];
}

/**
 * Refuse a still whose source is not a video this client sent: a message in this
 * client's own conversations, with a client_message_videos row, sent by the
 * client. Another client's video, a coach reply's video, a message without a
 * video and a missing message are all the same 403, so nothing leaks.
 */
async function requireClientVideoSources(db: D1Database, email: string, images: CoachImagesUpload['images']) {
  const ids = [...new Set(images.flatMap(image => (image.sourceVideoMessageId ? [image.sourceVideoMessageId] : [])))];
  if (!ids.length) return;
  const result = await db.prepare(`SELECT v.message_id FROM client_message_videos v
    JOIN client_messages m ON m.id = v.message_id
    WHERE v.client_email = ? AND m.sender = 'client' AND v.message_id IN (${ids.map(() => '?').join(', ')})`).bind(email, ...ids).all<{ message_id: string }>();
  const found = new Set((result.results || []).map(row => row.message_id));
  if (ids.some(id => !found.has(id))) throw new CommunicationError('Forbidden', 403);
}

/** The uploads still owed for a message, or null once every image is in. A closed window is a refusal: send again. */
function uploadsFor(rows: CoachImageRow[], now: number) {
  const pending = rows.filter(row => row.status === 'uploading' && row.upload_url);
  if (pending.length === 0) return null;
  if (pending.some(row => row.upload_expires_at <= now)) throw new CommunicationError('The upload window for these images has closed. Send them again.', 410);
  return pending.map(row => ({ position: row.position, url: row.upload_url!, expiresAt: row.upload_expires_at }));
}

async function respond(db: D1Database, email: string, rows: CoachImageRow[], now: number) {
  const message = await communicationMessage(db, email, rows[0].message_id);
  return { message: { ...message, images: rows.map(row => coachImageView(row, now)) }, uploads: uploadsFor(rows, now) };
}

/**
 * Store the reply, reserve one direct upload per image, and hand the browser
 * the URLs. Repeating the request for the same message returns the uploads
 * still outstanding, so a retry finishes instead of starting over. `email` is
 * the client whose Conversation this is.
 */
export async function startCoachImagesUpload(options: { db: D1Database; images: CoachImagesStore; email: string; body: unknown; now?: number }) {
  const parsed = coachImagesUploadSchema.safeParse(options.body);
  if (!parsed.success) throw new CommunicationError('Invalid image upload');
  const input = parsed.data;
  const now = options.now ?? Date.now();

  const existing = await imagesFor(options.db, options.email, input.messageId);
  if (existing.length) return respond(options.db, options.email, existing, now);
  const refusal = coachImagesRefusal(input.images);
  if (refusal) throw new CommunicationError(refusal.problem, refusal.status);
  // Refuse a conversation, workout or exercise that is not this client's before reserving anything in Images.
  await resolveSendContext(options.db, options.email, input);
  await requireClientVideoSources(options.db, options.email, input.images);

  const conversationId = input.conversationId || `message:${input.messageId}`;
  const uploadExpiresAt = now + COACH_IMAGE_UPLOAD_WINDOW_MS;
  // Cloudflare assigns each id: an image with a custom id cannot be made private, and these must be.
  const uploads = await Promise.all(input.images.map((_image, position) => options.images.createDirectUpload({
    expiresAt: new Date(uploadExpiresAt).toISOString(),
    metadata: { kind: COACH_REPLY_KIND, conversationId, messageId: input.messageId, position },
  })));
  // If this insert loses a race or fails, the reservations above are never
  // written to; Cloudflare drops an unused direct upload at its expiry, and
  // discovery skips the kind either way.
  const stored = await sendCommunication(options.db, options.email, 'coach', {
    messageId: input.messageId,
    conversationId: input.conversationId,
    body: input.body,
    workoutDate: input.workoutDate,
    occurrenceId: input.occurrenceId,
    notify: input.notify,
  }, {
    intent: { images: input.images.length },
    label: 'Images',
    statements: uploads.map((upload, position) => options.db.prepare(`INSERT INTO client_message_images
      (message_id, position, image_id, client_email, status, content_type, size_bytes, width, height, upload_url, upload_expires_at, created_at, source_video_message_id, source_time_ms)
      VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(input.messageId, position, upload.providerAssetId, options.email, input.images[position].contentType, input.images[position].sizeBytes, input.images[position].width, input.images[position].height, upload.uploadUrl, uploadExpiresAt, now, input.images[position].sourceVideoMessageId ?? null, input.images[position].sourceTimeMs ?? null)),
  });
  const rows = await imagesFor(options.db, options.email, stored.message.id);
  if (!rows.length) throw new CommunicationError('Message identity already used for different content', 409);
  return respond(options.db, options.email, rows, now);
}

/**
 * What Cloudflare Images says about a reserved upload: the image's id and
 * delivery URL once the bytes are in, or null while it is still the empty
 * draft the reservation made. Cloudflare answers a draft with `draft: true`,
 * and may answer it with no delivery variant at all, which the adapter reports
 * as a 422; both mean the same thing here. The reservation asked for signed
 * delivery; if Cloudflare dropped that, it is switched on now, which rotates
 * the id (see `setAccessPolicy`), so the caller stores what comes back.
 */
async function uploadedImage(images: CoachImagesStore, imageId: string) {
  try {
    const image = await images.inspectDetails(imageId);
    if (image.draft) return null;
    if (image.requireSignedUrls) return { imageId: image.providerAssetId, deliveryUrl: image.deliveryUrl };
    const made = await images.setAccessPolicy(image.providerAssetId, 'private');
    return { imageId: made.providerAssetId, deliveryUrl: made.deliveryUrl ?? image.deliveryUrl };
  } catch (error) {
    if (error instanceof MediaProviderRequestError && error.status === 422) return null;
    throw error;
  }
}

/**
 * The browser says every image has been sent. Each one still marked uploading
 * is checked with Cloudflare Images: a finished upload is recorded ready with
 * its delivery URL, a draft that never received bytes is recorded as an error.
 * `landed` is true for exactly one call per message: the first that finds no
 * image still uploading and at least one ready claims `announced_at` on every
 * row in one statement, so two overlapping calls, or a retry after a
 * half-finished one, never announce the reply twice.
 */
export async function finishCoachImagesUpload(options: { db: D1Database; images: CoachImagesStore; email: string; messageId: string; now?: number }) {
  const now = options.now ?? Date.now();
  const rows = await imagesFor(options.db, options.email, options.messageId);
  // Refused like delivery: another client's message and a missing one look the same.
  if (!rows.length) throw new CommunicationError('Forbidden', 403);
  for (const row of rows) {
    if (row.status !== 'uploading') continue;
    const uploaded = await uploadedImage(options.images, row.image_id);
    if (uploaded) {
      await options.db.prepare("UPDATE client_message_images SET status = 'ready', image_id = ?, delivery_url = ?, ready_at = ?, upload_url = NULL, error_message = NULL WHERE message_id = ? AND position = ? AND status = 'uploading'")
        .bind(uploaded.imageId, uploaded.deliveryUrl, now, row.message_id, row.position).run();
    } else {
      await options.db.prepare("UPDATE client_message_images SET status = 'error', error_message = ?, upload_url = NULL WHERE message_id = ? AND position = ? AND status = 'uploading'")
        .bind('The image did not finish uploading.', row.message_id, row.position).run();
    }
  }
  const claim = await options.db.prepare(`UPDATE client_message_images SET announced_at = ? WHERE message_id = ? AND announced_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM client_message_images u WHERE u.message_id = ? AND u.status = 'uploading')
    AND EXISTS (SELECT 1 FROM client_message_images r WHERE r.message_id = ? AND r.status = 'ready')`)
    .bind(now, options.messageId, options.messageId, options.messageId).run();
  const updated = await imagesFor(options.db, options.email, options.messageId);
  const message = await communicationMessage(options.db, options.email, options.messageId);
  return { message: { ...message, images: updated.map(row => coachImageView(row, now)) }, landed: (claim.meta?.changes || 0) > 0 };
}

/**
 * A reply's attachment has landed: send the email the composer asked for, if
 * any. The push is the route's job (it needs the Worker's keys); this returns
 * the message with its notification status for the composer to show.
 */
export async function afterCoachAttachmentLanded(options: {
  db: D1Database;
  email: string;
  message: CommunicationMessage;
  resendApiKey: string | undefined;
  send?: typeof fetch;
  emailOptions?: CommunicationEmailOptions;
}) {
  if (options.message.notification_status !== 'pending') return options.message;
  try { await notifyCommunication(options.db, options.email, options.message.id, options.resendApiKey, options.send, options.emailOptions); }
  catch (error) {
    // The message and its attachment are already durable; the returned status says the email needs its own retry.
    if (!(error instanceof CommunicationError)) throw error;
  }
  return communicationMessage(options.db, options.email, options.message.id);
}

export type SignedCoachImage = { position: number; full: { url: string; expiresAt: number }; still: { url: string; expiresAt: number } };

/**
 * Signed links for a message's ready images, for the owning client or the
 * coach. `full` is the upload itself for the full-screen view; `still` is the
 * bounded frame the grid shows (ADR 0040), which is the full link when no
 * transform origin is configured. Anyone else is refused the same way, whether
 * or not the message exists.
 */
export async function signCoachImagesDelivery(options: { db: D1Database; email: string; messageId: string; signingKey: string | undefined; stillTransformOrigin?: string; now?: number }) {
  const rows = await imagesFor(options.db, options.email, options.messageId);
  if (!rows.length) throw new CommunicationError('Forbidden', 403);
  if (!options.signingKey) throw new CommunicationError('Images are not available right now. Try again later.', 503);
  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  const images: SignedCoachImage[] = [];
  for (const row of rows) {
    if (row.status !== 'ready' || !row.delivery_url) continue;
    images.push({
      position: row.position,
      full: await signCloudflareImagePreview(row.delivery_url, options.signingKey, nowSeconds + DELIVERY_LIFETIME_SECONDS),
      still: await signCloudflareImageStill(row.delivery_url, options.signingKey, nowSeconds, options.stillTransformOrigin),
    });
  }
  return { images };
}

/** The JSON answer for a failed coach attachment request. Provider detail stays in the log. */
export function coachAttachmentErrorResponse(error: unknown) {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (error instanceof CommunicationError) return Response.json({ error: error.message }, { status: error.status, headers });
  if (error instanceof MediaWorkflowError && error.status === 503) {
    return Response.json({ error: 'Attachments are not available right now. Try again later.', retryable: true }, { status: 503, headers });
  }
  if (error instanceof MediaProviderRequestError) {
    logEvent('coach-attachment.provider-failed', { status: 502 }, error);
    return Response.json({ error: 'The image service did not respond. Try again.', retryable: true }, { status: 502, headers });
  }
  logEvent('coach-attachment.failed', { status: 500 }, error);
  return Response.json({ error: 'Attachment request failed' }, { status: 500, headers });
}
