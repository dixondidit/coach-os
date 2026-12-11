import { expect, test } from '@playwright/test';

test('Library loads details only after selection, retries a failed detail request, and keeps a saved edit on return', async ({ page }) => {
  const detailRequests: string[] = [];
  let failFirstDetail = true;
  await page.route('**/api/library-exercise**', async (route) => {
    detailRequests.push(route.request().url());
    if (failFirstDetail) {
      failFirstDetail = false;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Details temporarily unavailable' }) });
      return;
    }
    await route.continue();
  });

  await page.goto('/library');
  if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
    await Promise.all([
      page.waitForResponse('**/api/library-baseline'),
      page.getByRole('button', { name: 'Pull latest Library Baseline' }).click(),
    ]);
  }
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByLabel('Search exercises').fill('E2E Z Generated');
  expect(detailRequests).toEqual([]);

  const browser = page.getByRole('region', { name: 'Exercise browser' });
  const tile = browser.getByRole('article', { name: 'E2E Z Generated 24', exact: true });
  await tile.getByRole('button', { name: 'E2E Z Generated 24', exact: true }).click();
  const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
  await expect(editor.getByRole('alert')).toContainText('Details temporarily unavailable');
  const [detailResponse] = await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/library-exercise') && response.status() === 200),
    editor.getByRole('button', { name: 'Retry' }).click(),
  ]);
  expect(detailResponse.headers()['cache-control']).toContain('private, no-store');
  await expect(editor.getByLabel('Exercise name')).toHaveValue('E2E Z Generated 24');
  expect(detailRequests).toHaveLength(2);

  const name = editor.getByLabel('Exercise name');
  await name.fill('E2E Z Generated 24 cached');
  await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'POST'),
    name.press('Enter'),
  ]);
  const other = browser.getByRole('article', { name: 'E2E Z Generated 25', exact: true });
  await other.getByRole('button', { name: 'E2E Z Generated 25', exact: true }).click();
  await expect(editor.getByLabel('Exercise name')).toHaveValue('E2E Z Generated 25');
  await browser.getByRole('article', { name: 'E2E Z Generated 24 cached', exact: true }).getByRole('button', { name: 'E2E Z Generated 24 cached', exact: true }).click();
  await expect(editor.getByLabel('Exercise name')).toHaveValue('E2E Z Generated 24 cached');
});

test('latest selection wins when an earlier detail response arrives last', async ({ page }) => {
  let firstDetail = true;
  let firstDetailReady: (() => void) | undefined;
  let releaseFirstDetail: (() => void) | undefined;
  const firstDetailStarted = new Promise<void>((resolve) => { firstDetailReady = resolve; });
  const firstDetailRelease = new Promise<void>((resolve) => { releaseFirstDetail = resolve; });
  await page.route('**/api/library-exercise**', async (route) => {
    if (!firstDetail) return route.continue();
    firstDetail = false;
    const response = await route.fetch();
    firstDetailReady?.();
    await firstDetailRelease;
    await route.fulfill({ response });
  });
  await page.goto('/library');
  if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
    await Promise.all([page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  }
  await page.waitForFunction(() => !document.querySelector('astro-island:has([aria-label="Exercise browser"])')?.hasAttribute('ssr'));
  await page.getByLabel('Search exercises').fill('E2E Z Generated');
  const browser = page.getByRole('region', { name: 'Exercise browser' });
  await browser.getByRole('article', { name: 'E2E Z Generated 26', exact: true }).getByRole('button', { name: 'E2E Z Generated 26', exact: true }).click();
  await firstDetailStarted;
  await browser.getByRole('article', { name: 'E2E Z Generated 27', exact: true }).getByRole('button', { name: 'E2E Z Generated 27', exact: true }).click();
  const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
  await expect(editor.getByLabel('Exercise name')).toHaveValue('E2E Z Generated 27');
  releaseFirstDetail?.();
  await expect(editor.getByLabel('Exercise name')).toHaveValue('E2E Z Generated 27');
});

test('independent saves merge into the latest detail cache when responses complete out of order', async ({ page }) => {
  let releaseNameResponse: (() => void) | undefined;
  let nameRequestStarted: (() => void) | undefined;
  const nameRequest = new Promise<void>((resolve) => { nameRequestStarted = resolve; });
  const releaseName = new Promise<void>((resolve) => { releaseNameResponse = resolve; });
  await page.route('**/api/library-changes', async (route) => {
    const body = route.request().postDataJSON() as { operations?: Array<{ field?: string }> };
    if (body.operations?.[0]?.field !== 'canonicalName') return route.continue();
    nameRequestStarted?.();
    const response = await route.fetch();
    await releaseName;
    await route.fulfill({ response });
  });
  await page.goto('/library');
  if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
    await Promise.all([page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  }
  await page.waitForFunction(() => !document.querySelector('astro-island:has([aria-label="Exercise browser"])')?.hasAttribute('ssr'));
  await page.getByLabel('Search exercises').fill('E2E Z Generated');
  const browser = page.getByRole('region', { name: 'Exercise browser' });
  await browser.getByRole('article', { name: 'E2E Z Generated 28', exact: true }).getByRole('button', { name: 'E2E Z Generated 28', exact: true }).click();
  const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
  const name = editor.getByLabel('Exercise name');
  await name.fill('E2E Z Generated 28 renamed');
  await name.press('Enter');
  await nameRequest;
  const tagOption = editor.locator('datalist[id^="tag-terms-"] option').first();
  const tagName = await tagOption.getAttribute('value');
  expect(tagName).toBeTruthy();
  await editor.getByLabel('Add Tag').fill(tagName!);
  await editor.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(editor.getByLabel(`Remove Tag ${tagName}`)).toBeVisible();
  releaseNameResponse?.();
  await expect(name).toHaveValue('E2E Z Generated 28 renamed');
  await expect(editor.getByLabel(`Remove Tag ${tagName}`)).toBeVisible();
});

test('a bulk lifecycle save invalidates a pending detail response and reloads it', async ({ page }) => {
  let detailRequests = 0;
  let firstDetailReady: (() => void) | undefined;
  let releaseFirstDetail: (() => void) | undefined;
  const firstDetailStarted = new Promise<void>((resolve) => { firstDetailReady = resolve; });
  const firstDetailRelease = new Promise<void>((resolve) => { releaseFirstDetail = resolve; });
  await page.route('**/api/library-exercise**', async (route) => {
    detailRequests += 1;
    if (detailRequests !== 1) return route.continue();
    const response = await route.fetch();
    firstDetailReady?.();
    await firstDetailRelease;
    await route.fulfill({ response });
  });
  await page.goto('/library');
  if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
    await Promise.all([page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  }
  await page.waitForFunction(() => !document.querySelector('astro-island:has([aria-label="Exercise browser"])')?.hasAttribute('ssr'));
  await page.getByLabel('Search exercises').fill('E2E Z Generated');
  const browser = page.getByRole('region', { name: 'Exercise browser' });
  const tile = browser.getByRole('article', { name: 'E2E Z Generated 29', exact: true });
  await tile.getByRole('button', { name: 'E2E Z Generated 29', exact: true }).click();
  await firstDetailStarted;
  await tile.getByLabel('Select E2E Z Generated 29 for bulk actions').check();
  await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'POST'),
    page.getByRole('region', { name: 'Bulk Exercise actions' }).getByRole('button', { name: 'Archive', exact: true }).click(),
  ]);
  releaseFirstDetail?.();
  await expect(page.getByRole('complementary', { name: 'Selected exercise editor' }).getByLabel('Exercise name')).toHaveValue('E2E Z Generated 29');
  expect(detailRequests).toBe(2);
});

