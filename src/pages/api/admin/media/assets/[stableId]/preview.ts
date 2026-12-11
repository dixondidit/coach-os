export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { MEDIA_STILL_TRANSFORM_ORIGIN } from 'astro:env/server';
import { authorizeMediaManagement, imagesManagementAdapter, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { signManagedImagePreview } from '../../../../../../lib/mediaImageWorkflow';
import { streamManagementAdapter } from '../../../../../../lib/mediaStreamRoutes';
import { signManagedStreamThumbnail } from '../../../../../../lib/mediaStreamWorkflow';

export const GET: APIRoute = async ({ locals, params, url }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  try {
    if (url.searchParams.has('timeSeconds')) {
      const timeSeconds = Number(url.searchParams.get('timeSeconds'));
      return Response.json({ preview: await signManagedStreamThumbnail(
        env.DB,
        streamManagementAdapter(),
        decodeURIComponent(params.stableId || ''),
        timeSeconds,
      ) });
    }
    return Response.json({ preview: await signManagedImagePreview(
      env.DB,
      imagesManagementAdapter(),
      decodeURIComponent(params.stableId || ''),
      undefined,
      url.searchParams.get('static') === '1' ? { transformOrigin: MEDIA_STILL_TRANSFORM_ORIGIN } : undefined,
    ) });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
