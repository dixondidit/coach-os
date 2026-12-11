export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { refreshMediaCaptionTracks } from '../../../../../../../lib/mediaCaptionWorkflow';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaWorkflowErrorResponse, streamManagementAdapter } from '../../../../../../../lib/mediaStreamRoutes';

const refreshSchema = z.object({ commandKey: z.string().trim().min(1).max(200) }).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = refreshSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'A Caption Track refresh command key is required' }, { status: 400 });
  try {
    return Response.json(await refreshMediaCaptionTracks({
      db: env.DB,
      adapter: streamManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      stableId: decodeURIComponent(params.stableId || ''),
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
