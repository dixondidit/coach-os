import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import type { Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { serviceIdentity } from './support/service-identity';

// The dashboard renders three weeks of the plan and fetches the rest as the
// client reaches it (issue #503).
// No service worker: once one claims the page, the fetches these tests route bypass page.route.
test.use({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });

const admin = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const email = 'plan-weeks@example.com';
const app = 'http://127.0.0.1:4323';
const dashboard = (query = '') => `${app}/dashboard?impersonate=${encodeURIComponent(email)}${query}`;

// Day keys as the dashboard computes them (local time); the browser runs on this same clock.
const pad = (value: number) => String(value).padStart(2, '0');
const dateKey = (date: Date) => [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
const now = new Date();
/** The Monday `weeks` weeks from this week's (weeks run Sunday to Saturday). */
const monday = (weeks: number, plusDays = 0) => dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay() + 1 + weeks * 7 + plusDays));
const dayLabel = (key: string) => {
  const [year, month, day] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date(year, month - 1, day));
};

// A workout every Monday from twelve weeks back to this week, then a gap until
// four weeks on, when there is a Wednesday workout too.
const weeks = [...Array.from({ length: 13 }, (_, index) => index - 12), 4];
const occurrence = (week: number, day = 0) => `occurrence:plan-weeks:${week}${day ? `:${day}` : ''}`;
const plan = [...weeks.map((week) => [week, 0]), [4, 2]].map(([week, day]) => ({
  date: monday(week, day),
  title: day ? `Wednesday ${week}` : `Monday ${week}`,
  nodes: [{ kind: 'group', title: 'Squat', rounds: 1, children: [{ kind: 'group', rounds: 2, children: [{
    kind: 'prescription', occurrenceId: occurrence(week, day), exerciseStableId: 'e2e-plan-weeks-squat', name: 'Goblet Squat',
    perRound: [{ reps: '10', load: '25#', rpe: '' }], uniform: true, notes: '',
  }] }] }],
}));

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  // The dashboard writes after each response (visit tracking), so wait out its lock.
  return new DatabaseSync(path.join(directory, files[0]), { timeout: 5_000 });
}

const island = (page: Page) => page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return node && !node.hasAttribute('ssr'); });
const planDays = (page: Page) => page.waitForResponse((response) => response.url().includes('/api/feedback/plan-days') && response.ok());

