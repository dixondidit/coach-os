import { reviewAndPublish } from './support/review-and-publish';
import { expect, test, type Page } from '@playwright/test';

const clientEmail = 'instruction-markers@example.com';
const coachCue = 'E2E Coach cue';

async function openBuild(page: Page) {
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
}

test('Workshop publication feeds snapshot assignment, client session, and plain-text print', async ({ page, request }) => {
  test.setTimeout(120_000);
  await request.delete('/api/draft', { data: { email: clientEmail } });

  await page.goto('/instruction-vocabulary');
  await expect(page.getByRole('heading', { name: 'Instruction Marker Vocabulary' })).toBeVisible();
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island');
    return island && !island.hasAttribute('ssr');
  });
  const [baselineResponse] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/instruction-vocabulary-baseline')),
    page.getByRole('button', { name: 'Pull baseline' }).click(),
  ]);
  expect(baselineResponse.status(), await baselineResponse.text()).toBe(200);
  await expect(page.locator('[data-instruction-marker="instruction-marker:single-side"]')).toBeVisible();
  await expect(page.locator('[data-instruction-marker="instruction-marker:form-failure"]')).toBeVisible();

  const newDefBtn = page.getByRole('button', { name: 'New definition' });
  await newDefBtn.click();
  const editor = page.getByRole('dialog', { name: 'Instruction Marker definition editor' });
  // A failed Stage definition request renders its alert inside the modal (not the inert background).
  await page.route('**/api/instruction-vocabulary-changes', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Stale vocabulary baseline' }) });
    } else {
      await route.continue();
    }
  });
  await editor.getByRole('button', { name: 'Stage definition' }).click();
  await expect(editor.getByRole('alert')).toContainText('Stale vocabulary baseline');
  await page.unroute('**/api/instruction-vocabulary-changes');
  await page.keyboard.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(newDefBtn).toBeFocused();

  await newDefBtn.click();
  await editor.getByLabel('Label').fill(coachCue);
  await editor.getByLabel('Compact text').fill('E2E');
  await editor.getByLabel('prescription').check();
  await editor.getByRole('button', { name: 'Stage definition' }).click();
  await expect(page.getByRole('status')).toContainText('New definition staged');
  await expect(newDefBtn).toBeFocused();
  await expect(page.getByRole('button', { name: 'Publish 1 vocabulary changes' })).toBeEnabled();

  const draftBeforePublish = await request.get(`/api/draft?email=${encodeURIComponent(clientEmail)}`);
  expect(await draftBeforePublish.json()).toBeNull();
  const [vocabularyPublish] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/instruction-vocabulary-publish')),
    page.getByRole('button', { name: 'Publish 1 vocabulary changes' }).click(),
  ]);
  expect(vocabularyPublish.status(), await vocabularyPublish.text()).toBe(200);
  await expect(page.getByRole('status')).toContainText('Program Drafts were not published or rewritten');
  expect(await (await request.get(`/api/draft?email=${encodeURIComponent(clientEmail)}`)).json()).toBeNull();

  await page.goto(`/builder/${clientEmail}`);
  await openBuild(page);
  await page.getByRole('button', { name: '+ Add section', exact: true }).click();
  const section = page.getByRole('region', { name: 'New Section section' }).last();
  await section.getByRole('textbox').first().fill('Marker session');
  await page.getByPlaceholder('Search Exercises...').fill('E2E Split Squat');
  const exerciseCard = page.locator('div.group').filter({ hasText: 'E2E Split Squat' }).first();
  await exerciseCard.getByTitle('Add to workout').click();

  const markerSection = page.getByRole('region', { name: 'Marker session section' });
  const groupPicker = markerSection.getByLabel('Add Group instruction marker').first();
  const exercisePicker = markerSection.getByLabel('Add Exercise instruction marker');
  await expect(groupPicker.locator('option', { hasText: 'Pulses' })).toHaveCount(0);
  await expect(exercisePicker.locator('option', { hasText: 'Lactic style' })).toHaveCount(0);
  await groupPicker.selectOption({ label: coachCue });
  await groupPicker.selectOption({ label: 'Lactic style' });
  await groupPicker.selectOption({ label: 'Single side' });
  await exercisePicker.selectOption({ label: 'Pulses' });
  await expect(markerSection.getByLabel('Group instruction marker controls').first()).toContainText(coachCue);
  await expect(markerSection.getByLabel('Exercise instruction marker controls')).toContainText('Pulses');

  await page.getByTitle('Week — read and arrange').click();
  await expect(page.getByLabel('Group instructions').filter({ hasText: '+1' })).toHaveAttribute('aria-label', 'Group instructions');
  await expect(page.getByLabel('1 more: Single side')).toHaveText('+1');

  const [programPublish] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/publish')),
    reviewAndPublish(page),
  ]);
  expect(programPublish.status(), await programPublish.text()).toBe(200);
  await expect(page.getByText(/Published to client!/)).toBeVisible();

  const storedResponse = await request.get(
    `http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(clientEmail)}`,
  );
  expect(storedResponse.status(), await storedResponse.text()).toBe(200);
  const stored = await storedResponse.json() as { data: string };
  expect(stored.data).toContain(coachCue);
  expect(stored.data).toContain('instruction-marker:pulses');
  expect(stored.data).toMatch(/"occurrenceId":"[^"]+"/);

  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(clientEmail)}`);
  await expect(page.getByLabel('Group instructions')).toContainText(coachCue);
  await expect(page.getByLabel('Exercise instructions')).toContainText('Pulses');

  await page.emulateMedia({ forcedColors: 'active' });
  const clientMarker = page.locator('[data-instruction-marker]').first();
  await expect(clientMarker).toHaveCSS('outline-style', 'solid');
  await page.emulateMedia({ forcedColors: 'none' });

  await page.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Print Workout' })).toBeVisible();
  const printSheet = page.locator('#printable-workout');
  await expect(printSheet).toContainText(`[Group: ${coachCue}]`);
  await expect(printSheet).toContainText('[Exercise: Pulses]');
});
