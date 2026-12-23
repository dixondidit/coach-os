export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { clientEmail, coachRequest, videoJson } from '../../../../../lib/clientVideoRoutes';
import { replayUpload } from '../../../../../lib/replayUpload';

export const POST: APIRoute = async ({ locals, url, request }) => {
  const coach = coachRequest(locals, url);
  if (coach.error) return coach.error;
  if (clientEmail(locals)) return videoJson({ error: 'Service identity required' }, 403);
  if (!env.VIDEO_REPLAYS) return videoJson({ error: 'Playback copies are disabled' }, 503);
  try { return await replayUpload(env.DB, env.VIDEO_REPLAYS, request); }
  catch { return videoJson({ error: 'Playback storage unavailable' }, 503); }
};
export const PUT = POST;
