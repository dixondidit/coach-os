export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_REALTIME_WEBHOOK_KEY_URL, CF_REALTIME_WEBHOOK_PUBLIC_KEY } from 'astro:env/server';
import { handleRealtimeWebhook } from '../../../lib/liveSessions';

// Access-exempt RealtimeKit webhook (#581): authenticated via RSA-SHA256 `rtk-signature`.
export const POST: APIRoute = ({ request }) =>
  handleRealtimeWebhook({
    db: env.DB,
    request,
    publicKeyPem: CF_REALTIME_WEBHOOK_PUBLIC_KEY,
    publicKeyUrl: CF_REALTIME_WEBHOOK_KEY_URL,
  });
