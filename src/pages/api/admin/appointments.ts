export const prerender = false;

import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { env } from 'cloudflare:workers';
import { adminAppointments, writeAppointments } from '../../../lib/appointments';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

// In local demo mode browser users share the mock subject. Only the default
// coach identity can stand in for the service when it also carries an email.
function service(user: App.Locals['user']) {
  const tenant = getWorkerTenantConfig();
  const mockClient = import.meta.env.DEV && user?.email && (user.impersonating || user.email !== tenant.coachEmail);
  return { db: env.DB, identity: mockClient ? undefined : user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, timeZone: tenant.defaultTimeZone };
}

export const GET: APIRoute = ({ locals, url }) => adminAppointments({ ...service(locals.user), url });
export const POST: APIRoute = ({ locals, request }) => writeAppointments({ ...service(locals.user), request });
