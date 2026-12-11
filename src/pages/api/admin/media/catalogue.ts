export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB, MEDIA_CATALOGUE_READ_ENABLED } from 'astro:env/server';
import { z } from 'zod';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';
import { readMediaCatalogue } from '../../../../lib/mediaCatalogue';
import { configuredMediaDiscoveryAdapters } from '../../../../lib/mediaDiscoveryRoutes';

const querySchema = z.object({
  q: z.string().trim().max(100).default(''),
  cursor: z.string().max(512).optional(),
  pageSize: z.coerce.number().int().min(1).max(10_000).default(48),
}).strict();

export const GET: APIRoute = async ({ locals, url }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!MEDIA_CATALOGUE_READ_ENABLED) {
    return Response.json({ error: 'Media Catalogue read capability is disabled' }, { status: 403 });
  }
  const query = querySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) return Response.json({ error: 'Invalid Media Catalogue query' }, { status: 400 });
  const adapters = configuredMediaDiscoveryAdapters();
  if (!adapters) {
    return Response.json({ error: 'Media Catalogue provider access is not configured' }, { status: 503 });
  }
  try {
    return Response.json(await readMediaCatalogue({
      db: env.DB,
      adapters,
      search: query.data.q,
      pageSize: query.data.pageSize,
      cursor: query.data.cursor || null,
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Media Catalogue provider request failed';
    const status = message === 'Invalid Media Catalogue cursor' ? 400 : 502;
    return Response.json({ error: message }, { status });
  }
};
