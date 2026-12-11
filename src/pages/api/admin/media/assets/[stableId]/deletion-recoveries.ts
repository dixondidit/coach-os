export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { authorizeMediaManagement, imagesManagementAdapter, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { streamManagementAdapter } from '../../../../../../lib/mediaStreamRoutes';
import { recoverManagedMediaAssetDeletion } from '../../../../../../lib/mediaLifecycle';

// Resolves an indeterminate permanent deletion after re-inspecting the provider.
// No Coach OS control calls this yet; run it with the Library service token.
export const POST: APIRoute = async ({ locals, params }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  try {
    return Response.json(await recoverManagedMediaAssetDeletion({
      db: env.DB,
      stableId: decodeURIComponent(params.stableId || ''),
      providerAdapter: (provider) => provider === 'cloudflare-images' ? imagesManagementAdapter() : streamManagementAdapter(),
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
