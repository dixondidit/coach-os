export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { configuredHostedImageFacts } from '../../../../../../lib/mediaDiscoveryRoutes';
import { reconcileMediaCatalogue } from '../../../../../../lib/mediaReconciliation';
import { streamManagementAdapter, streamUploadLimits } from '../../../../../../lib/mediaStreamRoutes';

const commandSchema = z.object({ commandKey: z.string().trim().min(1).max(200) }).strict();

export const POST: APIRoute = async ({ request, locals, params }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const command = commandSchema.safeParse(await request.json().catch(() => null));
  if (!command.success) return Response.json({ error: 'Invalid Media Asset reconciliation command' }, { status: 400 });
  try {
    return Response.json(await reconcileMediaCatalogue({
      db: env.DB,
      imagesAdapter: imagesManagementAdapter(),
      streamAdapter: streamManagementAdapter(),
      imageFacts: configuredHostedImageFacts(),
      streamLimits: streamUploadLimits(),
      actorIdentity: mediaManagementActorIdentity(locals),
      commandKey: command.data.commandKey,
      trigger: 'asset-detail',
      stableId: decodeURIComponent(params.stableId || ''),
      metadataConfig: mediaMetadataConfig(),
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
