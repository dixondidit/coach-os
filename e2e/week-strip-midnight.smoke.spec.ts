import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import type { Page } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

// A dashboard left open across local midnight moves Today with the clock
// (issue #524 L2): the strip's today marker, the Today pill and the day the
// pill jumps to all read one day key, refreshed at midnight and on resume.
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const admin = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const email = 'week-strip-midnight@example.com';
const dashboard = `http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}`;

// This week's Tuesday and Wednesday (weeks run Sunday to Saturday), so midnight
// stays inside the week the strip shows. The browser runs on this machine's time zone.
const pad = (value: number) => String(value).padStart(2, '0');
const dateKey = (date: Date) => [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
const now = new Date();
const tuesday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay() + 2);
const wednesday = new Date(tuesday.getFullYear(), tuesday.getMonth(), tuesday.getDate() + 1);
const tuesdayAt = (hours: number, minutes: number, seconds = 0) => new Date(tuesday.getFullYear(), tuesday.getMonth(), tuesday.getDate(), hours, minutes, seconds);
const readable = (date: Date) => new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric' }).format(date);

const workout = (date: Date, title: string) => ({
  date: dateKey(date),
  title,
  nodes: [{ kind: 'prescription', occurrenceId: `occurrence:midnight:${title}`, name: 'Goblet Squat', perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '' }],
});

const island = (page: Page) => page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return node && !node.hasAttribute('ssr'); });
const dayButton = (page: Page, date: Date) => page.getByRole('button', { name: new RegExp(`^${readable(date)},`) });
const todayPill = (page: Page) => page.getByRole('button', { name: 'Today', exact: true });

test.beforeAll(async ({ request }) => {
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: admin,
    data: { email, data: JSON.stringify({ name: 'Midnight Client', email, joined: '2026-01-01', trainingPlan: [workout(tuesday, 'Tuesday lift'), workout(wednesday, 'Wednesday lift')] }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
});

// Opens Tuesday evening, then holds the clock at 23:59:50 so each test drives the rollover itself.
async function openTuesdayNight(page: Page) {
  await page.clock.install({ time: tuesdayAt(23, 0) });
  await page.goto(dashboard);
  await island(page);
  await expect(page.getByRole('heading', { name: 'Tuesday lift', level: 1 })).toBeVisible();
  await expect(dayButton(page, tuesday)).toHaveAccessibleName(/, today,/);
  await expect(dayButton(page, wednesday)).not.toHaveAccessibleName(/, today,/);
  await expect(todayPill(page)).toHaveCount(0);
  await page.clock.pauseAt(tuesdayAt(23, 59, 50));
}

async function expectWednesdayIsToday(page: Page) {
  await expect(dayButton(page, wednesday)).toHaveAccessibleName(/, today,/);
  await expect(dayButton(page, tuesday)).not.toHaveAccessibleName(/, today,/);
  // Tuesday's workout stays open; the pill offers the new day and goes to it.
  await expect(page.getByRole('heading', { name: 'Tuesday lift', level: 1 })).toBeVisible();
  await todayPill(page).click();
  await expect(page.getByRole('heading', { name: 'Wednesday lift', level: 1 })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`date=${dateKey(wednesday)}`));
  await expect(todayPill(page)).toHaveCount(0);
}

test('the today marker moves to the new day at local midnight', async ({ page }) => {
  await openTuesdayNight(page);
  await page.clock.fastForward(20_000);
  await page.clock.resume();
  await expectWednesdayIsToday(page);
});

test('a page resumed after midnight reads the new day before any timer fires', async ({ page }) => {
  await openTuesdayNight(page);
  // A sleeping phone: the clock jumps with no timer run, then the page comes back.
  await page.clock.setSystemTime(new Date(wednesday.getFullYear(), wednesday.getMonth(), wednesday.getDate(), 7, 30));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(dayButton(page, wednesday)).toHaveAccessibleName(/, today,/);
  await page.clock.resume();
  await expectWednesdayIsToday(page);
});
