export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyMediaManagement } from '../../../lib/mediaManagementProxy';

export const GET: APIRoute = ({ request, params }) => proxyMediaManagement(request, `/api/admin/media/stream/reservations/${encodeURIComponent(decodeURIComponent(params.id || ''))}`);
