export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { pushSubscriptionSchema, savePushSubscription, vapidKeys } from '../../../lib/pushNotifications';
import { pushRequest } from '../../../lib/pushRoute';
import { requireActiveClient } from '../../../lib/activeClient';

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

// The key the dashboard passes to `pushManager.subscribe`. 503 means this
// Worker has no VAPID keys, so the dashboard should not offer notifications.
export const GET: APIRoute = async ({ locals }) => {
  if (!locals.user?.email) return json({ error: 'Unauthorized' }, { status: 401 });
  const inactive = await requireActiveClient(env.DB, locals.user.email);
  if (inactive) return inactive;
  const vapid = vapidKeys(env);
  if (!vapid) return json({ error: 'Push notifications are not configured' }, { status: 503 });
  return json({ publicKey: vapid.publicKey });
};

// Body: the browser's `PushSubscription.toJSON()`. Stores this device for the signed-in, active client.
export const POST: APIRoute = (context) => pushRequest(context, pushSubscriptionSchema, async (email, subscription) => {
  await savePushSubscription(env.DB, email, subscription, context.request.headers.get('User-Agent'));
}, (email) => requireActiveClient(env.DB, email));
