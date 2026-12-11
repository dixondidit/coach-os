import { test, expect } from '@playwright/test';
import { writeFile, mkdir } from 'node:fs/promises';

test('Library entry records cold and warm fixture loading separately from search', async ({ page, request }, testInfo) => {
  expect((await request.post('http://127.0.0.1:4322/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } })).ok()).toBe(true);
  const measurements = [];
  for (const phase of ['cold', 'warm']) {
    const started = Date.now();
    const response = await page.goto('/library');
    expect(response?.ok()).toBe(true);
    await expect(page.getByRole('region', { name: 'Exercise browser' }).getByRole('article').first()).toBeVisible();
    const resultsMs = Date.now() - started;
    await page.waitForFunction(() => {
      const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
      return island && !island.hasAttribute('ssr');
    });
    const hydrationMs = Date.now() - started;
    const navigation = await page.evaluate(() => {
      const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
      return { responseStartMs: entry.responseStart, responseEndMs: entry.responseEnd, domContentLoadedMs: entry.domContentLoadedEventEnd };
    });
    const bytes = (await response!.body()).length;
    const searchStart = Date.now();
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
    await expect(page.getByRole('region', { name: 'Exercise browser' }).getByRole('article')).toHaveCount(1);
    const searchMs = Date.now() - searchStart;
    const editorStart = Date.now();
    await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 40', exact: true }).click();
    await expect(page.getByLabel('Exercise name')).toHaveValue('E2E Z Generated 40');
    const editorMs = Date.now() - editorStart;
    measurements.push({ phase, htmlBytes: bytes, resultsMs, hydrationMs, searchMs, editorMs, ...navigation });
    expect(searchMs).toBeLessThan(3000);
    expect(editorMs).toBeLessThan(3000);
  }
  const report = { environment: 'isolated local Astro development fixture; warm means second navigation in same browser context', measurements };
  await mkdir('test-results/performance', { recursive: true });
  await writeFile('test-results/performance/library-loading.json', JSON.stringify(report, null, 2));
  await testInfo.attach('Library loading measurements', { body: JSON.stringify(report, null, 2), contentType: 'application/json' });
});

test('Library editing starts while gallery thumbnails are still loading', async ({ page }) => {
  let releaseThumbnails!: () => void;
  const thumbnailGate = new Promise<void>((resolve) => { releaseThumbnails = resolve; });
  let pendingThumbnails = 0;
  for (const pattern of ['https://imagedelivery.net/**', '**/cdn-cgi/image/**']) {
    await page.route(pattern, async (route) => {
      pendingThumbnails += 1;
      await thumbnailGate;
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"/>' });
      pendingThumbnails -= 1;
    });
  }

  try {
    await page.goto('/library', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
      return island && !island.hasAttribute('ssr');
    });
    await expect.poll(() => pendingThumbnails).toBeGreaterThan(0);
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
    await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 40', exact: true }).click();
    const name = page.getByRole('complementary', { name: 'Selected exercise editor' }).getByLabel('Exercise name');
    await expect(name).toHaveValue('E2E Z Generated 40');
    await name.fill('Editing before thumbnails finish');
    await expect(name).toHaveValue('Editing before thumbnails finish');
    expect(pendingThumbnails).toBeGreaterThan(0);
  } finally {
    releaseThumbnails();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
