export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { coachAttachmentErrorResponse, startCoachImagesUpload } from '../../../../../lib/coachReplyAttachments';
import { coachRequest, videoJson } from '../../../../../lib/clientVideoRoutes';
import { imagesManagementAdapter } from '../../../../../lib/mediaImageRoutes';

/** Start a coach reply with images: store it and return one-time Cloudflare Images upload URLs (ADR 0043). */
export const POST: APIRoute = async ({ locals, url, request }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  if (!coach.email) return videoJson({ error: 'Missing email' }, 400);
  try {
    const body = await request.json().catch(() => null);
    return videoJson(await startCoachImagesUpload({ db: env.DB, images: imagesManagementAdapter(), email: coach.email, body }));
  } catch (error) { return coachAttachmentErrorResponse(error); }
};
