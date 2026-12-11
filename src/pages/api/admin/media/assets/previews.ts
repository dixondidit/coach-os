export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { MEDIA_STILL_TRANSFORM_ORIGIN } from 'astro:env/server';
import { MEDIA_PREVIEW_BATCH_LIMIT, mediaPreviewBatchSchema, signMediaPreviewBatch } from '../../../../../lib/mediaPreviewBatch';
import { authorizeMediaManagement, imagesManagementAdapter } from '../../../../../lib/mediaImageRoutes';
import { signManagedImagePreview } from '../../../../../lib/mediaImageWorkflow';
import { streamManagementAdapter } from '../../../../../lib/mediaStreamRoutes';
import { signManagedStreamThumbnail } from '../../../../../lib/mediaStreamWorkflow';

const privateHeaders = { 'Cache-Control': 'private, no-store' };

export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return privateResponse(denied);

  const input = mediaPreviewBatchSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) {
    return Response.json(
      { error: `A batch of 1 to ${MEDIA_PREVIEW_BATCH_LIMIT} Media Asset preview requests is required` },
      { status: 400, headers: privateHeaders },
    );
  }

  let images: ReturnType<typeof imagesManagementAdapter> | undefined;
  let stream: ReturnType<typeof streamManagementAdapter> | undefined;
  const adapterForImages = () => images ??= imagesManagementAdapter();
  const adapterForStream = () => stream ??= streamManagementAdapter();
  const results = await signMediaPreviewBatch(input.data.requests, async ({ stableId, timeSeconds }) => {
    if (timeSeconds === null) {
      return signManagedImagePreview(env.DB, adapterForImages(), stableId, undefined, { transformOrigin: MEDIA_STILL_TRANSFORM_ORIGIN });
    }
    return signManagedStreamThumbnail(env.DB, adapterForStream(), stableId, timeSeconds);
  });
  return Response.json({ results }, { headers: privateHeaders });
};

function privateResponse(response: Response) {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', privateHeaders['Cache-Control']);
  return new Response(response.body, { status: response.status, headers });
}
