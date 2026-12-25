import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { devices, type BrowserContext, type Page } from '@playwright/test';
import { pushPayload } from '../src/lib/pushNotifications';
import { createPushDevice, createVapidKeys } from './support/fake-push-service';
import { expect, test } from './support/react-browser-test';
import { openClientEditor } from './support/today-client-editor';

// The "Get notified when Coach writes" toggle against the local Worker with
// mock Access (signed in as the coach's address) and the disposable D1. Local
// Chromium cannot reach a real push service, so the page's PushManager is a
// stand-in that hands back a real-shaped subscription; everything from the
// toggle to the stored row, and the worker showing a delivered push, is real.
const app = 'http://127.0.0.1:4323';
const signedIn = 'coach@example.com';

// Full Chromium in its new headless mode: the default headless shell reports
// notifications as blocked whatever is granted, and cannot show one.
test.use({ ...devices['iPhone 12 Pro'], defaultBrowserType: 'chromium', channel: 'chromium' });

function storedRows(endpoint: string) {
  const root = process.cwd();
  // `--json` prints through Wrangler's logger, so a quieter WRANGLER_LOG would swallow the result.
  const output = execFileSync(path.join(root, 'node_modules/.bin/wrangler'), [
    'd1', 'execute', 'coach-os-db', '--local', '--config', 'wrangler.example.toml', '--persist-to', path.join(root, '.e2e-state/d1'), '--json',
    '--command', `SELECT client_email FROM push_subscriptions WHERE endpoint = '${endpoint.replace(/'/g, "''")}'`,
  ], { cwd: root, env: { ...process.env, WRANGLER_LOG: 'log' }, encoding: 'utf8' });
  return (JSON.parse(output) as Array<{ results: Array<{ client_email: string }> }>)[0].results;
}

/** Runs as the installed app, with this device's push subscription kept in localStorage across reloads. */
async function installedAppWithPush(context: BrowserContext, subscription: unknown) {
  await context.addInitScript((json) => {
    Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true });
    const key = 'e2e-push-subscription';
    const fake = (stored: { json: unknown; serverKey: number[] }) => ({
      ...(stored.json as object),
      options: { userVisibleOnly: true, applicationServerKey: new Uint8Array(stored.serverKey).buffer },
      toJSON: () => stored.json,
      unsubscribe: async () => { localStorage.removeItem(key); return true; },
    });
    PushManager.prototype.getSubscription = async function () {
      const stored = localStorage.getItem(key);
      return (stored ? fake(JSON.parse(stored)) : null) as unknown as PushSubscription;
    };
    PushManager.prototype.subscribe = async function (options) {
      const stored = { json, serverKey: Array.from(new Uint8Array(options!.applicationServerKey as ArrayBuffer)) };
      localStorage.setItem(key, JSON.stringify(stored));
      return fake(stored) as unknown as PushSubscription;
    };
  }, subscription);
}

/**
 * The Worker here has no VAPID keys, so the key lookup is answered in the page
 * with a test key. `page.route` cannot do it: once the worker controls the page,
 * its fetches pass through the worker and Playwright no longer sees them.
 */
async function serveVapidKey(context: BrowserContext, publicKey: string) {
  await context.addInitScript((key) => {
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => new URL(String(input instanceof Request ? input.url : input), location.href).pathname === '/api/push/subscribe' && (init?.method ?? 'GET') === 'GET'
      ? Promise.resolve(Response.json({ publicKey: key }))
      : realFetch(input, init);
  }, publicKey);
}

/** Runs SQL against the browser-test production D1. */
function production(sql: string) {
  const root = process.cwd();
  execFileSync(path.join(root, 'node_modules/.bin/wrangler'), [
    'd1', 'execute', 'coach-os-db', '--local', '--config', 'wrangler.example.toml', '--persist-to', path.join(root, '.e2e-state/d1'), '--command', sql,
  ], { cwd: root, env: { ...process.env, WRANGLER_LOG: 'error' }, stdio: 'ignore' });
}

const coachOs = 'http://127.0.0.1:4322';

const toggle = (page: Page) => page.getByRole('switch', { name: 'Get notified when Coach writes' });

test('an iPhone in Safari is told to install the app first and gets no toggle', async ({ page }) => {
  await page.goto(`${app}/dashboard/settings`);
  const card = page.getByRole('region', { name: 'Get notified when Coach writes' });
  await expect(card.getByText('notifications only work in the installed app')).toBeVisible();
  await expect(card.getByRole('link', { name: 'How to install the app' })).toHaveAttribute('href', '/dashboard/guides/install');
  await expect(toggle(page)).toHaveCount(0);
});

