export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from '../../../../../../../lib/mediaImageRoutes';
import { resumeImageUpload } from '../../../../../../../lib/mediaImageWorkflow';

const commandSchema = z.object({ commandKey: z.string().trim().min(1).max(200) }).strict();

export const POST: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const command = commandSchema.safeParse(await request.json().catch(() => null));
  if (!command.success) return Response.json({ error: 'Invalid upload resumption command' }, { status: 400 });
  try {
    const result = await resumeImageUpload({
      db: env.DB,
      adapter: imagesManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      reservationId: decodeURIComponent(params.id || ''),
      commandKey: command.data.commandKey,
      metadataConfig: mediaMetadataConfig(),
    });
    return Response.json(result, { status: result.recordedOutcome ? 200 : 201 });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
