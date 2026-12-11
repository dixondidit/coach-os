export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyMediaManagement } from '../../lib/mediaManagementProxy';

export const GET: APIRoute = ({ request }) => proxyMediaManagement(request, '/api/admin/media/adoption-review');
