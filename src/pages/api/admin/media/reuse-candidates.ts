export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { authorizeMediaManagement } from '../../../../lib/mediaImageRoutes';
import { findMediaReuseCandidates } from '../../../../lib/mediaReuse';

const evidenceSchema = z.object({
  provider: z.enum(['cloudflare-images', 'cloudflare-stream']),
  providerAssetId: z.string().trim().min(1).max(255).nullable().optional(),
  mediaType: z.enum(['image', 'animation', 'video']),
  filename: z.string().trim().min(1).max(255).nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
  contentFingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable(),
}).strict();

export const POST: APIRoute = async ({ locals, request }) => {
  const denied = authorizeMediaManagement(locals);
  if (denied) return denied;
  const input = evidenceSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid Media Asset reuse evidence' }, { status: 400 });
  return Response.json(await findMediaReuseCandidates(env.DB, input.data));
};
