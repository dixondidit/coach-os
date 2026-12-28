import { devices, type APIRequestContext, type Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

const app = 'http://127.0.0.1:4323';
const accessLogin = 'https://coaching.cloudflareaccess.com/cdn-cgi/access/login/e2e';

test.use({ ...devices['iPhone 12 Pro'], defaultBrowserType: 'chromium' });

// Opens a dashboard page and waits until the worker controls it.
async function openControlledDashboard(page: Page, path = '/dashboard/resources') {
  await page.goto(`${app}${path}`);
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

// Publishes a one-exercise workout dated today (the dashboard's local-time key)
// for a client, and returns their dashboard address.
async function publishTodaysWorkout(request: APIRequestContext, email: string, exercise: string) {
  const now = new Date();
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const data = {
    name: 'Offline Client', email, joined: '2026-01-01', trainingPlan: [{ date, title: 'Gym session', nodes: [{
      kind: 'group', title: 'Strength', rounds: 3, children: [
        { kind: 'prescription', occurrenceId: `occurrence:${exercise}`, name: exercise, perRound: [{ reps: '8', load: '60 kg', rpe: '' }], uniform: true, notes: '' },
      ],
    }] }],
  };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
    data: { email, data: JSON.stringify(data) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  return `/dashboard?impersonate=${encodeURIComponent(email)}`;
}

// Loads the dashboard under the worker and waits until its copy is stored.
async function syncDashboard(page: Page, path: string) {
  await openControlledDashboard(page, path);
  // The first load installs the worker; only a controlled load is stored.
  await page.goto(`${app}${path}`);
  await page.waitForFunction(() => { const island = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return island && !island.hasAttribute('ssr'); });
  await expect.poll(() => cachedUrls(page)).toContain('/dashboard');
}

// Every URL stored in any cache on this origin.
function cachedUrls(page: Page) {
  return page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) urls.push(new URL(request.url).pathname);
    }
    return urls.sort();
  });
}

// Same as cachedUrls, excluding only the public anatomy asset-base config key
// stored in anatomy-assets-v1 (non-user metadata persisted across logouts).
async function nonConfigCachedUrls(page: Page) {
  return (await cachedUrls(page)).filter((url) => url !== '/__anatomy-rig-config__');
}

test('the dashboard registers the worker and shows the offline page when the network is gone', async ({ page, context }) => {
  await openControlledDashboard(page);
  const scope = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.scope);
  expect(scope).toBe(`${app}/`);
  // A fresh install is not an update.
  await expect(page.getByText('A new version is ready.')).toBeHidden();

  await context.setOffline(true);
  await page.goto(`${app}/dashboard/messages`);
  await expect(page.getByRole('heading', { name: "You're offline." })).toBeVisible();
  await expect(page.getByText('Your workout needs a connection.')).toBeVisible();
  // The app icon comes from the precache too.
  await expect.poll(() => page.locator('main img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);

  // Back online, "Try again" loads the real page at the same address.
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('banner', { name: 'Dashboard header' })).toBeVisible();
  await expect(page).toHaveURL(`${app}/dashboard/messages`);
});

test('offline, the installed app shows the last synced workout with a banner', async ({ page, context, request }) => {
  const dashboard = await publishTodaysWorkout(request, 'e2e-offline-synced@example.com', 'Offline Goblet Squat');
  await syncDashboard(page, dashboard);
  await expect(page.getByText('Showing your last synced plan')).toBeHidden();

  await context.setOffline(true);
  await page.goto(`${app}${dashboard}`);
  const banner = page.getByRole('status').filter({ hasText: 'Showing your last synced plan' });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Videos and photos need a connection.');
  // The stored scripts run, so today's workout opens as it did online.
  await expect(page.getByRole('heading', { name: 'Offline Goblet Squat' })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/offline-last-synced-mobile.png', fullPage: true });

  // Going back online changes nothing by itself; "Try again" loads the live page.
  await context.setOffline(false);
  await expect(banner).toBeVisible();
  await banner.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'Offline Goblet Squat' })).toBeVisible();
  await expect(page.getByText('Showing your last synced plan')).toBeHidden();
});

