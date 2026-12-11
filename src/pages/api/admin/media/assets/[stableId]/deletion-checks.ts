export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { streamManagementAdapter } from '../../../../../../lib/mediaStreamRoutes';
import { inspectMediaAssetDeletion, localMediaAssetReferenceSchema } from '../../../../../../lib/mediaLifecycle';

const inputSchema = z.object({ localReferences: z.array(localMediaAssetReferenceSchema).max(300).default([]) }).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = inputSchema.safeParse(await request.json().catch(() => ({})));
  if (!input.success) return Response.json({ error: 'Invalid local Media Asset references' }, { status: 400 });
  try {
    return Response.json({ inspection: await inspectMediaAssetDeletion({
      db: env.DB,
      stableId: decodeURIComponent(params.stableId || ''),
      localReferences: input.data.localReferences,
      providerAdapter,
    }) });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};

function providerAdapter(provider: string) {
  return provider === 'cloudflare-images' ? imagesManagementAdapter() : streamManagementAdapter();
}
