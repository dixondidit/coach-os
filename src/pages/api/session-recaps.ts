export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { sessionPublicationClientGet, sessionPublicationRead } from '../../lib/sessionPublicationRoute';
import { requireActiveClient } from '../../lib/activeClient';

export const GET: APIRoute = async ({ locals }) => {
  // Unsigned-in callers still get sessionPublicationClientGet's 401.
  const email = typeof locals.user?.email === 'string' ? locals.user.email.trim() : '';
  if (email) {
    const inactive = await requireActiveClient(env.DB, email);
    if (inactive) return inactive;
  }
  return sessionPublicationClientGet({ db: env.DB, identity: locals.user });
};

export const POST: APIRoute = ({ locals, request, url }) =>
  sessionPublicationRead({ db: env.DB, user: locals.user, request, url });
