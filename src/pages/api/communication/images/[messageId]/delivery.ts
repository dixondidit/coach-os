export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_IMAGES_SIGNING_KEY, MEDIA_STILL_TRANSFORM_ORIGIN } from 'astro:env/server';
import { coachAttachmentErrorResponse, signCoachImagesDelivery } from '../../../../../lib/coachReplyAttachments';
import { clientEmail, videoJson } from '../../../../../lib/clientVideoRoutes';
import { requireActiveClient } from '../../../../../lib/activeClient';

/** Signed links to the images the coach attached to a reply, only for the client whose Conversation holds it (ADR 0043). */
export const GET: APIRoute = async ({ locals, params }) => {
  const email = clientEmail(locals);
  if (!email) return videoJson({ error: 'Unauthorized' }, 401);
  const inactive = await requireActiveClient(env.DB, email);
  if (inactive) return inactive;
  try { return videoJson(await signCoachImagesDelivery({ db: env.DB, email, messageId: params.messageId || '', signingKey: CF_IMAGES_SIGNING_KEY, stillTransformOrigin: MEDIA_STILL_TRANSFORM_ORIGIN })); }
  catch (error) { return coachAttachmentErrorResponse(error); }
};