test('latest gallery preview wins when an earlier detail response arrives last', async ({ page }) => {
  let firstDetail = true;
  let firstDetailReady: (() => void) | undefined;
  let releaseFirstDetail: (() => void) | undefined;
  const firstDetailStarted = new Promise<void>((resolve) => { firstDetailReady = resolve; });
  const firstDetailRelease = new Promise<void>((resolve) => { releaseFirstDetail = resolve; });
  await page.route('**/api/library-exercise**', async (route) => {
    if (!firstDetail) return route.continue();
    firstDetail = false;
    const response = await route.fetch();
    firstDetailReady?.();
    await firstDetailRelease;
    await route.fulfill({ response });
  });
  await page.goto('/library');
  if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
    await Promise.all([page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  }
  await page.waitForFunction(() => !document.querySelector('astro-island:has([aria-label="Exercise browser"])')?.hasAttribute('ssr'));
  await page.getByLabel('Search exercises').fill('E2E Z Generated');
  const browser = page.getByRole('region', { name: 'Exercise browser' });
  await browser.getByLabel('Preview E2E Z Generated 30').click();
  await firstDetailStarted;
  await browser.getByLabel('Preview E2E Z Generated 31').click();
  await expect(page.getByRole('dialog', { name: 'Preview E2E Z Generated 31' })).toBeVisible();
  releaseFirstDetail?.();
  await expect(page.getByRole('dialog', { name: 'Preview E2E Z Generated 31' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Preview E2E Z Generated 30' })).toHaveCount(0);
});

test('a detail response from a newer baseline requires explicit reload before editing', async ({ page }) => {
  await page.route('**/api/library-exercise**', async (route) => {
    const response = await route.fetch();
    const payload = await response.json() as Record<string, unknown>;
    await route.fulfill({
      response,
      contentType: 'application/json',
      body: JSON.stringify({ ...payload, baselineVersion: 'newer-library-baseline' }),
    });
  });
  await page.goto('/library');
  if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
    await Promise.all([page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  }
  await page.waitForFunction(() => !document.querySelector('astro-island:has([aria-label="Exercise browser"])')?.hasAttribute('ssr'));
  await page.getByLabel('Search exercises').fill('E2E Z Generated');
  const browser = page.getByRole('region', { name: 'Exercise browser' });
  await browser.getByRole('article', { name: 'E2E Z Generated 32', exact: true }).getByRole('button', { name: 'E2E Z Generated 32', exact: true }).click();
  const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
  await expect(editor.getByRole('alert')).toContainText('The Library Baseline changed');
  await expect(editor.getByRole('button', { name: 'Reload Library' })).toBeVisible();
  await expect(editor.getByLabel('Exercise name')).toHaveCount(0);
});

test('new draft focuses its name after its detail is loaded', async ({ page, request }) => {
  await page.goto('/library');
  if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
    await Promise.all([page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  }
  await page.waitForFunction(() => !document.querySelector('astro-island:has([aria-label="Exercise browser"])')?.hasAttribute('ssr'));
  const [created] = await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/library-drafts') && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Add Exercise' }).click(),
  ]);
  const draft = await created.json() as { stableId: string };
  await expect(page.getByRole('complementary', { name: 'Selected exercise editor' }).getByLabel('Exercise name')).toBeFocused();
  expect((await request.delete('/api/library-drafts', { headers: { Origin: 'http://127.0.0.1:4322' }, data: { stableId: draft.stableId } })).ok()).toBe(true);
});
