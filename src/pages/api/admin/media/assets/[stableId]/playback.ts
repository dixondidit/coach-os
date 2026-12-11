export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { streamManagementAdapter } from '../../../../../../lib/mediaStreamRoutes';
import { signManagedStreamPlayback } from '../../../../../../lib/mediaStreamWorkflow';

const stableIdSchema = z.string().trim().startsWith('media-asset:').max(200);
const playbackQuerySchema = z.object({
  posterTimeSeconds: z.coerce.number().finite().nonnegative().optional(),
}).strict();

export const GET: APIRoute = async ({ locals, params, url }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const stableId = stableIdSchema.safeParse(decodeURIComponent(params.stableId || ''));
  if (!stableId.success) return Response.json({ error: 'Invalid Media Asset identity' }, { status: 400 });
  const query = playbackQuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) return Response.json({ error: 'Poster time must fall within the Stream video duration' }, { status: 400 });
  try {
    return Response.json({ playback: await signManagedStreamPlayback(
      env.DB,
      streamManagementAdapter(),
      stableId.data,
      query.data.posterTimeSeconds ?? null,
    ) });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
