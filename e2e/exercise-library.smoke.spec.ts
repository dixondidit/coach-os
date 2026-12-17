import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { prescriptionsIn, publishedDay } from './support/published-plan';

test('retired direct Exercise mutation routes cannot bypass Review & Publish', async ({ request }) => {
  for (const path of ['exercises', 'bulk-exercises', 'bulk-edit']) {
    const response = await request.post(`http://127.0.0.1:4322/api/${path}`, { data: { name: 'Bypass Attempt', exercises: [{ name: 'Bypass Attempt' }], ids: [9001] } });
    expect(response.status()).toBe(410);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining('Review & Publish') });
  }
});

test('Coach OS pulls and retains a versioned Library Baseline through its service boundary', async ({ page, request }) => {
  test.setTimeout(90_000); // Exercises the complete browse/edit/recovery sequence, including deliberate delayed saves.
  const mediaRequests: string[] = [];
  const fullSourceRequests: string[] = [];
  page.on('request', (browserRequest) => {
    if (browserRequest.url().includes('example.invalid/e2e-split-squat')) fullSourceRequests.push(browserRequest.url());
  });
  // Grid stills are the zone transformation over a signed link, served from
  // the main app's origin; a legacy public still goes straight to imagedelivery.
  for (const pattern of ['https://imagedelivery.net/**', '**/cdn-cgi/image/**']) {
    await page.route(pattern, async (route) => {
      mediaRequests.push(route.request().url());
      if (route.request().url().includes('e2e-generated-02')) {
        await route.fulfill({ status: 403, contentType: 'text/plain', body: 'Image transformation failed' });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3" />' });
    });
  }

  const unauthenticatedResponse = await request.get('http://127.0.0.1:4321/api/admin/library/snapshot');
  expect(unauthenticatedResponse.status()).toBe(401);

  const productionSnapshotResponse = await request.get('http://127.0.0.1:4324/api/admin/library/snapshot');
  expect(productionSnapshotResponse.status()).toBe(200);
  const productionSnapshot = await productionSnapshotResponse.json() as { version: string; exercises: unknown[] };
  expect(productionSnapshot.version).not.toHaveLength(0);
  expect(productionSnapshot.exercises).toHaveLength(52);

  await page.goto('/library');
  await expect(page.getByText('No Library Baseline pulled yet.')).toBeVisible();
  const [pullResponse] = await Promise.all([
    page.waitForResponse('**/api/library-baseline'),
    page.waitForNavigation(),
    page.getByRole('button', { name: 'Pull latest Library Baseline' }).click(),
  ]);
  expect(pullResponse.status()).toBe(200);

  await openLibraryDetails(page, 'Library sync');
  await expect(page.getByText(`Library Baseline ${productionSnapshot.version}`)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Exercise Library' })).toBeVisible();
  await openLibraryDetails(page, 'Filters & maintenance');
  await expect(page.getByRole('button', { name: 'Showing All Exercises' })).toBeVisible();
  await page.getByRole('button', { name: 'Showing All Exercises' }).click();
  await expect(page.getByRole('button', { name: 'Showing Needs Attention' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => window.innerWidth));
  await expect(page.getByRole('article', { name: 'E2E Ghost Curl unresolved Prescription' })).toContainText('1 historical Prescription');
  await expect(page).toHaveURL(/view=attention/);
  const splitSquatEditor = await openExerciseEditor(page, 'E2E Split Squat');
  await expect(splitSquatEditor.getByText('Demonstration', { exact: true })).toBeVisible();
  await openUsageChecks(splitSquatEditor);
  await expect(splitSquatEditor.getByText('External Primary Demo')).toBeVisible();
  const attentionCard = await openExerciseEditor(page, 'E2E Cable Row');
  await openUsageChecks(attentionCard);
  await expect(attentionCard.getByText('Missing Primary Demo')).toBeVisible();
  await expect(attentionCard.getByText('Unused Exercise')).toBeVisible();
  await expect(attentionCard).toContainText('0 historical Prescriptions');
  await expect(attentionCard).toContainText('0 direct assignments');
  await expect(attentionCard).toContainText('0 Aliases');
  await stageExternalPrimaryDemo(page, attentionCard, 'https://example.invalid/e2e-cable-row.jpg');
  await expect(attentionCard.getByText('Missing Primary Demo')).toHaveCount(0);
  await Promise.all([page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'DELETE'), attentionCard.getByRole('button', { name: 'Discard staged Exercise Media change' }).click()]);
  await waitForLibraryHydration(page);
  const restoredAttentionCard = await openExerciseEditor(page, 'E2E Cable Row');
  await openUsageChecks(restoredAttentionCard);
  await expect(restoredAttentionCard.getByText('Missing Primary Demo')).toBeVisible();
  await openLibraryDetails(page, 'Filters & maintenance');
  await page.getByLabel('Filter by Library Issue').selectOption('missing-primary-demo');
  await expect(page).toHaveURL(/issue=missing-primary-demo/);
  await page.getByRole('button', { name: 'Showing Needs Attention' }).click();
  await expect(page.getByRole('button', { name: 'Showing All Exercises' })).toBeVisible();
  await openLibraryDetails(page, 'Filters & maintenance');
  await page.getByLabel('Filter by Library Issue').selectOption('all');
  await expect(exerciseTile(page, 'E2E Split Squat')).toBeVisible();
  const splitSquatMetadata = await openExerciseEditor(page, 'E2E Split Squat');
  await openUsageChecks(splitSquatMetadata);
  await expect(splitSquatMetadata).toContainText('1 historical Prescription · 1 direct assignment · 0 Aliases');
  await expect(exerciseTile(page, 'E2E Cable Row')).toBeVisible();
  await expect(page.locator('.library-tile')).toHaveCount(48);
  await expect.poll(() => mediaRequests.length).toBeGreaterThan(0);
  expect(mediaRequests.some((url) => url.endsWith('/public'))).toBe(false);
  expect(mediaRequests.every((url) => url.includes('anim=false'))).toBe(true);
  for (const offPageId of ['47', '48', '49', '50']) {
    expect(mediaRequests.some((url) => url.includes(`e2e-generated-${offPageId}`))).toBe(false);
  }
  expect(fullSourceRequests).toHaveLength(0);
  const thumbnailFrame = exerciseTile(page, 'E2E Z Generated 01').getByRole('button', { name: 'Preview E2E Z Generated 01' });
  const frameBox = await thumbnailFrame.boundingBox();
  expect(frameBox && frameBox.width / frameBox.height).toBeCloseTo(4 / 3, 1);
  expect(await thumbnailFrame.locator('img').evaluate((image) => getComputedStyle(image).objectFit)).toBe('contain');
  await expect(exerciseTile(page, 'E2E Z Generated 02').getByText('Thumbnail unavailable')).toBeVisible();

  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page).toHaveURL(/page=2/);
  await expect(exerciseTile(page, 'E2E Z Generated 47')).toBeVisible();
  await expect.poll(() => mediaRequests.some((url) => url.includes('e2e-generated-47'))).toBe(true);
  const previewTrigger = exerciseTile(page, 'E2E Z Generated 47').getByRole('button', { name: 'Preview E2E Z Generated 47' });
  await previewTrigger.click();
  await expect.poll(() => mediaRequests.some((url) => url.endsWith('/public'))).toBe(true);
  const closePreview = page.getByRole('button', { name: 'Close preview' });
  await page.keyboard.press('Tab');
  await expect(closePreview).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(closePreview).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(closePreview).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Preview E2E Z Generated 47' })).toHaveCount(0);
  await expect(previewTrigger).toBeFocused();
  // Keep browse-only geometry identical across navigation; the editor is transient.
  await page.getByRole('button', { name: 'Close exercise editor' }).click();
  // Closing returns focus a frame later; the edited tile is on page 1, so focus
  // falls back to the search box and scrolls to it. Let that land first.
  await expect(page.getByLabel('Search exercises')).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 500 });
  await expect.poll(() => page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return window.scrollY; })).toBeGreaterThan(0);
  const savedPosition = await page.evaluate(() => window.scrollY);
  await page.goto('/');
  await page.goBack();
  await waitForLibraryHydration(page);
  await expect(page).toHaveURL(/page=2/);
  await expect.poll(() => page.evaluate((saved) => {
    const reachable = Math.min(saved, document.documentElement.scrollHeight - window.innerHeight);
    return Math.abs(window.scrollY - reachable);
  }, savedPosition)).toBeLessThan(100);
  await waitForLibraryHydration(page);

  await page.getByLabel('Sort exercises').selectOption('name-desc');
  await expect(page).toHaveURL(/sort=name-desc/);
  await page.getByLabel('Search exercises').fill('Generated 47');
  await expect(page).toHaveURL(/q=Generated(?:%20|\+)47/);
  await expect(exerciseTile(page, 'E2E Z Generated 47')).toBeVisible();
  await page.goto('/');
  await page.goBack();
  await waitForLibraryHydration(page);
  await expect(page).toHaveURL(/q=Generated(?:%20|\+)47/);
  await expect(exerciseTile(page, 'E2E Z Generated 47')).toBeVisible();
  await page.getByLabel('Search exercises').fill('');
  await page.getByLabel('Sort exercises').selectOption('name-asc');
  await openLibraryDetails(page, 'Filters & maintenance');
  await page.getByLabel('Filter by usage').selectOption('unused');
  await expect(page).toHaveURL(/usage=unused/);
  await page.reload();
  await waitForLibraryHydration(page);
  await openLibraryDetails(page, 'Filters & maintenance');
  await expect(page.getByLabel('Filter by usage')).toHaveValue('unused');
  await page.getByLabel('Filter by usage').selectOption('all');

  await page.getByLabel('Search exercises').fill('No matching existing exercise');
  await page.getByRole('button', { name: 'Add Exercise' }).click();
  const draftCard = page.getByRole('article', { name: 'New Exercise draft' });
  const draftName = draftCard.getByLabel('Exercise name');
  await expect(draftName).toBeFocused();
  await draftName.fill('E2E Draft Exercise');
  await draftName.press('Enter');
  const namedDraft = page.getByRole('article', { name: 'E2E Draft Exercise draft' });
  await expect(namedDraft.getByText('Saved locally')).toBeVisible();
  await stageExternalPrimaryDemo(page, namedDraft, 'https://example.invalid/e2e-draft.jpg');
  await namedDraft.getByRole('combobox', { name: 'Add Tag' }).fill('Generated');
  await namedDraft.getByRole('button', { name: 'Add', exact: true }).click();
  await namedDraft.getByRole('combobox', { name: 'Add Modality' }).fill('Dumbbell');
  await namedDraft.getByRole('button', { name: 'Add', exact: true }).click();
  await namedDraft.getByText('More publishing options', { exact: true }).click();
  await namedDraft.getByRole('button', { name: 'Add to Review & Publish' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  const additionReview = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'Add Exercise' });
  await expect(additionReview).toContainText('E2E Draft Exercise');
  await openLibraryDetails(page, 'Library sync');
  await Promise.all([page.waitForNavigation(), page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  await waitForLibraryHydration(page);
  await expect(exerciseTile(page, 'E2E Draft Exercise')).toBeVisible();
  await openLibraryDetails(page, 'Review & Publish');
  const persistedAddition = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'Add Exercise' });
  await expect(persistedAddition).toContainText('E2E Draft Exercise');
  await expect(persistedAddition).not.toContainText('Publication Conflict');
  await persistedAddition.getByRole('checkbox', { name: 'Include in Publication Batch' }).check();
  await Promise.all([page.waitForNavigation(), page.waitForResponse('**/api/library-publish'), page.getByRole('button', { name: 'Publish selected 1 changes atomically' }).click()]);
  await waitForLibraryHydration(page);
  await page.getByLabel('Search exercises').fill('E2E Draft Exercise');
  expect((await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { exercises: Array<{ canonicalName: string }> }).exercises.map((exercise) => exercise.canonicalName)).toContain('E2E Draft Exercise');
  await page.reload();
  await waitForLibraryHydration(page);
  await expect(exerciseTile(page, 'E2E Draft Exercise')).toBeVisible();
  await expect(page.getByRole('article', { name: 'E2E Draft Exercise draft' })).toHaveCount(0);
  await page.getByLabel('Search exercises').fill('');

  const classifiedCard = await openExerciseEditor(page, 'E2E Split Squat');
  await expect(classifiedCard.getByRole('combobox', { name: 'Add Tag' })).toBeVisible();
  await expect(classifiedCard.getByRole('combobox', { name: 'Add Modality' })).toBeVisible();
  await classifiedCard.getByRole('combobox', { name: 'Add Tag' }).fill('Back');
  await classifiedCard.getByRole('button', { name: 'Add', exact: true }).click();
  await classifiedCard.getByRole('combobox', { name: 'Add Modality' }).fill('Cable');
  await classifiedCard.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(classifiedCard.getByRole('button', { name: 'Remove Tag Back' })).toBeVisible();
  await expect(classifiedCard.getByRole('button', { name: 'Remove Tag Legs' })).toBeVisible();
  await expect(classifiedCard.getByRole('button', { name: 'Remove Modality Cable' })).toBeVisible();
  await expect(classifiedCard.getByRole('button', { name: 'Remove Modality Dumbbell' })).toBeVisible();
  await page.reload();
  await waitForLibraryHydration(page);
  const persistedClassification = await openExerciseEditor(page, 'E2E Split Squat');
  await expect(persistedClassification.getByRole('button', { name: 'Remove Tag Back' })).toBeVisible();
  await expect(persistedClassification.getByRole('button', { name: 'Remove Modality Cable' })).toBeVisible();
  await Promise.all([page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'DELETE'), persistedClassification.getByRole('button', { name: 'Discard staged Tags change' }).click()]);
  await expect(page.locator('p[aria-live="polite"]')).toHaveText('1 staged changes');
  await openExerciseEditor(page, 'E2E Split Squat');
  await Promise.all([page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'DELETE'), persistedClassification.getByRole('button', { name: 'Discard staged Modalities change' }).click()]);
  await expect(page.locator('p[aria-live="polite"]')).toHaveText('0 staged changes');

  await openExerciseEditor(page, 'E2E Split Squat');
  await persistedClassification.getByRole('combobox', { name: 'Add Tag' }).fill('Lower Body');
  await persistedClassification.getByRole('button', { name: 'Create Tag' }).click();
  await expect(persistedClassification.getByRole('button', { name: 'Remove Tag Lower Body' })).toBeVisible();
  await openLibraryDetails(page, 'Filters & maintenance');
  await page.getByRole('button', { name: 'Manage Vocabulary' }).click();
  const vocabularyDialog = page.getByRole('dialog', { name: 'Manage Vocabulary' });
  await expect(vocabularyDialog).toBeVisible();
  await expect(vocabularyDialog.getByRole('article', { name: 'Lower Body provisional tag' })).toContainText('Affects 1 Exercise');
  await page.getByRole('button', { name: 'Close vocabulary manager' }).click();
  await page.reload();
  await waitForLibraryHydration(page);
  const createdTermCard = await openExerciseEditor(page, 'E2E Split Squat');
  await expect(createdTermCard.getByRole('button', { name: 'Remove Tag Lower Body' })).toBeVisible();
  await Promise.all([page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'DELETE'), createdTermCard.getByRole('button', { name: 'Discard staged Tags change' }).click()]);
  await expect(page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'Tags' })).toHaveCount(0);
  await openLibraryDetails(page, 'Review & Publish');
  const vocabularyReview = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'Vocabulary' });
  await Promise.all([
    page.waitForEvent('framenavigated'),
    vocabularyReview.getByRole('button', { name: 'Discard staged change' }).click(),
  ]);
  await expect(page.locator('p[aria-live="polite"]')).toHaveText('0 staged changes');
  await waitForLibraryHydration(page);

  const rapidCard = await openExerciseEditor(page, 'E2E Z Generated 02');
  const rapidName = rapidCard.getByLabel('Exercise name');
  let rapidSaveRequests = 0;
  await page.route('**/api/library-changes', async (route) => {
    rapidSaveRequests += 1;
    if (rapidSaveRequests === 1) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.continue();
      return;
    }
    await route.continue();
  });
  await rapidName.fill('E2E Z Generated 02 First');
  await expect(rapidName).toHaveValue('E2E Z Generated 02 First');
  const firstSaveResponse = page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'POST');
  await rapidName.blur();
  await expect.poll(() => rapidSaveRequests).toBe(1);
  await rapidName.fill('E2E Z Generated 02 Latest');
  await firstSaveResponse;
  const latestRapidName = rapidCard.getByLabel('Exercise name');
  await expect(latestRapidName).toHaveValue('E2E Z Generated 02 Latest');
  await latestRapidName.press('Enter');
  await expect(rapidCard.getByText('Saved locally')).toBeVisible();
  expect(rapidSaveRequests).toBe(2);
  await page.unroute('**/api/library-changes');
  await page.reload();
  await waitForLibraryHydration(page);
  const rapidSavedCard = await openExerciseEditor(page, 'E2E Z Generated 02 Latest');
  await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'DELETE'),
    rapidSavedCard.getByRole('button', { name: 'Discard staged Canonical Name change' }).click(),
  ]);

  const concurrentCard = await openExerciseEditor(page, 'E2E Z Generated 01');
  await page.route('**/api/library-changes', async (route) => {
    const operation = route.request().postDataJSON().operations[0] as { field: string };
    if (operation.field === 'exerciseMedia') {
      await route.fulfill({ status: 500, body: 'Demo write failed' });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  // The delayed Canonical Name write stays in flight while the media write
  // fails, so match the media write by its operation rather than its route.
  const isMediaStageResponse = (response: import('@playwright/test').Response) => response.url().includes('/api/library-changes')
    && response.request().method() === 'POST'
    && (response.request().postDataJSON() as { operations: Array<{ field: string }> }).operations[0]?.field === 'exerciseMedia';
  await concurrentCard.getByLabel('Exercise name').fill('E2E Z Generated 01 Concurrent');
  await concurrentCard.getByLabel('Exercise name').press('Tab');
  await concurrentCard.getByRole('button', { name: /^(Add|Manage) media$/ }).click();
  const concurrentDrawer = page.getByRole('dialog', { name: /^Compose Exercise Media/ });
  await concurrentDrawer.getByText('Link or import', { exact: true }).click();
  await concurrentDrawer.getByRole('button', { name: 'Add External Media Reference' }).click();
  await concurrentDrawer.getByLabel('External Media URL').fill('https://example.invalid/concurrent-demo.gif');
  await concurrentDrawer.getByRole('button', { name: 'Add to presentation' }).click();
  const failedMediaSave = page.waitForResponse(isMediaStageResponse);
  await concurrentDrawer.getByRole('button', { name: 'Save media' }).click();
  expect((await failedMediaSave).status()).toBe(500);
  await expect(concurrentDrawer.getByRole('alert')).toContainText('Exercise Media could not be staged');
  await expect(concurrentCard.getByText('Local save failed')).toBeVisible();

  // Done attempts to preserve dirty media. A failed save must therefore keep
  // the drawer open rather than silently dropping the linked item.
  const failedCloseSave = page.waitForResponse(isMediaStageResponse);
  await concurrentDrawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
  expect((await failedCloseSave).status()).toBe(500);
  await expect(concurrentDrawer).toBeVisible();

  // Explicitly restore the original composition. Closing at baseline is a
  // local cancellation and must not issue another write.
  await concurrentDrawer.getByRole('region', { name: 'Ordered Exercise Media' }).getByRole('article').last().getByRole('button', { name: 'Remove' }).click();
  await concurrentDrawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
  await expect(concurrentDrawer).toBeHidden();
  await page.unroute('**/api/library-changes');
  const concurrentSavedCard = concurrentCard;
  await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'DELETE'),
    concurrentSavedCard.getByRole('button', { name: 'Discard staged Canonical Name change' }).click(),
  ]);
  await expect(exerciseTile(page, 'E2E Z Generated 01')).toBeVisible();

  const unusedMarker = 'Unused Exercise';

  await expect(exerciseTile(page, 'E2E Split Squat').getByRole('button', { name: 'Preview E2E Split Squat' })).toBeVisible();
  const usedMetadata = await openExerciseEditor(page, 'E2E Split Squat');
  await openUsageChecks(usedMetadata);
  await expect(usedMetadata.getByText(unusedMarker)).toHaveCount(0);
  const unusedRow = await openExerciseEditor(page, 'E2E Cable Row');
  await openUsageChecks(unusedRow);
  await expect(unusedRow.getByText(unusedMarker)).toBeVisible();

  const usedRow = await openExerciseEditor(page, 'E2E Split Squat');

  const splitSquatName = usedRow.getByLabel('Exercise name');
  await page.route('**/api/library-changes', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.continue();
  });
  await splitSquatName.fill('E2E Split Squat (staged)');
  await splitSquatName.press('Tab');
  await expect(usedRow.getByText('Saving locally…')).toBeVisible();
  await expect(usedRow.getByText('Saved locally')).toBeVisible();
  await page.unroute('**/api/library-changes');
  await expect(exerciseTile(page, 'E2E Split Squat (staged)')).toBeVisible();
  const stagedName = usedRow.getByLabel('Exercise name');
  await stagedName.fill('E2E Split Squat intermediate typing');
  await stagedName.press('Escape');
  await expect(stagedName).toHaveValue('E2E Split Squat (staged)');

  await page.reload();
  await waitForLibraryHydration(page);
  await expect(page.locator('p[aria-live="polite"]')).toHaveText('1 staged changes');
  await expect(exerciseTile(page, 'E2E Split Squat (staged)')).toBeVisible();

  const stagedRow = await openExerciseEditor(page, 'E2E Split Squat (staged)');
  await stagedRow.getByRole('button', { name: /^(Add|Manage) media$/ }).click();
  const removalDrawer = page.getByRole('dialog', { name: 'Compose Exercise Media for E2E Split Squat (staged)' });
  await removalDrawer.getByRole('region', { name: 'Ordered Exercise Media' }).getByRole('article').first().getByRole('button', { name: 'Remove' }).click();
  await removalDrawer.getByRole('button', { name: 'Save media' }).click();
  await removalDrawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
  await expect(stagedRow.getByText('Saved locally')).toBeVisible();

  await page.reload();
  await waitForLibraryHydration(page);
  await expect(page.getByText('2 staged changes', { exact: true })).toBeVisible();
  const stagedWithoutDemoRow = await openExerciseEditor(page, 'E2E Split Squat (staged)');
  await expect(stagedWithoutDemoRow.getByRole('button', { name: 'Preview E2E Split Squat (staged)' })).toHaveCount(0);

  await page.reload();
  await waitForLibraryHydration(page);
  await expect(page.getByText('2 staged changes', { exact: true })).toBeVisible();
  await expect(exerciseTile(page, 'E2E Split Squat (staged)')).toBeVisible();

  const unchangedProductionSnapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    exercises: Array<{ canonicalName: string; primaryDemo: { url: string } | null }>;
  };
  expect(unchangedProductionSnapshot.exercises.map((exercise) => exercise.canonicalName)).toContain('E2E Split Squat');
  expect(unchangedProductionSnapshot.exercises.map((exercise) => exercise.canonicalName)).not.toContain('E2E Split Squat (staged)');
  expect(unchangedProductionSnapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Split Squat')?.primaryDemo?.url)
    .toBe('https://example.invalid/e2e-split-squat.jpg');

  await openExerciseEditor(page, 'E2E Split Squat (staged)');
  await Promise.all([page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'DELETE'), stagedWithoutDemoRow.getByRole('button', { name: 'Discard staged Exercise Media change' }).click()]);
  await expect(page.locator('p[aria-live="polite"]')).toHaveText('1 staged changes');
  await expect(exerciseTile(page, 'E2E Split Squat (staged)').getByRole('button', { name: 'Preview E2E Split Squat (staged)' })).toBeVisible();
  await waitForLibraryHydration(page);
  await openExerciseEditor(page, 'E2E Split Squat (staged)');
  await Promise.all([page.waitForResponse((response) => response.url().includes('/api/library-changes') && response.request().method() === 'DELETE'), stagedWithoutDemoRow.getByRole('button', { name: 'Discard staged Canonical Name change' }).click()]);
  await expect(stagedWithoutDemoRow.getByText('Staged change discarded')).toBeVisible();
  await expect(page.locator('p[aria-live="polite"]')).toHaveText('0 staged changes');
  await expect(exerciseTile(page, 'E2E Split Squat')).toBeVisible();

  await page.reload();
  await waitForLibraryHydration(page);
  await expect(page.locator('p[aria-live="polite"]')).toHaveText('0 staged changes');
  await expect(exerciseTile(page, 'E2E Split Squat')).toBeVisible();

  const unstagedRow = await openExerciseEditor(page, 'E2E Split Squat');
  const unstagedName = unstagedRow.getByLabel('Exercise name');
  await unstagedName.clear();
  await unstagedName.pressSequentially('E2E Split Squat (failed)');
  await page.route('**/api/library-changes', (route) => route.fulfill({ status: 500, body: 'Local write failed' }));
  await unstagedName.press('Enter');
  await expect(unstagedRow.getByText('Local save failed')).toBeVisible();
  await page.unroute('**/api/library-changes');

  await request.post('http://127.0.0.1:4321/test/fail-next-snapshot');
  await openLibraryDetails(page, 'Library sync');
  await page.getByRole('button', { name: 'Pull latest Library Baseline' }).click();
  await expect(page.getByRole('alert')).toHaveText('Library baseline pull failed: Unauthorized');
  // A failed refresh must preserve the visible unsaved attempt.
  await expect(exerciseTile(page, 'E2E Split Squat (failed)')).toBeVisible();

  // The dashboard reports the client's time zone, a D1 write, as it loads. Wait
  // for it here, or it lands during the next test's publish and locks local D1.
  await Promise.all([
    page.waitForResponse('**/api/push/time-zone'),
    page.goto('http://127.0.0.1:4323/dashboard/library'),
  ]);
  await expect(page.getByRole('heading', { name: 'Library', level: 1, exact: true })).toBeVisible();
  await expect(page.getByText('E2E Split Squat', { exact: true })).toBeVisible();
});

