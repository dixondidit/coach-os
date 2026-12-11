export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { applyMediaAdoption, bindMediaAdoptionBatch, completeMediaAdoptionBatch } from '../../../../../lib/mediaAdoption';
import { MEDIA_ADOPTION_BATCH_LIMIT } from '../../../../../lib/mediaAdoptionBatch';
import { mediaAdoptionProviderAdapter, mediaAdoptionReadiness } from '../../../../../lib/mediaAdoptionProviders';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from '../../../../../lib/mediaImageRoutes';
import { MediaWorkflowError } from '../../../../../lib/mediaImageWorkflow';

const batchSchema = z.object({
  commandKey: z.string().trim().min(1).max(160),
  decision: z.enum(['private', 'public']),
  confirmed: z.literal(true),
  items: z.array(z.object({
    stableId: z.string().trim().min(1).max(500),
    title: z.string().trim().min(1).max(200),
  // The cap is what one invocation has been watched finish, not what the schema
  // could hold — see MEDIA_ADOPTION_BATCH_LIMIT. The workshop chunks to the same
  // number, so a coach never has to know it exists.
  }).strict()).min(1).max(MEDIA_ADOPTION_BATCH_LIMIT),
}).strict().superRefine((input, context) => {
  const stableIds = input.items.map((item) => item.stableId);
  if (new Set(stableIds).size !== stableIds.length) {
    context.addIssue({ code: 'custom', path: ['items'], message: 'Each Media Asset may appear only once in a batch' });
  }
});

export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = batchSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'A fully previewed and confirmed Media Adoption batch is required' }, { status: 400 });
  const db = env.DB;
  const actorIdentity = mediaManagementActorIdentity(locals);
  let batchAction: Awaited<ReturnType<typeof bindMediaAdoptionBatch>>;
  try {
    batchAction = await bindMediaAdoptionBatch({ db, actorIdentity, ...input.data });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
  const outcomes = [];
  for (const item of input.data.items) {
    try {
      const result = await applyMediaAdoption({
        db,
        actorIdentity,
        providerAdapter: mediaAdoptionProviderAdapter,
        ...mediaAdoptionReadiness(),
        metadataConfig: mediaMetadataConfig(),
        ...item,
        decision: input.data.decision,
        commandKey: `${input.data.commandKey}:asset:${item.stableId}`,
      });
      outcomes.push({ stableId: item.stableId, status: 'succeeded', result });
    } catch (cause) {
      outcomes.push({
        stableId: item.stableId,
        status: cause instanceof MediaWorkflowError && cause.status === 503 ? 'indeterminate' : 'failed',
        error: cause instanceof Error ? cause.message : 'Media Adoption failed',
      });
    }
  }
  await completeMediaAdoptionBatch(db, batchAction.actionId, outcomes);
  return Response.json({ outcomes });
};
