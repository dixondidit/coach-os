export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { signClientVideoPoster, clientVideoErrorResponse } from '../../../../../../lib/clientMessageVideos';
import { coachRequest, videoJson } from '../../../../../../lib/clientVideoRoutes';
import { streamManagementAdapter } from '../../../../../../lib/mediaStreamRoutes';

/** The still Coach OS rests a message's video on (issue #83), `timeSeconds` into it. */
export const GET: APIRoute = async ({ locals, url, params }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  if (!coach.email) return videoJson({ error: 'Missing email' }, 400);
  try { return videoJson(await signClientVideoPoster({ db: env.DB, stream: streamManagementAdapter(), email: coach.email, messageId: params.messageId || '', timeSeconds: Number(url.searchParams.get('timeSeconds')) })); }
  catch (error) { return clientVideoErrorResponse(error); }
};
