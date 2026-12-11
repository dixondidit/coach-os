import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from './support/react-browser-test';

/**
 * Browser coverage of the Coach OS Progress mode (#464, `?view=progress`) at a
 * desktop and a narrow laptop width, and of the Recent rhythm card it puts in
 * the Cockpit rail. The spec seeds ten weeks of ticks and logged numbers for
 * its own client in the mirror, relative to today, and one live session
 * through the app's own API (into the Coach OS session store, as the video
 * specs' fixtures are).
 */

const client = { email: 'progress-client@example.com', name: 'Pat Progress' };

function addDays(key: string, days: number) {
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const hideToolbar = () => document.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent = 'astro-dev-toolbar { display: none !important; }';
  document.head.appendChild(style);
});

test('Progress shows the days work was recorded and one exercise over weeks, on one time axis', async ({ page }) => {
  await page.addInitScript(hideToolbar);
  mkdirSync('test-results/playwright', { recursive: true });

  // Today as the server names it: in Coach's time zone, whatever zone this runner is in.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const thisMonday = addDays(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7));
  const monday = (weeksBack: number) => addDays(thisMonday, -7 * weeksBack);

  const databasePath = process.env.COACH_OS_DB_PATH!;
  expect(databasePath).toContain('.e2e-state');
  const local = new DatabaseSync(databasePath);
  local.prepare("INSERT INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', 50) ON CONFLICT(email) DO UPDATE SET name = excluded.name, status = 'active'").run(client.email, client.name);
  local.prepare('DELETE FROM workout_checks WHERE client_email = ?').run(client.email);
  local.prepare('DELETE FROM logged_sets WHERE client_email = ?').run(client.email);
  const tick = local.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, '2030-01-02T18:00:00.000Z')");
  const log = local.prepare("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, exercise_stable_id, exercise_name, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '2030-01-02T18:00:00.000Z')");
  for (let weeksBack = 9; weeksBack >= 0; weeksBack -= 1) {
    const date = monday(weeksBack);
    const step = Math.floor((9 - weeksBack) / 2) * 5;
    for (const round of [1, 2, 3]) {
      tick.run(client.email, date, `squat-${weeksBack}`, round, '', 1, 'Goblet Squat');
      // Five weeks back the squat was ticked without numbers; two weeks back the weight slipped to the input's cap.
      if (weeksBack !== 5) log.run(client.email, date, `squat-${weeksBack}`, round, '', weeksBack === 2 ? 2000 : 30 + step, 10, 'ex-goblet-squat', 'Goblet Squat');
    }
    for (const round of [1, 2]) {
      for (const side of ['left', 'right']) {
        tick.run(client.email, date, `split-${weeksBack}`, round, side, 1, 'Split Squat');
        log.run(client.email, date, `split-${weeksBack}`, round, side, (side === 'left' ? 20 : 25) + step, side === 'left' ? 8 : 6, 'ex-split-squat', 'Split Squat');
      }
    }
    for (let index = 0; index < 10; index += 1) tick.run(client.email, date, `accessory-${weeksBack}-${index}`, 1, '', 1, `Accessory ${index}`);
    // A lighter midweek day, ticks only. This week's may not have come yet.
    if (weeksBack > 0) for (let index = 0; index < 6; index += 1) tick.run(client.email, addDays(date, 2), `mobility-${weeksBack}-${index}`, 1, '', 1, `Mobility ${index}`);
  }
  // An untick with no numbers is a row, not work: this Friday must stay blank.
  tick.run(client.email, addDays(monday(3), 4), 'unticked', 1, '', 0, 'Plank');
  local.close();

  const sessionDate = addDays(monday(4), 3);
  const created = await page.request.post('/api/sessions', { headers: { Origin: 'http://127.0.0.1:4322' }, data: { email: client.email, date: sessionDate, title: 'Progress spec session' } });
  expect(created.status()).toBe(201);

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/builder/${encodeURIComponent(client.email)}?view=progress`);
  const progress = page.locator('.client-progress');
  await expect(page.getByRole('button', { name: 'Progress', exact: true, pressed: true })).toBeVisible();
  await expect(progress.getByRole('heading', { level: 1, name: 'Progress' })).toBeVisible();
  await expect(progress.locator('.progress-fresh')).toContainText('local mirror');

  // Ten Mondays and nine Wednesdays, in ten of the twelve weeks. The unticked Friday is not a day.
  await expect(progress.locator('#progress-work-heading')).toContainText('19 days with work recorded, in 10 of the last 12 weeks');
  await expect(progress.locator('.progress-cell')).toHaveCount(84);
  await expect(progress.locator('.progress-cell[data-bucket="2"]')).toHaveCount(10);
  await expect(progress.locator('.progress-cell[data-bucket="1"]')).toHaveCount(9);
  await expect(progress.locator('.progress-cell-logged')).toHaveCount(10);

  // The exercise logged on more days leads, with a line per side on each graph.
  await expect(progress.locator('#progress-exercise-heading')).toContainText('2 with logged numbers');
  await expect(progress.getByRole('button', { name: /Split Squat/, pressed: true })).toBeVisible();
  await expect(progress.locator('.progress-graph figcaption')).toHaveText(['Weight lb, top set', 'Reps top set']);
  await expect(progress.locator('.progress-line')).toHaveCount(4);
  await expect(progress.locator('.progress-key').last()).toContainText('Left');
  await expect(progress.locator('.progress-key').last()).toContainText('Right');
  // The session store outlives a local run, so look for this run's session by its date: once on each graph.
  const [year, month, day] = sessionDate.split('-').map(Number);
  const sessionDay = new Date(year!, month! - 1, day!).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  await expect(progress.locator('.progress-session title').filter({ hasText: new RegExp(`^Live session ${sessionDay}$`) })).toHaveCount(2);

  // One time axis: this Monday's point sits inside this week's Monday cell.
  const cell = await progress.locator('.progress-cell').nth(77).boundingBox();
  const point = await progress.locator('.progress-graph').first().locator('.progress-point').last().boundingBox();
  expect(point!.x + point!.width / 2).toBeGreaterThanOrEqual(cell!.x);
  expect(point!.x + point!.width / 2).toBeLessThanOrEqual(cell!.x + cell!.width);

  await page.screenshot({ path: 'test-results/playwright/client-progress-sides.png', fullPage: true });

  await progress.getByRole('button', { name: /Goblet Squat/ }).click();
  // The ticked-only day breaks both lines and leaves a ring under each graph; the 2000 lb slip is pinned, not drawn to scale.
  await expect(progress.locator('.progress-gap')).toHaveCount(2);
  await expect(progress.locator('.progress-pinned')).toHaveCount(1);
  await expect(progress.locator('.progress-pinned text')).toHaveText('2000');
  await expect(progress.locator('.progress-line')).toHaveCount(5);
  await expect(progress.locator('.progress-graph').first().locator('.progress-axis').last()).not.toHaveText('2000');
  const sets = progress.locator('.progress-details').last();
  await expect(sets.locator('tbody tr')).toHaveCount(10);
  await expect(sets).toContainText('2000 × 10, 2000 × 10, 2000 × 10');
  await expect(sets).toContainText('done, no numbers');

  // It says what was recorded and never judges what was not.
  await expect(progress).not.toContainText(/missed|skipped|overdue|%/i);
  const overflows = () => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(await overflows()).toBe(false);
  await page.screenshot({ path: 'test-results/playwright/client-progress-desktop.png', fullPage: true });

  await progress.getByRole('button', { name: '8 wk' }).click();
  await expect(progress.locator('.progress-cell')).toHaveCount(56);
  await expect(progress.locator('#progress-work-heading')).toContainText('15 days with work recorded, in 8 of the last 8 weeks');
  await progress.getByRole('button', { name: '12 wk' }).click();

  // A narrow laptop, or half a wide screen: the graphs redraw to the width and nothing scrolls sideways.
  await page.setViewportSize({ width: 720, height: 900 });
  await expect.poll(async () => Number(await progress.locator('.progress-svg').first().getAttribute('width'))).toBeLessThan(700);
  await expect(progress.locator('.progress-cell')).toHaveCount(84);
  await expect(progress.locator('.progress-pinned text')).toHaveText('2000');
  expect(await overflows()).toBe(false);
  await page.screenshot({ path: 'test-results/playwright/client-progress-narrow.png', fullPage: true });

  // The Cockpit's rail carries the last four weeks and leads back here. It asks for per-day counts, not the sets (#524 L10).
  await page.setViewportSize({ width: 1280, height: 900 });
  const rhythmRead = page.waitForResponse((response) => response.url().includes('/api/client-progress?') && response.url().includes('view=rhythm'));
  await page.getByRole('button', { name: 'Cockpit', exact: true }).click();
  const rhythmBody = await (await rhythmRead).json();
  expect(rhythmBody.weeks).toHaveLength(4);
  expect(rhythmBody).not.toHaveProperty('recorded');
  const rhythm = page.locator('.client-cockpit section[aria-label="Recent rhythm"]');
  await expect(rhythm.locator('.progress-swatch')).toHaveCount(28);
  await expect(rhythm.locator('.progress-swatch[data-bucket="2"]')).toHaveCount(4);
  await rhythm.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/playwright/client-progress-cockpit-rhythm.png', fullPage: true });
  await rhythm.getByRole('button', { name: 'Progress' }).click();
  await expect(page.getByRole('button', { name: 'Progress', exact: true, pressed: true })).toBeVisible();
  await expect(progress.locator('.progress-cell')).toHaveCount(84);
});

test('Progress for a client with no history says so and offers no graph', async ({ page }) => {
  await page.addInitScript(hideToolbar);
  await page.goto('/builder/e2e-client%40example.com?view=progress');
  const progress = page.locator('.client-progress');
  await expect(progress.locator('#progress-work-heading')).toContainText('No work recorded in the last 12 weeks');
  await expect(progress.locator('.progress-cell')).toHaveCount(84);
  await expect(progress.locator('.progress-cell[data-bucket="0"], .progress-cell[data-bucket="future"]')).toHaveCount(84);
  await expect(progress.locator('#progress-exercise-heading')).toContainText('none with logged numbers yet');
  await expect(progress.locator('.progress-graph')).toHaveCount(0);
});
