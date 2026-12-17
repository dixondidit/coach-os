import { type APIRequestContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

/**
 * #351 in the browser: Build's week always starts on a Monday, in a US time
 * zone in the evening (when the UTC date is already tomorrow) and across both
 * daylight-saving changes. The browser runs in America/Chicago on a fake clock.
 */

const SHOTS = 'test-results/build-week-start';
mkdirSync(SHOTS, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });

test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1440, height: 1100 }, timezoneId: 'America/Chicago' });

const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };

/** Tuesday 2026-11-10 at 20:00 in Chicago (CST): the UTC date is already 11-11. */
const TUESDAY_EVENING_NOV = '2026-11-11T02:00:00Z';
/** Monday 2027-03-01 at 20:00 in Chicago (CST): the UTC date is already 03-02. */
const MONDAY_EVENING_MAR = '2027-03-02T02:00:00Z';

const addDays = (key: string, days: number) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
};
const weekdayOf = (key: string) => new Date(`${key}T00:00:00Z`).getUTCDay();
const monthDay = (key: string) => key.slice(5).replace('-', '/');

async function resetClient(request: APIRequestContext, email: string) {
  const response = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email, data: JSON.stringify({ name: 'Week Start Client', email, joined: '2026-01-01', trainingPlan: [] }) },
  });
  expect(response.status(), await response.text()).toBe(200);
  const deleted = await request.delete('/api/draft', { data: { email } });
  expect(deleted.status(), await deleted.text()).toBe(200);
}

