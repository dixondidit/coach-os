export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { recordClientVideoArchived, clientVideoErrorResponse } from '../../../../../../lib/clientMessageVideos';
import { coachRequest, videoJson } from '../../../../../../lib/clientVideoRoutes';

/** The archive job saved the MP4 on the Coach OS VM; record archived_at. */
export const POST: APIRoute = async ({ locals, url, params, request }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  try { return videoJson(await recordClientVideoArchived({ db: env.DB, messageId: params.messageId || '', body: await request.json().catch(() => null) })); }
  catch (error) { return clientVideoErrorResponse(error); }
};
