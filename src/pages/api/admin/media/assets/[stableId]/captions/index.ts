export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { authorizeMediaManagement, mediaWorkflowErrorResponse } from '../../../../../../../lib/mediaStreamRoutes';
import { readMediaCaptionState } from '../../../../../../../lib/mediaCaptionWorkflow';

export const GET: APIRoute = async ({ locals, params }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  try {
    return Response.json(await readMediaCaptionState(
      env.DB,
      decodeURIComponent(params.stableId || ''),
    ));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
