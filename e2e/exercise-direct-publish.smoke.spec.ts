import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';

test('a ready draft publishes directly without manual Review selection', async ({ page, request }) => {
  await openLibrary(page);
  const name = `E2E Direct Draft ${Date.now()}`;
  await page.getByRole('button', { name: 'Add Exercise' }).click();
  let editor = page.locator('aside[aria-label="Selected exercise editor"] article');
  await editor.getByLabel('Exercise name').fill(name);
  await editor.getByLabel('Exercise name').press('Enter');
  editor = page.getByRole('article', { name: `${name} draft` });
  await addExternalMedia(page, editor, `https://example.invalid/${encodeURIComponent(name)}.jpg`);
  const provisionalTag = `Direct ${Date.now()}`;
  await editor.getByRole('combobox', { name: 'Add Tag' }).fill(provisionalTag);
  await editor.getByRole('button', { name: 'Create Tag' }).click();
  await editor.getByRole('combobox', { name: 'Add Modality' }).fill('Dumbbell');
  await editor.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(editor.getByText('Saved locally')).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Publish exercise' })).toBeEnabled();

  const publishRequest = page.waitForRequest((candidate) => candidate.url().includes('/api/library-publish') && candidate.method() === 'POST');
  await Promise.all([page.waitForNavigation(), editor.getByRole('button', { name: 'Publish exercise' }).click()]);
  await waitForHydration(page);
  await expect(page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name, exact: true })).toBeVisible();
  const body = (await publishRequest).postDataJSON() as { operations: Array<{ field: string; stableId: string }> };
  expect(body.operations.some((operation) => operation.field === 'newExercise')).toBe(true);
  expect(body.operations.some((operation) => operation.field === 'vocabulary')).toBe(true);
  expect((await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { exercises: Array<{ canonicalName: string }> }).exercises.some((exercise) => exercise.canonicalName === name)).toBe(true);
});

test('Publish changes scopes the request and remains disabled across a failed local save', async ({ page, request }) => {
  await openLibrary(page);
  const first = await openEditor(page, 'E2E Z Generated 30');
  const otherStableId = await stagedStableId(first);
  await first.getByLabel('Exercise name').fill('E2E Z Generated 30 staged elsewhere');
  await first.getByLabel('Exercise name').press('Enter');

  const target = await openEditor(page, 'E2E Z Generated 31');
  const targetStableId = await stagedStableId(target);
  await page.route('**/api/library-changes', async (route) => {
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'local save failed' }) });
  });
  await target.getByLabel('Exercise name').fill('E2E Z Generated 31 failed');
  await target.getByLabel('Exercise name').press('Enter');
  await expect(target.getByText('Local save failed')).toBeVisible();
  await expect(target.getByRole('button', { name: 'Publish changes' })).toBeDisabled();
  await page.unroute('**/api/library-changes');

  await target.getByLabel('Exercise name').fill('E2E Z Generated 31 direct');
  await target.getByLabel('Exercise name').press('Enter');
  await expect(target.getByText('Saved locally')).toBeVisible();
  let publishedBody: { operations: Array<{ stableId: string; field: string }> } | null = null;
  await page.route('**/api/library-publish', async (route) => {
    publishedBody = route.request().postDataJSON();
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'remote publication unavailable' }) });
  });
  await target.getByRole('button', { name: 'Publish changes' }).click();
  await expect(target.getByRole('alert')).toContainText('remote publication unavailable');
  expect((publishedBody as { operations: unknown[] } | null)?.operations).toHaveLength(1);
  expect(publishedBody!.operations[0]).toMatchObject({ stableId: targetStableId, field: 'canonicalName' });
  expect(publishedBody!.operations[0].stableId).not.toBe(otherStableId);
  await expect(target.getByRole('button', { name: 'Publish changes' })).toBeEnabled();
  await page.unroute('**/api/library-publish');
  await Promise.all([page.waitForNavigation(), target.getByRole('button', { name: 'Publish changes' }).click()]);
  const snapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { exercises: Array<{ stableId: string; canonicalName: string }> };
  expect(snapshot.exercises.find(exercise => exercise.stableId === targetStableId)?.canonicalName).toBe('E2E Z Generated 31 direct');
  expect(snapshot.exercises.find(exercise => exercise.stableId === otherStableId)?.canonicalName).toBe('E2E Z Generated 30');
  for (const stableId of [otherStableId, targetStableId]) {
    await request.delete('http://127.0.0.1:4322/api/library-changes', { data: { stableId, field: 'canonicalName' } });
  }
});

