export const prerender = false;

import type { APIRoute } from 'astro';
import { z } from 'zod';
import { mediaReplacementTargets, stageMediaReplacement } from '../../lib/mediaReplacement';

const replaceSchema = z.object({
  oldStableId: z.string().trim().min(1),
  newStableId: z.string().trim().min(1),
  newUrl: z.string().url(),
  newMediaType: z.enum(['image', 'animation', 'video']),
  selectedTargetKeys: z.array(z.string().trim().min(1)).max(500),
}).strict();

export const GET: APIRoute = async ({ url }) => {
  const stableId = url.searchParams.get('stableId');
  if (!stableId) return Response.json({ error: 'Missing Media Asset identity' }, { status: 400 });
  return Response.json({ targets: await mediaReplacementTargets(stableId) });
};

export const POST: APIRoute = async ({ request }) => {
  const input = replaceSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return Response.json({ error: 'Invalid Media Asset replacement' }, { status: 400 });
  try { return Response.json(await stageMediaReplacement(input.data)); }
  catch (cause) { return Response.json({ error: cause instanceof Error ? cause.message : 'Could not stage Media Asset replacement' }, { status: 409 }); }
};
