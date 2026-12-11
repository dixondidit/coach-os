export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { inspectMediaCaptionVtt } from '../../../../../../../../lib/mediaCaptionWorkflow';
import { authorizeMediaManagement, mediaWorkflowErrorResponse, streamManagementAdapter } from '../../../../../../../../lib/mediaStreamRoutes';

const languageSchema = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/);

export const GET: APIRoute = async ({ locals, params }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const language = languageSchema.safeParse(decodeURIComponent(params.language || ''));
  if (!language.success) return Response.json({ error: 'Invalid Caption Track language' }, { status: 400 });
  try {
    const vtt = await inspectMediaCaptionVtt({
      db: env.DB,
      adapter: streamManagementAdapter(),
      stableId: decodeURIComponent(params.stableId || ''),
      language: language.data,
    });
    return new Response(vtt, { headers: { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'no-store' } });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};
