import type { D1Database } from '@cloudflare/workers-types';
import { LIVE_SESSION_KIND } from './clientSubmissionKind';
import type { CloudflareImagesManagementAdapter } from './cloudflareImagesManagement';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { isLibraryServiceIdentity, type AccessIdentity } from './libraryServiceAuth';
import { liveSessionState } from './liveSessions';
import { logEvent } from './logEvent';
import { COACH_PREVIEW_LIFETIME_SECONDS, MediaWorkflowError } from './mediaImageWorkflow';
import type { LiveSessionImageDelivery, LiveSessionImageReservation } from './realtimeProtocol';

/**
 * Ad hoc images on a live call (#601, ADR 0055): Coach OS, as the library
 * service identity, reserves a private Cloudflare Images direct upload for an
 * active session, the browser uploads the bytes, and Coach OS asks for the
 * image's signed link, which the in-call message carries to the client. No D1
 * row: the image's `meta` (`kind: live_session`, `sessionId`) ties it to the
 * session, and media discovery skips the kind. The images are kept after the
 * call.
 *
 * `images` builds the Images adapter; it throws a 503 MediaWorkflowError while
 * the Images secrets are unset.
 */

export type LiveSessionImages = Pick<CloudflareImagesManagementAdapter, 'createDirectUpload' | 'inspectDetails' | 'signPreview'>;

type Options = { db: D1Database; images: () => LiveSessionImages; identity?: AccessIdentity; serviceSub?: string; id: string | undefined; now?: () => number };

/** How long the browser has to upload the bytes once a direct upload is reserved. */
export const LIVE_IMAGE_UPLOAD_WINDOW_SECONDS = 30 * 60;
const IMAGE_ID = /^[A-Za-z0-9-]{1,100}$/;
const nowSeconds = () => Math.floor(Date.now() / 1000);

const json = (body: unknown, init: ResponseInit = {}) =>
  Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

/** Service identity, then a session that exists (404) and is still active (409), as the sibling admin routes answer. */
async function refusal({ db, identity, serviceSub, id, now = nowSeconds }: Options): Promise<Response | null> {
  if (!isLibraryServiceIdentity(identity, serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const state = await liveSessionState(db, id, now());
  if (state === 'missing') return json({ error: 'No active live session' }, { status: 404 });
  if (state === 'ended') return json({ error: 'This live session has ended' }, { status: 409 });
  return null;
}

function providerFailure(route: string, error: unknown): Response {
  if (error instanceof MediaWorkflowError && error.status === 503) return json({ error: 'Images are not available right now' }, { status: 503 });
  logEvent('live-session.image-failed', { route, status: 502 }, error);
  return json({ error: 'The image service did not respond. Try again.' }, { status: 502 });
}

/** `POST /api/admin/live-sessions/{id}/images`: reserves one private direct upload tagged with the session. */
export async function reserveLiveSessionImage(options: Options): Promise<Response> {
  const refused = await refusal(options);
  if (refused) return refused;
  const now = (options.now ?? nowSeconds)();
  try {
    const upload = await options.images().createDirectUpload({
      expiresAt: new Date((now + LIVE_IMAGE_UPLOAD_WINDOW_SECONDS) * 1000).toISOString(),
      metadata: { kind: LIVE_SESSION_KIND, sessionId: options.id! },
    });
    const body: LiveSessionImageReservation = { imageId: upload.providerAssetId, uploadUrl: upload.uploadUrl };
    return json(body, { status: 201 });
  } catch (error) {
    return providerFailure('/api/admin/live-sessions/[id]/images', error);
  }
}

/**
 * `GET /api/admin/live-sessions/{id}/images/{imageId}`: the uploaded image's
 * delivery link, signed for four hours. An image that is not this session's
 * answers 404; one still waiting for its bytes answers 409.
 */
export async function signLiveSessionImage(options: Options & { imageId: string | undefined }): Promise<Response> {
  const refused = await refusal(options);
  if (refused) return refused;
  if (!options.imageId || !IMAGE_ID.test(options.imageId)) return json({ error: 'Image not found' }, { status: 404 });
  const now = (options.now ?? nowSeconds)();
  try {
    const images = options.images();
    const image = await images.inspectDetails(options.imageId);
    if (image.metadata.kind !== LIVE_SESSION_KIND || image.metadata.sessionId !== options.id) return json({ error: 'Image not found' }, { status: 404 });
    if (image.draft) return json({ error: 'The image has not finished uploading' }, { status: 409 });
    const signed = await images.signPreview(image.deliveryUrl, now + COACH_PREVIEW_LIFETIME_SECONDS);
    const body: LiveSessionImageDelivery = { url: signed.url, expiresAt: signed.expiresAt };
    return json(body);
  } catch (error) {
    // A draft with no delivery variant yet reads as 422 from the adapter.
    if (error instanceof MediaProviderRequestError && error.status === 422) return json({ error: 'The image has not finished uploading' }, { status: 409 });
    return providerFailure('/api/admin/live-sessions/[id]/images/[imageId]', error);
  }
}
