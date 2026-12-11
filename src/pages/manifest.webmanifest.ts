export const prerender = false;

import type { APIRoute } from 'astro';
import { buildWebManifest } from '../lib/webManifest';
import { getWorkerBranding } from '../lib/workerTenant';

export const GET: APIRoute = () =>
  new Response(JSON.stringify(buildWebManifest(getWorkerBranding()), null, 2), {
    status: 200,
    headers: {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
