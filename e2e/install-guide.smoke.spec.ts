import { devices } from '@playwright/test';
import { expect, test } from './support/react-browser-test';

const app = 'http://127.0.0.1:4323';

test.use({ ...devices['iPhone 12 Pro'], defaultBrowserType: 'chromium' });

test('clients reach the install guide from Resources and switch between phones', async ({ page }) => {
  await page.goto(`${app}/dashboard/resources`);
  await page.getByRole('link', { name: 'App settings and notifications' }).click();
  await expect(page.getByRole('link', { name: 'Log out' })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/client-settings.png', scale: 'css', style: 'astro-dev-toolbar { display: none !important; }' });
  await page.getByRole('link', { name: /Install the app/ }).click();
  await expect(page).toHaveURL(/\/dashboard\/guides\/install$/);
  await expect(page.getByRole('heading', { name: 'Install the app' })).toBeVisible();

  // An iPhone user agent lands on the Safari steps.
  const phones = page.getByRole('group', { name: 'Phone' });
  await expect(phones.getByRole('button', { name: /iPhone/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('heading', { name: 'On an iPhone or iPad' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Tap the Share button' })).toBeVisible();

  await phones.getByRole('button', { name: /Android/ }).click();
  await expect(page.getByRole('heading', { name: 'On an Android phone' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Tap the three dots' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Samsung Internet/ })).toBeVisible();

  // The phone's browser needs the manifest and icons to offer the install.
  const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(manifestHref).toBe('/manifest.webmanifest');
  const manifest = await page.request.get(`${app}/manifest.webmanifest`);
  expect(manifest.status()).toBe(200);
  const body = await manifest.json();
  expect(body.start_url).toBe('/dashboard');
  expect(body.display).toBe('standalone');
  expect(body.orientation).toBe('any');
  for (const image of [...body.icons, ...body.screenshots]) {
    expect((await page.request.get(`${app}${image.src}`)).status()).toBe(200);
  }
  expect(body.shortcuts.map((shortcut: { url: string }) => shortcut.url)).toEqual(['/dashboard', '/dashboard/messages', '/dashboard/library']);
  expect((await page.request.get(`${app}/icons/apple-touch-icon.png`)).status()).toBe(200);
});

test('Coach OS previews the install guide inside the client dashboard preview', async ({ page }) => {
  const preview = `http://127.0.0.1:4322/client-dashboard/${encodeURIComponent('e2e-guide-preview@example.com')}`;
  await page.goto(`${preview}/guides/install`);
  await expect(page.getByRole('heading', { name: 'Install the app' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Client dashboard', exact: true })).toBeVisible();
  // The preview registers no service worker, so it offers no notifications toggle.
  await expect(page.getByText('Get notified when Coach writes')).toHaveCount(0);
});
