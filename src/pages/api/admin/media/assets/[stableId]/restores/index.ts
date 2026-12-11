export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaManagementActorIdentity, mediaWorkflowErrorResponse } from '../../../../../../../lib/mediaImageRoutes';
import { streamManagementAdapter } from '../../../../../../../lib/mediaStreamRoutes';
import { mediaAdoptionReadiness } from '../../../../../../../lib/mediaAdoptionProviders';
import { restoreManagedMediaInformation } from '../../../../../../../lib/mediaAssetManagement';

const restoreSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  sourceActionId: z.string().trim().min(1).max(200),
  expectedCatalogueVersion: z.number().int().positive(),
}).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = restoreSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid Media Asset restore request' }, { status: 400 });
  try {
    return Response.json(await restoreManagedMediaInformation({
      db: env.DB,
      actorIdentity: mediaManagementActorIdentity(locals),
      stableId: decodeURIComponent(params.stableId || ''),
      accessPolicyAdapter: (provider) => provider === 'cloudflare-images' ? imagesManagementAdapter() : streamManagementAdapter(),
      ...mediaAdoptionReadiness(),
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
