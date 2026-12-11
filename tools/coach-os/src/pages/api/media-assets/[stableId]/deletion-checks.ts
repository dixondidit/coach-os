export const prerender = false;

import type { APIRoute } from 'astro';
import { collectLocalMediaReferences } from '../../../../lib/mediaLocalReferences';
import { proxyMediaManagement } from '../../../../lib/mediaManagementProxy';

export const POST: APIRoute = async ({ request, params }) => {
  const stableId = decodeURIComponent(params.stableId || '');
  const localReferences = await collectLocalMediaReferences(stableId);
  const forwarded = new Request(request.url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ localReferences }),
  });
  return proxyMediaManagement(forwarded, `/api/admin/media/assets/${encodeURIComponent(stableId)}/deletion-checks`);
};