test.beforeAll(async ({ request }) => {
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: admin,
    data: { email, data: JSON.stringify({ name: 'Plan Weeks Client', email, joined: '2026-01-01', trainingPlan: plan }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  // Week -5 done; week -8 logged, the last time before weeks -7 to 0.
  const db = openD1();
  try {
    for (const table of ['workout_checks', 'logged_sets']) db.prepare(`DELETE FROM ${table} WHERE client_email = ?`).run(email);
    for (const round of [1, 2]) {
      db.prepare(`INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, ?, '', 1, 'Goblet Squat', ?)`)
        .run(email, monday(-5), occurrence(-5), round, new Date().toISOString());
      db.prepare(`INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, exercise_stable_id, exercise_name, changed_at) VALUES (?, ?, ?, ?, '', 40, 10, 'e2e-plan-weeks-squat', 'Goblet Squat', ?)`)
        .run(email, monday(-8), occurrence(-8), round, new Date().toISOString());
    }
  } finally { db.close(); }
});

test('the page carries the weeks around the day it opens on and around today, and the next workout after each', async ({ page }) => {
  const fetches: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/api/feedback/plan-days')) fetches.push(request.url()); });
  await page.goto(dashboard(`&date=${monday(-10)}`));
  await island(page);
  const props = await page.locator('astro-island[component-url*="WeeklyManager"]').getAttribute('props');
  const dates = [...new Set([...(props ?? '').matchAll(/"date":\[0,"(\d{4}-\d{2}-\d{2})"\]/g)].map((match) => match[1]))];
  // Weeks -11 to -9, then week -8's Monday as the next workout after them. Today's
  // weeks ride along for offline use; the server's today is Chicago's, which can
  // be a day behind the browser's, so they are not pinned here.
  expect(dates.slice(0, 4)).toEqual([monday(-11), monday(-10), monday(-9), monday(-8)]);
  expect(dates).toContain(monday(0));
  expect(dates).toContain(monday(4));
  // The weeks between are left for the client to fetch.
  for (const week of [-7, -6, -5, -4]) expect(dates).not.toContain(monday(week));
  // Its saved progress was read, and the page says so.
  expect(props).toContain('"progressFailed":[0,false]');
  await expect(page.getByRole('heading', { name: 'Monday -10', level: 1 })).toBeVisible();
  // Its own window was already there: nothing was fetched to draw it.
  expect(fetches).toEqual([]);
});

test('stepping back past the first three weeks fetches them, with their marks and last time', async ({ page }) => {
  await page.goto(dashboard(`&date=${monday(0)}`));
  await island(page);
  await expect(page.getByRole('heading', { name: 'Monday 0', level: 1 })).toBeVisible();
  // Nothing ticked yet is just that: no notice, and the ticks work.
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeEnabled();
  // Last time comes from week -8, five weeks before the page's first day.
  await expect(page.getByText('last 40 × 10', { exact: true })).toBeVisible();

  const fetched = planDays(page);
  for (let step = 1; step <= 5; step += 1) await page.getByRole('button', { name: 'Previous Week' }).click();
  await fetched;
  // Week -5 came from a fetch, its saved marks with it.
  await page.getByRole('button', { name: `${dayLabel(monday(-5))}, workout done`, exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Monday -5', level: 1 })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`date=${monday(-5)}`));
  await expect(page.getByText('last 40 × 10', { exact: true })).toBeVisible();
});

test('a rest day at the edge of what is loaded still points to the next workout weeks away', async ({ page }) => {
  await page.goto(dashboard(`&date=${monday(1, 2)}`));
  await island(page);
  // Weeks 1 to 3 are empty; Monday 4 rode along as the first workout after the window.
  const upNext = page.getByRole('region', { name: 'Up next' });
  await expect(upNext.getByRole('heading', { name: 'Monday 4', level: 2 })).toBeVisible();
  await upNext.getByRole('button').click();
  await expect(page.getByRole('heading', { name: 'Monday 4', level: 1 })).toBeVisible();
});

/** Makes every Completion Mark read fail until the returned restore runs, as an outage would (issue #517). */
function breakMarkReads() {
  const db = openD1();
  try { db.exec('ALTER TABLE workout_checks RENAME COLUMN checked TO checked_unreadable'); } finally { db.close(); }
  return () => {
    const restore = openD1();
    try { restore.exec('ALTER TABLE workout_checks RENAME COLUMN checked_unreadable TO checked'); } finally { restore.close(); }
  };
}

test('a first page without saved progress keeps the workout readable, pauses ticking, and loads it on retry', async ({ page }) => {
  let restore = breakMarkReads();
  try {
    await page.goto(dashboard(`&date=${monday(-5)}`));
    await island(page);
    // The prescription is readable, but week -5's saved ticks are not on screen to tick against.
    await expect(page.getByRole('heading', { name: 'Monday -5', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Goblet Squat', level: 3 })).toBeVisible();
    const notice = page.getByRole('alert');
    await expect(notice).toContainText("Your saved ticks and logged numbers couldn't load");
    await expect(page.getByRole('button', { name: `${dayLabel(monday(-5))}, workout scheduled, progress couldn't load`, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Set 1, in progress' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Set 1 done' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Mark whole workout done' })).toHaveCount(0);

    // Still failing: the retry leaves it paused.
    const refused = page.waitForResponse((response) => response.url().includes('/api/feedback/plan-days') && response.status() === 503);
    await notice.getByRole('button', { name: 'Try again' }).click();
    await refused;
    await expect(notice.getByRole('button', { name: 'Try again' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeDisabled();

    restore();
    restore = () => {};
    const fetched = planDays(page);
    await notice.getByRole('button', { name: 'Try again' }).click();
    await fetched;
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('button', { name: `${dayLabel(monday(-5))}, workout done`, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toHaveAttribute('aria-pressed', 'true');

    // A week reached later never draws without its progress (the plan-days 503).
    restore = breakMarkReads();
    for (let step = 1; step <= 4; step += 1) await page.getByRole('button', { name: 'Previous Week' }).click();
    await page.getByRole('button', { name: `${dayLabel(monday(-9))}, couldn't load`, exact: true }).click();
    await expect(page.getByRole('alert')).toContainText("This week couldn't load");
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toHaveCount(0);
  } finally {
    restore();
  }
});

test('the workout carried past a first page without saved progress waits for it too', async ({ page }) => {
  let restore = breakMarkReads();
  try {
    await page.goto(dashboard(`&date=${monday(1, 2)}`));
    await island(page);
    // Monday 4 rode along past the window, drawn before its own week is fetched.
    await page.getByRole('region', { name: 'Up next' }).getByRole('button').click();
    await expect(page.getByRole('heading', { name: 'Monday 4', level: 1 })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText("Your saved ticks and logged numbers couldn't load");
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeDisabled();

    restore();
    restore = () => {};
    await page.getByRole('alert').getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeEnabled();
  } finally {
    restore();
  }
});

test('a carried workout unlocks only once every window of the first page has its progress', async ({ page }) => {
  let restore = breakMarkReads();
  try {
    // Today's window carries Monday 4, which sits in the window around Wednesday 4.
    await page.goto(dashboard(`&date=${monday(4, 2)}`));
    await island(page);
    await expect(page.getByRole('heading', { name: 'Wednesday 4', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeDisabled();

    restore();
    restore = () => {};
    // Today's window answers, carrying Monday 4; Wednesday 4's own window still fails.
    const ownWindow = (url: URL) => url.pathname.endsWith('/plan-days') && url.searchParams.get('from') === monday(3, -1);
    await page.route(ownWindow, (route) => route.fulfill({ status: 503, json: { error: 'Progress could not be loaded' } }));
    await page.getByRole('alert').getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('alert').getByRole('button', { name: 'Try again' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeDisabled();

    await page.unroute(ownWindow);
    await page.getByRole('alert').getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Goblet Squat done' })).toBeEnabled();
  } finally {
    restore();
  }
});

test('a week that cannot load says so and loads on retry', async ({ page }) => {
  await page.goto(dashboard(`&date=${monday(0)}`));
  await island(page);
  await page.route('**/api/feedback/plan-days**', (route) => route.abort('internetdisconnected'));
  // Four weeks back is past what the page carries, whichever day the server called today.
  for (let step = 1; step <= 4; step += 1) await page.getByRole('button', { name: 'Previous Week' }).click();
  // The strip says so before a day is picked.
  await page.getByRole('button', { name: `${dayLabel(monday(-4))}, couldn't load`, exact: true }).click();
  await expect(page.getByRole('alert')).toContainText("This week couldn't load");
  await page.unroute('**/api/feedback/plan-days**');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'Monday -4', level: 1 })).toBeVisible();
});
