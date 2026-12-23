export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { clientEmail } from '../../../../../lib/clientVideoRoutes';
import { serveReplay } from '../../../../../lib/clientVideoReplays';

export const GET: APIRoute = ({ locals, params, request }) =>
  serveReplay(env.DB, env.VIDEO_REPLAYS, clientEmail(locals), params.messageId || '', request);
export const HEAD = GET;
