export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { z } from 'zod';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';

type PublicationRow = { id: string; actorIdentity: string; baselineVersion: string; operationsJson: string; beforeJson: string; afterJson: string; createdAt: number };

export const GET: APIRoute = async ({ locals, url }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const parsedQuery = z.object({ id: z.string().uuid().optional() }).strict().safeParse(Object.fromEntries(url.searchParams));
  if (!parsedQuery.success) return Response.json({ error: 'Invalid publication query' }, { status: 400 });
  const id = parsedQuery.data.id;
  const result = id
    ? await env.DB.prepare(`SELECT id, actor_identity AS actorIdentity, baseline_version AS baselineVersion, operations_json AS operationsJson, before_json AS beforeJson, after_json AS afterJson, created_at AS createdAt FROM publication_records WHERE id = ?`).bind(id).all<PublicationRow>()
    : await env.DB.prepare(`SELECT id, actor_identity AS actorIdentity, baseline_version AS baselineVersion, operations_json AS operationsJson, before_json AS beforeJson, after_json AS afterJson, created_at AS createdAt FROM publication_records ORDER BY created_at DESC, id DESC LIMIT 100`).all<PublicationRow>();
  return Response.json({ publications: result.results });
};
