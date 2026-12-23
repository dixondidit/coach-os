export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { clientErasureRequestSchema, eraseClient } from '../../../../lib/clientErasure';
import { MediaProviderRequestError } from '../../../../lib/cloudflareManagementTransport';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';
import { imagesManagementAdapter } from '../../../../lib/mediaImageRoutes';
import { MediaWorkflowError } from '../../../../lib/mediaImageWorkflow';
import { getSiteExtensions, mergeTableRules } from '../../../../lib/siteExtensions';
import { streamManagementAdapter } from '../../../../lib/mediaStreamRoutes';
import { getWorkerTenantConfig } from '../../../../lib/workerTenant';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

/**
 * Erase one client from production D1, Stream and Images (issue #384). Only
 * Coach OS's service identity may call it, from `npm run client:erase`.
 * Body `{ email, execute? }`: without `execute` it only lists what would go.
 */
export const POST: APIRoute = async ({ locals, request }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) return json({ error: 'Unauthorized' }, 401);
  const parsed = clientErasureRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: 'Body must be { email, execute? }' }, 400);
  try {
    const { email, execute } = parsed.data;
    // Built on first use, so a client with no videos or images needs no provider tokens.
    const stream = { deleteAsset: (uid: string) => streamManagementAdapter().deleteAsset(uid) };
    const images = { deleteAsset: (id: string) => imagesManagementAdapter().deleteAsset(id) };
    const extraTables = mergeTableRules(
      getSiteExtensions().erasureTables,
      getWorkerTenantConfig().extraEmailErasureTables,
    );
    return json(await eraseClient({
      db: env.DB,
      replays: env.VIDEO_REPLAYS,
      stream,
      images,
      email,
      execute,
      extraTables,
    }));
  } catch (error) {
    if (error instanceof MediaWorkflowError) return json({ error: error.message }, error.status);
    if (error instanceof MediaProviderRequestError) return json({ error: `${error.message}. Nothing in D1 was deleted; run the erase again.` }, 502);
    logEvent('client-erasure.failed', { route: '/api/admin/clients/erasure', status: 500 }, error);
    return json({ error: 'Client erasure failed' }, 500);
  }
};

export const ALL: APIRoute = () => json({ error: 'Method not allowed' }, 405);
