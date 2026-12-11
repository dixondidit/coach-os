export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaWorkflowErrorResponse } from '../../../../../lib/mediaImageRoutes';
import { localMediaAssetReferenceSchema, permanentlyDeleteDiscoveredAsset } from '../../../../../lib/mediaLifecycle';
import { parseRecognizedCloudflareDeliveryUrl } from '../../../../../lib/mediaMigration';
import { discoveredAssetTargetSchema, discoveredLifecycleAdapter } from './deletion-checks';

const inputSchema = discoveredAssetTargetSchema.extend({
  commandKey: z.string().trim().min(1).max(200),
  confirmedProviderAssetId: z.string().trim().min(1),
  acknowledgedExternalConsumers: z.literal(true),
  localReferences: z.array(localMediaAssetReferenceSchema).max(300).default([]),
}).strict();

/**
 * Permanently delete a Discovered Media Asset from Cloudflare (ADR 0037). The
 * command re-runs the deletion-safety inspection immediately before the
 * provider call, records a Media Action Record, and replays by command key.
 */
export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = inputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid Discovered Media Asset deletion confirmation' }, { status: 400 });
  try {
    return Response.json(await permanentlyDeleteDiscoveredAsset({
      db: env.DB,
      actorIdentity: mediaManagementActorIdentity(locals),
      providerAdapter: discoveredLifecycleAdapter,
      parseDeliveryUrl: parseRecognizedCloudflareDeliveryUrl,
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
