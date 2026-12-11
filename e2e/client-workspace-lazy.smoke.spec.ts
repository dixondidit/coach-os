import { expect, test } from '@playwright/test';

test('the Cockpit defers workspace and Communication data and reuses the mounted builder', async ({ page }) => {
  let workspaceRequests = 0;
  let communicationRequests = 0;
  const ledgerUrls: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/day-ledger') ledgerUrls.push(request.url());
    if (pathname === '/api/client-workspace') workspaceRequests += 1;
    if (pathname === '/api/client-communication') communicationRequests += 1;
  });

  await page.goto('/builder/e2e-client%40example.com');
  await expect(page.getByRole('button', { name: 'Cockpit', exact: true })).toHaveAttribute('aria-pressed', 'true');
  // The Cockpit leads with the client's name and says where its day came from.
  await expect(page.locator('.client-cockpit').getByRole('heading', { level: 1 })).toHaveText(/\S/);
  await expect(page.locator('.client-cockpit .cockpit-fresh .ledger-chip').first()).toHaveText(/^(live from production|local mirror)$/);
  expect(ledgerUrls.length).toBeGreaterThan(0);
  expect(ledgerUrls.every(url => new URL(url).searchParams.get('live') === '1')).toBe(true);
  expect(workspaceRequests).toBe(0);
  expect(communicationRequests).toBe(0);

  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
  expect(workspaceRequests).toBe(1);
  expect(communicationRequests).toBe(0);

  await page.getByRole('button', { name: 'Messages', exact: true }).click();
  await expect.poll(() => communicationRequests).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
  expect(workspaceRequests).toBe(1);
});
