export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { liveSessionKit } from '../../../lib/liveSessionKit';
import { listLiveSessions, startLiveSession } from '../../../lib/liveSessions';
import { getWorkerBranding } from '../../../lib/workerTenant';

// Coach OS's Cockpit starts a live session here (#580), and the session worker polls ready transcripts (#581). Service identity only.
export const GET: APIRoute = ({ locals, url }) =>
  listLiveSessions({ db: env.DB, identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, url });

export const POST: APIRoute = ({ locals, request }) =>
  startLiveSession({ db: env.DB, kit: liveSessionKit(), identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, request, branding: getWorkerBranding() });
