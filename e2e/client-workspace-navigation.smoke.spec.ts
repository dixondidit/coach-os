import { expect, test } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';

const currentClient = 'e2e-client@example.com';
const otherClient = 'coach@example.com';

test('client workspace preserves a dirty plan when switching is cancelled and stops warning after save', async ({ page }) => {
  const path = process.env.COACH_OS_DB_PATH!;
  expect(path).toContain('.e2e-state');
  const database = new DatabaseSync(path);
  database.prepare("INSERT OR IGNORE INTO clients (email,name,status) VALUES (?,?,'active')").run(otherClient, 'E2E Coach');
  database.close();
  await page.goto(`/builder/${encodeURIComponent(currentClient)}`);
  await page.waitForFunction(() => {
    const selector = document.querySelector('select[aria-label="Switch client workspace"]');
    return selector?.closest('astro-island') && !selector.closest('astro-island')?.hasAttribute('ssr');
  });

  await expect(page.getByRole('navigation', { name: 'Coach OS' }).getByRole('link', { name: 'Coach OS, today' })).toHaveAttribute('href', '/');
  await expect(page.getByRole('navigation', { name: 'Coach OS' }).getByRole('link', { name: 'Library' })).toBeVisible();
  const selector = page.getByLabel('Switch client workspace');
  await expect(selector).toHaveValue(currentClient);

  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByPlaceholder('Workout Title...').fill('Unsaved navigation guard check');
  await page.getByRole('button', { name: 'Cockpit', exact: true }).click();
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Workout Title...')).toHaveValue('Unsaved navigation guard check');

  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('Unsaved changes');
    await dialog.dismiss();
  });
  await selector.selectOption(otherClient);
  await expect(page).toHaveURL(new RegExp(`/builder/${encodeURIComponent(currentClient)}`));

  const draftResponse = page.waitForResponse((response) => response.url().endsWith('/api/draft') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save Draft' }).click();
  expect((await draftResponse).ok()).toBe(true);
  await selector.selectOption(otherClient);
  await expect(page).toHaveURL(new RegExp(`/builder/${encodeURIComponent(otherClient)}`));
});

test('Coach OS shell skip link focuses #coach-main and More menu closes on Escape and outside click', async ({ page }) => {
  await page.goto('/builder');

  // Skip link is visually hidden until tabbed to as the first stop, then focuses #coach-main.
  const skipLink = page.getByRole('link', { name: 'Skip to main content' });
  await expect(skipLink).toHaveAttribute('href', '#coach-main');
  expect((await skipLink.boundingBox())!.width).toBeLessThanOrEqual(2);
  await page.keyboard.press('Tab');
  await expect(skipLink).toBeFocused();
  expect((await skipLink.boundingBox())!.width).toBeGreaterThan(100);
  await page.keyboard.press('Enter');
  await expect(page.locator('#coach-main')).toBeFocused();

  // More dropdown closes on Escape (returning focus to summary from inside the menu or after tabbing into the page) and on outside click.
  const more = page.locator('details.coach-shell-secondary');
  const summary = more.locator('summary');
  await summary.click();
  await expect(more).toHaveAttribute('open', '');
  const historyLink = more.getByRole('link', { name: 'Library history', exact: true });
  await expect(historyLink).toBeVisible();
  await historyLink.focus();
  await page.keyboard.press('Escape');
  await expect(more).not.toHaveAttribute('open', '');
  await expect(summary).toBeFocused();

  await summary.click();
  await expect(more).toHaveAttribute('open', '');
  await more.getByRole('link').last().focus();
  await page.keyboard.press('Tab');
  await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('.coach-shell-secondary')))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(more).not.toHaveAttribute('open', '');
  await expect(summary).toBeFocused();

  await summary.click();
  await expect(more).toHaveAttribute('open', '');
  await page.locator('#coach-main').click({ position: { x: 16, y: 16 } });
  await expect(more).not.toHaveAttribute('open', '');
});
