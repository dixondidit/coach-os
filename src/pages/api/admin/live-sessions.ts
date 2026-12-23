export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { readyAppointment } from '../../../lib/appointmentCalls';
import { liveSessionKit } from '../../../lib/liveSessionKit';
import { listLiveSessions, startLiveSession } from '../../../lib/liveSessions';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

// The local dashboard and coach can share a mock subject. Apply the same
// distinction as /api/admin/appointments before starting or confirming a call.
function service(user: App.Locals['user']) {
  const tenant = getWorkerTenantConfig();
  const mockClient = import.meta.env.DEV && user?.email && (user.impersonating || user.email !== tenant.coachEmail);
  return { db: env.DB, identity: mockClient ? undefined : user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, branding: tenant.branding };
}

// Coach OS's Cockpit starts a live session here (#580), and the session worker polls ready transcripts (#581). Service identity only.
export const GET: APIRoute = ({ locals, url }) =>
  listLiveSessions({ ...service(locals.user), url });

export const POST: APIRoute = ({ locals, request }) =>
  startLiveSession({ ...service(locals.user), kit: liveSessionKit(), request });

export const PATCH: APIRoute = ({ locals, request }) =>
  readyAppointment({ ...service(locals.user), request });
