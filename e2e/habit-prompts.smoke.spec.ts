import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { openClientEditor } from './support/today-client-editor';

// Issue #409: Coach turns habit prompts on per client, each on a set of
// weekdays, from their Coach OS client page, and the delivery log names them.
// The weekly check-in's notification opens the dashboard's messages page on a
// new message to Coach. The cron's choice is covered by e2e/habit-prompts.test.ts.

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const email = 'e2e-habit-prompts@example.com';
const name = 'Habit Client';

test.use({ viewport: { width: 1280, height: 900 } });

/** Runs SQL against the browser-test production D1. */
function production(sql: string) {
  const root = process.cwd();
  execFileSync(path.join(root, 'node_modules/.bin/wrangler'), [
    'd1', 'execute', 'coach-os-db', '--local', '--config', 'wrangler.example.toml', '--persist-to', path.join(root, '.e2e-state/d1'), '--command', sql,
  ], { cwd: root, env: { ...process.env, WRANGLER_LOG: 'error' }, stdio: 'ignore' });
}

/** The client in production's registry and Coach OS's mirror, with no habits and one past check-in reminder. */
function registerClient() {
  production(`INSERT OR IGNORE INTO clients (email, name, status) VALUES ('${email}', '${name}', 'active');
    DELETE FROM client_habits WHERE client_email = '${email}';
    DELETE FROM client_reminders WHERE client_email = '${email}';
    INSERT INTO client_reminders (client_email, local_date, kind, claimed_at, outcome, sent, refused, unknown) VALUES
      ('${email}', '2026-11-08', 'check-in', ${Date.UTC(2026, 10, 8, 13)}, 'sent', 1, 0, 0);`);
  const mirror = new DatabaseSync(path.join(process.cwd(), '.e2e-state/coach.db'));
  try { mirror.prepare("INSERT OR IGNORE INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', 0)").run(email, name); }
  finally { mirror.close(); }
}

async function openEditor(page: Page) {
  await openClientEditor(page, coachOs, name);
  await expect(page.getByRole('checkbox', { name: /Daily CARs/ })).toBeEnabled();
}

async function habits(request: APIRequestContext) {
  const response = await request.get(`${coachOs}/api/client-habits?email=${encodeURIComponent(email)}`);
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

const days = (page: Page, label: string) => page.getByRole('group', { name: `${label} days` });
const saved = (page: Page) => expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();

test('Coach turns habit prompts on with their days, and the log names them', async ({ page, request }) => {
  registerClient();
  await openEditor(page);

  // Every habit starts off, each showing its preset lock-screen text.
  for (const label of ['Daily CARs', 'Weekly check-in', 'PAILs/RAILs', 'Squat practice']) {
    await expect(page.getByRole('checkbox', { name: new RegExp(label) })).not.toBeChecked();
  }
  await expect(page.getByText('"How did this week go?", opens a new message to you')).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: /^2026-11-08 · Weekly check-in · / })).toHaveText(/Sent to 1 device$/);

  // CARs turn on every day and the check-in on Sunday, as the menu says.
  await page.getByRole('checkbox', { name: /Daily CARs/ }).check();
  await saved(page);
  await expect(days(page, 'Daily CARs').getByRole('button', { pressed: true })).toHaveCount(7);
  await page.getByRole('checkbox', { name: /Weekly check-in/ }).check();
  await saved(page);
  await expect(days(page, 'Weekly check-in').getByRole('button', { pressed: true })).toHaveText(['Sun']);

  // Squat practice has no default: it waits for Coach to pick, and saves nothing until then.
  await page.getByRole('checkbox', { name: /Squat practice/ }).check();
  await expect(page.getByText('Pick the days to send it.')).toBeVisible();
  expect((await habits(request)).squat).toEqual([]);
  await days(page, 'Squat practice').getByRole('button', { name: 'Monday' }).click();
  await saved(page);
  await days(page, 'Squat practice').getByRole('button', { name: 'Thursday' }).click();
  await saved(page);

  // Unpressing a day narrows CARs; the last day off turns the check-in off.
  await days(page, 'Daily CARs').getByRole('button', { name: 'Saturday' }).click();
  await saved(page);
  await days(page, 'Weekly check-in').getByRole('button', { name: 'Sunday' }).click();
  await saved(page);
  await expect(page.getByRole('checkbox', { name: /Weekly check-in/ })).not.toBeChecked();
  await page.screenshot({ path: 'test-results/habit-prompts/settings.png' });

  expect(await habits(request)).toEqual({ cars: [0, 1, 2, 3, 4, 5], 'check-in': [], 'pails-rails': [], squat: [1, 4] });
  await openEditor(page);
  await expect(page.getByRole('checkbox', { name: /Squat practice/ })).toBeChecked();
  await expect(days(page, 'Squat practice').getByRole('button', { pressed: true })).toHaveText(['Mon', 'Thu']);

  // Unchecking turns a habit off; a habit off the menu or a weekday past Saturday is refused.
  await page.getByRole('checkbox', { name: /Daily CARs/ }).uncheck();
  await saved(page);
  expect((await habits(request)).cars).toEqual([]);
  const post = (data: unknown) => request.post(`${coachOs}/api/client-habits?email=${encodeURIComponent(email)}`, { headers: { Origin: coachOs }, data });
  expect((await post({ habit: 'journal', weekdays: [1] })).status()).toBe(400);
  expect((await post({ habit: 'cars', weekdays: [7] })).status()).toBe(400);
});

test('the weekly check-in opens the messages page on a new message to Coach, ready to type', async ({ page }) => {
  registerClient();
  await page.goto(`${app}/dashboard/messages?compose=1&impersonate=${encodeURIComponent(email)}`);
  await expect(page.getByRole('heading', { name: 'New message', exact: true })).toBeVisible();
  await expect(page.getByLabel('Message Coach', { exact: true })).toBeFocused();
  // The query is dropped once read, so next week's tap reloads this window rather than only focusing it.
  expect(new URL(page.url()).searchParams.has('compose')).toBe(false);
  expect(new URL(page.url()).searchParams.get('impersonate')).toBe(email);
  await page.screenshot({ path: 'test-results/habit-prompts/check-in.png' });

  // Without the link's query, the page opens as before, with nothing focused.
  await page.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(email)}`);
  await expect(page.getByRole('heading', { name: 'New message', exact: true })).toBeVisible();
  await expect(page.getByLabel('Message Coach', { exact: true })).not.toBeFocused();
});
