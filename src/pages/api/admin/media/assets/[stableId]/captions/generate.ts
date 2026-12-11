export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { generateMediaCaptionTrack } from '../../../../../../../lib/mediaCaptionWorkflow';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaWorkflowErrorResponse, streamManagementAdapter } from '../../../../../../../lib/mediaStreamRoutes';

const generationSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  language: z.literal('en'),
  confirmedCostAndAccuracy: z.literal(true),
}).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = generationSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'English caption generation requires cost and accuracy confirmation' }, { status: 400 });
  try {
    const result = await generateMediaCaptionTrack({
      db: env.DB,
      adapter: streamManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      stableId: decodeURIComponent(params.stableId || ''),
      ...input.data,
    });
    return Response.json(result, { status: result.recordedOutcome ? 200 : 202 });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
