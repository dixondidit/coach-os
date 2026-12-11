export const prerender = false;

import type { APIRoute } from 'astro';
import { collectLocalMediaReferences } from '../../../lib/mediaLocalReferences';

/**
 * Read-only: what Coach OS's unpublished drafts still point at, in the shape
 * production's ADR 0037 deletion checks accept as `localReferences`.
 * `scripts/media-cleanup.mjs` calls it before every inspection and deletion.
 *
 *   GET /api/media-assets/local-references?stableId=media-asset:…
 *   GET /api/media-assets/local-references?providerAssetId=…
 */
export const GET: APIRoute = async ({ url }) => {
  const stableId = url.searchParams.get('stableId')?.trim() || null;
  const providerAssetId = url.searchParams.get('providerAssetId')?.trim() || null;
  if (!stableId && !providerAssetId) return Response.json({ error: 'stableId or providerAssetId is required' }, { status: 400 });
  if ((stableId && stableId.length > 300) || (providerAssetId && !/^[A-Za-z0-9_-]{1,200}$/.test(providerAssetId))) {
    return Response.json({ error: 'stableId or providerAssetId is malformed' }, { status: 400 });
  }
  return Response.json({ localReferences: await collectLocalMediaReferences({ stableId, providerAssetId }) });
};
