export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { communicationErrorResponse, communicationGet, communicationPost } from '../../lib/communicationRoute';
import { refreshClientVideos } from '../../lib/clientVideoRoutes';
import { requireSameOrigin } from '../../lib/sameOrigin';
import { requireActiveClient } from '../../lib/activeClient';
import { getWorkerTenantConfig } from '../../lib/workerTenant';

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

export const GET: APIRoute = async ({ locals, url }) => {
  const email = locals.user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  const inactive = await requireActiveClient(env.DB, email);
  if (inactive) return inactive;
  // After the response, so a slow Stream never holds up Messages; the thread's
  // next poll shows what it found.
  locals.cfContext.waitUntil(refreshClientVideos(locals, email));
  try { return json(await communicationGet(env.DB, email, 'client', url)); }
  catch (error) { return communicationErrorResponse(error); }
};

export const POST: APIRoute = async ({ locals, url, request }) => {
  const email = locals.user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  const forbidden = requireSameOrigin(request, url);
  if (forbidden) return forbidden;
  const inactive = await requireActiveClient(env.DB, email);
  if (inactive) return inactive;
  const tenant = getWorkerTenantConfig();
  try {
    return json(await communicationPost({
      db: env.DB,
      email,
      role: 'client',
      body: await request.json(),
      resendApiKey: env.RESEND_API_KEY,
      emailFrom: tenant.emailFrom,
      coachAlertEmail: tenant.coachAlertEmail,
      coachName: tenant.branding.coachName,
      publicOrigin: tenant.branding.publicOrigin,
      coachOsPublicOrigin: tenant.coachOsPublicOrigin,
      waitUntil: (promise) => locals.cfContext.waitUntil(promise),
    }));
  }
  catch (error) { return communicationErrorResponse(error); }
};