test('Coach OS reviews and publishes one staged Exercise change safely', async ({ page, request }) => {
  const readinessBaseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { version: string; exercises: Array<{ stableId: string; canonicalName: string; isActive: boolean }>; vocabulary: Array<{ stableId: string; name: string; type: 'tag' | 'modality' }> };
  const incompleteArchived = readinessBaseline.exercises.find((exercise) => exercise.canonicalName === 'E2E Archived Incomplete');
  expect(incompleteArchived?.isActive).toBe(false);
  const blockedRestore = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { stableId: incompleteArchived!.stableId, field: 'lifecycle', baselineValue: false, proposedValue: true, baselineVersion: readinessBaseline.version } });
  expect(blockedRestore.status()).toBe(409);
  expect((await blockedRestore.json()).error).toContain('Library-Ready');
  const blockedNewExercise = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { stableId: 'exercise:e2e-incomplete-new', field: 'newExercise', baselineValue: null, proposedValue: { canonicalName: 'E2E Incomplete New', primaryDemo: null, tagStableIds: [], modalityStableIds: [] }, baselineVersion: readinessBaseline.version } });
  expect(blockedNewExercise.status()).toBe(409);
  expect((await blockedNewExercise.json()).error).toContain('Library-Ready');
  const legs = readinessBaseline.vocabulary.find((term) => term.type === 'tag' && term.name === 'Legs')!;
  const dumbbell = readinessBaseline.vocabulary.find((term) => term.type === 'modality' && term.name === 'Dumbbell')!;
  const classificationPeer = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { stableId: 'exercise:e2e-classification-peer', field: 'newExercise', baselineValue: null, proposedValue: { canonicalName: 'E2E Classification Peer', primaryDemo: 'https://example.invalid/e2e-classification-peer.jpg', tagStableIds: [legs.stableId], modalityStableIds: [dumbbell.stableId] }, baselineVersion: readinessBaseline.version } });
  expect(classificationPeer.status()).toBe(200);

  await page.goto('/library');
  await openLibraryDetails(page, 'Library sync');
  await Promise.all([
    page.waitForNavigation(),
    page.waitForResponse('**/api/library-baseline'),
    page.getByRole('button', { name: 'Pull latest Library Baseline' }).click(),
  ]);
  await openLibraryDetails(page, 'Filters & maintenance');
  await expect(page.getByRole('button', { name: 'Showing All Exercises' })).toBeVisible();
  const splitSquatRow = await openExerciseEditor(page, 'E2E Split Squat');
  await splitSquatRow.getByLabel('Exercise name').fill('E2E Split Squat intermediate');
  await splitSquatRow.getByLabel('Exercise name').fill('E2E Split Squat Published');
  await Promise.all([
    page.waitForResponse('**/api/library-changes'),
    splitSquatRow.getByLabel('Exercise name').press('Enter'),
  ]);

  await openLibraryDetails(page, 'Review & Publish');
  const review = page.getByRole('region', { name: 'Review staged changes' });
  await expect(review).toContainText('Library Baseline');
  await expect(review).toContainText('E2E Split Squat');
  await expect(review).toContainText('Proposed value');
  await expect(review).toContainText('E2E Split Squat Published');
  await review.getByRole('article', { name: 'Canonical Name for E2E Split Squat Published', exact: true }).getByRole('button', { name: 'Publish staged change' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Published change' })).toBeVisible();

  const publishedSnapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    exercises: Array<{ canonicalName: string; aliases: string[] }>;
  };
  const publishedExercise = publishedSnapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Split Squat Published');
  expect(publishedExercise?.aliases).toEqual(['E2E Split Squat']);

  const beforeMerge = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    vocabulary: Array<{ stableId: string; type: string; name: string; governanceStatus: string }>;
  };
  const legsStableId = beforeMerge.vocabulary.find((term) => term.type === 'tag' && term.name === 'Legs')?.stableId;
  expect(legsStableId).toBeTruthy();
  await openLibraryDetails(page, 'Filters & maintenance');
  await page.getByRole('button', { name: 'Manage Vocabulary' }).click();
  const vocabularyDialog = page.getByRole('dialog', { name: 'Manage Vocabulary' });
  const legsTerm = vocabularyDialog.getByRole('article', { name: 'Legs provisional tag' });
  await expect(legsTerm).toContainText('Affects 2 Exercises');
  await legsTerm.getByLabel('Merge Legs into').selectOption({ label: 'Back' });
  await legsTerm.getByRole('button', { name: 'Merge', exact: true }).click();
  await vocabularyDialog.getByRole('button', { name: 'Close vocabulary manager' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  const [mergePublication] = await Promise.all([
    page.waitForResponse('**/api/library-publish'),
    // Publication responds before baseline reconciliation redirects the page.
    // Await the next document load so the dashboard navigation cannot race it.
    page.waitForEvent('load'),
    review.getByRole('article').filter({ hasText: 'Vocabulary' }).getByRole('button', { name: 'Publish staged change' }).click(),
  ]);
  expect(mergePublication.status()).toBe(200);
  const mergedSnapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    vocabulary: Array<{ stableId: string; name: string; governanceStatus: string }>;
    exercises: Array<{ canonicalName: string; tags: Array<{ name: string }> }>;
  };
  expect(mergedSnapshot.vocabulary.find((term) => term.stableId === legsStableId)).toMatchObject({ name: 'Legs', governanceStatus: 'merged' });
  expect(mergedSnapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Split Squat Published')?.tags.map((term) => term.name)).toContain('Back');
  await page.goto('http://127.0.0.1:4323/dashboard/library?view=exercises');
  await page.getByPlaceholder('Search exercises...').fill('Back');
  await expect(page.getByText('E2E Split Squat Published', { exact: true })).toBeVisible();
  await page.goto('http://127.0.0.1:4322/library');
  await openLibraryDetails(page, 'Filters & maintenance');
  await expect(page.getByRole('button', { name: 'Showing All Exercises' })).toBeVisible();

  const governedRow = await openExerciseEditor(page, 'E2E Split Squat Published');
  await governedRow.getByRole('combobox', { name: 'Add Tag' }).fill('Legs');
  await expect(governedRow.getByRole('button', { name: 'Add', exact: true })).toHaveCount(0);
  await expect(governedRow.getByRole('button', { name: 'Create Tag' })).toHaveCount(0);
  await governedRow.getByRole('combobox', { name: 'Add Tag' }).fill('Lower Strength');
  await governedRow.getByRole('button', { name: 'Create Tag' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  const createdReview = page.getByRole('region', { name: 'Review staged changes' });
  await expect(createdReview.getByRole('article')).toHaveCount(2);
  const assignmentReview = createdReview.getByRole('article').filter({ hasText: 'Tags' });
  await assignmentReview.getByRole('checkbox', { name: 'Include in Publication Batch' }).check();
  await expect(createdReview.getByText('Automatically included dependency')).toHaveCount(1);
  const termPublication = await publishStagedChange(page, createdReview.getByRole('button', { name: 'Publish selected 2 changes atomically' }));
  expect(termPublication.status()).toBe(200);
  await expect(page.getByRole('region', { name: 'Review staged changes' })).toHaveCount(0);
  const classifiedSnapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { exercises: Array<{ canonicalName: string; tags: Array<{ name: string }> }> };
  expect(classifiedSnapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Split Squat Published')?.tags.map((term) => term.name)).toContain('Lower Strength');

  const cableRow = await openExerciseEditor(page, 'E2E Cable Row');
  await cableRow.getByLabel('Exercise name').fill('E2E Cable Row Local');
  await cableRow.getByLabel('Exercise name').press('Enter');
  await request.post('http://127.0.0.1:4321/test/rename-exercise', { data: { id: 9002, name: 'E2E Cable Row Server' } });
  await openLibraryDetails(page, 'Library sync');
  await Promise.all([page.waitForNavigation(), page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  await openLibraryDetails(page, 'Review & Publish');
  const conflictReview = page.getByRole('region', { name: 'Review staged changes' });
  const conflictChange = conflictReview.getByRole('article', { name: 'Canonical Name for E2E Cable Row Local', exact: true });
  await expect(conflictChange).toContainText('Publication Conflict');
  await expect(conflictChange.getByRole('checkbox', { name: 'Include in Publication Batch' })).toBeDisabled();
  const conflictSnapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    exercises: Array<{ canonicalName: string }>;
  };
  expect(conflictSnapshot.exercises.map((exercise) => exercise.canonicalName)).toContain('E2E Cable Row Server');
  await expect(conflictChange).toContainText('E2E Cable Row Local');

  await Promise.all([page.waitForNavigation(), conflictChange.getByRole('button', { name: 'Keep local value' }).click()]);
  await openLibraryDetails(page, 'Review & Publish');
  const resolvedConflictReview = page.getByRole('region', { name: 'Review staged changes' });
  const resolvedConflictChange = resolvedConflictReview.getByRole('article', { name: 'Canonical Name for E2E Cable Row Local', exact: true });
  await expect(resolvedConflictChange).not.toContainText('Publication Conflict');
  await expect(resolvedConflictChange.getByRole('checkbox', { name: 'Include in Publication Batch' })).toBeEnabled();
  const resolvedCableEditor = await openExerciseEditor(page, 'E2E Cable Row Local');
  await resolvedCableEditor.getByRole('button', { name: 'Discard staged Canonical Name change' }).click();
  await openLibraryDetails(page, 'Library sync');
  await Promise.all([
    page.waitForResponse('**/api/library-baseline'),
    page.getByRole('button', { name: 'Pull latest Library Baseline' }).click(),
  ]);
  await page.waitForLoadState('networkidle');

  const publishedRow = await openExerciseEditor(page, 'E2E Split Squat Published');
  await publishedRow.getByLabel('Exercise name').fill('E2E Split Squat Atomic Failure');
  await publishedRow.getByLabel('Exercise name').press('Enter');
  await openLibraryDetails(page, 'Review & Publish');
  const publicationsBeforeFailure = await (await request.get('http://127.0.0.1:4324/api/admin/library/publications')).json() as { publications: Array<{ id: string }> };
  await request.post('http://127.0.0.1:4321/test/fail-next-publication');
  await review.getByRole('article', { name: 'Canonical Name for E2E Split Squat Atomic Failure', exact: true }).getByRole('button', { name: 'Publish staged change' }).click();
  await expect(page.getByRole('alert')).toHaveText('Publication failed; no changes were applied');
  await expect(page.getByRole('button', { name: 'Recover Library' })).toBeVisible();
  await expect(review.getByRole('button', { name: 'Publish staged change' })).toBeDisabled();
  const failedSnapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    exercises: Array<{ canonicalName: string }>;
  };
  expect(failedSnapshot.exercises.map((exercise) => exercise.canonicalName)).toContain('E2E Split Squat Published');
  expect(failedSnapshot.exercises.map((exercise) => exercise.canonicalName)).not.toContain('E2E Split Squat Atomic Failure');
  await expect(review.getByRole('article', { name: 'Canonical Name for E2E Split Squat Atomic Failure', exact: true })).toContainText('E2E Split Squat Atomic Failure');
  const publicationsAfterFailure = await (await request.get('http://127.0.0.1:4324/api/admin/library/publications')).json() as { publications: Array<{ id: string }> };
  expect(publicationsAfterFailure.publications.map(item => item.id)).toEqual(publicationsBeforeFailure.publications.map(item => item.id));

  // The production fixture's trigger proves its D1 transaction rolled back and
  // the unchanged publication history proves there is no uncertain remote
  // success to reconcile. Clear only the disposable Coach OS receipt so later
  // independent smoke cases do not inherit this test's deliberate lock.
  const fixtureDatabase = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  try {
    expect(fixtureDatabase.prepare('SELECT publication_id FROM library_publication_recovery').all()).toEqual([{ publication_id: null }]);
    fixtureDatabase.exec('DELETE FROM library_publication_recovery');
  } finally {
    fixtureDatabase.close();
  }
});

test('Coach OS stages governed bulk cleanup while selection survives filtered views', async ({ page, request }) => {
  await request.post('http://127.0.0.1:4321/test/malformed-exercise');
  await page.goto('/library?view=all');
  await openLibraryDetails(page, 'Library sync');
  const pullBaseline = page.getByRole('button', { name: 'Pull latest Library Baseline' });
  await expect(pullBaseline).toBeEnabled();
  const [pullResponse] = await Promise.all([page.waitForResponse('**/api/library-baseline'), page.waitForNavigation(), pullBaseline.click()]);
  expect(pullResponse.status()).toBe(200);
  await waitForLibraryHydration(page);
  await openLibraryDetails(page, 'Library sync');
  await expect(page.getByText(/Library Baseline [a-f0-9]+/)).toBeVisible();
  const stagedCount = page.locator('p[aria-live="polite"]');
  const initialStagedCount = Number.parseInt((await stagedCount.textContent()) || '0', 10);

  await page.getByLabel('Search exercises').fill('E2E Z Generated 01');
  await exerciseTile(page, 'E2E Z Generated 01').getByRole('checkbox', { name: 'Select E2E Z Generated 01 for bulk actions' }).check();
  await page.getByLabel('Search exercises').fill('E2E Z Generated 02');
  await exerciseTile(page, 'E2E Z Generated 02').getByRole('checkbox', { name: 'Select E2E Z Generated 02 for bulk actions' }).check();
  await expect(page.getByText('2 Exercises selected')).toBeVisible();

  await page.getByLabel('Search exercises').fill('E2E Z Generated 01');
  await expect(exerciseTile(page, 'E2E Z Generated 01').getByRole('checkbox', { name: 'Select E2E Z Generated 01 for bulk actions' })).toBeChecked();
  const bulkActions = page.getByRole('region', { name: 'Bulk Exercise actions' });
  await expect(bulkActions.getByRole('button', { name: 'Rename' })).toHaveCount(0);
  await expect(bulkActions.getByRole('button', { name: 'Replace Primary Demo' })).toHaveCount(0);
  await expect(bulkActions.getByRole('button', { name: 'Merge' })).toHaveCount(0);

  await bulkActions.getByLabel('Bulk Tag').selectOption({ label: 'Back' });
  await bulkActions.getByRole('button', { name: 'Add Tag' }).click();
  await expect(stagedCount).toHaveText(`${initialStagedCount + 2} staged changes`);
  await openLibraryDetails(page, 'Review & Publish');
  const review = page.getByRole('region', { name: 'Review staged changes' });
  await expect(review.getByRole('article').filter({ hasText: 'Tags' })).toHaveCount(2);
  await expect(review.getByRole('button', { name: 'Publish selected 0 changes atomically' })).toBeDisabled();
  await bulkActions.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(review.getByRole('article').filter({ hasText: 'Lifecycle' })).toHaveCount(2);
  await expect(stagedCount).toHaveText(`${initialStagedCount + 4} staged changes`);

  const stagedArchiveTile = exerciseTile(page, 'E2E Z Generated 01');
  await expect(stagedArchiveTile).toContainText('Archive staged · pending publish');
  await stagedArchiveTile.getByRole('button', { name: 'Undo archive for E2E Z Generated 01' }).click();
  await expect(stagedArchiveTile.getByText('Archive staged · pending publish')).toHaveCount(0);
  await expect(review.getByRole('article').filter({ hasText: 'Lifecycle' })).toHaveCount(1);
  await expect(stagedCount).toHaveText(`${initialStagedCount + 3} staged changes`);

  await page.route('**/api/library-changes', async (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Injected lifecycle staging failure' }) }));
  await stagedArchiveTile.getByRole('button', { name: 'Stage archive for E2E Z Generated 01' }).click();
  await expect(stagedArchiveTile.getByRole('alert')).toHaveText('Could not stage lifecycle change. Try again.');
  await expect(stagedArchiveTile.getByRole('button', { name: 'Stage archive for E2E Z Generated 01' })).toBeEnabled();
  await expect(stagedCount).toHaveText(`${initialStagedCount + 3} staged changes`);
  await page.unroute('**/api/library-changes');
  await stagedArchiveTile.getByRole('button', { name: 'Stage archive for E2E Z Generated 01' }).click();
  await expect(stagedArchiveTile).toContainText('Archive staged · pending publish');
  await stagedArchiveTile.getByRole('button', { name: 'Undo archive for E2E Z Generated 01' }).click();
  await expect(stagedCount).toHaveText(`${initialStagedCount + 3} staged changes`);

  await bulkActions.getByRole('button', { name: 'Clear selection' }).click();
  await openLibraryDetails(page, 'Filters & maintenance');
  await page.getByLabel('Filter by lifecycle').selectOption('archived');
  await page.getByLabel('Search exercises').fill('E2E Archived Incomplete');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  const archivedTile = exerciseTile(page, 'E2E Archived Incomplete');
  await archivedTile.getByRole('button', { name: 'Stage restore for E2E Archived Incomplete' }).click();
  await expect(archivedTile).toContainText('Restore staged · pending publish');
  await archivedTile.getByRole('button', { name: 'Undo restore for E2E Archived Incomplete' }).click();
  await exerciseTile(page, 'E2E Archived Incomplete').getByRole('checkbox', { name: 'Select E2E Archived Incomplete for bulk actions' }).check();
  await page.getByRole('region', { name: 'Bulk Exercise actions' }).getByRole('button', { name: 'Clean malformed blanks' }).click();
  await expect(stagedCount).toHaveText(`${initialStagedCount + 5} staged changes`);
  await expect(review.getByRole('article').filter({ hasText: 'Modalities' })).toHaveCount(1);
});

test('production publishes a lifecycle batch atomically and Plan Builder excludes archived Exercises', async ({ page, request }) => {
  const initialStagedCount = (await (await request.get('http://127.0.0.1:4322/api/library-changes')).json() as { count: number }).count;
  const baseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    version: string;
    exercises: Array<{ stableId: string; canonicalName: string; isActive: boolean }>;
  };
  const first = baseline.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 03')!;
  const second = baseline.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 04')!;
  const unselected = baseline.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 05')!;
  const operation = (exercise: typeof first, baselineValue = true) => ({ stableId: exercise.stableId, field: 'lifecycle', baselineValue, proposedValue: false, baselineVersion: baseline.version });

  const rejected = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { operations: [operation(first), operation(second, false)] } });
  expect(rejected.status()).toBe(409);
  const unchanged = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as typeof baseline;
  expect(unchanged.exercises.find((exercise) => exercise.stableId === first.stableId)?.isActive).toBe(true);
  expect(unchanged.exercises.find((exercise) => exercise.stableId === second.stableId)?.isActive).toBe(true);

  const selectedOperations = [
    { ...operation(first), baselineValue: 'true', proposedValue: 'false' },
    { ...operation(second), baselineValue: 'true', proposedValue: 'false' },
  ];
  const unselectedOperation = { ...operation(unselected), baselineValue: 'true', proposedValue: 'false' };
  expect((await request.post('http://127.0.0.1:4322/api/library-changes', { data: { operations: [...selectedOperations, unselectedOperation] } })).status()).toBe(200);
  const published = await request.post('http://127.0.0.1:4322/api/library-publish', { data: { operations: selectedOperations } });
  expect(published.status()).toBe(200);
  expect(await (await request.get('http://127.0.0.1:4322/api/library-changes')).json()).toMatchObject({ count: initialStagedCount + 1 });
  await request.delete('http://127.0.0.1:4322/api/library-changes', { data: { stableId: unselected.stableId, field: 'lifecycle' } });
  const archived = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as typeof baseline;
  expect(archived.exercises.find((exercise) => exercise.stableId === first.stableId)?.isActive).toBe(false);
  expect(archived.exercises.find((exercise) => exercise.stableId === second.stableId)?.isActive).toBe(false);

  await page.goto('/builder/e2e@example.com');
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByPlaceholder('Search Exercises...').fill('E2E Z Generated 03');
  await expect(page.getByText('E2E Z Generated 03', { exact: true })).toHaveCount(0);

  const repairedBaseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as typeof baseline & { vocabulary: Array<{ stableId: string; name: string; type: string }> };
  const incomplete = repairedBaseline.exercises.find((exercise) => exercise.canonicalName === 'E2E Archived Incomplete')!;
  const tagId = repairedBaseline.vocabulary.find((term) => term.type === 'tag' && term.name === 'Back')!.stableId;
  const modalityId = repairedBaseline.vocabulary.find((term) => term.type === 'modality' && term.name === 'Bodyweight')!.stableId;
  const repairedRestore = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { operations: [
    { stableId: incomplete.stableId, field: 'primaryDemo', baselineValue: null, proposedValue: 'https://example.invalid/e2e-restored.jpg', baselineVersion: repairedBaseline.version },
    { stableId: incomplete.stableId, field: 'tags', baselineValue: '[]', proposedValue: JSON.stringify([tagId]), baselineVersion: repairedBaseline.version },
    { stableId: incomplete.stableId, field: 'modalities', baselineValue: '[]', proposedValue: JSON.stringify([modalityId]), baselineVersion: repairedBaseline.version },
    { stableId: incomplete.stableId, field: 'lifecycle', baselineValue: false, proposedValue: true, baselineVersion: repairedBaseline.version },
  ] } });
  expect(repairedRestore.status()).toBe(200);
});

