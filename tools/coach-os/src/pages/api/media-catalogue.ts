export const prerender = false;

import type { APIRoute } from 'astro';
import { z } from 'zod';
import { browseMediaCatalogue, readCachedMediaCatalogue, refreshMediaCatalogue } from '../../lib/mediaCatalogueCache';
import { MEDIA_CATALOGUE_VIEWS } from '../../lib/mediaCatalogueView';

const querySchema = z.object({
  q: z.string().trim().max(100).default(''),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(24),
  refresh: z.enum(['0', '1']).default('0'),
  view: z.enum(MEDIA_CATALOGUE_VIEWS).default('all'),
  type: z.enum(['all', 'image', 'video']).default('all'),
  sort: z.enum(['newest', 'name-asc', 'name-desc']).default('newest'),
  associationReady: z.enum(['0', '1']).default('0'),
}).strict();

export const GET: APIRoute = async ({ url }) => {
  const query = querySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!query.success) return Response.json({ error: 'Invalid Media Catalogue query' }, { status: 400 });

  let snapshot = await readCachedMediaCatalogue();
  let source: 'live' | 'cache' | 'empty' = snapshot ? 'cache' : 'empty';
  let online = false;
  let error: string | null = null;
  if (query.data.refresh === '1') {
    try {
      snapshot = await refreshMediaCatalogue();
      source = 'live';
      online = true;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Production Media Catalogue is unavailable';
    }
  }

  return Response.json(browseMediaCatalogue(snapshot, {
    search: query.data.q,
    page: query.data.page,
    pageSize: query.data.pageSize,
    view: query.data.view,
    type: query.data.type,
    sort: query.data.sort,
    associationReady: query.data.associationReady === '1',
  }, { source, online, error }));
};
