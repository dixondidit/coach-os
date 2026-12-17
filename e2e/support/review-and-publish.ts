import type { Page } from '@playwright/test';

export async function reviewAndPublish(page: Page) {
  await page.getByRole('button', { name: 'Review changes', exact: true }).click();
  await page.getByRole('dialog', { name: 'Review changes' }).getByRole('button', { name: 'Publish to client' }).click();
}
