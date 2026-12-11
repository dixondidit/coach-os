export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { readMediaAdoptionReview } from '../../../../lib/mediaAdoption';
import { mediaAdoptionReadiness } from '../../../../lib/mediaAdoptionProviders';
import { authorizeMediaManagement, mediaWorkflowErrorResponse } from '../../../../lib/mediaImageRoutes';

export const GET: APIRoute = async ({ locals }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  try {
    return Response.json(await readMediaAdoptionReview({ db: env.DB, ...mediaAdoptionReadiness() }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
