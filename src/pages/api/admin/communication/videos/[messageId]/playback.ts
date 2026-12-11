export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { signClientVideoPlayback, clientVideoErrorResponse } from '../../../../../../lib/clientMessageVideos';
import { coachRequest, videoJson } from '../../../../../../lib/clientVideoRoutes';
import { streamManagementAdapter } from '../../../../../../lib/mediaStreamRoutes';

/** Coach OS playback of a client's video while Stream still has it. */
export const GET: APIRoute = async ({ locals, url, params }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  if (!coach.email) return videoJson({ error: 'Missing email' }, 400);
  try { return videoJson(await signClientVideoPlayback({ db: env.DB, stream: streamManagementAdapter(), email: coach.email, messageId: params.messageId || '' })); }
  catch (error) { return clientVideoErrorResponse(error); }
};
