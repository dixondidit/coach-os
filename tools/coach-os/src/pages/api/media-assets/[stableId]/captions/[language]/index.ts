export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyMediaManagement } from '../../../../../../lib/mediaManagementProxy';

function productionPath(params: Record<string, string | undefined>) {
  return `/api/admin/media/assets/${encodeURIComponent(decodeURIComponent(params.stableId || ''))}/captions/${encodeURIComponent(decodeURIComponent(params.language || ''))}`;
}

export const PUT: APIRoute = ({ request, params }) => proxyMediaManagement(request, productionPath(params));
export const DELETE: APIRoute = ({ request, params }) => proxyMediaManagement(request, productionPath(params));
