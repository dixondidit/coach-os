import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { requiresCloudflareAccess } from '../src/lib/accessPolicy';
import {
  deletePushSubscription,
  pushPayload,
  pushSubscriptionSchema,
  savePushSubscription,
  sendPushNotice,
} from '../src/lib/pushNotifications';
import { readMigrationOrInitial } from './support/d1-migrations.mjs';
import { createPushDevice, createVapidKeys, fakePushService } from './support/fake-push-service';

const migrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));
const migration = readMigrationOrInitial(migrationsDir, '0019_push_subscriptions.sql');

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(migration);
  const wrap = (statement: ReturnType<DatabaseSync['prepare']>, values: SQLInputValue[] = []) => ({
    bind: (...next: SQLInputValue[]) => wrap(statement, next),
    first: async () => statement.get(...values) || null,
    all: async () => ({ results: statement.all(...values) }),
    run: async () => { const result = statement.run(...values); return { success: true, meta: { changes: Number(result.changes) } }; },
  });
  const db: any = { prepare: (sql: string) => wrap(sqlite.prepare(sql)) };
  const endpoints = (email: string) => sqlite.prepare('SELECT endpoint FROM push_subscriptions WHERE client_email = ? ORDER BY endpoint').all(email).map((row) => row.endpoint);
  return { db, endpoints };
}

test('the payload is a fixed title and a dashboard URL, never content, defaulting to Coach when unbranded', () => {
  assert.deepEqual(pushPayload('message'), { title: 'New message from Coach', url: '/dashboard/messages' });
  assert.deepEqual(pushPayload('plan'), { title: 'Coach updated your plan', url: '/dashboard' });
  assert.deepEqual(pushPayload('message', 'Coach'), { title: 'New message from Coach', url: '/dashboard/messages' });
  assert.deepEqual(pushPayload('plan', 'Coach'), { title: 'Coach updated your plan', url: '/dashboard' });
  assert.deepEqual(pushPayload('recap'), { title: 'Your session recap is ready', url: '/dashboard/sessions' });
  assert.deepEqual(pushPayload('workout'), { title: 'Your workout for today is up', url: '/dashboard' });
});

test('/api/push/ routes sit behind Access', () => {
  assert.equal(requiresCloudflareAccess('/api/push/subscribe'), true);
  assert.equal(requiresCloudflareAccess('/api/push/unsubscribe'), true);
});

test('subscriptions accept a browser toJSON() and reject anything that could not be pushed to', async () => {
  const { subscription } = await createPushDevice('https://fcm.googleapis.com/fcm/send/device-a');
  assert.ok(pushSubscriptionSchema.safeParse(subscription).success);
  assert.ok(pushSubscriptionSchema.safeParse({ endpoint: subscription.endpoint, keys: subscription.keys }).success);
  assert.ok(!pushSubscriptionSchema.safeParse({ ...subscription, endpoint: 'http://push.example/device' }).success);
  assert.ok(!pushSubscriptionSchema.safeParse({ ...subscription, keys: { ...subscription.keys, auth: 'short' } }).success);
  assert.ok(!pushSubscriptionSchema.safeParse({ ...subscription, keys: { ...subscription.keys, p256dh: `${subscription.keys.p256dh.slice(1)}+` } }).success);
});

test('one row per device: re-subscribing moves the device, and a client can only remove their own', async () => {
  const { db, endpoints } = fixture();
  const { subscription } = await createPushDevice('https://web.push.apple.com/device-a');
  await savePushSubscription(db, 'first@example.com', subscription, 'iPhone', 1);
  await savePushSubscription(db, 'client@example.com', subscription, 'iPhone', 2);
  assert.deepEqual(endpoints('first@example.com'), []);
  assert.deepEqual(endpoints('client@example.com'), [subscription.endpoint]);

  await deletePushSubscription(db, 'other@example.com', subscription.endpoint);
  assert.deepEqual(endpoints('client@example.com'), [subscription.endpoint]);
  await deletePushSubscription(db, 'client@example.com', subscription.endpoint);
  assert.deepEqual(endpoints('client@example.com'), []);
});

test('sending reaches every device of that client and prunes the ones the push service says are gone', async () => {
  const { db, endpoints } = fixture();
  const vapid = await createVapidKeys();
  const live = await createPushDevice('https://fcm.googleapis.com/fcm/send/live');
  const gone = await createPushDevice('https://web.push.apple.com/gone');
  const unknown = await createPushDevice('https://updates.push.services.mozilla.com/wpush/v2/unknown');
  const flaky = await createPushDevice('https://fcm.googleapis.com/fcm/send/flaky');
  const otherClient = await createPushDevice('https://fcm.googleapis.com/fcm/send/other');
  for (const device of [live, gone, unknown, flaky]) await savePushSubscription(db, 'client@example.com', device.subscription, null);
  await savePushSubscription(db, 'other@example.com', otherClient.subscription, null);

  const statuses: Record<string, number> = { [gone.subscription.endpoint]: 410, [unknown.subscription.endpoint]: 404, [flaky.subscription.endpoint]: 500 };
  const service = fakePushService({ vapidPublicKey: vapid.publicKey, devices: [live, gone, unknown, flaky, otherClient], status: (endpoint) => statuses[endpoint] ?? 201 });

  const outcome = await sendPushNotice(db, 'client@example.com', 'message', { vapid, send: service.fetch, coachName: 'Coach' });

  assert.deepEqual(service.failures, []);
  assert.deepEqual(outcome, { sent: 1, pruned: 2, refused: 1, unknown: 0 });
  assert.deepEqual(service.deliveries, [{
    endpoint: live.subscription.endpoint,
    payload: { title: 'New message from Coach', url: '/dashboard/messages' },
    ttl: '43200',
    topic: 'message',
    urgency: 'normal',
  }]);
  // 404 and 410 delete the row; a 500 keeps it for the next notice; other clients are untouched.
  assert.deepEqual(endpoints('client@example.com'), [flaky.subscription.endpoint, live.subscription.endpoint]);
  assert.deepEqual(endpoints('other@example.com'), [otherClient.subscription.endpoint]);
});

test('a timeout or network error is unknown, not refused: the push may still have arrived', async () => {
  const { db, endpoints } = fixture();
  const vapid = await createVapidKeys();
  const device = await createPushDevice('https://fcm.googleapis.com/fcm/send/slow');
  await savePushSubscription(db, 'client@example.com', device.subscription, null);
  const timedOut = async () => { throw new DOMException('The operation timed out.', 'TimeoutError'); };

  const outcome = await sendPushNotice(db, 'client@example.com', 'workout', { vapid, send: timedOut });

  assert.deepEqual(outcome, { sent: 0, pruned: 0, refused: 0, unknown: 1 });
  assert.deepEqual(endpoints('client@example.com'), [device.subscription.endpoint]);
});
