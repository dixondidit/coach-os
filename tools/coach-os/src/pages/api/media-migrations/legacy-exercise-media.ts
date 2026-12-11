export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyMediaManagement } from '../../../lib/mediaManagementProxy';

export const POST: APIRoute = ({ request }) => proxyMediaManagement(request, '/api/admin/media/migrations/legacy-exercise-media');
