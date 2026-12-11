export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { readVerifiedMediaCatalogueItem } from '../../../../../../../lib/mediaCatalogue';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse, streamManagementAdapter, streamUploadLimits } from '../../../../../../../lib/mediaStreamRoutes';
import { reconcileStreamUpload } from '../../../../../../../lib/mediaStreamWorkflow';

const commandSchema = z.object({ commandKey: z.string().trim().min(1).max(200) }).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const command = commandSchema.safeParse(await request.json().catch(() => null));
  if (!command.success) return Response.json({ error: 'Invalid Stream reconciliation command' }, { status: 400 });
  try {
    const result = await reconcileStreamUpload({
      db: env.DB,
      adapter: streamManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      reservationId: decodeURIComponent(params.id || ''),
      commandKey: command.data.commandKey,
      ...streamUploadLimits(),
      metadataConfig: mediaMetadataConfig(),
    });
    return Response.json({
      ...result,
      ...(result.asset ? { catalogueAsset: await readVerifiedMediaCatalogueItem(env.DB, result.asset.stableId) } : {}),
    });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
