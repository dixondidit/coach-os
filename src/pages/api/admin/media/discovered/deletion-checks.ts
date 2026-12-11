export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaWorkflowErrorResponse } from '../../../../../lib/mediaImageRoutes';
import { streamManagementAdapter } from '../../../../../lib/mediaStreamRoutes';
import { inspectDiscoveredAssetDeletion, localMediaAssetReferenceSchema } from '../../../../../lib/mediaLifecycle';
import { parseRecognizedCloudflareDeliveryUrl } from '../../../../../lib/mediaMigration';

export const discoveredAssetTargetSchema = z.object({
  provider: z.enum(['cloudflare-images', 'cloudflare-stream']),
  providerAssetId: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, 'Provider asset id must be a plain identifier'),
});

const inputSchema = discoveredAssetTargetSchema.extend({
  localReferences: z.array(localMediaAssetReferenceSchema).max(300).default([]),
}).strict();

export function discoveredLifecycleAdapter(provider: 'cloudflare-images' | 'cloudflare-stream') {
  return provider === 'cloudflare-images' ? imagesManagementAdapter() : streamManagementAdapter();
}

/**
 * Fresh deletion-safety inspection for a Discovered Media Asset that has no
 * catalogue row (ADR 0037). Read-only: it changes nothing in production or at
 * the provider.
 */
export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = inputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'A provider and plain provider asset id are required' }, { status: 400 });
  try {
    return Response.json({ inspection: await inspectDiscoveredAssetDeletion({
      db: env.DB,
      ...input.data,
      providerAdapter: discoveredLifecycleAdapter,
      parseDeliveryUrl: parseRecognizedCloudflareDeliveryUrl,
    }) });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
