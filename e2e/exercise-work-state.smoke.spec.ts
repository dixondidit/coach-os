import { expect, test } from '@playwright/test';

test('refilming state persists locally and filters the Library', async ({ page, request }) => {
  const baseline = await request.post('/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } });
  expect(baseline.ok(), await baseline.text()).toBe(true);
  await page.goto('/library?view=all');
  const firstTile = page.locator('.library-tile').filter({ hasNotText: 'Draft' }).first();
  await expect(firstTile).toBeVisible();
  const exerciseName = (await firstTile.getAttribute('aria-label'))!;
  await firstTile.getByRole('button', { name: exerciseName, exact: true }).click();
  const toggle = page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('checkbox', { name: 'Needs refilming' });
  if (await toggle.isChecked()) {
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/exercise-work-state') && response.request().method() === 'PUT' && response.ok()),
      toggle.uncheck(),
    ]);
  }
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/exercise-work-state') && response.request().method() === 'PUT' && response.ok()),
    toggle.check(),
  ]);

  await page.reload();
  await page.getByRole('textbox', { name: 'Search exercises' }).fill(exerciseName);
  await page.locator('.library-tile').getByRole('button', { name: exerciseName, exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('checkbox', { name: 'Needs refilming' })).toBeChecked();
  await page.getByText('Filters & maintenance', { exact: true }).click();
  await page.getByRole('checkbox', { name: 'Refilming queue' }).check();
  await expect(page).toHaveURL(/refilm=1/);
  await expect(page.locator('.library-tile')).toHaveCount(1);
  await expect(page.locator('.library-tile')).toContainText('Needs refilming');

  const state = await (await request.get('/api/exercise-work-state')).json() as { states: Array<{ exerciseStableId: string; status: string }> };
  expect(state.states.some((item) => item.status === 'needs-refilming')).toBe(true);

  await page.route('**/api/exercise-work-state', async (route) => route.request().method() === 'PUT' ? route.fulfill({ status: 500, json: { error: 'fixture failure' } }) : route.continue());
  await page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('checkbox', { name: 'Needs refilming' }).click();
  await expect(page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('checkbox', { name: 'Needs refilming' })).toBeChecked();
  await expect(page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('alert')).toContainText('Could not save refilming state');
  await expect(page.locator('.library-tile')).toContainText('Needs refilming');
  await page.unroute('**/api/exercise-work-state');
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/exercise-work-state') && response.request().method() === 'PUT' && response.ok()),
    page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('button', { name: 'Retry' }).click(),
  ]);
});
