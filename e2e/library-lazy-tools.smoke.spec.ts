import { test, expect } from '@playwright/test';

const toolModules = /\/(ExerciseLibraryCard|ExerciseMediaDrawer|CoachMediaPreview|VocabularyManager|UnresolvedPrescriptionManager)(?:\.tsx|\.[^/]+\.js)(?:\?|$)/;
const editorModule = /\/ExerciseLibraryCard(?:\.tsx|\.[^/]+\.js)(?:\?|$)/;

async function openLibrary(page: import('@playwright/test').Page) {
  await page.goto('/library', { waitUntil: 'domcontentloaded' });
  await waitForLibrary(page);
}

async function waitForLibrary(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('http://127.0.0.1:4322/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } })).ok()).toBe(true);
});

test('gallery search starts without fetching editor or maintenance modules', async ({ page }, testInfo) => {
  const loadedTools: string[] = [];
  page.on('request', (request) => {
    if (toolModules.test(request.url())) loadedTools.push(new URL(request.url()).pathname.split('/').pop()!);
  });
  await openLibrary(page);
  await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
  await expect(page.getByRole('region', { name: 'Exercise browser' }).getByRole('article')).toHaveCount(1);
  const resources = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter((r) => (r as PerformanceResourceTiming).initiatorType === 'script')
    .map((r) => ({ name: new URL(r.name).pathname, bytes: (r as PerformanceResourceTiming).decodedBodySize })));
  await testInfo.attach('startup-modules', { body: JSON.stringify({ loadedTools, scriptBytes: resources.reduce((n, r) => n + r.bytes, 0), scripts: resources.length }), contentType: 'application/json' });
  expect(loadedTools).toEqual([]);
});

