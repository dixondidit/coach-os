export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_IMAGES_SIGNING_KEY, MEDIA_STILL_TRANSFORM_ORIGIN } from 'astro:env/server';
import { coachAttachmentErrorResponse, signCoachImagesDelivery } from '../../../../../../lib/coachReplyAttachments';
import { coachRequest, videoJson } from '../../../../../../lib/clientVideoRoutes';

/** Coach OS's signed links to a reply's images (ADR 0017). */
export const GET: APIRoute = async ({ locals, url, params }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  if (!coach.email) return videoJson({ error: 'Missing email' }, 400);
  try { return videoJson(await signCoachImagesDelivery({ db: env.DB, email: coach.email, messageId: params.messageId || '', signingKey: CF_IMAGES_SIGNING_KEY, stillTransformOrigin: MEDIA_STILL_TRANSFORM_ORIGIN })); }
  catch (error) { return coachAttachmentErrorResponse(error); }
};