test('an offline launch weeks after the last sync opens the last synced workout, not a week it cannot fetch', async ({ page, context, request }) => {
  // The page carries only the weeks around the day it loaded (#503); three weeks on, today is not among them.
  const dashboard = await publishTodaysWorkout(request, 'e2e-offline-stale@example.com', 'Offline Stale Squat');
  await syncDashboard(page, dashboard);

  await context.setOffline(true);
  await page.clock.install({ time: new Date(Date.now() + 21 * 86_400_000) });
  await page.goto(`${app}${dashboard}`);
  await expect(page.getByRole('status').filter({ hasText: 'Showing your last synced plan' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Offline Stale Squat' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Gym session', level: 1 })).toBeVisible();
  // No ?date= asked for a day, so none is written: online, the address still opens today.
  await expect(page).toHaveURL(`${app}${dashboard}`);
});

test('an offline reload of a day the stored page lacks points ?date= at the workout it shows', async ({ page, context, request }) => {
  const dashboard = await publishTodaysWorkout(request, 'e2e-offline-date@example.com', 'Offline Dated Squat');
  await syncDashboard(page, dashboard);
  const dateKey = (date: Date) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  const today = dateKey(new Date());

  // Stepping in the page to a day weeks past the stored page's weeks writes only the address, so the stored copy stays as synced.
  await page.goto(`${app}${dashboard}#plan`);
  for (let week = 0; week < 6; week++) await page.getByRole('button', { name: 'Next Week' }).click();
  await page.locator('.grid-cols-7 button').nth(2).click();
  await expect(page).toHaveURL(/[?&]date=\d{4}-\d{2}-\d{2}#plan$/);
  expect(new URL(page.url()).searchParams.get('date')! > today).toBe(true);

  await context.setOffline(true);
  const length = await page.evaluate(() => history.length);
  await page.reload();
  await expect(page.getByRole('status').filter({ hasText: 'Showing your last synced plan' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Offline Dated Squat' })).toBeVisible();
  // The address names the workout shown, keeps the rest of its state, and adds no history entry.
  await expect(page).toHaveURL(`${app}${dashboard}&date=${today}#plan`);
  expect(await page.evaluate(() => history.length)).toBe(length);
});

test('logging out deletes the stored dashboard', async ({ page, context, request }) => {
  const dashboard = await publishTodaysWorkout(request, 'e2e-offline-logout@example.com', 'Offline Logout Row');
  await syncDashboard(page, dashboard);

  await page.getByRole('banner', { name: 'Dashboard header' }).getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('link', { name: 'Log out' }).click();
  await expect.poll(() => nonConfigCachedUrls(page)).toEqual(['/icons/icon-192.png', '/offline']);

  await context.setOffline(true);
  await page.goto(`${app}${dashboard}`);
  await expect(page.getByRole('heading', { name: "You're offline." })).toBeVisible();
});

test('a different client signing in leaves no stored workout behind', async ({ page, context, request }) => {
  const dashboard = await publishTodaysWorkout(request, 'e2e-offline-first@example.com', 'Offline First Client Lunge');
  await syncDashboard(page, dashboard);

  // Any dashboard page rendered for someone else drops the first client's copy.
  await page.goto(`${app}/dashboard/resources?impersonate=${encodeURIComponent('e2e-offline-second@example.com')}`);
  await expect.poll(() => cachedUrls(page)).not.toContain('/dashboard');

  await context.setOffline(true);
  await page.goto(`${app}/dashboard`);
  await expect(page.getByRole('heading', { name: "You're offline." })).toBeVisible();
  await expect(page.getByText('Offline First Client Lunge')).toHaveCount(0);
});

test('the worker never stores signed media, an Access sign-in redirect, or a login page', async ({ page, context }) => {
  await openControlledDashboard(page);

  // An expired Access session answers a dashboard page with a redirect to the login.
  await context.route(`${app}/dashboard/notes`, (route) => route.fulfill({ status: 302, headers: { location: accessLogin } }));
  await context.route(`${app}/dashboard`, (route) => route.fulfill({ status: 302, headers: { location: accessLogin } }));
  await context.route(accessLogin, (route) => route.fulfill({ contentType: 'text/html', body: '<h1>Sign in to Coach OS</h1>' }));
  await page.goto(`${app}/dashboard/notes`);
  await expect(page.getByRole('heading', { name: 'Sign in to Coach OS' })).toBeVisible();
  await page.goto(`${app}/dashboard`);
  await expect(page.getByRole('heading', { name: 'Sign in to Coach OS' })).toBeVisible();
  // A login page answered in place, with no redirect, is not the dashboard either.
  await context.unroute(`${app}/dashboard`);
  await context.route(`${app}/dashboard`, (route) => route.fulfill({ contentType: 'text/html', body: '<html><body><h1>Sign in to Coach OS</h1></body></html>' }));
  await page.goto(`${app}/dashboard`);
  await expect(page.getByRole('heading', { name: 'Sign in to Coach OS' })).toBeVisible();
  expect(await nonConfigCachedUrls(page)).toEqual(['/icons/icon-192.png', '/offline']);

  // The real dashboard is stored, but not signed media it fetches or shows.
  await context.unrouteAll();
  await page.goto(`${app}/dashboard`);
  await expect.poll(() => cachedUrls(page)).toContain('/dashboard');
  const mediaStatuses = await page.evaluate(async () => {
    const fetched = (await fetch('/api/media/e2e-never-cached')).status;
    const shown = await new Promise<string>((resolve) => {
      const image = Object.assign(new Image(), { src: '/api/media/e2e-never-cached-image' });
      image.onload = image.onerror = (event) => resolve(typeof event === 'string' ? event : event.type);
    });
    return { fetched, shown };
  });
  expect(mediaStatuses.fetched).toBeGreaterThan(0);
  expect(mediaStatuses.shown).toBeTruthy();
  const stored = await cachedUrls(page);
  expect(stored.filter((url) => url.startsWith('/api/') || url.startsWith('/cdn-cgi/'))).toEqual([]);

  // Offline, the redirected page falls back to the offline page, not the stored login.
  await context.setOffline(true);
  await page.goto(`${app}/dashboard/notes`);
  await expect(page.getByRole('heading', { name: "You're offline." })).toBeVisible();
});

test('a new worker shows the update banner once, and the next reload clears it', async ({ page }) => {
  // The phone still runs the previous deploy's worker. Playwright cannot route
  // a worker script's update fetch, so a different script URL stands in for
  // changed bytes; the browser treats either as a new worker.
  // Keep the installer open while a new dashboard tab starts under that
  // registration. This avoids racing navigation away from the installing page.
  const installer = await page.context().newPage();
  await installer.goto(app);
  await installer.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js?e2e-previous-deploy', { scope: '/' });
    await navigator.serviceWorker.ready;
  });
  // ready can resolve before clients.claim() finishes. The dashboard only
  // treats a controller change as an update if it started under the old worker.
  await installer.waitForFunction(() =>
    navigator.serviceWorker.controller?.scriptURL === new URL('/sw.js?e2e-previous-deploy', location.href).href
    && navigator.serviceWorker.controller.state === 'activated');

  // Chromium can leave a new worker waiting when it finishes installing while
  // the old one is still serving the page's files. Hold the install (it fetches
  // /offline) until no file has arrived for half a second.
  let finishInstall = () => {};
  const pageLoaded = new Promise<void>((resolve) => { finishInstall = resolve; });
  await page.context().route('**/offline', async (route) => { await pageLoaded; await route.continue(); });
  await page.goto(`${app}/dashboard/resources`);
  await page.waitForFunction(() => {
    const files = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    return performance.now() - Math.max(...files.map((file) => file.responseEnd)) > 500;
  });
  await expect(page.getByText('A new version is ready.')).toBeHidden();
  finishInstall();
  await expect(page.getByText('A new version is ready.')).toBeVisible();
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(`${app}/sw.js`);

  await installer.close();
  await Promise.all([
    page.waitForEvent('load'),
    page.getByRole('button', { name: 'Reload' }).click(),
  ]);
  await expect(page.getByRole('banner', { name: 'Dashboard header' })).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  // The server's worker is now the phone's, so a fresh update check finds nothing new.
  const pending = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    await registration?.update();
    return Boolean(registration?.installing || registration?.waiting);
  });
  expect(pending).toBe(false);
  await expect(page.getByText('A new version is ready.')).toBeHidden();
});

test('public pages and the Coach OS preview do not register a worker', async ({ page }) => {
  await page.goto(`${app}/`);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);

  await page.goto(`http://127.0.0.1:4322/client-dashboard/${encodeURIComponent('e2e-offline-preview@example.com')}`);
  await expect(page.getByRole('navigation', { name: 'Client dashboard', exact: true })).toBeVisible();
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  await expect(page.getByText('Showing your last synced plan')).toHaveCount(0);
});
