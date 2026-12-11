export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { liveSessionKit } from '../../../../../lib/liveSessionKit';
import { joinLiveSession } from '../../../../../lib/liveSessions';

// Mints a fresh participant token for the signed-in client's own active live session (#580).
export const POST: APIRoute = ({ locals, params, request, url }) =>
  joinLiveSession({ db: env.DB, kit: liveSessionKit(), user: locals.user, id: params.id, request, url });
