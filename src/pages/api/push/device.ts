export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { hasPushSubscription, pushUnsubscribeSchema } from '../../../lib/pushNotifications';
import { pushRequest } from '../../../lib/pushRoute';

// Body: `{ endpoint }`. Answers whether this device is stored for the signed-in
// client. A POST, so the endpoint stays out of URLs and logs.
export const POST: APIRoute = (context) => pushRequest(context, pushUnsubscribeSchema, async (email, { endpoint }) =>
  ({ stored: await hasPushSubscription(env.DB, email, endpoint) }));