test('gallery remains interactive while editor code loads and latest selection wins', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requested = false;
  await page.route(editorModule, async (route) => { requested = true; await gate; await route.continue(); });
  try {
    await openLibrary(page);
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated');
    const browser = page.getByRole('region', { name: 'Exercise browser' });
    await browser.getByRole('button', { name: 'E2E Z Generated 01', exact: true }).click();
    await expect.poll(() => requested).toBe(true);
    await browser.getByRole('button', { name: 'E2E Z Generated 02', exact: true }).click();
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 02');
    await expect(browser.getByRole('article')).toHaveCount(1);
    release();
    await expect(page.getByLabel('Exercise name', { exact: true })).toHaveValue('E2E Z Generated 02');
    await page.getByLabel('Exercise name', { exact: true }).fill('Editing after deferred code');
    await expect(page.getByLabel('Exercise name', { exact: true })).toHaveValue('Editing after deferred code');
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('media editor code is fetched only when managing media', async ({ page }) => {
  let drawerRequests = 0;
  page.on('request', (request) => { if (/\/ExerciseMediaDrawer(?:\.tsx|\.[^/]+\.js)(?:\?|$)/.test(request.url())) drawerRequests += 1; });
  await openLibrary(page);
  await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
  await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 40', exact: true }).click();
  await expect(page.getByLabel('Exercise name', { exact: true })).toHaveValue('E2E Z Generated 40');
  expect(drawerRequests).toBe(0);
  await page.getByRole('button', { name: 'Manage media', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Compose Exercise Media for E2E Z Generated 40' })).toBeVisible();
  expect(drawerRequests).toBe(1);
  await page.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
  await expect(page.getByRole('button', { name: 'Manage media', exact: true })).toBeFocused();
});

test('failed editor download keeps browsing available and recovers after explicit reload', async ({ page }) => {
  let attempts = 0;
  await page.route(editorModule, async (route) => {
    attempts += 1;
    if (attempts === 1) await route.abort('failed');
    else await route.continue();
  });
  await openLibrary(page);
  await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
  await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 40', exact: true }).click();
  const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
  await expect(editor.getByRole('alert')).toBeVisible();
  await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 41');
  await expect(page.getByRole('region', { name: 'Exercise browser' }).getByRole('article')).toHaveCount(1);
  await Promise.all([page.waitForEvent('load'), editor.getByRole('button', { name: 'Reload Library', exact: true }).click()]);
  await waitForLibrary(page);
  await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
  await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 40', exact: true }).click();
  await expect(page.getByLabel('Exercise name', { exact: true })).toHaveValue('E2E Z Generated 40');
  expect(attempts).toBe(2);
});

test('closing vocabulary during download keeps it closed when code arrives', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requested = false;
  await page.route(/\/VocabularyManager(?:\.tsx|\.[^/]+\.js)(?:\?|$)/, async (route) => { requested = true; await gate; await route.continue(); });
  try {
    await openLibrary(page);
    await page.getByText('Filters & maintenance', { exact: true }).click();
    await page.getByRole('button', { name: 'Manage Vocabulary', exact: true }).click();
    await expect.poll(() => requested).toBe(true);
    await page.getByRole('button', { name: 'Close vocabulary manager' }).click();
    release();
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
    await expect(page.getByRole('region', { name: 'Exercise browser' }).getByRole('article')).toHaveCount(1);
    await expect(page.getByRole('dialog', { name: 'Manage Vocabulary' })).toHaveCount(0);
    const manageVocabulary = page.getByRole('button', { name: 'Manage Vocabulary', exact: true });
    await manageVocabulary.click();
    const dialog = page.getByRole('dialog', { name: 'Manage Vocabulary' });
    await expect(dialog.getByText('Resolve each Provisional Term while preserving its stable identity.')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(manageVocabulary).toBeFocused();
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('reloading after a tool failure protects an exercise edit that failed to save', async ({ page }) => {
  await page.route(/\/VocabularyManager(?:\.tsx|\.[^/]+\.js)(?:\?|$)/, (route) => route.abort('failed'));
  await page.route('**/api/library-changes', async (route) => {
    if (route.request().method() === 'POST') await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Save unavailable' }) });
    else await route.continue();
  });
  await openLibrary(page);
  await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
  await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 40', exact: true }).click();
  const editor = page.getByRole('complementary', { name: 'Selected exercise editor' });
  const name = editor.getByLabel('Exercise name', { exact: true });
  await name.fill('Keep this failed local edit');
  await name.press('Enter');
  await expect(editor.getByText('Local save failed', { exact: true })).toBeVisible();
  await page.getByText('Filters & maintenance', { exact: true }).click();
  await page.getByRole('button', { name: 'Manage Vocabulary', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Manage Vocabulary' });
  await expect(dialog.getByRole('alert')).toBeVisible();
  let prompted = false;
  page.once('dialog', async (confirmation) => { prompted = true; await confirmation.dismiss(); });
  await dialog.getByRole('button', { name: 'Reload Library', exact: true }).click();
  await expect.poll(() => prompted).toBe(true);
  await dialog.getByRole('button', { name: 'Close vocabulary manager' }).click();
  await expect(name).toHaveValue('Keep this failed local edit');
  await expect(editor.getByText('Local save failed', { exact: true })).toBeVisible();
});

test('slow media drawer keeps keyboard focus inside and can be cancelled', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requested = false;
  await page.route(/\/ExerciseMediaDrawer(?:\.tsx|\.[^/]+\.js)(?:\?|$)/, async (route) => { requested = true; await gate; await route.continue(); });
  try {
    await openLibrary(page);
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 40');
    await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 40', exact: true }).click();
    const manage = page.getByRole('button', { name: 'Manage media', exact: true });
    await manage.click();
    await expect.poll(() => requested).toBe(true);
    const close = page.getByRole('button', { name: 'Close Exercise Media drawer' });
    await expect(close).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(manage).toBeFocused();
    release();
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('tool recovery waits for an in-flight save and keeps the saved edit after reload', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let saveStarted = false;
  await page.route(/\/VocabularyManager(?:\.tsx|\.[^/]+\.js)(?:\?|$)/, (route) => route.abort('failed'));
  await page.route('**/api/library-changes', async (route) => {
    if (route.request().method() === 'POST') { saveStarted = true; await gate; }
    await route.continue();
  });
  try {
    await openLibrary(page);
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 47');
    await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 47', exact: true }).click();
    const name = page.getByLabel('Exercise name', { exact: true });
    await name.fill('E2E Kept after tool reload');
    await name.press('Enter');
    await expect.poll(() => saveStarted).toBe(true);
    await page.getByText('Filters & maintenance', { exact: true }).click();
    await page.getByRole('button', { name: 'Manage Vocabulary', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Manage Vocabulary' });
    await expect(dialog.getByRole('alert')).toBeVisible();
    await dialog.getByRole('button', { name: 'Reload Library', exact: true }).click();
    await expect(dialog.getByText('Waiting for local saves before reloading…', { exact: true })).toBeVisible();
    const reloaded = page.waitForEvent('load');
    release();
    await reloaded;
    await waitForLibrary(page);
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Kept after tool reload');
    await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Kept after tool reload', exact: true }).click();
    await expect(name).toHaveValue('E2E Kept after tool reload');
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('closing a recovery dialog cancels its pending reload so editing can continue', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let saveStarted = false;
  await page.route(/\/VocabularyManager(?:\.tsx|\.[^/]+\.js)(?:\?|$)/, (route) => route.abort('failed'));
  await page.route('**/api/library-changes', async (route) => {
    if (route.request().method() === 'POST') { saveStarted = true; await gate; }
    await route.continue();
  });
  try {
    await openLibrary(page);
    await page.getByLabel('Search exercises', { exact: true }).fill('E2E Z Generated 46');
    await page.getByRole('region', { name: 'Exercise browser' }).getByRole('button', { name: 'E2E Z Generated 46', exact: true }).click();
    const name = page.getByLabel('Exercise name', { exact: true });
    await name.fill('E2E Saved before continuing');
    await name.press('Enter');
    await expect.poll(() => saveStarted).toBe(true);
    await page.getByText('Filters & maintenance', { exact: true }).click();
    await page.getByRole('button', { name: 'Manage Vocabulary', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Manage Vocabulary' });
    await dialog.getByRole('button', { name: 'Reload Library', exact: true }).click();
    await expect(dialog.getByText('Waiting for local saves before reloading…')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close vocabulary manager' }).click();
    await name.fill('Continue editing without an unexpected reload');
    release();
    await expect(page.getByText('Saved locally', { exact: true })).toBeVisible();
    await expect(name).toHaveValue('Continue editing without an unexpected reload');
    // Let the queued save and any reload callback reach their animation frame.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(name).toHaveValue('Continue editing without an unexpected reload');
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});
