export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { adminRunsDelete, adminRunsGet, adminRunsPatch, adminRunsPost } from '../../../lib/clientRunsStore';

// Coach OS's client space (through its /api/client-runs proxy): read, log,
// edit and delete outside runs for a client (#570, ADR 0054). Service identity only.
export const GET: APIRoute = ({ locals, url }) =>
  adminRunsGet({ db: env.DB, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, url });

export const POST: APIRoute = ({ locals, url, request }) =>
  adminRunsPost({ db: env.DB, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, url, request });

export const PATCH: APIRoute = ({ locals, url, request }) =>
  adminRunsPatch({ db: env.DB, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, url, request });

export const DELETE: APIRoute = ({ locals, url, request }) =>
  adminRunsDelete({ db: env.DB, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, url, request });
