export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../lib/logEvent';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { applyRetention, retentionRequestSchema } from '../../../lib/clientDataRetention';
import { isLibraryServiceIdentity } from '../../../lib/libraryServiceAuth';
import { getSiteExtensions, mergeTableRules } from '../../../lib/siteExtensions';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

/**
 * The 24-month retention rule for contacts, intake and client activity (issue
 * #384). Only Coach OS's service identity may call it, from the daily
 * `npm run data:retention` cron. Body `{ execute? }`: without it, counts only.
 */
export const POST: APIRoute = async ({ locals, request }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) return json({ error: 'Unauthorized' }, 401);
  const parsed = retentionRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ error: 'Body must be { execute? }' }, 400);
  try {
    const extraTables = mergeTableRules(
      getSiteExtensions().retentionTables,
      getWorkerTenantConfig().extraRetentionTables,
    );
    return json(await applyRetention({
      db: env.DB,
      execute: parsed.data.execute,
      extraTables,
    }));
  }
  catch (error) {
    logEvent('retention.failed', { route: '/api/admin/retention', status: 500 }, error);
    return json({ error: 'Retention failed' }, 500);
  }
};

export const ALL: APIRoute = () => json({ error: 'Method not allowed' }, 405);