async function openBuildWeek(page: Page, email: string, clockAt: string) {
  // The fake clock must be installed before the page loads; it keeps running from `clockAt`.
  await page.clock.install({ time: new Date(clockAt) });
  await page.goto(`/builder/${encodeURIComponent(email)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  // The browser really is on a Chicago evening.
  expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('America/Chicago');
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
  await page.getByTitle('Week — read and arrange').click();
}

const weekNav = (page: Page) => page.locator('div', { has: page.locator('> button > svg.lucide-chevron-left') })
  .filter({ has: page.locator('> button > svg.lucide-chevron-right') }).first();
const previousWeek = (page: Page) => weekNav(page).locator('> button').first().click();
const nextWeek = (page: Page) => weekNav(page).locator('> button').last().click();

/**
 * The week on screen is the Monday-to-Sunday week of `monday`: the "Week of"
 * label, the seven Week view column headers and the seven day tabs all show
 * consecutive dates from that Monday.
 */
async function expectWeek(page: Page, monday: string) {
  expect(weekdayOf(monday), `${monday} is a Monday`).toBe(1);
  const dates = Array.from({ length: 7 }, (_, i) => monthDay(addDays(monday, i)));
  // The label may carry a "· Draft hh:mm" suffix once a draft exists.
  await expect(page.getByText(new RegExp(`^Week of ${monday}`))).toBeVisible();
  const showRest = page.getByRole('button', { name: 'Show rest days' });
  if (await showRest.isVisible()) await showRest.click();
  await expect(page.getByTitle('Open this day')).toHaveText(
    ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'].map((day, i) => new RegExp(`^${day}\\s*${dates[i]}`, 'i')),
  );
  await page.getByTitle('Day — compose').click();
  const tabs = page.locator('button', { has: page.locator('> span.tabular-nums') });
  await expect(tabs).toHaveText(
    ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'].map((day, i) => new RegExp(`^${day}\\s*${dates[i]}$`, 'i')),
  );
  await page.getByTitle('Week — read and arrange').click();
  if (await showRest.isVisible()) await showRest.click();
}

test('on a Tuesday evening in Chicago Build opens on that Monday, and keeps Mondays back across the November change', async ({ page, request }) => {
  const email = 'week-start@example.com';
  await resetClient(request, email);
  await openBuildWeek(page, email, TUESDAY_EVENING_NOV);

  // Before #351 this showed Tue 11/10 under MON.
  await expectWeek(page, '2026-11-09');
  // Today's column is Tuesday's, not Wednesday's (the UTC date).
  await expect(page.getByTitle('Open this day').filter({ hasText: '11/10' })).toHaveClass(/bg-coach-accent/);
  await shot(page, '01-tuesday-evening-default-week');

  // Back across 2026-11-01, when Chicago left daylight saving time.
  await previousWeek(page);
  await expectWeek(page, '2026-11-02');
  await previousWeek(page);
  await expectWeek(page, '2026-10-26');
  await shot(page, '02-before-november-change');
  // And forward again lands on the same Mondays.
  await nextWeek(page);
  await expectWeek(page, '2026-11-02');
  await nextWeek(page);
  await expectWeek(page, '2026-11-09');
});

test('on a Monday evening in March Build keeps Monday weeks forward across the March change', async ({ page, request }) => {
  const email = 'week-start-march@example.com';
  await resetClient(request, email);
  await openBuildWeek(page, email, MONDAY_EVENING_MAR);

  await expectWeek(page, '2027-03-01');
  // Forward across 2027-03-14, when Chicago starts daylight saving time.
  await nextWeek(page);
  await expectWeek(page, '2027-03-08');
  await nextWeek(page);
  await expectWeek(page, '2027-03-15');
  await nextWeek(page);
  await expectWeek(page, '2027-03-22');
  await shot(page, '03-after-march-change');
  await previousWeek(page);
  await expectWeek(page, '2027-03-15');
  await previousWeek(page);
  await expectWeek(page, '2027-03-08');
});

test('a saved draft week stays on its Monday across the March change', async ({ page, request }) => {
  const email = 'week-start-draft@example.com';
  await resetClient(request, email);
  const saved = await request.post('/api/draft', { data: { email, weekStart: '2027-03-08', weekPlan: [] } });
  expect(saved.status(), await saved.text()).toBe(200);
  // Midday, so only the draft's week (not the evening) is under test.
  await openBuildWeek(page, email, '2027-03-08T18:00:00Z');

  await expectWeek(page, '2027-03-08');
  await nextWeek(page);
  await expectWeek(page, '2027-03-15');
  await nextWeek(page);
  await expectWeek(page, '2027-03-22');
});

test('Save Draft in the evening sends the Monday on screen', async ({ page, request }) => {
  const email = 'week-start-save@example.com';
  await resetClient(request, email);
  await openBuildWeek(page, email, TUESDAY_EVENING_NOV);
  await expectWeek(page, '2026-11-09');
  await nextWeek(page);
  await expectWeek(page, '2026-11-16');

  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/draft') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(response.status(), await response.text()).toBe(200);
  const sent = response.request().postDataJSON() as { weekStart: string; weekPlan: Array<{ date: string }> };
  expect(sent.weekStart).toBe('2026-11-16');
  expect(sent.weekPlan.map((day) => day.date)).toEqual(expect.arrayContaining(Array.from({ length: 7 }, (_, i) => addDays('2026-11-16', i))));

  const draft = await (await request.get(`/api/draft?email=${encodeURIComponent(email)}`)).json() as { weekStart: string } | null;
  expect(draft?.weekStart).toBe('2026-11-16');
  await shot(page, '04-draft-saved');
});

test('a draft saved on a shifted week before #351 opens on its Monday and keeps its outside day', async ({ page, request }) => {
  const email = 'week-start-shifted@example.com';
  await resetClient(request, email);
  // The evening bug saved Tue 11/10 to Mon 11/16 as a week. The draft route now
  // refuses that weekStart, so the row goes in as an old Coach OS left it.
  const workout = (date: string, title: string) => ({ date, title, nodes: [{ kind: 'group', rounds: 1, title: 'Strength', children: [
    { kind: 'prescription', name: 'E2E Split Squat', perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '' },
  ] }] });
  const shifted = Array.from({ length: 7 }, (_, i) => addDays('2026-11-10', i))
    .map((date) => date === '2026-11-10' ? workout(date, 'Shifted first day') : date === '2026-11-16' ? workout(date, 'Carried day') : { date, title: 'Workout', nodes: [] });
  const local = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  try {
    local.prepare('INSERT INTO local_drafts(client_email, week_start, week_plan, coach_notes, saved_at) VALUES(?, ?, ?, NULL, ?)').run(email, '2026-11-10', JSON.stringify(shifted), 1_800_000_000);
  } finally { local.close(); }

  await openBuildWeek(page, email, '2026-11-11T18:00:00Z');
  await expectWeek(page, '2026-11-09');
  await expect(page.getByTitle('Open this day').filter({ hasText: '11/10' })).toContainText('Shifted first day');

  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/draft') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(response.status(), await response.text()).toBe(200);
  const sent = response.request().postDataJSON() as { weekStart: string; weekPlan: Array<{ date: string; title: string }> };
  expect(sent.weekStart).toBe('2026-11-09');
  expect(sent.weekPlan.find((day) => day.date === '2026-11-16')?.title).toBe('Carried day');

  await nextWeek(page);
  await expectWeek(page, '2026-11-16');
  await expect(page.getByTitle('Open this day').filter({ hasText: '11/16' })).toContainText('Carried day');
  await shot(page, '05-shifted-draft-carried-day');

  // The repaired draft is saved on Monday 11/09 with 11/16 outside its week.
  // Reopened, it is clean, and saving again still keeps the carried day.
  await page.clock.runFor(1_000);
  await openBuildWeek(page, email, '2026-11-11T18:05:00Z');
  await expectWeek(page, '2026-11-09');
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);
  const [again] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/draft') && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Save Draft' }).click(),
  ]);
  expect(again.status(), await again.text()).toBe(200);
  const resent = again.request().postDataJSON() as { weekStart: string; weekPlan: Array<{ date: string; title: string }> };
  expect(resent.weekStart).toBe('2026-11-09');
  expect(resent.weekPlan.find((day) => day.date === '2026-11-16')?.title).toBe('Carried day');
});