test('Publish changes scopes recovery after remote success and blocks another publication', async ({ page, request }) => {
  await openLibrary(page);
  const editor = await openEditor(page, 'E2E Z Generated 35');
  const stableId = await stagedStableId(editor);
  await editor.getByLabel('Exercise name').fill('E2E Recovery Case');
  await editor.getByLabel('Exercise name').press('Enter');
  await expect(editor.getByText('Saved locally')).toBeVisible();
  let attempts = 0;
  await page.route('**/api/library-publish', async route => {
    attempts += 1;
    await route.fulfill({ status: 502, json: { status: 'published-refresh-needed', publicationId: 'fixture-publication', error: 'Publication succeeded but the local baseline could not be updated' } });
  });
  await editor.getByRole('button', { name: 'Publish changes' }).click();
  await expect(editor.getByRole('alert')).toContainText('Published remotely; recover the local Library');
  await expect(editor.getByRole('button', { name: 'Publish changes' })).toBeDisabled();
  const summary = page.getByText(/^Review & Publish \(\d+\)$/);
  if (!(await summary.locator('..').evaluate((node: HTMLDetailsElement) => node.open))) await summary.click();
  const review = page.getByRole('region', { name: 'Review staged changes' });
  await expect(review.getByRole('button', { name: 'Publish staged change' })).toBeDisabled();
  expect(attempts).toBe(1);
  await request.delete('http://127.0.0.1:4322/api/library-changes', { data: { stableId, field: 'canonicalName' } });
});

for (const knownReceipt of [true, false]) {
  test(`publication recovery survives reload with ${knownReceipt ? 'known' : 'uncertain'} remote receipt`, async ({ page, request }) => {
    await request.post('http://127.0.0.1:4322/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } });
    await openLibrary(page);
    const sourceName = `E2E Z Generated ${knownReceipt ? '43' : '44'}`;
    const editor = await openEditor(page, sourceName);
    const stableId = await stagedStableId(editor);
    const name = `${sourceName} recovered`;
    await editor.getByLabel('Exercise name').fill(name);
    await editor.getByLabel('Exercise name').press('Enter');
    await expect(editor.getByRole('button', { name: 'Publish changes' })).toBeEnabled();
    const database = new DatabaseSync(path.join(process.cwd(), '.e2e-state/coach.db'));
    let publishRequests = 0;
    page.on('request', candidate => { if (candidate.url().endsWith('/api/library-publish')) publishRequests += 1; });
    try {
      database.exec("CREATE TRIGGER e2e_fail_baseline BEFORE INSERT ON library_baselines BEGIN SELECT RAISE(ABORT, 'injected refresh failure'); END");
      await editor.getByRole('button', { name: 'Publish changes' }).click();
      await expect(page.getByRole('button', { name: 'Recover Library' })).toBeVisible();
      const receipt = database.prepare('SELECT publication_id FROM library_publication_recovery').get() as { publication_id: string };
      expect(receipt.publication_id).toBeTruthy();
      database.exec('DROP TRIGGER e2e_fail_baseline');
      if (!knownReceipt) database.exec('UPDATE library_publication_recovery SET publication_id = NULL');
      await page.reload();
      await waitForHydration(page);
      await expect(page.getByRole('button', { name: 'Recover Library' })).toBeVisible();
      // A later local edit must survive reconciling the earlier publication.
      database.prepare('UPDATE library_change_fields SET proposed_value = ? WHERE stable_id = ? AND field = ?').run(`${name} later edit`, stableId, 'canonicalName');
      await Promise.all([page.waitForNavigation(), page.getByRole('button', { name: 'Recover Library' }).click()]);
      await waitForHydration(page);
      await expect(page.getByRole('button', { name: 'Recover Library' })).toHaveCount(0);
      expect(database.prepare('SELECT * FROM library_publication_recovery').all()).toHaveLength(0);
      expect(database.prepare('SELECT proposed_value FROM library_change_fields WHERE stable_id = ? AND field = ?').get(stableId, 'canonicalName')).toEqual({ proposed_value: `${name} later edit` });
      const snapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json();
      expect(snapshot.exercises.find((exercise: { stableId: string }) => exercise.stableId === stableId).canonicalName).toBe(name);
      expect(publishRequests).toBe(1);
    } finally {
      database.exec('DROP TRIGGER IF EXISTS e2e_fail_baseline');
      database.close();
      await request.delete('http://127.0.0.1:4322/api/library-changes', { data: { stableId, field: 'canonicalName' } });
    }
  });
}

async function openLibrary(page: Page) {
  await page.goto('/library');
  await waitForHydration(page);
  const pull = page.getByRole('button', { name: 'Pull latest Library Baseline' });
  if (await pull.isVisible()) await Promise.all([page.waitForNavigation(), pull.click()]);
  await waitForHydration(page);
}

async function openEditor(page: Page, name: string) {
  await page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name, exact: true }).getByRole('button', { name, exact: true }).click();
  return page.locator('aside[aria-label="Selected exercise editor"] > article, aside[aria-label="Selected exercise editor"] article').first();
}

async function addExternalMedia(page: Page, editor: Locator, url: string) {
  await editor.getByRole('button', { name: /^(Add|Manage) media$/ }).click();
  const drawer = page.getByRole('dialog', { name: /Compose Exercise Media for/ });
  await drawer.getByText('Link or import', { exact: true }).click();
  await drawer.getByRole('button', { name: 'Add External Media Reference' }).click();
  await drawer.getByLabel('External Media URL').fill(url);
  await drawer.getByRole('button', { name: 'Add to presentation' }).click();
  await drawer.getByRole('button', { name: 'Save media' }).click();
  await expect(drawer.getByText('Media saved to this exercise.')).toBeVisible();
  await drawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
}

async function stagedStableId(editor: Locator) {
  return (await editor.getByLabel('Exercise name').getAttribute('id'))!.replace(/^name-/, '');
}

async function waitForHydration(page: Page) {
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
}
