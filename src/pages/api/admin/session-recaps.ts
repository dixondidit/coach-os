export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import {
  sessionPublicationAdminGet,
  sessionPublicationAdminPost,
} from '../../../lib/sessionPublicationRoute';
import { notifyByPush, vapidKeys } from '../../../lib/pushNotifications';
import { getWorkerTenantConfig } from '../../../lib/workerTenant';

export const GET: APIRoute = ({ locals, url }) => sessionPublicationAdminGet({
  db: env.DB, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, url,
});

export const POST: APIRoute = ({ locals, request }) => {
  const tenant = getWorkerTenantConfig();
  return sessionPublicationAdminPost({
    db: env.DB, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, request,
    onPublished: (clientEmail) => locals.cfContext.waitUntil(notifyByPush(env.DB, clientEmail, 'recap', vapidKeys(env), {
      coachName: tenant.branding.coachName,
      vapidSubject: tenant.vapidSubject,
    })),
  });
};
