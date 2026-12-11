export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { applyMediaAdoption } from '../../../../../lib/mediaAdoption';
import { mediaAdoptionProviderAdapter, mediaAdoptionReadiness } from '../../../../../lib/mediaAdoptionProviders';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from '../../../../../lib/mediaImageRoutes';

export const adoptionInputSchema = z.object({
  stableId: z.string().trim().min(1).max(500),
  commandKey: z.string().trim().min(1).max(200),
  decision: z.enum(['private', 'public', 'leave-discovered']),
  title: z.string().trim().min(1).max(200).optional(),
}).strict().superRefine((input, context) => {
  if (input.decision !== 'leave-discovered' && !input.title) {
    context.addIssue({ code: 'custom', path: ['title'], message: 'An internal title is required' });
  }
});

export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = adoptionInputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid Media Adoption command' }, { status: 400 });
  try {
    return Response.json(await applyMediaAdoption({
      db: env.DB,
      actorIdentity: mediaManagementActorIdentity(locals),
      providerAdapter: mediaAdoptionProviderAdapter,
      ...mediaAdoptionReadiness(),
      metadataConfig: mediaMetadataConfig(),
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
