import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { openClientEditor } from './support/today-client-editor';

// Issue #406: Coach switches a client's workout-day reminders on and picks the
// send hour from their Coach OS client page, which also lists the last
// reminders and the channel each went by. #408 adds the email fallback flag. The dashboard reports the browser's time zone, which the
// reminder cron reads "today" in. The cron itself is covered by
// e2e/workout-reminders.test.ts.

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const email = 'e2e-workout-reminders@example.com';
const name = 'Reminder Client';

test.use({ viewport: { width: 1280, height: 900 } });

/** Runs SQL against the browser-test production D1. */
function production(sql: string) {
  const root = process.cwd();
  execFileSync(path.join(root, 'node_modules/.bin/wrangler'), [
    'd1', 'execute', 'coach-os-db', '--local', '--config', 'wrangler.example.toml', '--persist-to', path.join(root, '.e2e-state/d1'), '--command', sql,
  ], { cwd: root, env: { ...process.env, WRANGLER_LOG: 'error' }, stdio: 'ignore' });
}

/** The client in production's registry (where the settings live) and Coach OS's mirror (which lists them), with three past reminders. */
function registerClient() {
  production(`INSERT OR IGNORE INTO clients (email, name, status) VALUES ('${email}', '${name}', 'active');
    DELETE FROM client_reminders WHERE client_email = '${email}';
    INSERT INTO client_reminders (client_email, local_date, kind, claimed_at, outcome, sent, refused, unknown, channel) VALUES
      ('${email}', '2026-11-09', 'workout', ${Date.UTC(2026, 10, 9, 13)}, 'sent', 1, 0, 0, 'email'),
      ('${email}', '2026-11-10', 'workout', ${Date.UTC(2026, 10, 10, 13)}, 'sent', 2, 0, 0, 'push'),
      ('${email}', '2026-11-11', 'workout', ${Date.UTC(2026, 10, 11, 14)}, 'unknown', 0, 0, 1, 'push');`);
  const mirror = new DatabaseSync(path.join(process.cwd(), '.e2e-state/coach.db'));
  try { mirror.prepare("INSERT OR IGNORE INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', 0)").run(email, name); }
  finally { mirror.close(); }
}

async function openEditor(page: Page) {
  await openClientEditor(page, coachOs, name);
  const box = page.getByRole('checkbox', { name: /Workout-day reminders/ });
  await expect(box).toBeEnabled();
  return box;
}

async function settings(request: APIRequestContext) {
  const response = await request.get(`${coachOs}/api/client-reminders?email=${encodeURIComponent(email)}`);
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

test('Coach switches workout-day reminders on with a send hour, and sees the last reminders', async ({ page, request }) => {
  registerClient();

  // Off at 07:00 by default, no zone reported yet, no device, and the log newest first.
  const box = await openEditor(page);
  await expect(box).not.toBeChecked();
  const hour = page.getByLabel('Reminder send hour');
  await expect(hour).toHaveValue('7');
  await expect(page.getByText(/America\/Chicago time \(their dashboard has not reported a zone yet\)/)).toBeVisible();
  await expect(page.getByText('No device has notifications on, so nothing will send.')).toBeVisible();
  const log = page.getByRole('listitem').filter({ hasText: 'Workout today' });
  await expect(log).toHaveText([
    /^2026-11-11 · Workout today · Push · 8:00\sAM · Unknown: a device did not answer, so it may have arrived$/,
    /^2026-11-10 · Workout today · Push · 7:00\sAM · Sent to 2 devices$/,
    /^2026-11-09 · Workout today · Email · 7:00\sAM · Emailed$/,
  ]);

  // Each change saves straight to production and survives a reload.
  await box.check();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await hour.selectOption('17');
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await page.getByRole('checkbox', { name: /Email it when no device/ }).check();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await expect(page.getByText('No device has notifications on, so reminders go by email.')).toBeVisible();
  await page.screenshot({ path: 'test-results/workout-reminders/settings.png' });
  await openEditor(page);
  await expect(page.getByRole('checkbox', { name: /Workout-day reminders/ })).toBeChecked();
  await expect(page.getByLabel('Reminder send hour')).toHaveValue('17');
  await expect(page.getByRole('checkbox', { name: /Email it when no device/ })).toBeChecked();
  expect(await settings(request)).toMatchObject({ workoutReminders: true, reminderHour: 17, emailFallback: true });

  // Issue #410: marking a habitual ticker with their quiet days also saves straight away.
  const ticker = page.getByRole('checkbox', { name: /Habitual ticker/ });
  await expect(ticker).not.toBeChecked();
  await expect(page.getByLabel('Quiet days')).toHaveValue('4');
  await ticker.check();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await page.getByLabel('Quiet days').selectOption('6');
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await openEditor(page);
  await expect(page.getByRole('checkbox', { name: /Habitual ticker/ })).toBeChecked();
  await expect(page.getByLabel('Quiet days')).toHaveValue('6');
  expect(await settings(request)).toMatchObject({ workoutReminders: true, reminderHour: 17, habitualTicker: true, quietDays: 6 });

  // An hour outside 05:00-20:00 is refused.
  const refused = await request.post(`${coachOs}/api/client-reminders?email=${encodeURIComponent(email)}`, { headers: { Origin: coachOs }, data: { workoutReminders: true, reminderHour: 21 } });
  expect(refused.status()).toBe(400);

  // The client's dashboard reports their zone; an unknown zone is refused.
  const asClient = `impersonate=${encodeURIComponent(email)}`;
  const zone = await request.post(`${app}/api/push/time-zone?${asClient}`, { headers: { Origin: app }, data: { timeZone: 'Asia/Tokyo' } });
  expect(zone.status(), await zone.text()).toBe(200);
  const bogus = await request.post(`${app}/api/push/time-zone?${asClient}`, { headers: { Origin: app }, data: { timeZone: 'Mars/Olympus_Mons' } });
  expect(bogus.status()).toBe(400);
  expect(await settings(request)).toMatchObject({ timeZone: 'Asia/Tokyo' });
  await openEditor(page);
  await expect(page.getByText(/to 9:00 pm, Asia\/Tokyo time\./)).toBeVisible();
});

test.describe('in Tokyo', () => {
  test.use({ timezoneId: 'Asia/Tokyo' });

  test('the dashboard reports the browser zone once a day, and never while impersonating', async ({ page }) => {
    const reported: unknown[] = [];
    await page.route(url => new URL(url).pathname === '/api/push/time-zone', async (route) => {
      reported.push(route.request().postDataJSON());
      await route.fulfill({ json: { ok: true } });
    });

    await page.goto(`${app}/dashboard?impersonate=${encodeURIComponent(email)}`);
    await page.waitForLoadState('load');
    await page.goto(`${app}/dashboard`);
    await expect.poll(() => reported).toEqual([{ timeZone: 'Asia/Tokyo' }]);
    await page.reload();
    await page.waitForLoadState('load');
    expect(reported).toEqual([{ timeZone: 'Asia/Tokyo' }]);
  });
});
