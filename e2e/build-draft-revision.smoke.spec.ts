import { type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

/**
 * #372 in the browser: Build is open before the Friday draft-workout job saves
 * the client's draft. Save Draft must not overwrite the job's day; Build says
 * the draft changed elsewhere, and after a reload it saves normally.
 */

const SHOTS = 'test-results/build-draft-revision';
mkdirSync(SHOTS, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1440, height: 1100 }, timezoneId: 'America/Chicago' });

const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const email = 'draft-revision-build@example.com';
/** Friday 2026-11-13, 16:30 in Chicago: half an hour before the job runs. */
const FRIDAY_AFTERNOON = '2026-11-13T22:30:00Z';
const WEEK = '2026-11-09';

const agentMonday = {
  date: WEEK,
  title: 'Agent Monday',
  nodes: [{ kind: 'group', rounds: 3, title: 'Set A', children: [{ kind: 'prescription', name: 'Revision Goblet Squat', uniform: true, perRound: [{ reps: '10', load: '', rpe: '' }], notes: '' }] }],
};

async function resetClient(request: APIRequestContext) {
  const response = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email, data: JSON.stringify({ name: 'Draft Revision Client', email, joined: '2026-01-01', trainingPlan: [] }) },
  });
  expect(response.status(), await response.text()).toBe(200);
  const deleted = await request.delete('/api/draft', { data: { email } });
  expect(deleted.status(), await deleted.text()).toBe(200);
}

async function openBuild(page: Page) {
  await page.goto(`/builder/${encodeURIComponent(email)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
}

const saveDraft = async (page: Page) => {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/draft') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  return response;
};
const storedDraft = async (request: APIRequestContext) =>
  await (await request.get(`/api/draft?email=${encodeURIComponent(email)}`)).json() as { weekStart: string; weekPlan: string; savedAt: number } | null;
const titles = (draft: { weekPlan: string } | null) =>
  (JSON.parse(draft!.weekPlan) as Array<{ date: string; title: string }>).filter((day) => day.title).map((day) => `${day.date} ${day.title}`);

test('Save Draft from a tab opened before the draft-workout job is refused, and saves after a reload', async ({ page, request }) => {
  await resetClient(request);
  await page.clock.install({ time: new Date(FRIDAY_AFTERNOON) });
  await openBuild(page);
  await page.getByPlaceholder('Workout Title...').fill('Coach edit');

  // 5 pm: the job saw no draft and saves Monday, as draft-workout does.
  const agent = await request.post('/api/draft', { data: { email, weekStart: WEEK, weekPlan: [agentMonday], coachNotes: null, expectedSavedAt: null } });
  expect(agent.status(), await agent.text()).toBe(200);

  const refused = await saveDraft(page);
  expect(refused.status()).toBe(409);
  expect((refused.request().postDataJSON() as { expectedSavedAt: unknown }).expectedSavedAt).toBeNull();
  await expect(page.getByRole('alert').filter({ hasText: 'draft was changed elsewhere' })).toBeVisible();
  await shot(page, '01-save-refused');
  expect(titles(await storedDraft(request))).toEqual([`${WEEK} Agent Monday`]);

  // After a reload Build shows the job's Monday and saves on its revision.
  await page.reload();
  await openBuild(page);
  await expect(page.getByPlaceholder('Workout Title...')).toHaveValue('Agent Monday');
  const before = await storedDraft(request);
  await page.getByPlaceholder('Workout Title...').fill('Agent Monday, edited');
  const saved = await saveDraft(page);
  expect(saved.status(), await saved.text()).toBe(200);
  expect((saved.request().postDataJSON() as { expectedSavedAt: unknown }).expectedSavedAt).toBe(before!.savedAt);
  // Build saves the whole week; its untouched days carry default titles.
  expect(titles(await storedDraft(request))[0]).toBe(`${WEEK} Agent Monday, edited`);
  await expect(page.getByRole('alert').filter({ hasText: 'draft was changed elsewhere' })).toHaveCount(0);
  await shot(page, '02-saved-after-reload');
});