test('in the installed app the toggle stores this device, shows a delivered push, and removes the device', async ({ page, context }) => {
  const vapid = await createVapidKeys();
  const { subscription } = await createPushDevice(`https://web.push.apple.com/e2e-toggle-${Date.now()}`);
  await context.grantPermissions(['notifications'], { origin: app });
  await installedAppWithPush(context, subscription);
  await serveVapidKey(context, vapid.publicKey);

  await page.goto(`${app}/dashboard/guides/install`);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'false');
  await expect(toggle(page)).toBeEnabled();

  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('Notifications are on for this device.')).toBeVisible();
  expect(storedRows(subscription.endpoint)).toEqual([{ client_email: signedIn }]);
  // The browser was handed the Worker's key, decoded from base64url.
  const serverKey = await page.evaluate(() => JSON.parse(localStorage.getItem('e2e-push-subscription')!).serverKey as number[]);
  expect(Buffer.from(serverKey).toString('base64url')).toBe(vapid.publicKey);

  // The setting survives a reload, read back from the browser's subscription.
  await page.reload();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');

  // Deliver a message notice straight to the worker, as the push service would.
  const cdp = await context.newCDPSession(page);
  const registrationId = new Promise<string>((resolve) => cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    const ours = registrations.find((registration) => registration.scopeURL === `${app}/` && !registration.isDeleted);
    if (ours) resolve(ours.registrationId);
  }));
  // Read the notifications only after Chrome reports this one displayed. A
  // getNotifications() that starts while the worker's showNotification() is
  // still on its way to the screen makes Chrome delete the stored notification
  // as no longer shown, so every later read is empty (#309).
  const displayed = new Promise<void>((resolve) => cdp.on('BackgroundService.backgroundServiceEventReceived', ({ backgroundServiceEvent }) => {
    if (backgroundServiceEvent.eventName === 'Notification displayed') resolve();
  }));
  await cdp.send('BackgroundService.startObserving', { service: 'notifications' });
  await cdp.send('BackgroundService.setRecording', { shouldRecord: true, service: 'notifications' });
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: app, registrationId: await registrationId, data: JSON.stringify(pushPayload('message', 'Coach')) });
  await displayed;
  expect(await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications())
    .map((notification) => ({ title: notification.title, url: notification.data?.url })))).toEqual([{ title: 'New message from Coach', url: `${app}/dashboard/messages` }]);

  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'false');
  expect(storedRows(subscription.endpoint)).toEqual([]);
});

test('notifications follow the signed-in client on a shared phone, and logging out stops them', async ({ page, context }) => {
  const vapid = await createVapidKeys();
  const { subscription } = await createPushDevice(`https://web.push.apple.com/e2e-shared-${Date.now()}`);
  await context.grantPermissions(['notifications'], { origin: app });
  await installedAppWithPush(context, subscription);
  await serveVapidKey(context, vapid.publicKey);
  const subscribed = () => page.evaluate(() => localStorage.getItem('e2e-push-subscription') !== null);
  const turnOn = async () => {
    await page.goto(`${app}/dashboard/settings`);
    await expect(toggle(page)).toHaveAttribute('aria-checked', 'false');
    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  };

  // The browser is subscribed, but the row belongs to someone else.
  await turnOn();
  production(`UPDATE push_subscriptions SET client_email = 'someone.else@example.com' WHERE endpoint = '${subscription.endpoint}'`);
  await page.reload();
  await expect(toggle(page)).toBeEnabled();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'false');

  // The last client's session expired, so nobody tapped Log out.
  expect(await subscribed()).toBe(true);
  await page.evaluate(() => localStorage.setItem('signed-in-as', 'someone.else@example.com'));
  await page.reload();
  await expect.poll(subscribed).toBe(false);

  await turnOn();
  await page.getByRole('link', { name: 'Log out' }).click();
  await expect.poll(subscribed).toBe(false);
  expect(storedRows(subscription.endpoint)).toEqual([]);

  // With the server out of reach, saving undoes itself and logging out still stops notices here.
  const lose = (path: string) => page.evaluate((path) => {
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => String(input).includes(path) ? Promise.reject(new TypeError('offline')) : real(input, init);
  }, path);
  await page.goto(`${app}/dashboard/settings`);
  await expect(toggle(page)).toBeEnabled();
  await lose('/api/push/subscribe');
  await toggle(page).click();
  await expect(page.getByText("That didn't work")).toBeVisible();
  expect(await subscribed()).toBe(false);
  await turnOn();
  await lose('/api/push/unsubscribe');
  await page.getByRole('link', { name: 'Log out' }).click();
  await expect.poll(subscribed).toBe(false);
  production(`DELETE FROM push_subscriptions WHERE endpoint = '${subscription.endpoint}'`);
});

