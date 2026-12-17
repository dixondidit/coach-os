import { expect, test } from '@playwright/test';

test.describe('Exercise Library browser workspace', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('https://imagedelivery.net/**', async (route) => {
      if (route.request().url().includes('e2e-generated-02')) {
        await route.fulfill({ status: 403, body: 'Unavailable' });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="#dbeafe"/><path d="M190 340L300 180l150 160" fill="none" stroke="#1d4ed8" stroke-width="28"/></svg>' });
    });
    await page.goto('/library?view=all');
    if (await page.getByText('No Library Baseline pulled yet.').isVisible()) {
      await Promise.all([
        page.waitForResponse('**/api/library-baseline'),
        page.getByRole('button', { name: 'Pull latest Library Baseline' }).click(),
      ]);
    }
    await waitForLibraryHydration(page);
    await expect(page.getByRole('region', { name: 'Exercise browser' })).toBeVisible();
  });

  test('browse, select, and edit preserves browse context with one editor', async ({ page }) => {
    const browser = page.getByRole('region', { name: 'Exercise browser' });
    const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
    const addButton = page.getByRole('button', { name: 'Add Exercise' });
    await expect(addButton).toHaveCSS('background-color', 'rgb(119, 229, 197)');
    await expect(addButton).toHaveCSS('color', 'rgb(0, 0, 0)');
    await expect(addButton).not.toHaveClass(/\bbg-blue-700\b/);

    await page.getByLabel('Search exercises').fill('E2E Z Generated');
    await expect(page).toHaveURL(/q=E2E(?:\+|%20)Z(?:\+|%20)Generated/);
    const unavailableTile = browser.getByRole('article', { name: 'E2E Z Generated 02', exact: true });
    await expect(unavailableTile.getByText('Thumbnail unavailable')).toBeVisible();
    await expect(unavailableTile.locator('img')).toHaveCount(0);
    const tile = browser.getByRole('article', { name: 'E2E Z Generated 20', exact: true });
    await tile.scrollIntoViewIfNeeded();
    const scrollBeforeSelection = await page.evaluate(() => window.scrollY);
    await tile.getByRole('button', { name: 'E2E Z Generated 20', exact: true }).click();

    await expect(editor).toHaveCount(1);
    await expect(editor.getByRole('article', { name: 'Exercise card E2E Z Generated 20', exact: true })).toHaveCount(1);
    await expect(page.getByLabel('Exercise name')).toHaveCount(1);
    await expect(page.getByLabel('Search exercises')).toHaveValue('E2E Z Generated');
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBeforeSelection)).toBeLessThan(8);

    const name = editor.getByLabel('Exercise name');
    await name.fill('E2E Z Generated 20 staged');
    await Promise.all([
      page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'POST'),
      name.press('Enter'),
    ]);
    await expect(editor.getByText('Saved locally')).toBeVisible();
    await page.getByText(/Review & Publish \(\d+\)/).evaluate((summary) => { (summary.parentElement as HTMLDetailsElement).open = true; });
    await expect(page.getByRole('region', { name: 'Review staged changes' })).toContainText('E2E Z Generated 20 staged');
    await page.screenshot({ path: 'test-results/playwright/library-workspace-desktop.png', fullPage: true });
    await page.getByText(/Review & Publish \(\d+\)/).evaluate((summary) => { (summary.parentElement as HTMLDetailsElement).open = false; });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: 'test-results/playwright/library-workspace-desktop-viewport.png' });
  });

  test('draft persistence and gallery/list switching keep the compact browser', async ({ page, request }) => {
    const browser = page.getByRole('region', { name: 'Exercise browser' });
    const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
    const layout = page.getByRole('group', { name: 'Library layout' });

    await expect(layout.getByRole('button', { name: 'List' })).toHaveAttribute('aria-pressed', 'true');
    await expect(browser.locator('.library-list')).toBeVisible();
    await layout.getByRole('button', { name: 'Gallery' }).click();
    await expect(layout.getByRole('button', { name: 'Gallery' })).toHaveAttribute('aria-pressed', 'true');
    await expect(browser.locator('.library-grid')).toBeVisible();

    const [createDraftResponse] = await Promise.all([
      page.waitForResponse((response) => response.url().includes('/api/library-drafts') && response.request().method() === 'POST'),
      page.getByRole('button', { name: 'Add Exercise' }).click(),
    ]);
    const createdDraft = await createDraftResponse.json() as { stableId: string };
    const draftName = editor.getByLabel('Exercise name');
    await expect(draftName).toBeFocused();
    await draftName.fill('E2E Workspace Draft');
    await Promise.all([
      page.waitForResponse((response) => response.url().includes('/api/library-drafts') && response.request().method() === 'PUT'),
      draftName.press('Enter'),
    ]);
    await expect(editor.getByText('Saved locally')).toBeVisible();

    await page.reload();
    await expect(page.getByRole('article', { name: 'E2E Workspace Draft', exact: true })).toBeVisible();
    await page.getByRole('article', { name: 'E2E Workspace Draft', exact: true }).getByRole('button', { name: 'E2E Workspace Draft', exact: true }).click();
    await expect(page.getByRole('complementary', { name: 'Selected exercise editor' }).getByLabel('Exercise name')).toHaveValue('E2E Workspace Draft');
    expect((await request.delete('/api/library-drafts', { headers: { Origin: 'http://127.0.0.1:4322' }, data: { stableId: createdDraft.stableId } })).status()).toBe(200);
  });

  test('a failed edit remains visible after switching away and reselecting the exercise', async ({ page }) => {
    const browser = page.getByRole('region', { name: 'Exercise browser' });
    const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
    const original = browser.getByRole('article', { name: 'E2E Z Generated 21', exact: true });
    await original.getByRole('button', { name: 'E2E Z Generated 21', exact: true }).click();
    await page.route('**/api/library-changes', (route) => route.fulfill({ status: 500, body: 'Local write failed' }));
    await editor.getByLabel('Exercise name').fill('E2E Z Generated 21 unsaved');
    await editor.getByLabel('Exercise name').press('Enter');
    await expect(editor.getByText('Local save failed')).toBeVisible();

    const other = browser.getByRole('article', { name: 'E2E Z Generated 22', exact: true });
    await other.getByRole('button', { name: 'E2E Z Generated 22', exact: true }).click();
    await browser.getByRole('article', { name: 'E2E Z Generated 21 unsaved', exact: true }).getByRole('button', { name: 'E2E Z Generated 21 unsaved', exact: true }).click();
    await expect(editor.getByLabel('Exercise name')).toHaveValue('E2E Z Generated 21 unsaved');
  });

  test('mobile tile selection brings the single editor into view', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.waitForFunction(() => {
      const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
      return island && !island.hasAttribute('ssr');
    });
    const tile = page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name: 'E2E Z Generated 23', exact: true });
    await tile.getByRole('button', { name: 'E2E Z Generated 23', exact: true }).click();
    const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
    await expect.poll(async () => (await editor.boundingBox())?.y ?? Number.NEGATIVE_INFINITY).toBeGreaterThanOrEqual(-1);
    await expect(editor.getByLabel('Exercise name')).toBeInViewport();
    await expect(editor.getByLabel('Exercise name')).toHaveValue('E2E Z Generated 23');
    await page.screenshot({ path: 'test-results/playwright/library-workspace-mobile.png', fullPage: true });
    await page.screenshot({ path: 'test-results/playwright/library-workspace-mobile-viewport.png' });
  });

  // Drafts the lazy-thumbnail test creates. Removed even when it fails, so
  // the specs that follow do not inherit them.
  const createdDraftIds: string[] = [];
  test.afterEach(async ({ request }) => {
    for (const stableId of createdDraftIds.splice(0)) {
      await request.delete('/api/library-drafts', { headers: { Origin: 'http://127.0.0.1:4322' }, data: { stableId } });
    }
  });

  test('signed thumbnails are lazy and deduplicated across repeated media identity', async ({ page, request }) => {
    for (let index = 0; index < 24; index += 1) {
      const created = await request.post('/api/library-drafts', { headers: { Origin: 'http://127.0.0.1:4322' } });
      expect(created.status()).toBe(201);
      const draft = await created.json() as { stableId: string };
      createdDraftIds.push(draft.stableId);
      const assetStableId = index < 2 ? 'media-asset:e2e-library-workspace-shared' : `media-asset:e2e-library-workspace-${index}`;
      expect((await request.put('/api/library-drafts', { headers: { Origin: 'http://127.0.0.1:4322' }, data: { stableId: draft.stableId, field: 'canonicalName', value: `E2E Lazy Draft ${String(index).padStart(2, '0')}` } })).status()).toBe(200);
      const media = await request.put('/api/library-drafts', { headers: { Origin: 'http://127.0.0.1:4322' }, data: {
        stableId: draft.stableId,
        field: 'exerciseMedia',
        value: [{
          stableId: `exercise-media:e2e-library-workspace-${index}`,
          mediaAssetStableId: assetStableId,
          url: 'https://imagedelivery.net/e2e-account/e2e-library-workspace-shared/private',
          mediaType: 'image',
          isPrimary: true,
          displayOrder: 0,
          caption: null,
          accessibilityDescription: null,
          thumbnail: null,
        }],
      } });
      expect(media.status()).toBe(200);
    }

    const previewRequests: string[] = [];
    const batchSizes: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/api/media-assets/previews', async (route) => {
      const { requests } = route.request().postDataJSON() as { requests: { stableId: string; timeSeconds: number | null }[] };
      batchSizes.push(requests.length);
      previewRequests.push(...requests.map((item) => item.stableId));
      await gate;
      await route.fulfill({ json: { results: requests.map((item) => ({ ...item, preview: { url: 'https://imagedelivery.net/e2e-account/e2e-library-workspace-shared/thumbnail', expiresAt: Math.floor(Date.now() / 1000) + 300 } })) } });
    });
    await page.reload();
    await waitForLibraryHydration(page);
    await expect.poll(() => previewRequests.length).toBeGreaterThan(0);
    expect(previewRequests.length).toBeLessThan(24);
    expect(previewRequests.filter((id) => id === 'media-asset:e2e-library-workspace-shared')).toHaveLength(1);
    expect(previewRequests).not.toContain('media-asset:e2e-library-workspace-23');
    expect(Math.max(...batchSizes)).toBeGreaterThan(1);
    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(24);
    // The editor remains usable while every thumbnail response is held open.
    const first = page.getByRole('article', { name: 'E2E Lazy Draft 00', exact: true });
    await first.getByRole('button', { name: 'E2E Lazy Draft 00', exact: true }).click();
    await expect(page.getByLabel('Exercise name')).toHaveValue('E2E Lazy Draft 00');
    await page.getByLabel('Exercise name').fill('E2E Lazy Draft 00 edited');
    await page.getByLabel('Exercise name').press('Enter');
    await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
    release();
    await expect(page.getByRole('article', { name: 'E2E Lazy Draft 00 edited', exact: true }).locator('img')).toHaveCount(1);
    // A new document reuses still-valid deliveries from this tab.
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('coach-os.thumbnail-delivery.v1'))).toBeTruthy();
    const sharedCount = () => previewRequests.filter((id) => id === 'media-asset:e2e-library-workspace-shared').length;
    await page.reload();
    await waitForLibraryHydration(page);
    await expect(page.getByRole('article', { name: 'E2E Lazy Draft 01', exact: true }).locator('img')).toHaveCount(1);
    expect(sharedCount()).toBe(1);
    // The island hydrates, then restores the open editor. CI has recorded a
    // scroll made before that settled not sticking (run 39288048830), so
    // scroll on every check rather than once.
    const farTile = page.getByRole('article', { name: 'E2E Lazy Draft 23', exact: true });
    await expect.poll(async () => {
      await farTile.scrollIntoViewIfNeeded();
      return previewRequests.includes('media-asset:e2e-library-workspace-23');
    }).toBe(true);
    console.log('Thumbnail batching:', JSON.stringify({ batchSizes, distinctRequests: previewRequests.length, sharedAuthorizationsAfterReload: sharedCount() }));
    for (const stableId of createdDraftIds.splice(0)) {
      expect((await request.delete('/api/library-drafts', { headers: { Origin: 'http://127.0.0.1:4322' }, data: { stableId } })).status()).toBe(200);
    }
  });
});

async function waitForLibraryHydration(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => {
    const input = document.querySelector('input[placeholder="Search exercises..."]');
    const island = input?.closest('astro-island');
    return island && !island.hasAttribute('ssr');
  });
}
