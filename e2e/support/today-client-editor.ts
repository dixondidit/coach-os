import { expect, type Page } from '@playwright/test';

/**
 * Opens the Edit Client dialog for `name` from Coach OS Today (issue #453
 * retired the Clients page), once that row's pencil has hydrated.
 */
export async function openClientEditor(page: Page, coachOs: string, name: string) {
  await page.goto(`${coachOs}/`);
  const row = page.locator('article.today-client').filter({ hasText: name });
  await expect(row.locator('astro-island[component-url*="ClientEditButton"]:not([ssr])')).toHaveCount(1);
  await row.getByRole('button', { name: `Edit ${name}`, exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Edit Client' })).toBeVisible();
}
