import { type APIRequestContext, type Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

/** Moving to another week in Build must not lose the week the coach is leaving. */
test.describe.configure({ timeout: 90_000 });
test.use({ viewport: { width: 1440, height: 1100 }, timezoneId: 'America/Chicago' });

const headers = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const email = 'e2e-week-change@example.com';
const WEEK_A = '2026-11-09';
const WEEK_B = '2026-11-16';
const workout = (date: string, title: string) => ({
  date, title,
  nodes: [{ kind: 'group', rounds: 3, title: 'Set A', children: [{ kind: 'prescription', name: 'Goblet Squat', uniform: true, perRound: [{ reps: '10', load: '', rpe: '' }], notes: '' }] }],
});

/** Opens Build on `date` for a client with one published workout in each week, and an optional saved draft of week A. */
async function open(page: Page, request: APIRequestContext, date: string, draftTitle?: string) {
  const response = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers,
    data: { email, data: JSON.stringify({ name: 'Week Change Client', email, joined: '2026-01-01', trainingPlan: [workout(WEEK_A, 'Published A'), workout(WEEK_B, 'Published B')] }) },
  });
  expect(response.status(), await response.text()).toBe(200);
  expect((await request.delete('/api/draft', { data: { email } })).status()).toBe(200);
  if (draftTitle) expect((await request.post('/api/draft', { data: { email, weekStart: WEEK_A, weekPlan: [workout(WEEK_A, draftTitle)] } })).status()).toBe(200);
  await page.clock.install({ time: new Date('2026-11-11T16:00:00Z') });
  await page.goto(`/builder/${encodeURIComponent(email)}?view=build&date=${date}`);
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
}
const title = (page: Page) => page.getByPlaceholder('Workout Title...');
const week = (page: Page, name: 'Next week' | 'Previous week') => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first().click();
const saveDraft = async (page: Page) => {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/draft') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  return response.status();
};
const storedDraft = async (request: APIRequestContext) => {
  const draft = await (await request.get(`/api/draft?email=${encodeURIComponent(email)}`)).json() as { weekPlan: string } | null;
  return draft && (JSON.parse(draft.weekPlan) as Array<{ title: string; nodes: unknown[] }>).filter((day) => day.nodes.length).map((day) => day.title);
};

test('edits survive the week arrows and the calendar, and undoing them by hand leaves nothing unsaved', async ({ page, request }) => {
  await open(page, request, WEEK_A);
  await expect(title(page)).toHaveValue('Published A');
  await title(page).fill('Edited A');
  await week(page, 'Next week');
  await expect(title(page)).toHaveValue('Published B');
  await week(page, 'Previous week');
  await expect(title(page)).toHaveValue('Edited A');

  await page.getByRole('button', { name: 'Today', exact: true }).filter({ visible: true }).last().click();
  await page.getByRole('button', { name: '16', exact: true }).click();
  await expect(title(page)).toHaveValue('Published B');
  await expect(page.getByText('Unsaved changes')).toBeVisible();
  await week(page, 'Previous week');
  await title(page).fill('Published A');
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);
  await week(page, 'Next week');
  await week(page, 'Previous week');
  await expect(title(page)).toHaveValue('Published A');
});

test('saving and publishing from another week keep the first week, list both and remove the draft', async ({ page, request }) => {
  await open(page, request, WEEK_A);
  await expect(title(page)).toHaveValue('Published A');
  await title(page).fill('Edited A');
  expect(await saveDraft(page)).toBe(200);
  await week(page, 'Next week');
  await expect(title(page)).toHaveValue('Published B');
  await title(page).fill('Edited B');
  expect(await saveDraft(page)).toBe(200);
  expect(await storedDraft(request)).toEqual(['Edited A', 'Edited B']);

  await week(page, 'Previous week');
  await expect(title(page)).toHaveValue('Edited A');
  await page.getByRole('button', { name: 'Review changes' }).click();
  const review = page.getByRole('dialog', { name: 'Review changes' });
  await expect(review).toContainText('Edited A');
  await expect(review).toContainText('Edited B');
  const [published] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/publish')),
    page.getByRole('button', { name: 'Publish to client' }).click(),
  ]);
  expect(published.status(), await published.text()).toBe(200);
  const plan = await (await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers })).json() as { data: string };
  expect((JSON.parse(plan.data).trainingPlan as Array<{ title: string }>).map((day) => day.title)).toEqual(['Edited A', 'Edited B']);
  expect(await storedDraft(request)).toBeNull();
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);
});

test('a link to a workout in another week keeps the saved draft it opened over', async ({ page, request }) => {
  await open(page, request, WEEK_B, 'Drafted yesterday');
  await expect(title(page)).toHaveValue('Published B');
  await title(page).fill('Edited B');
  expect(await saveDraft(page)).toBe(200);
  expect(await storedDraft(request)).toEqual(['Drafted yesterday', 'Edited B']);
});

test('a second window saving after a week change is still refused', async ({ page, request }) => {
  await open(page, request, WEEK_A);
  await expect(title(page)).toHaveValue('Published A');
  await title(page).fill('Window one');
  await week(page, 'Next week');
  expect((await request.post('/api/draft', { data: { email, weekStart: WEEK_A, weekPlan: [workout(WEEK_A, 'Window two')], expectedSavedAt: null } })).status()).toBe(200);
  expect(await saveDraft(page)).toBe(409);
  expect(await storedDraft(request)).toEqual(['Window two']);
  await week(page, 'Previous week');
  await expect(title(page)).toHaveValue('Window one');
});
