export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { markClientVideoUploaded, clientVideoErrorResponse } from '../../../../../lib/clientMessageVideos';
import { clientEmail, videoJson } from '../../../../../lib/clientVideoRoutes';
import { requireSameOrigin } from '../../../../../lib/sameOrigin';
import { requireActiveClient } from '../../../../../lib/activeClient';

/** The browser finished the tus upload; the video now waits on Stream's processing. */
export const POST: APIRoute = async ({ locals, url, request, params }) => {
  const email = clientEmail(locals);
  if (!email) return videoJson({ error: 'Unauthorized' }, 401);
  const forbidden = requireSameOrigin(request, url);
  if (forbidden) return forbidden;
  const inactive = await requireActiveClient(env.DB, email);
  if (inactive) return inactive;
  try { return videoJson(await markClientVideoUploaded(env.DB, email, params.messageId || '')); }
  catch (error) { return clientVideoErrorResponse(error); }
};
