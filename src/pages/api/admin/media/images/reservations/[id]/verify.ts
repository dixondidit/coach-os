export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from '../../../../../../../lib/mediaImageRoutes';
import { readVerifiedMediaCatalogueItem } from '../../../../../../../lib/mediaCatalogue';
import { configuredHostedImageFacts } from '../../../../../../../lib/mediaDiscoveryRoutes';
import { verifyImageUpload } from '../../../../../../../lib/mediaImageWorkflow';

const commandSchema = z.object({ commandKey: z.string().trim().min(1).max(200) }).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const command = commandSchema.safeParse(await request.json().catch(() => null));
  if (!command.success) return Response.json({ error: 'Invalid image verification command' }, { status: 400 });
  try {
    const result = await verifyImageUpload({
      db: env.DB,
      adapter: imagesManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      reservationId: decodeURIComponent(params.id || ''),
      commandKey: command.data.commandKey,
      imageFacts: configuredHostedImageFacts(),
      metadataConfig: mediaMetadataConfig(),
    });
    return Response.json({
      ...result,
      catalogueAsset: await readVerifiedMediaCatalogueItem(env.DB, result.asset.stableId),
    });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
