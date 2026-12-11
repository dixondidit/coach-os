export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_MEDIA_API_BASE_URL } from 'astro:env/server';
import { z } from 'zod';
import { authorizeMediaManagement, imagesManagementAdapter, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from '../../../../../lib/mediaImageRoutes';
import { configuredHostedImageFacts } from '../../../../../lib/mediaDiscoveryRoutes';
import { importRemoteMedia } from '../../../../../lib/mediaRemoteImportWorkflow';
import { streamManagementAdapter, streamUploadLimits } from '../../../../../lib/mediaStreamRoutes';

const importSchema = z.object({
  commandKey: z.string().trim().min(1).max(200),
  sourceUrl: z.string().trim().min(1).max(2000),
  permissionConfirmed: z.boolean(),
  confirmedSeparateCopy: z.boolean().default(false),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().optional(),
  sourceNote: z.string().trim().max(2000).nullable().optional(),
  containsSpokenInstruction: z.boolean().optional(),
}).strict();

export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = importSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid remote media import' }, { status: 400 });
  try {
    const limits = streamUploadLimits();
    const result = await importRemoteMedia({
      db: env.DB,
      imagesAdapter: imagesManagementAdapter(),
      streamAdapter: streamManagementAdapter(),
      actorIdentity: mediaManagementActorIdentity(locals),
      input: input.data,
      fetch: remoteSourceFetch(),
      imageFacts: configuredHostedImageFacts(),
      maxStreamSizeBytes: limits.maxSizeBytes,
      maxStreamDurationSeconds: limits.maxDurationSeconds,
      metadataConfig: mediaMetadataConfig(),
    });
    const processing = 'processingState' in result && result.processingState === 'processing';
    return Response.json(result, { status: result.recordedOutcome ? 200 : processing ? 202 : 201 });
  } catch (cause) {
    return mediaWorkflowErrorResponse(cause);
  }
};

function remoteSourceFetch(): typeof fetch | undefined {
  const apiBaseUrl = CF_MEDIA_API_BASE_URL;
  if (!apiBaseUrl) return undefined;
  return async (input, init) => {
    const base = apiBaseUrl.endsWith('/') ? apiBaseUrl : `${apiBaseUrl}/`;
    const target = new URL('../remote-source', base);
    target.searchParams.set('url', String(input));
    const response = await fetch(target, init);
    return new Response(init?.method === 'HEAD' ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
