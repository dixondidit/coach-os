import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createPushDevice } from './support/fake-push-service';
import { registerClientFixture } from './support/plan-fixture';

// /api/push/* through the real local Worker with mock Access, against the
// disposable D1. No VAPID keys are configured here, so nothing is sent.
const app = 'http://127.0.0.1:4323';
const headers = { Origin: app };
const as = (route: string, email: string) => `${app}${route}?impersonate=${encodeURIComponent(email)}`;

function storedRows(endpoint: string) {
  const root = process.cwd();
  // `--json` prints through Wrangler's logger, so a quieter WRANGLER_LOG would swallow the result.
  const output = execFileSync(path.join(root, 'node_modules/.bin/wrangler'), [
    'd1', 'execute', 'coach-os-db', '--local', '--config', 'wrangler.example.toml', '--persist-to', path.join(root, '.e2e-state/d1'), '--json',
    '--command', `SELECT client_email, user_agent FROM push_subscriptions WHERE endpoint = '${endpoint.replace(/'/g, "''")}'`,
  ], { cwd: root, env: { ...process.env, WRANGLER_LOG: 'log' }, encoding: 'utf8' });
  return (JSON.parse(output) as Array<{ results: Array<{ client_email: string; user_agent: string | null }> }>)[0].results;
}

test('a device subscribes once, moves with its owner, and only its owner can remove it', async ({ request }) => {
  const { subscription } = await createPushDevice(`https://fcm.googleapis.com/fcm/send/e2e-${Date.now()}`);
  const first = 'e2e-push-first@example.com';
  const owner = 'e2e-push-owner@example.com';
  // Only registered clients may subscribe (#379).
  expect((await request.post(as('/api/push/subscribe', 'e2e-push-stranger@example.com'), { headers, data: subscription })).status()).toBe(403);
  await registerClientFixture(request, first);
  await registerClientFixture(request, owner);

  expect((await request.get(as('/api/push/subscribe', owner))).status()).toBe(503);
  expect((await request.post(as('/api/push/subscribe', owner), { data: subscription })).status()).toBe(403);
  expect((await request.post(as('/api/push/subscribe', owner), { headers, data: { ...subscription, endpoint: 'http://push.example/x' } })).status()).toBe(400);

  const subscribed = await request.post(as('/api/push/subscribe', first), { headers: { ...headers, 'User-Agent': 'E2E iPhone' }, data: subscription });
  expect(subscribed.status(), await subscribed.text()).toBe(200);
  expect(storedRows(subscription.endpoint)).toEqual([{ client_email: first, user_agent: 'E2E iPhone' }]);

  expect((await request.post(as('/api/push/subscribe', owner), { headers, data: subscription })).status()).toBe(200);
  expect(storedRows(subscription.endpoint).map((row) => row.client_email)).toEqual([owner]);

  expect((await request.post(as('/api/push/unsubscribe', first), { headers, data: { endpoint: subscription.endpoint } })).status()).toBe(200);
  expect(storedRows(subscription.endpoint)).toHaveLength(1);
  expect((await request.post(as('/api/push/unsubscribe', owner), { headers, data: { endpoint: subscription.endpoint } })).status()).toBe(200);
  expect(storedRows(subscription.endpoint)).toEqual([]);
});
