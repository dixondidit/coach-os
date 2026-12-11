export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from '../../../../lib/mediaImageRoutes';
import { configuredHostedImageFacts } from '../../../../lib/mediaDiscoveryRoutes';
import { reconcileMediaCatalogue } from '../../../../lib/mediaReconciliation';
import { streamManagementAdapter, streamUploadLimits } from '../../../../lib/mediaStreamRoutes';

const commandSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  trigger: z.enum(['manual', 'daily']).default('manual'),
  // A sweep covers a bounded page and answers with `nextAssetId`. Resuming is
  // the caller's job: pass the previous run's `nextAssetId` back with a fresh
  // command key until a run comes back `complete`. Callers do this through
  // `sweepMediaReconciliation` (src/lib/mediaReconciliationSweep.ts).
  afterAssetId: z.number().int().nonnegative().nullish(),
}).strict();

export const POST: APIRoute = async ({ request, locals }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const command = commandSchema.safeParse(await request.json().catch(() => null));
  if (!command.success) return Response.json({ error: 'Invalid Media Reconciliation command' }, { status: 400 });
  try {
    return Response.json(await reconcileMediaCatalogue({
      db: env.DB,
      imagesAdapter: imagesManagementAdapter(),
      streamAdapter: streamManagementAdapter(),
      imageFacts: configuredHostedImageFacts(),
      streamLimits: streamUploadLimits(),
      actorIdentity: mediaManagementActorIdentity(locals),
      commandKey: command.data.commandKey,
      trigger: command.data.trigger,
      afterAssetId: command.data.afterAssetId ?? null,
      metadataConfig: mediaMetadataConfig(),
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
