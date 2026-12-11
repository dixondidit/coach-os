import { expect, test } from '@playwright/test';

const origin = 'http://127.0.0.1:4322';

for (const replacing of [false, true]) {
test(`${replacing ? 'replacement' : 'exercise'} upload saves its attachment automatically and recovers without another upload`, async ({ page, request }) => {
  expect((await request.post(`${origin}/api/library-baseline`, { headers: { Origin: origin } })).status()).toBe(200);
  const draft = await (await request.post(`${origin}/api/library-drafts`, { headers: { Origin: origin } })).json() as { stableId: string };
  const name = replacing ? 'E2E Replacement Attachment' : 'E2E Automatic Attachment';
  expect((await request.put(`${origin}/api/library-drafts`, { data: { stableId: draft.stableId, field: 'canonicalName', value: name } })).status()).toBe(200);
  if (replacing) {
    const media = ['old-demo', 'supplemental'].map((id, index) => ({ stableId: `exercise-media:${id}`, mediaAssetStableId: null, url: `https://example.com/${id}`, mediaType: 'external', isPrimary: index === 0, displayOrder: index, caption: id, accessibilityDescription: null, thumbnail: null }));
    expect((await request.put(`${origin}/api/library-drafts`, { data: { stableId: draft.stableId, field: 'exerciseMedia', value: media } })).status()).toBe(200);
  }
  let catalogueRequests = 0;
  let reservations = 0;
  let binaryUploads = 0;
  page.on('request', (req) => {
    if (req.url().includes('/test/cloudflare/upload/') && req.method() === 'POST') binaryUploads += 1;
    if (req.url().includes('/api/media-catalogue')) catalogueRequests += 1;
    if (new URL(req.url()).pathname === '/api/media-upload-reservations' && req.method() === 'POST') reservations += 1;
  });
  await page.goto('/library');
  await hydrated(page);
  await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name, exact: true }).click();
  await page.getByRole('button', { name: /^(Add|Manage) media$/, exact: true }).click();
  let drawer = page.getByRole('dialog', { name: `Compose Exercise Media for ${name}` });
  if (replacing) await drawer.getByRole('button', { name: 'Replace demonstration', exact: true }).click();
  await drawer.getByRole('button', { name: 'Upload image', exact: true }).click();
  await expect(drawer.getByLabel('Title', { exact: true })).toHaveValue(name);
  await expect(drawer.getByLabel('Title', { exact: true })).toBeHidden();
  await drawer.getByLabel('Image file').setInputFiles({ name: 'refilmed-demo.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7l3RVAAAAFElEQVR42mNkYGD4z8DAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64') });
  await page.route('**/api/library-drafts', async route => {
    if (route.request().method() === 'PUT' && route.request().postDataJSON().field === 'exerciseMedia') return route.fulfill({ status: 500, json: { error: 'Attachment write failed' } });
    return route.continue();
  });
  await drawer.getByRole('button', { name: 'Start upload', exact: true }).click();
  await expect(drawer.getByRole('button', { name: 'Retry attaching image' })).toBeVisible();
  if (replacing) await expect(drawer.getByRole('heading', { name: 'old-demo', exact: true })).toBeVisible();
  expect(reservations).toBe(1);
  expect(binaryUploads).toBe(1);
  expect(catalogueRequests).toBe(0);
  await page.unroute('**/api/library-drafts');
  await page.reload();
  await hydrated(page);
  // A different exercise must not inherit this draft's verified upload.
  await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
  await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 40', exact: true }).click();
  await page.getByRole('button', { name: /^(Add|Manage) media$/, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry attaching image' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
  await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name, exact: true }).click();
  await page.getByRole('button', { name: /^(Add|Manage) media$/, exact: true }).click();
  drawer = page.getByRole('dialog', { name: `Compose Exercise Media for ${name}` });
  await drawer.getByRole('button', { name: 'Retry attaching image' }).click();
  await expect(drawer.getByText('Media saved to this exercise.', { exact: true })).toBeVisible();
  expect(reservations).toBe(1);
  expect(binaryUploads).toBe(1);
  expect(catalogueRequests).toBe(0);
  if (replacing) {
    await expect(drawer.getByRole('heading', { name: 'old-demo', exact: true })).toHaveCount(0);
    await expect(drawer.getByRole('heading', { name: 'supplemental', exact: true })).toBeVisible();
  }
  await page.screenshot({ path: `test-results/playwright/exercise-media-${replacing ? 'replacement' : 'editor'}.png`, fullPage: false });
  await drawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
  await page.reload();
  await hydrated(page);
  await page.getByRole('button', { name: /^(Add|Manage) media$/, exact: true }).click();
  await expect(page.getByRole('region', { name: 'Ordered Exercise Media' }).getByRole('article')).toHaveCount(replacing ? 2 : 1);
  await expect(page.getByRole('button', { name: 'Retry attaching image' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
  expect((await request.delete(`${origin}/api/library-drafts`, { data: { stableId: draft.stableId } })).status()).toBe(200);
});

}

async function hydrated(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
}
