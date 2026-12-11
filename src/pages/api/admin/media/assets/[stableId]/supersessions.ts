export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { supersedeManagedMediaAsset } from '../../../../../../lib/mediaLifecycle';

// Replace flow (ADR 0025): the asset in the URL is the one being replaced.
const inputSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  expectedCatalogueVersion: z.number().int().positive(),
  supersededByStableId: z.string().trim().min(1).max(200),
}).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = inputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid Media Asset supersession' }, { status: 400 });
  try {
    return Response.json(await supersedeManagedMediaAsset({
      db: env.DB,
      stableId: decodeURIComponent(params.stableId || ''),
      actorIdentity: mediaManagementActorIdentity(locals),
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
