export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { prepareClientVideoArchive, clientVideoErrorResponse } from '../../../../../../lib/clientMessageVideos';
import { coachRequest, videoJson } from '../../../../../../lib/clientVideoRoutes';
import { streamManagementAdapter } from '../../../../../../lib/mediaStreamRoutes';

/**
 * The archive job asks for a video's MP4. Stream builds it on the first call;
 * once ready the answer carries a one-hour signed download URL.
 */
export const POST: APIRoute = async ({ locals, url, params }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  try { return videoJson(await prepareClientVideoArchive({ db: env.DB, stream: streamManagementAdapter(), messageId: params.messageId || '' })); }
  catch (error) { return clientVideoErrorResponse(error); }
};
