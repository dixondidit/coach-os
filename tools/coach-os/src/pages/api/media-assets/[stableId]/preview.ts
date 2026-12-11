export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyMediaManagement } from '../../../../lib/mediaManagementProxy';

export const GET: APIRoute = ({ request, params, url }) => {
  const search = new URLSearchParams();
  if (url.searchParams.has('timeSeconds')) search.set('timeSeconds', url.searchParams.get('timeSeconds') || '');
  if (url.searchParams.get('static') === '1') search.set('static', '1');
  const query = search.size ? `?${search.toString()}` : '';
  return proxyMediaManagement(request, `/api/admin/media/assets/${encodeURIComponent(decodeURIComponent(params.stableId || ''))}/preview${query}`);
};