test('a blocked permission explains where to allow notifications and stores nothing', async ({ page, context }) => {
  const vapid = await createVapidKeys();
  const { subscription } = await createPushDevice(`https://web.push.apple.com/e2e-toggle-denied-${Date.now()}`);
  await installedAppWithPush(context, subscription);
  // The prompt is answered "Don't Allow".
  await context.addInitScript(() => {
    let permission: NotificationPermission = 'default';
    Object.defineProperty(Notification, 'permission', { get: () => permission });
    Notification.requestPermission = async () => (permission = 'denied');
  });
  await serveVapidKey(context, vapid.publicKey);

  await page.goto(`${app}/dashboard/settings`);
  await toggle(page).click();
  await expect(page.getByText("Allow them for Coach in your phone's Settings")).toBeVisible();
  await expect(toggle(page)).toBeDisabled();
  expect(storedRows(subscription.endpoint)).toEqual([]);
});

test('without VAPID keys on the Worker the toggle stays off and says so', async ({ page, context }) => {
  await installedAppWithPush(context, {});
  await page.goto(`${app}/dashboard/settings`);
  await expect(page.getByText("Notifications aren't available right now.")).toBeVisible();
  await expect(toggle(page)).toBeDisabled();
});

test('an installed iPhone app without Web Push is told to update iOS', async ({ page, context }) => {
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true });
    // iOS before 16.4 has no PushManager, even in the installed app.
    delete (window as { PushManager?: unknown }).PushManager;
  });
  await page.goto(`${app}/dashboard/settings`);
  await expect(page.getByText('Notifications need iOS 16.4 or later.')).toBeVisible();
  await expect(toggle(page)).toHaveCount(0);
});

test('with Coach\'s reminders on, the client mutes and unmutes them, and Coach OS shows the mute (#407)', async ({ page, context, browser, request }) => {
  const vapid = await createVapidKeys();
  const { subscription } = await createPushDevice(`https://web.push.apple.com/e2e-remind-me-${Date.now()}`);
  await context.grantPermissions(['notifications'], { origin: app });
  await installedAppWithPush(context, subscription);
  await serveVapidKey(context, vapid.publicKey);
  production(`UPDATE clients SET workout_reminders = 0, reminders_muted = 0 WHERE email = '${signedIn}'`);
  const remindMe = page.getByRole('switch', { name: 'Workout reminders' });
  const coachSettings = async () => (await request.get(`${coachOs}/api/client-reminders?email=${encodeURIComponent(signedIn)}`)).json();

  try {
    // Coach has reminders off: notifications on, but no "Workout reminders".
    await page.goto(`${app}/dashboard/settings`);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await toggle(page).click();
    await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('Notifications are on for this device.')).toBeVisible();
    await expect(remindMe).toHaveCount(0);

    // Coach turns them on: "Workout reminders" shows, on.
    production(`UPDATE clients SET workout_reminders = 1 WHERE email = '${signedIn}'`);
    await page.reload();
    await expect(remindMe).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('Turning reminders off keeps messages, plan updates and recaps on.')).toBeVisible();

    // Muting saves for the client and leaves this device's notifications on.
    await remindMe.click();
    await expect(remindMe).toHaveAttribute('aria-checked', 'false');
    await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
    expect(storedRows(subscription.endpoint)).toEqual([{ client_email: signedIn }]);
    expect(await coachSettings()).toMatchObject({ workoutReminders: true, mutedByClient: true });
    await page.screenshot({ path: 'test-results/reminder-mute/dashboard-muted.png', fullPage: true });
    await page.reload();
    await expect(remindMe).toHaveAttribute('aria-checked', 'false');

    // Coach OS shows the mute beside Coach's switch, which stays on.
    const mirror = new DatabaseSync(path.join(process.cwd(), '.e2e-state/coach.db'));
    try { mirror.prepare("INSERT OR IGNORE INTO clients (email, name, status, display_order) VALUES (?, 'E2E Coach', 'active', 0)").run(signedIn); }
    finally { mirror.close(); }
    const coach = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    try {
      await openClientEditor(coach, coachOs, 'E2E Coach');
      await expect(coach.getByRole('checkbox', { name: /Workout-day reminders/ })).toBeChecked();
      await expect(coach.getByText('Muted by client', { exact: true })).toBeVisible();
      await coach.getByText('Muted by client', { exact: true }).scrollIntoViewIfNeeded();
      await coach.screenshot({ path: 'test-results/reminder-mute/coach-os-muted.png' });
    } finally { await coach.close(); }

    // Unmuting brings them back.
    await remindMe.click();
    await expect(remindMe).toHaveAttribute('aria-checked', 'true');
    expect(await coachSettings()).toMatchObject({ workoutReminders: true, mutedByClient: false });

    // Impersonated writes are refused, like the other reads-only impersonation routes.
    const impersonated = await request.post(`${app}/api/push/reminders?impersonate=${encodeURIComponent(signedIn)}`, { headers: { Origin: app }, data: { muted: true } });
    expect(impersonated.status()).toBe(403);
    expect(await coachSettings()).toMatchObject({ mutedByClient: false });
  } finally {
    production(`UPDATE clients SET workout_reminders = 0, reminders_muted = 0 WHERE email = '${signedIn}'`);
    production(`DELETE FROM push_subscriptions WHERE endpoint = '${subscription.endpoint}'`);
  }
});