test('Coach OS previews and stages an explicit duplicate decision', async ({ page, request }) => {
  const planBefore = await (await request.get('http://127.0.0.1:4321/test/client-plan')).json() as { data: string };
  await page.goto('/library?view=all&issue=possible-duplicate');
  await openLibraryDetails(page, 'Library sync');
  const pullBaseline = page.getByRole('button', { name: 'Pull latest Library Baseline' });
  await expect(pullBaseline).toBeEnabled();
  await Promise.all([page.waitForResponse('**/api/library-baseline'), page.waitForNavigation(), pullBaseline.click()]);
  await waitForLibraryHydration(page);
  await page.getByLabel('Search exercises').fill('E2E Z Generated 05');

  const source = await openExerciseEditor(page, 'E2E Z Generated 05');
  await openUsageChecks(source);
  await expect(source.getByText('Possible Duplicate', { exact: true })).toBeVisible();
  await source.getByRole('button', { name: 'Review Possible Duplicates' }).click();
  const dialog = page.getByRole('dialog', { name: 'Review Possible Duplicates for E2E Z Generated 05' });
  await dialog.getByLabel('Duplicate candidate').selectOption({ label: 'E2E Z Generated 06' });
  await expect(dialog).toContainText('Likely typo or numbered variant');
  await expect(dialog).toContainText('Shared Tag and Modality evidence');
  await expect(dialog).toContainText('1 historical Prescription');
  await expect(dialog).toContainText('1 direct assignment');

  await dialog.getByRole('button', { name: 'Record not duplicates' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  const review = page.getByRole('region', { name: 'Review staged changes' });
  await expect(review.getByRole('article').filter({ hasText: 'Not duplicates' })).toBeVisible();
  await Promise.all([page.waitForNavigation(), review.getByRole('article').filter({ hasText: 'Not duplicates' }).getByRole('button', { name: 'Discard staged change' }).click()]);
  const reopenedSource = await openExerciseEditor(page, 'E2E Z Generated 05');
  await openUsageChecks(reopenedSource);

  await source.getByRole('button', { name: 'Review Possible Duplicates' }).click();
  const mergeDialog = page.getByRole('dialog', { name: 'Review Possible Duplicates for E2E Z Generated 05' });
  await mergeDialog.getByLabel('Duplicate candidate').selectOption({ label: 'E2E Z Generated 06' });
  await mergeDialog.getByLabel('Surviving Exercise').selectOption({ label: 'E2E Z Generated 05' });
  await expect(mergeDialog.getByRole('button', { name: 'Stage merge' })).toBeDisabled();
  await mergeDialog.getByLabel('Primary Demo outcome').selectOption({ label: 'Keep E2E Z Generated 05 demo' });
  await mergeDialog.getByRole('button', { name: 'Stage merge' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  const mergeReview = review.getByRole('article').filter({ hasText: 'Merge Exercises' });
  await expect(mergeReview).toContainText('E2E Z Generated 06 → E2E Z Generated 05');
  const [publication] = await Promise.all([page.waitForResponse('**/api/library-publish'), mergeReview.getByRole('button', { name: 'Publish staged change' }).click()]);
  expect(publication.status()).toBe(200);

  const merged = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { exercises: Array<{ canonicalName: string; isActive: boolean; aliases: string[]; historicalPrescriptionCount: number; directAssignmentCount: number }> };
  expect(merged.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 05')).toMatchObject({ aliases: ['E2E Z Generated 06'], historicalPrescriptionCount: 1, directAssignmentCount: 1 });
  expect(merged.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 06')?.isActive).toBe(false);
  const planAfter = await (await request.get('http://127.0.0.1:4321/test/client-plan')).json() as { data: string };
  expect(planAfter.data).toBe(planBefore.data);
});

test('not-duplicates resolutions reverse and reopen when evidence changes', async ({ page, request }) => {
  await page.goto('/library?view=all&issue=possible-duplicate');
  await openLibraryDetails(page, 'Library sync');
  const pullBaseline = page.getByRole('button', { name: 'Pull latest Library Baseline' });
  await expect(pullBaseline).toBeEnabled();
  await Promise.all([page.waitForResponse('**/api/library-baseline'), page.waitForNavigation(), pullBaseline.click()]);
  await waitForLibraryHydration(page);
  await page.getByLabel('Search exercises').fill('E2E Z Generated 07');

  const recordResolution = async () => {
    const card = await openExerciseEditor(page, 'E2E Z Generated 07');
    await openUsageChecks(card);
    await card.getByRole('button', { name: 'Review Possible Duplicates' }).click();
    const dialog = page.getByRole('dialog', { name: 'Review Possible Duplicates for E2E Z Generated 07' });
    await dialog.getByLabel('Duplicate candidate').selectOption({ label: 'E2E Z Generated 08' });
    await dialog.getByRole('button', { name: 'Record not duplicates' }).click();
    await openLibraryDetails(page, 'Review & Publish');
    const resolutionReview = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'Not duplicates' });
    await publishStagedChange(page, resolutionReview.getByRole('button', { name: 'Publish staged change' }));
  };

  await recordResolution();
  let generatedSevenEditor = await openExerciseEditor(page, 'E2E Z Generated 07');
  await openUsageChecks(generatedSevenEditor);
  await generatedSevenEditor.getByRole('button', { name: 'Review Possible Duplicates' }).click();
  await expect(page.getByLabel('Duplicate candidate').locator('option', { hasText: 'E2E Z Generated 08' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close duplicate review' }).click();
  await openLibraryDetails(page, 'Maintenance');
  const resolution = page.getByRole('region', { name: 'Not-duplicates resolutions' }).getByRole('article').filter({ hasText: 'E2E Z Generated 07 ↔ E2E Z Generated 08' });
  await resolution.getByRole('button', { name: 'Reverse resolution' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  const reverseReview = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'Reverse not duplicates' });
  await publishStagedChange(page, reverseReview.getByRole('button', { name: 'Publish staged change' }));
  generatedSevenEditor = await openExerciseEditor(page, 'E2E Z Generated 07');
  await openUsageChecks(generatedSevenEditor);
  await generatedSevenEditor.getByRole('button', { name: 'Review Possible Duplicates' }).click();
  await expect(page.getByLabel('Duplicate candidate').locator('option', { hasText: 'E2E Z Generated 08' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Close duplicate review' }).click();

  await recordResolution();
  const snapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { version: string; exercises: Array<{ stableId: string; canonicalName: string; tags: Array<{ stableId: string }> }>; vocabulary: Array<{ stableId: string; type: string; name: string }> };
  const changed = snapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 08')!;
  const back = snapshot.vocabulary.find((term) => term.type === 'tag' && term.name === 'Back')!.stableId;
  const evidenceChange = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { stableId: changed.stableId, field: 'tags', baselineValue: JSON.stringify(changed.tags.map((tag) => tag.stableId)), proposedValue: JSON.stringify([...changed.tags.map((tag) => tag.stableId), back]), baselineVersion: snapshot.version } });
  expect(evidenceChange.status()).toBe(200);
  await openLibraryDetails(page, 'Library sync');
  await Promise.all([page.waitForResponse('**/api/library-baseline'), page.waitForNavigation(), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  await waitForLibraryHydration(page);
  await page.getByLabel('Search exercises').fill('E2E Z Generated 07');
  generatedSevenEditor = await openExerciseEditor(page, 'E2E Z Generated 07');
  await openUsageChecks(generatedSevenEditor);
  await generatedSevenEditor.getByRole('button', { name: 'Review Possible Duplicates' }).click();
  await expect(page.getByLabel('Duplicate candidate').locator('option', { hasText: 'E2E Z Generated 08' })).toHaveCount(1);
});

test('published Prescriptions retain stable identity and immutable display snapshots without creating Exercises', async ({ request }) => {
  const prescriptionClient = 'e2e-prescriptions@example.com';
  const baseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { version: string; exercises: Array<{ stableId: string; canonicalName: string }>; unresolvedPrescriptions: unknown[] };
  const exerciseCount = baseline.exercises.length;
  const split = baseline.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 09')!;
  const immutableDemo = 'https://example.invalid/immutable-prescription-demo.jpg';
  const plan = {
    name: 'E2E Coach', email: prescriptionClient, joined: '2025-01-01', trainingPlan: [publishedDay({ date: '2026-08-01', title: 'Identity Day', sections: [{ title: 'Main Set', exercises: [
      { exerciseStableId: split.stableId, name: 'Immutable Split Display', sets: '3', reps: '8', load: '', notes: '', demo: { images: [immutableDemo] } },
      { name: 'E2E Historical Mystery', sets: '2', reps: '10', load: '', notes: '' },
      { name: 'E2E Create Me', sets: '2', reps: '12', load: '', notes: '' },
      { name: 'E2E Ghost Curl', sets: '2', reps: '10', load: '', notes: '' },
      { exerciseStableId: 'exercise:stale-e2e-reference', name: 'E2E Z Generated 10', sets: '2', reps: '10', load: '', notes: '' },
    ] }] })],
  };
  const publish = await request.post('http://127.0.0.1:4322/api/publish', { data: { email: prescriptionClient, trainingPlan: plan.trainingPlan } });
  expect(publish.status()).toBe(200);
  // Astro 7's CSRF origin check 403s bodyless POSTs (no Content-Type) whose
  // Origin doesn't match; Playwright's request fixture sends no Origin.
  const pull = await request.post('http://127.0.0.1:4322/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } });
  expect(pull.status()).toBe(200);

  const pulled = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { version: string; exercises: Array<{ stableId: string; canonicalName: string; historicalPrescriptionCount: number }>; unresolvedPrescriptions: Array<{ name: string; count: number; occurrences: Array<{ clientEmail: string; date: string; sectionTitle: string }> }> };
  expect(pulled.exercises).toHaveLength(exerciseCount);
  expect(pulled.exercises.find((exercise) => exercise.stableId === split.stableId)?.historicalPrescriptionCount).toBe(1);
  expect(pulled.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 10')?.historicalPrescriptionCount).toBe(0);
  expect(pulled.unresolvedPrescriptions.find((item) => item.name === 'E2E Historical Mystery')).toMatchObject({ count: 1, occurrences: [{ clientEmail: prescriptionClient, date: '2026-08-01', sectionTitle: 'Main Set' }] });
  expect(pulled.unresolvedPrescriptions.find((item) => item.name === 'E2E Z Generated 10')).toMatchObject({ count: 1 });

  const rename = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { stableId: split.stableId, field: 'canonicalName', baselineValue: pulled.exercises.find((exercise) => exercise.stableId === split.stableId)!.canonicalName, proposedValue: 'E2E Identity Renamed', baselineVersion: pulled.version } });
  expect(rename.status()).toBe(200);
  const stored = await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(prescriptionClient)}`)).json() as { data: string };
  expect(prescriptionsIn(JSON.parse(stored.data).trainingPlan)[0]).toMatchObject({ exerciseStableId: split.stableId, name: 'Immutable Split Display', demo: { images: [immutableDemo] } });
});

test('coach explicitly resolves Unresolved Prescriptions without implicit Library pollution', async ({ page, request }) => {
  await page.goto('/library?issue=unresolved-prescription');
  await openLibraryDetails(page, 'Library sync');
  const pullBaseline = page.getByRole('button', { name: 'Pull latest Library Baseline' });
  await expect(pullBaseline).toBeEnabled();
  await Promise.all([page.waitForResponse('**/api/library-baseline'), page.waitForNavigation(), pullBaseline.click()]);
  await waitForLibraryHydration(page);
  const unresolved = page.getByRole('region', { name: 'Unresolved Prescriptions' });

  const historical = unresolved.getByRole('article', { name: 'E2E Historical Mystery unresolved Prescription' });
  await expect(historical).toContainText('e2e-prescriptions@example.com · 2026-08-01 · Main Set');
  await historical.getByRole('button', { name: 'Keep historical-only' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  let review = page.getByRole('region', { name: 'Review staged changes' });
  await expect(review.getByRole('article').filter({ hasText: 'Historical-only Prescription' })).toBeVisible();
  await publishStagedChange(page, review.getByRole('article').filter({ hasText: 'Historical-only Prescription' }).getByRole('button', { name: 'Publish staged change' }));
  // Scoped to the region: in dev the Astro toolbar keeps the island's serialized
  // props in a hidden <pre><code>, where a resolved name still appears page-wide.
  await expect(page.getByRole('region', { name: 'Unresolved Prescriptions' }).getByText('E2E Historical Mystery')).toHaveCount(0);

  const ghost = page.getByRole('region', { name: 'Unresolved Prescriptions' }).getByRole('article', { name: 'E2E Ghost Curl unresolved Prescription' });
  await ghost.getByLabel('Resolve as Alias of').selectOption({ label: 'E2E Identity Renamed' });
  await ghost.getByRole('button', { name: 'Create Alias' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  review = page.getByRole('region', { name: 'Review staged changes' });
  await publishStagedChange(page, review.getByRole('article').filter({ hasText: 'Prescription Alias' }).getByRole('button', { name: 'Publish staged change' }));
  await expect(page.getByRole('region', { name: 'Unresolved Prescriptions' }).getByText('E2E Ghost Curl')).toHaveCount(0);

  const create = page.getByRole('region', { name: 'Unresolved Prescriptions' }).getByRole('article', { name: 'E2E Create Me unresolved Prescription' });
  await create.getByLabel('New Exercise Primary Demo').fill('https://example.invalid/e2e-create-me.jpg');
  await create.getByLabel('New Exercise Tag').selectOption({ label: 'Generated' });
  await create.getByLabel('New Exercise Modality').selectOption({ label: 'Cable' });
  await create.getByRole('button', { name: 'Create governed Exercise' }).click();
  await openLibraryDetails(page, 'Review & Publish');
  review = page.getByRole('region', { name: 'Review staged changes' });
  await publishStagedChange(page, review.getByRole('article').filter({ hasText: 'Create Exercise from Prescription' }).getByRole('button', { name: 'Publish staged change' }));
  const snapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { exercises: Array<{ canonicalName: string }>; unresolvedPrescriptions: Array<{ name: string }> };
  expect(snapshot.exercises.map((exercise) => exercise.canonicalName)).toContain('E2E Create Me');
  expect(snapshot.unresolvedPrescriptions.map((item) => item.name)).not.toContain('E2E Create Me');
});

test('Coach OS audits Publication Batches and stages safe reversals without erasing history', async ({ page, request }) => {
  const auditClient = 'e2e-audit@example.com';
  const auditBaseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { exercises: Array<{ stableId: string; canonicalName: string }> };
  const auditedExercise = auditBaseline.exercises.find((candidate) => candidate.canonicalName === 'E2E Z Generated 11')!;
  const immutablePrescription = { exerciseStableId: auditedExercise.stableId, name: 'Immutable Audit Display', sets: '3', reps: '8', demo: { images: ['https://example.invalid/audit-snapshot.jpg'] } };
  expect((await request.post('http://127.0.0.1:4322/api/publish', { data: { email: auditClient, trainingPlan: [publishedDay({ date: '2026-09-01', title: 'Audit Day', sections: [{ title: 'Main', exercises: [immutablePrescription] }] })] } })).status()).toBe(200);
  const planBeforeReversal = (await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(auditClient)}`)).json() as { data: string }).data;
  const publishRename = async (canonicalName: string, proposedValue: string) => {
    const snapshot = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { version: string; exercises: Array<{ stableId: string; canonicalName: string }> };
    const exercise = snapshot.exercises.find((candidate) => candidate.canonicalName === canonicalName)!;
    const operation = { stableId: exercise.stableId, field: 'canonicalName', baselineValue: canonicalName, proposedValue, baselineVersion: snapshot.version };
    expect((await request.post('http://127.0.0.1:4322/api/library-changes', { data: { operations: [operation] } })).status()).toBe(200);
    const publication = await request.post('http://127.0.0.1:4322/api/library-publish', { data: operation });
    expect(publication.status()).toBe(200);
    return (await publication.json() as { publicationId: string }).publicationId;
  };

  const reversibleId = await publishRename('E2E Z Generated 11', 'E2E Audited Rename');
  await page.goto('/publications');
  const record = page.getByRole('article', { name: `Publication ${reversibleId}` });
  await expect(record).toContainText('E2E Z Generated 11 → E2E Audited Rename');
  await record.getByText('Publication details', { exact: true }).click();
  await expect(record).toContainText('coach-os-e2e-service');

  await record.getByRole('button', { name: 'Stage reversal' }).click();
  await expect(page.getByRole('status')).toContainText('Reversal staged in Review & Publish');
  await page.getByRole('navigation', { name: 'Coach OS' }).getByRole('link', { name: 'Library', exact: true }).click();
  await waitForLibraryHydration(page);
  await openLibraryDetails(page, 'Review & Publish');
  const reversal = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'E2E Z Generated 11' });
  const reversalPublication = await publishStagedChange(page, reversal.getByRole('button', { name: 'Publish staged change' }));
  expect(reversalPublication.status()).toBe(200);
  const reversed = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { exercises: Array<{ canonicalName: string }> };
  expect(reversed.exercises.map((exercise) => exercise.canonicalName)).toContain('E2E Z Generated 11');
  const planAfterReversal = (await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(auditClient)}`)).json() as { data: string }).data;
  expect(planAfterReversal).toBe(planBeforeReversal);
  await page.goto('/publications');
  // Publication Records loads via a client-side fetch after hydration; poll
  // rather than reading .count() once, which can race that fetch under
  // Astro 7's dev-server timing.
  await expect.poll(() => page.getByRole('region', { name: 'Publication Records' }).getByRole('article').count()).toBeGreaterThan(1);
  await expect(page.getByRole('article', { name: `Publication ${reversibleId}` })).toBeVisible();

  const blockedId = await publishRename('E2E Z Generated 12', 'E2E Reversal Target');
  await request.post('http://127.0.0.1:4321/test/rename-exercise', { data: { id: 9111, name: 'E2E Newer Production Rename' } });
  await page.goto('/publications');
  await page.getByRole('article', { name: `Publication ${blockedId}` }).getByText('Publication details', { exact: true }).click();
  await page.getByRole('article', { name: `Publication ${blockedId}` }).getByRole('button', { name: 'Stage reversal' }).click();
  await expect(page.getByRole('alert')).toContainText('Newer production data blocks this reversal');
});

test('normalized Exercise consumers preserve identity, lifecycle, vocabulary, media, and legacy Alias parity', async ({ page, request }) => {
  const consumerEmail = 'e2e-consumer@example.com';
  const baseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as { version: string; exercises: Array<{ sourceId: number; stableId: string; canonicalName: string; isActive: boolean; primaryDemo: { stableId: string; mediaAssetStableId: string | null; url: string } | null; media: Array<{ stableId: string; mediaAssetStableId: string | null; url: string; caption: string | null; accessibilityDescription: string | null; thumbnail: null | { mediaAssetStableId: string | null; timeSeconds: number | null } }>; tags: Array<{ name: string }>; historicalPrescriptionCount: number }> };
  const legacyNormalized = baseline.exercises.find((exercise) => exercise.sourceId === 9001)!;
  expect(legacyNormalized.media).toEqual([{
    stableId: expect.stringMatching(/^exercise-media:\d+$/),
    mediaAssetStableId: null,
    url: 'https://example.invalid/e2e-split-squat.jpg',
    mediaType: 'external',
    isPrimary: true,
    displayOrder: 0,
    caption: null,
    accessibilityDescription: null,
    thumbnail: null,
  }]);
  expect(legacyNormalized.primaryDemo).toEqual(legacyNormalized.media[0]);
  const aliasTarget = baseline.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 14')!;
  const archived = baseline.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 15')!;
  const mediaAssetStableId = 'media-asset:e2e-split-squat';
  const managedDeliveryUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-split-squat/coach-preview';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: { stableId: mediaAssetStableId, providerAssetId: 'e2e-split-squat', title: 'E2E Split Squat Demo', deliveryUrl: managedDeliveryUrl } })).status()).toBe(200);
  const identityPublication = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: {
    stableId: legacyNormalized.stableId,
    field: 'primaryDemo',
    baselineValue: legacyNormalized.primaryDemo!.url,
    proposedValue: managedDeliveryUrl,
    baselineMediaAssetStableId: null,
    proposedMediaAssetStableId: mediaAssetStableId,
    baselineVersion: baseline.version,
  } });
  expect(identityPublication.status()).toBe(200);
  const identityBaseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as typeof baseline;
  const normalized = identityBaseline.exercises.find((exercise) => exercise.sourceId === 9001)!;
  expect(normalized.primaryDemo).toMatchObject({ url: managedDeliveryUrl, mediaAssetStableId });
  const plan = Array.from({ length: 7 }, (_, index) => publishedDay({ date: `2026-07-${String(7 + index).padStart(2, '0')}`, title: 'Normalized Consumers', sections: [{ title: 'Main', exercises: [
    { exerciseStableId: normalized.stableId, name: 'Split Squat Snapshot', sets: '2', reps: '8', exerciseMedia: [{ exerciseMediaStableId: normalized.primaryDemo!.stableId, mediaAssetStableId, mediaType: 'image', isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null, thumbnail: null }] },
    ...(index === 3 ? [
      { name: 'E2E Z Generated 14', sets: '2', reps: '10' },
      { exerciseStableId: archived.stableId, name: 'Immutable Archived 15', sets: '2', reps: '12', demo: { images: ['https://example.invalid/archived-15-snapshot.jpg'] } },
    ] : []),
  ] }] }));
  expect((await request.post('http://127.0.0.1:4322/api/publish', { data: { email: consumerEmail, trainingPlan: plan } })).status()).toBe(200);
  const storedPlan = JSON.parse((await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(consumerEmail)}`)).json() as { data: string }).data);
  expect(prescriptionsIn(storedPlan.trainingPlan)[0]).toMatchObject({ exerciseStableId: normalized.stableId, name: 'Split Squat Snapshot', exerciseMedia: [{ mediaAssetStableId }] });
  const planBaseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as typeof baseline;
  const rename = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { stableId: aliasTarget.stableId, field: 'canonicalName', baselineValue: aliasTarget.canonicalName, proposedValue: 'E2E Canonical Generated 14', baselineVersion: planBaseline.version } });
  expect(rename.status()).toBe(200);
  const renamedBaseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as typeof baseline;
  expect(renamedBaseline.exercises.find((exercise) => exercise.stableId === aliasTarget.stableId)?.historicalPrescriptionCount).toBe(1);
  const archive = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { stableId: archived.stableId, field: 'lifecycle', baselineValue: true, proposedValue: false, baselineVersion: renamedBaseline.version } });
  expect(archive.status()).toBe(200);

  await page.goto(`/builder/${consumerEmail}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByPlaceholder('Search Exercises...').fill('E2E Split Squat');
  // The Rail shows the published Tags, not the legacy JSON column. Read them
  // off the snapshot: an earlier test in this spec merges Legs into Back, so
  // the names depend on what has already been published this run.
  expect(legacyNormalized.tags.length).toBeGreaterThan(0);
  for (const tag of legacyNormalized.tags.slice(0, 2)) {
    await expect(page.getByText(`#${tag.name}`, { exact: true })).toBeVisible();
  }
  await expect(page.getByText('#LEGACY WRONG', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'View Demo', exact: true }).click();
  await expect(page.getByRole('img', { name: 'E2E Split Squat' })).toHaveAttribute('src', /^https:\/\/imagedelivery\.net\/e2e-account-hash\/e2e-split-squat\/coach-preview\?exp=\d+&sig=[a-f0-9]+$/);
  await expect(page.getByRole('img', { name: 'E2E Split Squat' })).not.toHaveAttribute('src', legacyNormalized.primaryDemo!.url);
  await page.getByPlaceholder('Search Exercises...').fill('E2E Z Generated 15');
  await expect(page.getByText('E2E Z Generated 15', { exact: true })).toHaveCount(0);

  await page.goto(`http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=${encodeURIComponent(consumerEmail)}`);
  await waitForClientLibraryHydration(page);
  await page.getByPlaceholder('Search exercises...').pressSequentially('LEGACY WRONG');
  await expect(page.getByText('No exercises found.')).toBeVisible();
  await page.getByPlaceholder('Search exercises...').fill(normalized.canonicalName);
  await expect(page.getByText(normalized.canonicalName, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show details' }).click();
  await expect(page.getByRole('img', { name: normalized.canonicalName })).toHaveAttribute('src', /imagedelivery\.net.*exp=.*sig=/);
  await page.getByPlaceholder('Search exercises...').fill('E2E Canonical Generated 14');
  await expect(page.getByText('E2E Canonical Generated 14', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Search exercises...').fill('Immutable Archived 15');
  await expect(page.getByText('Immutable Archived 15', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show details' }).click();
  // ADR 0034 / #126: composed Exercise Media always beats the legacy `demo`,
  // client-wide. This asset is unadopted, so no signed link can be produced and
  // the snapshot's own External Media Reference is what renders — the middle
  // rung of the two-layer ladder. `demo` is never a third rung: masking a dead
  // composed asset would hide a reconciliation defect (#110).
  await expect(page.getByRole('link', { name: 'Open external media' }))
    .toHaveAttribute('href', 'https://imagedelivery.net/e2e-account/e2e-generated-15/public');
  // The negative pins the rule — the positive alone would survive an inverted
  // precedence, because both URLs sit on the same prescription and only one of
  // them can be showing.
  await expect(page.getByRole('img', { name: /Immutable Archived 15/ })).toHaveCount(0);
});

test('Coach OS stages, publishes, filters and bulk-assigns Guide Links through the Library Change Set', async ({ page, request }) => {
  test.setTimeout(90_000);
  type GuideSnapshot = { version: string; exercises: Array<{ stableId: string; canonicalName: string; guides: string[] }> };
  const snapshot = async () => await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as GuideSnapshot;
  await page.goto('/library?view=all');
  await openLibraryDetails(page, 'Library sync');
  const pullBaseline = page.getByRole('button', { name: 'Pull latest Library Baseline' });
  await expect(pullBaseline).toBeEnabled();
  await Promise.all([page.waitForResponse('**/api/library-baseline'), page.waitForNavigation(), pullBaseline.click()]);
  await waitForLibraryHydration(page);
  const stagedCount = page.locator('p[aria-live="polite"]');
  const initialStagedCount = Number.parseInt((await stagedCount.textContent()) || '0', 10);

  // One Exercise: stage the Squat Guide from the editor; the chip shows the staged value.
  await page.getByLabel('Search exercises').fill('E2E Z Generated 20');
  const editor = await openExerciseEditor(page, 'E2E Z Generated 20');
  const guidesField = editor.getByRole('group', { name: 'Guides' });
  await expect(guidesField.getByRole('checkbox', { name: 'Install the app' })).toHaveCount(0);
  await Promise.all([page.waitForResponse('**/api/library-changes'), guidesField.getByRole('checkbox', { name: 'Squat mechanics' }).check()]);
  await expect(stagedCount).toHaveText(`${initialStagedCount + 1} staged changes`);
  await expect(exerciseTile(page, 'E2E Z Generated 20')).toContainText('Guide: Squat mechanics');
  expect((await snapshot()).exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 20')?.guides).toEqual([]);
  await openLibraryDetails(page, 'Review & Publish');
  const stagedGuide = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article', { name: 'Guides for E2E Z Generated 20', exact: true });
  await expect(stagedGuide).toContainText('No Guides');
  await expect(stagedGuide).toContainText('Squat mechanics');

  // Publishing writes production's exercise_guides; the pulled baseline brings it back.
  const publication = await publishStagedChange(page, editor.getByRole('button', { name: 'Publish changes' }));
  expect(publication.status()).toBe(200);
  const published = await snapshot();
  expect(published.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 20')?.guides).toEqual(['squat']);
  await waitForLibraryHydration(page);
  await expect(stagedCount).toHaveText(`${initialStagedCount} staged changes`);
  await expect(exerciseTile(page, 'E2E Z Generated 20')).toContainText('Guide: Squat mechanics');

  // The Guide filter finds every Exercise linked to a Guide, or lacking any.
  await page.getByLabel('Search exercises').fill('E2E Z Generated');
  await openLibraryDetails(page, 'Filters & maintenance');
  await page.getByLabel('Filter by guide').selectOption({ label: 'Squat mechanics' });
  await expect(page.getByRole('region', { name: 'Exercise browser' }).getByRole('article')).toHaveCount(1);
  await expect(exerciseTile(page, 'E2E Z Generated 20')).toBeVisible();
  await expect(page).toHaveURL(/[?&]guide=squat/);
  await page.screenshot({ path: '/tmp/coach-os-library-guide-filter.png', fullPage: true });
  await page.getByLabel('Filter by guide').selectOption({ label: 'No Guide' });
  await expect(exerciseTile(page, 'E2E Z Generated 21')).toBeVisible();
  await expect(exerciseTile(page, 'E2E Z Generated 20')).toHaveCount(0);
  await page.getByLabel('Filter by guide').selectOption({ label: 'All Guides' });

  // Bulk: add one Guide to each selected Exercise, then remove it again.
  for (const name of ['E2E Z Generated 21', 'E2E Z Generated 22']) {
    await page.getByLabel('Search exercises').fill(name);
    await exerciseTile(page, name).getByRole('checkbox', { name: `Select ${name} for bulk actions` }).check();
  }
  const bulkActions = page.getByRole('region', { name: 'Bulk Exercise actions' });
  await bulkActions.getByLabel('Bulk Guide').selectOption({ label: 'CARs' });
  await bulkActions.getByRole('button', { name: 'Add Guide' }).click();
  await expect(stagedCount).toHaveText(`${initialStagedCount + 2} staged changes`);
  await expect(exerciseTile(page, 'E2E Z Generated 22')).toContainText('Guide: CARs');
  await openLibraryDetails(page, 'Review & Publish');
  await expect(page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'Guides' })).toHaveCount(2);
  await bulkActions.getByRole('button', { name: 'Remove Guide' }).click();
  await expect(stagedCount).toHaveText(`${initialStagedCount} staged changes`);
  await expect(exerciseTile(page, 'E2E Z Generated 22')).not.toContainText('Guide:');
  await bulkActions.getByRole('button', { name: 'Clear selection' }).click();

  // A remote change to the same Exercise's Guides is a Publication Conflict after the next pull.
  await page.getByLabel('Search exercises').fill('E2E Z Generated 21');
  const conflictEditor = await openExerciseEditor(page, 'E2E Z Generated 21');
  await Promise.all([page.waitForResponse('**/api/library-changes'), conflictEditor.getByRole('group', { name: 'Guides' }).getByRole('checkbox', { name: 'PAILs & RAILs' }).check()]);
  await expect(stagedCount).toHaveText(`${initialStagedCount + 1} staged changes`);
  const remoteTarget = published.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 21')!;
  const remote = await request.post('http://127.0.0.1:4324/api/admin/library/publish', { data: { stableId: remoteTarget.stableId, field: 'guides', baselineValue: '[]', proposedValue: '["cars"]', baselineVersion: published.version } });
  expect(remote.status()).toBe(200);
  await openLibraryDetails(page, 'Library sync');
  await Promise.all([page.waitForNavigation(), page.waitForResponse('**/api/library-baseline'), page.getByRole('button', { name: 'Pull latest Library Baseline' }).click()]);
  await openLibraryDetails(page, 'Review & Publish');
  const conflict = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article', { name: 'Guides for E2E Z Generated 21', exact: true });
  await expect(conflict).toContainText('Publication Conflict');
  await expect(conflict.getByRole('checkbox', { name: 'Include in Publication Batch' })).toBeDisabled();
  await Promise.all([page.waitForNavigation(), conflict.getByRole('button', { name: 'Discard staged change' }).click()]);
  await waitForLibraryHydration(page);
  await expect(stagedCount).toHaveText(`${initialStagedCount} staged changes`);

  // A merge preview shows the survivor's combined Guides, survivor's own first.
  await page.getByLabel('Search exercises').fill('E2E Z Generated 20');
  const mergeSource = await openExerciseEditor(page, 'E2E Z Generated 20');
  await openUsageChecks(mergeSource);
  await mergeSource.getByRole('button', { name: 'Review Possible Duplicates' }).click();
  const mergeDialog = page.getByRole('dialog', { name: 'Review Possible Duplicates for E2E Z Generated 20' });
  await mergeDialog.getByLabel('Duplicate candidate').selectOption({ label: 'E2E Z Generated 21' });
  const outcome = mergeDialog.getByRole('region', { name: 'Merged metadata outcome' });
  await mergeDialog.getByLabel('Surviving Exercise').selectOption({ label: 'E2E Z Generated 20' });
  await expect(outcome).toContainText('Guides combine: Squat mechanics, CARs');
  await mergeDialog.getByLabel('Surviving Exercise').selectOption({ label: 'E2E Z Generated 21' });
  await expect(outcome).toContainText('Guides combine: CARs, Squat mechanics');
  await mergeDialog.getByRole('button', { name: 'Close duplicate review' }).click();
});

function exerciseTile(page: import('@playwright/test').Page, name: string) {
  return page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name, exact: true });
}

async function openExerciseEditor(page: import('@playwright/test').Page, name: string) {
  await waitForLibraryHydration(page);
  await exerciseTile(page, name).getByRole('button', { name, exact: true }).click();
  const editorRegion = page.locator('aside[aria-label="Selected exercise editor"]');
  await expect(editorRegion.getByRole('article', { name: `Exercise card ${name}`, exact: true })).toBeVisible();
  return editorRegion.locator('article');
}

async function stageExternalPrimaryDemo(page: import('@playwright/test').Page, card: import('@playwright/test').Locator, url: string) {
  await card.getByRole('button', { name: /^(Add|Manage) media$/ }).click();
  const name = (await card.getByLabel('Exercise name').inputValue()).trim();
  const drawer = page.getByRole('dialog', { name: `Compose Exercise Media for ${name}` });
  await drawer.getByText('Link or import', { exact: true }).click();
  await drawer.getByRole('button', { name: 'Add External Media Reference' }).click();
  await drawer.getByLabel('External Media URL').fill(url);
  await drawer.getByRole('button', { name: 'Add to presentation' }).click();
  await drawer.getByRole('button', { name: 'Save media' }).click();
  await expect(drawer.getByText('Media saved to this exercise.', { exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
}

/**
 * Publish one staged change from Review & Publish and follow Coach OS's own
 * redirect. After a 200 the Library manager calls location.assign with
 * published=1, a tick after the response the test observed; a goto or an
 * assertion issued before that assign lands races it (seen on the CI runner
 * as "interrupted by another navigation" and net::ERR_ABORTED). The URL may
 * already carry published=1 from an earlier publish, so wait for the next
 * document load rather than for the URL.
 */
async function publishStagedChange(page: import('@playwright/test').Page, publishButton: import('@playwright/test').Locator) {
  const [publication] = await Promise.all([
    page.waitForResponse('**/api/library-publish'),
    page.waitForEvent('load'),
    publishButton.click(),
  ]);
  await expect(page).toHaveURL(/[?&]published=1/);
  return publication;
}

async function waitForLibraryHydration(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
}

async function openLibraryDetails(page: import('@playwright/test').Page, summary: string) {
  await waitForLibraryHydration(page);
  const escaped = summary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const summaryElement = page.locator('details > summary').filter({ hasText: new RegExp(`^${escaped}(?: \\(\\d+\\))?$`) }).first();
  const details = summaryElement.locator('..');
  await expect(summaryElement).toBeAttached();
  if (!(await details.evaluate((element: HTMLDetailsElement) => element.open))) {
    await summaryElement.click();
  }
}

async function waitForClientLibraryHydration(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => {
    const input = document.querySelector('input[placeholder="Search exercises..."]');
    const island = input?.closest('astro-island');
    return island && !island.hasAttribute('ssr');
  });
}

async function openUsageChecks(card: import('@playwright/test').Locator) {
  const summary = card.getByText('Usage & library checks', { exact: true });
  if (!(await summary.locator('..').evaluate((node: HTMLDetailsElement) => node.open))) await summary.click();
}
