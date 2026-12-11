export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { deleteMediaCaptionTrack, uploadMediaCaptionTrack } from '../../../../../../../../lib/mediaCaptionWorkflow';
import { authorizeMediaManagement, mediaManagementActorIdentity, mediaWorkflowErrorResponse, streamManagementAdapter } from '../../../../../../../../lib/mediaStreamRoutes';

const languageSchema = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/);
const deletionSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  confirmedDelete: z.literal(true),
}).strict();
const maxCaptionBytes = 10 * 1024 * 1024;

export const PUT: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const language = languageSchema.safeParse(decodeURIComponent(params.language || ''));
  const form = await request.formData().catch(() => null);
  const commandKey = form?.get('commandKey');
  const file = form?.get('file');
  if (!language.success || typeof commandKey !== 'string' || !commandKey.trim() || commandKey.length > 200 || !(file instanceof Blob) || typeof (file as File).name !== 'string') {
    return Response.json({ error: 'A language, command key, and WebVTT file are required' }, { status: 400 });
  }
  const filename = (file as File).name;
  if (!filename.toLocaleLowerCase().endsWith('.vtt') || file.size > maxCaptionBytes) {
    return Response.json({ error: file.size > maxCaptionBytes ? 'Caption files must be 10 MB or smaller' : 'Caption files must use WebVTT (.vtt)' }, { status: 422 });
  }
  try {
    return Response.json(await uploadMediaCaptionTrack({
      db: env.DB,
      adapter: streamManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      stableId: decodeURIComponent(params.stableId || ''),
      commandKey: commandKey.trim(),
      language: language.data,
      file,
      filename,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};

export const DELETE: APIRoute = async ({ locals, params, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const language = languageSchema.safeParse(decodeURIComponent(params.language || ''));
  const input = deletionSchema.safeParse(await request.json().catch(() => null));
  if (!language.success || !input.success) return Response.json({ error: 'Explicit Caption Track deletion confirmation is required' }, { status: 400 });
  try {
    return Response.json(await deleteMediaCaptionTrack({
      db: env.DB,
      adapter: streamManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      stableId: decodeURIComponent(params.stableId || ''),
      language: language.data,
      ...input.data,
    }));
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
