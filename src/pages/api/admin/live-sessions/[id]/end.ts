export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { liveSessionKit } from '../../../../../lib/liveSessionKit';
import { endLiveSession } from '../../../../../lib/liveSessions';

// Coach OS ends a live session here when the coach hangs up (#580). Service identity only.
export const POST: APIRoute = ({ locals, params }) =>
  endLiveSession({ db: env.DB, kit: liveSessionKit(), identity: locals.user, serviceSub: CF_ACCESS_LIBRARY_SERVICE_SUB, id: params.id });
