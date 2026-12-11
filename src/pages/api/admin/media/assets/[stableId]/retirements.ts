export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { retireManagedMediaAsset } from '../../../../../../lib/mediaLifecycle';

const inputSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  expectedCatalogueVersion: z.number().int().positive(),
}).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = inputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid Media Asset retirement' }, { status: 400 });
  try {
    return Response.json(await retireManagedMediaAsset({
      db: env.DB,
      stableId: decodeURIComponent(params.stableId || ''),
      actorIdentity: mediaManagementActorIdentity(locals),
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
