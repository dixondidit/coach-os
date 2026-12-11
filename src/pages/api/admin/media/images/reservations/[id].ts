export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { authorizeMediaManagement, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { readImageUploadReservation } from '../../../../../../lib/mediaImageWorkflow';

export const GET: APIRoute = async ({ locals, params }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  try {
    return Response.json(await readImageUploadReservation(env.DB, decodeURIComponent(params.id || '')));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
