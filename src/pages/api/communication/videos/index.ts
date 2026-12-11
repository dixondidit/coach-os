export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { startClientVideoUpload, clientVideoErrorResponse } from '../../../../lib/clientMessageVideos';
import { clientEmail, videoJson } from '../../../../lib/clientVideoRoutes';
import { requireSameOrigin } from '../../../../lib/sameOrigin';
import { requireActiveClient } from '../../../../lib/activeClient';
import { streamManagementAdapter } from '../../../../lib/mediaStreamRoutes';

/** Start a video message: store it and return a one-time tus upload URL for Cloudflare Stream. */
export const POST: APIRoute = async ({ locals, url, request }) => {
  const email = clientEmail(locals);
  if (!email) return videoJson({ error: 'Unauthorized' }, 401);
  const forbidden = requireSameOrigin(request, url);
  if (forbidden) return forbidden;
  const inactive = await requireActiveClient(env.DB, email);
  if (inactive) return inactive;
  try {
    const body = await request.json().catch(() => null);
    return videoJson(await startClientVideoUpload({ db: env.DB, stream: streamManagementAdapter(), email, body }));
  } catch (error) { return clientVideoErrorResponse(error); }
};
