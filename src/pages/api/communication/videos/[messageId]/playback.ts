export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { signClientVideoPlayback, clientVideoErrorResponse } from '../../../../../lib/clientMessageVideos';
import { clientEmail, videoJson } from '../../../../../lib/clientVideoRoutes';
import { streamManagementAdapter } from '../../../../../lib/mediaStreamRoutes';
import { requireActiveClient } from '../../../../../lib/activeClient';

/** A signed playback link, only for the client who sent the video (ADR 0042). */
export const GET: APIRoute = async ({ locals, params }) => {
  const email = clientEmail(locals);
  if (!email) return videoJson({ error: 'Unauthorized' }, 401);
  const inactive = await requireActiveClient(env.DB, email);
  if (inactive) return inactive;
  try { return videoJson(await signClientVideoPlayback({ db: env.DB, stream: streamManagementAdapter(), email, messageId: params.messageId || '' })); }
  catch (error) { return clientVideoErrorResponse(error); }
};
