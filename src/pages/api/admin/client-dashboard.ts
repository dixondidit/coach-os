export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB, CF_IMAGES_SIGNING_KEY, MEDIA_SIGNED_DELIVERY_ENABLED, MEDIA_STILL_TRANSFORM_ORIGIN } from 'astro:env/server';
import { clientDashboardGet } from '../../../lib/clientDashboardRoute';
import { streamManagementAdapter } from '../../../lib/mediaStreamRoutes';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

export const GET: APIRoute = async ({ locals, url }) => clientDashboardGet({
  db: env.DB,
  identity: locals.user,
  serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB,
  url,
  signingKey: CF_IMAGES_SIGNING_KEY,
  stillTransformOrigin: MEDIA_STILL_TRANSFORM_ORIGIN,
  mediaEnabled: MEDIA_SIGNED_DELIVERY_ENABLED,
  streamAdapter: mediaStreamAdapterFor(url),
  defaultTimeZone: getWorkerTenantConfig().defaultTimeZone,
});

export const ALL: APIRoute = () => Response.json(
  { error: 'Method not allowed' },
  { status: 405, headers: { Allow: 'GET', 'Cache-Control': 'private, no-store' } },
);

function mediaStreamAdapterFor(url: URL) {
  if (!/^(media\/(playback|thumbnail)\/|communication\/videos\/)/.test(url.searchParams.get('resource') || '')) return undefined;
  try { return streamManagementAdapter(); }
  catch { return undefined; }
}
