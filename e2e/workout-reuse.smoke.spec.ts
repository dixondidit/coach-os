import { expect, test } from '@playwright/test';
import { prescriptionLeaves, type ProgramDay } from '../src/lib/programGroups';

const clientEmail = 'coach@example.com';

test('searches workout structure and saves independent copies to multiple dates', async ({ page, request }) => {
  await page.goto(`/builder/${encodeURIComponent(clientEmail)}`);
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Build');
    return button?.closest('astro-island') && !button.closest('astro-island')?.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByRole('button', { name: 'Reuse workout' }).click();
  const drawer = page.getByRole('dialog', { name: 'Reuse a workout' });
  await drawer.getByPlaceholder('Exercise, workout name, or date').fill('E2E Split Squat');
  await expect(drawer.getByLabel('Workout history results')).toContainText('Seed');
  await expect(drawer.getByText('Main', { exact: true }).first()).toBeVisible();

  const futureDate = (daysAhead: number) => {
    const target = new Date();
    target.setDate(target.getDate() + daysAhead);
    return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
  };
  const targetDates = [futureDate(2), futureDate(3)];
  const destination = drawer.getByLabel('Future destination');
  for (const date of targetDates) {
    await destination.fill(date);
    await drawer.getByRole('button', { name: 'Add date' }).click();
  }
  await drawer.getByRole('button', { name: /Copy to \d+ days/ }).click();
  await drawer.getByRole('button', { name: 'Close' }).click();
  const saveResponse = page.waitForResponse((response) => response.url().endsWith('/api/draft') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save Draft' }).click();
  expect((await saveResponse).ok()).toBe(true);

  const stored = await (await request.get(`/api/draft?email=${encodeURIComponent(clientEmail)}`)).json() as { weekPlan: string };
  const days = JSON.parse(stored.weekPlan) as ProgramDay[];
  const copies = days.filter((day) => targetDates.includes(day.date));
  expect(copies).toHaveLength(2);
  const occurrenceIds = copies.flatMap((day) => prescriptionLeaves(day).map(({ prescription }) => prescription.occurrenceId));
  expect(occurrenceIds.every(Boolean)).toBe(true);
  expect(new Set(occurrenceIds).size).toBe(occurrenceIds.length);
});
