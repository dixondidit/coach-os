export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import {
  CF_ACCESS_LIBRARY_SERVICE_SUB,
  MEDIA_CATALOGUE_READ_ENABLED,
} from 'astro:env/server';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';
import { readMediaContractReadiness } from '../../../../lib/mediaContract';

export const GET: APIRoute = async ({ locals }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!MEDIA_CATALOGUE_READ_ENABLED) {
    return Response.json({ error: 'Media Catalogue read capability is disabled' }, { status: 403 });
  }
  try {
    return Response.json({ readiness: await readMediaContractReadiness(env.DB) });
  } catch (error) {
    logEvent('media.contract-readiness-failed', { route: '/api/admin/media/contract-readiness', status: 503 }, error);
    return Response.json({ error: 'Media contract readiness is unavailable' }, { status: 503 });
  }
};
