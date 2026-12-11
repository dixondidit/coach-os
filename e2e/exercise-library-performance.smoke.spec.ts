import { expect, test } from '@playwright/test';

test('Exercise Library input stays responsive at production scale', async ({ page, request }) => {
  test.skip(process.env.E2E_LIBRARY_SCALE !== '1', 'Run with npm run test:e2e:library-performance');

  const productionSnapshotResponse = await request.get('http://127.0.0.1:4324/api/admin/library/snapshot');
  expect(productionSnapshotResponse.status()).toBe(200);
  const productionSnapshot = await productionSnapshotResponse.json() as { version: string; exercises: unknown[] };
  expect(productionSnapshot.exercises).toHaveLength(278);

  await page.goto('/library');
  await openLibrarySync(page);
  await Promise.all([
    page.waitForNavigation(),
    page.waitForResponse('**/api/library-baseline'),
    page.getByRole('button', { name: 'Pull latest Library Baseline' }).click(),
  ]);
  await openLibrarySync(page);
  await expect(page.getByText(`Library Baseline ${productionSnapshot.version}`)).toBeVisible();

  await page.getByRole('button', { name: 'Add Exercise' }).click();
  const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
  const draft = editor.getByRole('article', { name: 'New Exercise draft' });
  const name = draft.getByLabel('Exercise name');
  await expect(name).toBeFocused();

  const typingStartedAt = Date.now();
  for (const character of 'responsiveinput') {
    await page.keyboard.press(character);
    await page.evaluate(() => new Promise(requestAnimationFrame));
  }

  expect(Date.now() - typingStartedAt).toBeLessThan(900);
  await expect(name).toHaveValue('responsiveinput');
  await name.press('Tab');
  const savedDraft = editor.getByRole('article', { name: 'responsiveinput draft' });
  await expect(savedDraft.getByText('Saved locally')).toBeVisible();

  await page.reload();
  await openLibrarySync(page);
  await expect(page.getByText(`Library Baseline ${productionSnapshot.version}`)).toBeVisible();
  await page.getByRole('article', { name: 'responsiveinput', exact: true }).getByRole('button', { name: 'responsiveinput', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('article', { name: 'responsiveinput draft' }).getByLabel('Exercise name')).toHaveValue('responsiveinput');
});

async function openLibrarySync(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
  const sync = page.locator('details.library-sync');
  if (!(await sync.evaluate((details) => (details as HTMLDetailsElement).open))) {
    await sync.locator('summary').click();
  }
}
