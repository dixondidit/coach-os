export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { deletePushSubscription, pushUnsubscribeSchema } from '../../../lib/pushNotifications';
import { pushRequest } from '../../../lib/pushRoute';

// Body: `{ endpoint }` of the device to forget. Succeeds even if it was never stored.
// Deliberately open to archived clients: forgetting their own device is harmless.
export const POST: APIRoute = (context) => pushRequest(context, pushUnsubscribeSchema, async (email, { endpoint }) => {
  await deletePushSubscription(env.DB, email, endpoint);
});
