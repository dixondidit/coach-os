export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { isLibraryServiceIdentity } from '../../../lib/libraryServiceAuth';
import { PLAN_PUBLICATION_PRECONDITION } from '../../../lib/planPublication';
import { isCoachAdmin } from '../../../lib/tenantConfig';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

export const GET: APIRoute = async ({ locals, url }) => {
  if (!isCoachAdmin(locals.user, getWorkerTenantConfig()) && !isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const email = url.searchParams.get('email')?.trim();
  if (!email) return Response.json({ error: "Missing 'email' query parameter" }, { status: 400 });

  const row = await env.DB.prepare('SELECT data FROM client_plans WHERE email = ?')
    .bind(email)
    .first<{ data: string }>();

  return Response.json({ data: row?.data ?? null, publicationPrecondition: PLAN_PUBLICATION_PRECONDITION });
};
