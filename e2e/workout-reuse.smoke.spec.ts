import { expect, test } from '@playwright/test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';
import { prescriptionLeaves, type ProgramDay } from '../src/lib/programGroups';

const clientEmail = 'coach@example.com';

test('compact Build reuses the published day even when a saved draft replaced it', async ({ page, request }) => {
  const email = `reuse-${crypto.randomUUID()}@example.com`;
  const date = '2025-09-01';
  const original = { date, title: 'Original workout', nodes: [{ kind: 'group', title: 'Legs', rounds: 2, children: [
    { kind: 'prescription', occurrenceId: 'occurrence:squat', name: 'E2E Split Squat', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' },
  ] }] };
  const plan = { name: 'Reuse Client', email, joined: '2025-01-01', trainingPlan: [original] };
  const headers = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const draft = await request.post('/api/draft', { data: { email, weekStart: date, weekPlan: [{ ...original, title: 'Draft workout' }] } });
  expect(draft.status(), await draft.text()).toBe(200);
  const legacy = await request.get('/api/client-workspace', { params: { email } });
  expect((await legacy.json()).publishedWorkouts[0].title).toBe(original.title);
  const loaded = page.waitForResponse(res => new URL(res.url()).pathname === '/api/client-workspace');
  await page.goto(`/builder/${encodeURIComponent(email)}?view=build&date=${date}`);
  const workspace = await (await loaded).json();
  expect(workspace.publishedWorkoutDates).toEqual([date]);
  expect(workspace).not.toHaveProperty('publishedWorkouts');
  await expect(page.getByPlaceholder('Workout Title...')).toHaveValue('Draft workout');
  await page.getByRole('button', { name: 'Reuse workout' }).click();
  const results = page.getByLabel('Workout history results');
  await expect(results).toContainText('Original workout');
  await expect(results).not.toContainText('Draft workout');
});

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
