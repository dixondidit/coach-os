export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { reserveImageUpload } from '../../../../../../lib/mediaImageWorkflow';

const reservationSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  filename: z.string().trim().min(1).max(255),
  contentType: z.string().trim().min(1).max(100),
  sizeBytes: z.number().int().positive(),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  sourceNote: z.string().trim().max(2000).nullable().optional(),
  contentFingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable().optional(),
}).strict();

export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = reservationSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid image upload reservation' }, { status: 400 });
  try {
    const result = await reserveImageUpload({
      db: env.DB,
      adapter: imagesManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      input: input.data,
      metadataConfig: mediaMetadataConfig(),
    });
    return Response.json(result, { status: result.recordedOutcome ? 200 : 201 });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
