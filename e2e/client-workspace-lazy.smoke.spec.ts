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

test('leaving Build during the first load defers the editor and reuses the response on return', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  let requests = 0;
  await page.route('**/api/client-workspace?*', async route => {
    requests++;
    await release.promise;
    await route.continue();
  });
  await page.goto('/builder/e2e-client%40example.com');
  await expect(page.locator('.client-cockpit .cockpit-fresh .ledger-chip').first()).toBeVisible();
  const build = page.getByRole('button', { name: 'Build', exact: true });
  const loading = page.getByText('Loading client workspace…');
  const editor = page.getByPlaceholder('Workout Title...');
  await build.click();
  await expect(loading).toBeVisible();
  await page.getByRole('button', { name: 'Progress', exact: true }).click();
  release.resolve();
  // Wait for the response and module to settle, even though the panel is hidden.
  await expect(loading).toHaveCount(0);
  await expect(editor).toHaveCount(0);
  await build.click();
  await expect(editor).toBeEditable();
  expect(requests).toBe(1);
});

test('Cockpit confirms recording consent and preserves the selected day through client preview', async ({ page }) => {
  let recording = { enabled: false, revision: 4, updatedAt: Date.now() };
  let changes = 0;
  await page.route('**/api/session-recording-settings*', async route => {
    if (route.request().method() === 'PUT') {
      expect(route.request().postDataJSON()).toEqual({ email: 'e2e-client@example.com', enabled: true, expectedRevision: 4 });
      recording = { enabled: true, revision: 5, updatedAt: Date.now() };
      changes++;
    }
    await route.fulfill({ json: { recording, history: [{ ...recording, source: recording.enabled ? 'settings' : 'live' }] } });
  });
  await page.goto('/builder/e2e-client%40example.com?date=2026-12-17');
  await page.getByRole('button', { name: 'Recording off', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Recording & recaps' });
  await expect(settings).toContainText('Changed during a live session');
  const enable = settings.getByRole('button', { name: 'Enable recording & recaps' });
  await expect(enable).toBeDisabled();
  await settings.getByRole('checkbox').check();
  expect(changes).toBe(0);
  await enable.click();
  await expect(settings.getByRole('button', { name: 'Turn off recording & recaps' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Client preview', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Recording on', exact: true })).toBeVisible();
  await expect(page.locator('iframe[title*="client dashboard"]')).toHaveAttribute('src', /\?date=2026-12-17$/);
  await page.getByRole('button', { name: /Return to .* in Cockpit/ }).click();
  await expect(page.getByRole('button', { name: 'Cockpit', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => new URL(page.url()).searchParams.get('date')).toBe('2026-12-17');
  expect(changes).toBe(1);
});

test('phone Build can add and replace a prescription without the desktop rail', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/client-workspace?*', route => route.fulfill({ json: {
    clientEmail: 'e2e-client@example.com',
    initialData: { name: 'Example Client', trainingPlan: [] },
    initialExercises: ['Test squat', 'Test lunge'].map((name, id) => ({
      id: id + 1, name, stableId: null, aliases: [], tagTerms: [], modalityTerms: [], default_demo_url: null,
    })),
    clientHistory: [], initialAssignedExercises: [], initialResources: [], publishedWorkouts: [],
  } }));
  await page.goto('/builder/e2e-client%40example.com?view=build&date=2026-12-17');
  await page.getByRole('button', { name: 'Add exercise', exact: true }).click();
  const picker = page.getByRole('dialog');
  await picker.getByRole('searchbox').fill('squat');
  await picker.getByRole('button', { name: 'Test squat', exact: true }).click();
  await picker.getByRole('button', { name: 'Add Test squat' }).click();
  await page.getByRole('button', { name: 'Swap Test squat' }).click();
  await picker.getByRole('button', { name: 'Test lunge', exact: true }).click();
  await picker.getByRole('button', { name: 'Replace with Test lunge' }).click();
  await expect(page.getByRole('button', { name: 'Swap Test lunge' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Swap Test squat' })).toHaveCount(0);
  for (const name of ['Save Draft', 'Review changes']) {
    const box = await page.getByRole('button', { name, exact: true }).boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  }
});
