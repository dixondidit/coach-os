export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { communicationErrorResponse, communicationGet, communicationPost } from '../../../lib/communicationRoute';
import { CommunicationError } from '../../../lib/clientCommunication';
import { isLibraryServiceIdentity } from '../../../lib/libraryServiceAuth';
import { notifyByPush, vapidKeys } from '../../../lib/pushNotifications';
import { refreshClientVideos } from '../../../lib/clientVideoRoutes';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

const authorized = (locals: App.Locals) => isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB);
const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });
async function requireClient(email: string) {
  if (!await env.DB.prepare('SELECT 1 AS found FROM client_plans WHERE email = ?').bind(email).first()) {
    throw new CommunicationError('Client not found', 404);
  }
}

export const GET: APIRoute = async ({ locals, url }) => {
  if (!authorized(locals)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = url.searchParams.get('email')?.trim().toLowerCase();
  if (!email) return json({ error: 'Missing email' }, { status: 400 });
  try {
    await requireClient(email);
    const view = url.searchParams.get('view');
    if (view !== 'workout-exercises' && view !== 'video-workouts') await refreshClientVideos(locals, email);
    return json(await communicationGet(env.DB, email, 'coach', url));
  } catch (error) { return communicationErrorResponse(error); }
};

export const POST: APIRoute = async ({ locals, url, request }) => {
  if (!authorized(locals)) return json({ error: 'Unauthorized' }, { status: 401 });
  const email = url.searchParams.get('email')?.trim().toLowerCase();
  if (!email) return json({ error: 'Missing email' }, { status: 400 });
  try {
    await requireClient(email);
    const tenant = getWorkerTenantConfig();
    return json(await communicationPost({
      db: env.DB,
      email,
      role: 'coach',
      body: await request.json(),
      resendApiKey: env.RESEND_API_KEY,
      emailFrom: tenant.emailFrom,
      coachAlertEmail: tenant.coachAlertEmail,
      coachName: tenant.branding.coachName,
      publicOrigin: tenant.branding.publicOrigin,
      coachOsPublicOrigin: tenant.coachOsPublicOrigin,
      onCoachMessage: () => locals.cfContext.waitUntil(notifyByPush(env.DB, email, 'message', vapidKeys(env), {
        coachName: tenant.branding.coachName,
        vapidSubject: tenant.vapidSubject,
      })),
    }));
  }
  catch (error) { return communicationErrorResponse(error); }
};
