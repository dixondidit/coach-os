import type { D1Database } from '@cloudflare/workers-types';
import { logEvent } from './logEvent';
import { buildPushPayload } from '@block65/webcrypto-web-push';
import { z } from 'zod';
import { DEFAULT_COACH_BRANDING } from './coachBranding';
import { HABITS, type Habit } from './habitPrompts';

// Default VAPID `sub` claim fallback when neither VAPID_SUBJECT nor PUBLIC_ORIGIN is set.
const DEFAULT_VAPID_SUBJECT = 'mailto:coach@example.com';
// A push the phone has not collected within this window is stale; drop it.
// A scheduled reminder passes its own TTL, ending at the client's local midnight.
const PUSH_TTL_SECONDS = 12 * 60 * 60;

/** The Worker's VAPID key pair, both unpadded base64url: the 65-byte public point and the 32-byte private scalar. */
export type VapidKeys = { publicKey: string; privateKey: string };

/**
 * A browser's `PushSubscription.toJSON()`, as the dashboard posts it to
 * `/api/push/subscribe`. Keys are unpadded base64url: a 65-byte P-256 point
 * and a 16-byte auth secret.
 */
export const pushSubscriptionSchema = z.object({
  endpoint: z.url({ protocol: /^https$/ }).max(2048),
  expirationTime: z.number().nullable().optional(),
  keys: z.object({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{87}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  }),
});
export type PushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>;

/** Body of `/api/push/unsubscribe`: the endpoint of the device to forget. */
export const pushUnsubscribeSchema = pushSubscriptionSchema.pick({ endpoint: true });

/** Stores one row per device; the same endpoint re-subscribing replaces its keys and owner. */
export async function savePushSubscription(db: D1Database, email: string, subscription: PushSubscriptionInput, userAgent: string | null, now = Date.now()) {
  await db.prepare(`INSERT INTO push_subscriptions (endpoint, client_email, p256dh, auth, user_agent, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET client_email = excluded.client_email, p256dh = excluded.p256dh,
      auth = excluded.auth, user_agent = excluded.user_agent, updated_at = excluded.updated_at`)
    .bind(subscription.endpoint, email, subscription.keys.p256dh, subscription.keys.auth, userAgent?.slice(0, 512) ?? null, now, now)
    .run();
}

/** Removes a device, but only from the signed-in client's own subscriptions. */
export async function deletePushSubscription(db: D1Database, email: string, endpoint: string) {
  await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND client_email = ?').bind(endpoint, email).run();
}

/** Whether this device is stored for the signed-in client, not for someone who used it before. */
export async function hasPushSubscription(db: D1Database, email: string, endpoint: string) {
  return await db.prepare('SELECT 1 FROM push_subscriptions WHERE endpoint = ? AND client_email = ?').bind(endpoint, email).first() !== null;
}

/** What a push announces. Each kind is also the push Topic, so a phone that was offline sees one of each, not a backlog. */
export type PushNotice = 'message' | 'feedback' | 'plan' | 'recap' | 'workout' | Habit | 'quiet';
export type PushUrgency = 'low' | 'normal' | 'high';

const habitUrgency = Object.fromEntries(
  Object.entries(HABITS).map(([habit, spec]) => [habit, 'urgency' in spec && spec.urgency ? spec.urgency : 'high']),
) as Record<Habit, PushUrgency>;

const noticeUrgency: Record<PushNotice, PushUrgency> = {
  message: 'normal',
  feedback: 'normal',
  plan: 'normal',
  recap: 'normal',
  workout: 'high',
  ...habitUrgency,
  quiet: 'high',
};

/**
 * The whole push payload: a fixed title and the dashboard page to open. Never
 * message text or plan content, so nothing private passes through the push
 * service.
 */
