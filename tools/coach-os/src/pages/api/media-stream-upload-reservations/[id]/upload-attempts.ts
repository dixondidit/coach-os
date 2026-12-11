export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyMediaManagement } from '../../../../lib/mediaManagementProxy';

export const POST: APIRoute = ({ request, params }) => proxyMediaManagement(request, `/api/admin/media/stream/reservations/${encodeURIComponent(decodeURIComponent(params.id || ''))}/upload-attempts`);
