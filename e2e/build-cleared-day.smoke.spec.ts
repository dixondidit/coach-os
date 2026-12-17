import { reviewAndPublish } from './support/review-and-publish';
import { type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

/**
 * #350 in the browser: a published day the coach moves or clears in Build's
 * Week view leaves the client's plan when Build publishes, against the local
 * Worker and D1. A saved draft fixes the week Build opens on.
 */

const SHOTS = 'test-results/build-cleared-day';
mkdirSync(SHOTS, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1440, height: 1100 } });

const MON = '2026-08-31', WED = '2026-09-02', THU = '2026-09-03', NEXT_WEEK = '2026-09-09';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };

const workout = (date: string, title: string) => ({
  date, title,
  nodes: [{ kind: 'group', rounds: 1, title: 'Strength', children: [{ kind: 'group', rounds: 3, children: [
    { kind: 'prescription', name: 'E2E Split Squat', perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '' },
  ] }] }],
});

async function publishPlan(request: APIRequestContext, email: string, trainingPlan: unknown[]) {
  const response = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email, data: JSON.stringify({ name: 'Cleared Day Client', email, joined: '2026-01-01', trainingPlan }) },
  });
  expect(response.status(), await response.text()).toBe(200);
}

async function saveDraft(request: APIRequestContext, email: string, weekPlan: unknown[]) {
  await request.delete('/api/draft', { data: { email } });
  const response = await request.post('/api/draft', { data: { email, weekStart: MON, weekPlan } });
  expect(response.status(), await response.text()).toBe(200);
}

async function storedTitles(request: APIRequestContext, email: string) {
  const response = await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(email)}`);
  expect(response.status(), await response.text()).toBe(200);
  const plan = JSON.parse((await response.json() as { data: string }).data).trainingPlan as Array<{ date: string; title: string }>;
  return Object.fromEntries(plan.map((day) => [day.date, day.title]));
}

async function openWeek(page: Page, email: string) {
  await page.goto(`/builder/${encodeURIComponent(email)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
  await page.getByTitle('Week — read and arrange').click();
  await page.getByRole('button', { name: 'Show rest days' }).click();
}

/** A Week view column, found by its date header ("09/02"). */
const column = (page: Page, date: string) => page.getByTitle('Open this day')
  .filter({ hasText: date.slice(5).replace('-', '/') })
  .locator('xpath=..');

async function publish(page: Page) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/publish') && r.request().method() === 'POST'),
    reviewAndPublish(page),
  ]);
  expect(response.status(), await response.text()).toBe(200);
  return { sent: response.request().postDataJSON() as { trainingPlan: Array<{ date: string }>; clearedDates: string[] } };
}

test('moving a published day to an empty date, then clearing one, removes the old days from the client plan', async ({ page, request }) => {
  const email = 'build-cleared-day@example.com';
  await publishPlan(request, email, [workout(MON, 'Monday lift'), workout(WED, 'Wednesday lift'), workout(NEXT_WEEK, 'Next week')]);
  await saveDraft(request, email, [workout(MON, 'Monday lift')]);
  await openWeek(page, email);
  await expect(column(page, WED)).toContainText('Wednesday lift');

  // Move Wednesday onto the empty Thursday.
  await column(page, WED).getByTitle('Pick up this day').click();
  await column(page, THU).getByTitle('Move “Wednesday lift” here').click();
  await expect(column(page, THU)).toContainText('Wednesday lift');
  await expect(column(page, WED)).toContainText('Rest');
  const moved = await publish(page);
  expect(moved.sent.clearedDates).toEqual([WED]);
  await expect(page.getByText(/Published to client!.*Removed 1 cleared day from the client's dashboard\./)).toBeVisible();
  await shot(page, '01-moved-and-published');
  expect(await storedTitles(request, email)).toEqual({ [MON]: 'Monday lift', [THU]: 'Wednesday lift', [NEXT_WEEK]: 'Next week' });

  // Clear Monday.
  await column(page, MON).getByTitle('Clear this day').click();
  await expect(column(page, MON)).toContainText('Rest');
  const cleared = await publish(page);
  expect(cleared.sent.clearedDates).toEqual([MON]);
  expect(await storedTitles(request, email)).toEqual({ [THU]: 'Wednesday lift', [NEXT_WEEK]: 'Next week' });

  // Publishing again clears nothing: Build knows those days are gone.
  const again = await publish(page);
  expect(again.sent.clearedDates).toEqual([]);
  await expect(page.getByText(/Removed \d+ cleared day/)).toHaveCount(0);

  // Leaving the week and coming back shows the cleared days empty, not the load-time workouts.
  const weekNav = page.locator('div', { has: page.locator('> button > svg.lucide-chevron-left') }).filter({ has: page.locator('> button > svg.lucide-chevron-right') }).first();
  await weekNav.locator('> button').last().click();
  await expect(column(page, NEXT_WEEK)).toContainText('Next week');
  await weekNav.locator('> button').first().click();
  await expect(column(page, MON)).toContainText('Rest');
  await expect(column(page, WED)).toContainText('Rest');
  await expect(column(page, THU)).toContainText('Wednesday lift');
  await shot(page, '02-week-reopened');
});

test('a published day cleared in a saved draft is removed when Build publishes', async ({ page, request }) => {
  const email = 'build-cleared-draft-day@example.com';
  await publishPlan(request, email, [workout(MON, 'Monday lift'), workout(WED, 'Wednesday lift')]);
  // The draft was saved after Wednesday was cleared, so Build loads it empty.
  await saveDraft(request, email, [workout(MON, 'Monday lift'), { date: WED, title: 'Wednesday Workout', nodes: [] }]);
  await openWeek(page, email);
  await expect(column(page, WED)).toContainText('Rest');
  const published = await publish(page);
  expect(published.sent.clearedDates).toEqual([WED]);
  expect(await storedTitles(request, email)).toEqual({ [MON]: 'Monday lift' });
});