export function pushPayload(notice: PushNotice, coachName = DEFAULT_COACH_BRANDING.coachName) {
  const name = coachName.trim() || DEFAULT_COACH_BRANDING.coachName;
  switch (notice) {
    case 'message': return { title: `New message from ${name}`, url: '/dashboard/messages' };
    // A coach message with images or a video attached (issue #287).
    case 'feedback': return { title: `${name} sent you feedback`, url: '/dashboard/messages' };
    case 'plan': return { title: `${name} updated your plan`, url: '/dashboard' };
    case 'recap': return { title: 'Your session recap is ready', url: '/dashboard/sessions' };
    // Scheduled reminders (#406, #409, #410) fire at the client's chosen hour and
    // use `high` urgency so Android/FCM wakes Doze promptly instead of deferring
    // until the next screen unlock.
    case 'workout': return { title: 'Your workout for today is up', url: '/dashboard' };
    // The quiet nudge (#410), also from the cron. Never a count of days or "missed".
    case 'quiet': return { title: 'Your next workout is up', url: '/dashboard' };
    default: {
      const habit = HABITS[notice];
      return { title: habit.title, url: habit.url };
    }
  }
}

type SubscriptionRow = { endpoint: string; p256dh: string; auth: string };

/** What one send did, counted per device. */
export type PushOutcome = { sent: number; pruned: number; refused: number; unknown: number };

/**
 * Sends `notice` to every device the client subscribed. Each device ends as one of:
 * - `sent`: the push service accepted it;
 * - `pruned`: a 404 or 410, so the device is gone and its row is deleted;
 * - `refused`: any other error status, or a payload that could not be built.
 *   The device certainly did not get it, and its row stays for the next notice;
 * - `unknown`: a timeout or network error. The push service may still have
 *   accepted it, so a caller must not treat it as undelivered.
 * Never throws for a single device.
 */
export async function sendPushNotice(
  db: D1Database,
  email: string,
  notice: PushNotice,
  options: {
    vapid: VapidKeys;
    send?: typeof fetch;
    ttlSeconds?: number;
    urgency?: PushUrgency;
    coachName?: string;
    vapidSubject?: string;
  },
): Promise<PushOutcome> {
  const send = options.send ?? fetch;
  const { results } = await db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE client_email = ?').bind(email).all<SubscriptionRow>();
  const message = {
    data: pushPayload(notice, options.coachName),
    options: { ttl: options.ttlSeconds ?? PUSH_TTL_SECONDS, topic: notice, urgency: options.urgency ?? noticeUrgency[notice] },
  };
  const vapid = { subject: options.vapidSubject?.trim() || DEFAULT_VAPID_SUBJECT, ...options.vapid };
  // The endpoint is a capability URL; log only its host.
  const failed = (row: SubscriptionRow, error: unknown) => logEvent('push.device-failed', { pushHost: new URL(row.endpoint).host }, error);
  const outcomes = await Promise.all(results.map(async (row) => {
    let request: Awaited<ReturnType<typeof buildPushPayload>>;
    try {
      request = await buildPushPayload(message, { endpoint: row.endpoint, expirationTime: null, keys: { p256dh: row.p256dh, auth: row.auth } }, vapid);
    } catch (error) {
      failed(row, error);
      return 'refused' as const;
    }
    let response: Response;
    try {
      response = await send(row.endpoint, { ...request, signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      failed(row, error);
      return 'unknown' as const;
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 404 || response.status === 410) {
      await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(row.endpoint).run()
        .catch((error) => failed(row, error));
      return 'pruned' as const;
    }
    if (!response.ok) {
      failed(row, new Error(`push service answered ${response.status}`));
      return 'refused' as const;
    }
    return 'sent' as const;
  }));
  const count = (kind: (typeof outcomes)[number]) => outcomes.filter((outcome) => outcome === kind).length;
  return { sent: count('sent'), pruned: count('pruned'), refused: count('refused'), unknown: count('unknown') };
}

/** The Worker's VAPID keys, or null when either is unset (local dev, CI), which turns push off. */
export function vapidKeys(env: { VAPID_PUBLIC_KEY?: string; VAPID_PRIVATE_KEY?: string }): VapidKeys | null {
  return env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY } : null;
}

/**
 * Fire-and-forget form for routes: pass the result to `waitUntil`. Does nothing
 * without VAPID keys, and never rejects.
 */
export async function notifyByPush(
  db: D1Database,
  email: string,
  notice: PushNotice,
  vapid: VapidKeys | null,
  options?: { coachName?: string; vapidSubject?: string },
) {
  if (!vapid) return;
  try { await sendPushNotice(db, email.trim().toLowerCase(), notice, { vapid, coachName: options?.coachName, vapidSubject: options?.vapidSubject }); }
  catch (error) { logEvent('push.notice-failed', { notice }, error); }
}
