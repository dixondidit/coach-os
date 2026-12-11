export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyMediaManagement } from '../../../../lib/mediaManagementProxy';

export const GET: APIRoute = ({ request, params, url }) => {
  const search = new URLSearchParams();
  if (url.searchParams.has('posterTimeSeconds')) {
    search.set('posterTimeSeconds', url.searchParams.get('posterTimeSeconds') || '');
  }
  const query = search.size ? `?${search.toString()}` : '';
  return proxyMediaManagement(
    request,
    `/api/admin/media/assets/${encodeURIComponent(decodeURIComponent(params.stableId || ''))}/playback${query}`,
  );
};
