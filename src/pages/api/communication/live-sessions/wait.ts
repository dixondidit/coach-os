export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { liveSessionKit } from '../../../../lib/liveSessionKit';
import { waitForLiveSession } from '../../../../lib/liveSessions';

export const POST: APIRoute = ({ locals, request, url }) =>
  waitForLiveSession({ db: env.DB, kit: liveSessionKit(), user: locals.user, request, url });
