export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { authorizeMediaManagement, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaStreamRoutes';
import { readStreamUploadReservation } from '../../../../../../lib/mediaStreamWorkflow';

export const GET: APIRoute = async ({ locals, params }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  try {
    return Response.json(await readStreamUploadReservation(env.DB, decodeURIComponent(params.id || '')));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
