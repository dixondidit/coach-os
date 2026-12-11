export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaWorkflowErrorResponse } from '../../../../../../lib/mediaImageRoutes';
import { dismissMediaUploadReservation } from '../../../../../../lib/mediaReconciliation';

const commandSchema = z.object({ commandKey: z.string().trim().min(1).max(200) }).strict();

export const POST: APIRoute = async ({ request, locals, params }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const command = commandSchema.safeParse(await request.json().catch(() => null));
  if (!command.success) return Response.json({ error: 'Invalid reservation dismissal command' }, { status: 400 });
  try {
    return Response.json(await dismissMediaUploadReservation({
      db: env.DB,
      reservationId: decodeURIComponent(params.id || ''),
      actorIdentity: mediaManagementActorIdentity(locals),
      commandKey: command.data.commandKey,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
