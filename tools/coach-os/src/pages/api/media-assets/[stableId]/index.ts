export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyMediaManagement } from '../../../../lib/mediaManagementProxy';
import { collectLocalMediaReferences } from '../../../../lib/mediaLocalReferences';

export const PATCH: APIRoute = ({ request, params }) => proxyMediaManagement(request, `/api/admin/media/assets/${encodeURIComponent(decodeURIComponent(params.stableId || ''))}`);

export const DELETE: APIRoute = async ({ request, params }) => {
  const stableId = decodeURIComponent(params.stableId || '');
  const input = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!input) return Response.json({ error: 'Invalid permanent deletion confirmation' }, { status: 400 });
  const localReferences = await collectLocalMediaReferences(stableId);
  const forwarded = new Request(request.url, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...input, localReferences }),
  });
  return proxyMediaManagement(forwarded, `/api/admin/media/assets/${encodeURIComponent(stableId)}`);
};
