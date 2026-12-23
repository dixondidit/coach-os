import { DatabaseSync } from 'node:sqlite';
import { expect, test } from './support/react-browser-test';
import { localD1File } from './support/d1-migrations.mjs';

const email = 'schedule@example.com';
const client = 'Avery Schedule';
const worker = 'http://127.0.0.1:4323';
test.use({
  timezoneId: 'Europe/London', locale: 'en-GB',
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

function fixtureDatabases() {
  const path = process.env.COACH_OS_DB_PATH!;
  expect(path).toContain('.e2e-state');
  const db = new DatabaseSync(localD1File('.e2e-state/d1'));
  db.exec('PRAGMA busy_timeout = 5000');
  return [db, new DatabaseSync(path)] as const;
}

test.beforeEach(() => {
  // Register a client in both apps without publishing a workout plan.
  for (const db of fixtureDatabases()) {
    db.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'active')").run(email, client);
    db.close();
  }
});

test.afterEach(() => {
  const [db, local] = fixtureDatabases();
  for (const table of ['session_appointment_calls', 'session_appointment_requests', 'session_appointments', 'live_sessions']) {
    db.prepare(`DELETE FROM ${table} WHERE client_email = ?`).run(email);
  }
  for (const store of [db, local]) {
    store.prepare('DELETE FROM clients WHERE email = ?').run(email);
    store.close();
  }
});

test('coach books a weekly series, preserves a single move and the client sees only current sessions in local time', async ({ page, context }) => {
  test.setTimeout(100_000);
  // First three Sundays of next March. Chicago springs forward on the second,
  // while London remains on GMT throughout these appointments.
  const march = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 2, 1));
  march.setUTCDate(1 + (7 - march.getUTCDay()) % 7);
  const date = march.toISOString().slice(0, 10);

  await page.goto('/');
  await page.getByRole('navigation', { name: 'Coach OS' }).getByRole('link', { name: 'Schedule', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(page.getByText('No sessions')).toHaveCount(7);
  await page.getByRole('button', { name: 'New session' }).click();
  await dialog.getByLabel('Client').selectOption(email);
  await dialog.getByLabel('Date', { exact: true }).fill(date);
  await expect(dialog.getByLabel('Time zone')).toHaveValue('America/Chicago');
  await dialog.getByLabel('Start time').fill('09:00');
  await dialog.getByLabel('Duration').fill('45');
  await dialog.getByLabel('Repeat').selectOption('weekly');
  await dialog.getByLabel('Sessions (2 to 52)').fill('3');

  await page.screenshot({ path: 'test-results/playwright/appointment-dialog.png', style: 'astro-dev-toolbar { display: none; }' });

  // Drop the first successful response. The retry must acknowledge the same booking.
  await page.route('**/api/appointments', async route => {
    const response = await route.fetch();
    expect(response.status(), await response.text()).toBe(200);
    await route.abort('connectionfailed');
  }, { times: 1 });
  await dialog.getByRole('button', { name: 'Book session' }).click();
  await expect(dialog.getByRole('alert')).toContainText('Could not confirm');
  await dialog.getByRole('button', { name: 'Book session' }).click();
  await expect(page.getByText('Weekly · 1 of 3')).toHaveCount(1);
  await expect(page.getByText('45 min')).toBeVisible();

  await page.getByRole('button', { name: 'New session' }).click();
  await dialog.getByLabel('Client').selectOption(email);
  await dialog.getByRole('button', { name: 'Book session' }).click();
  await expect(dialog.getByRole('alert')).toContainText(`Conflict with ${client}`);
  await dialog.getByLabel('Start time').fill('12:00');
  await dialog.getByRole('button', { name: 'Book session' }).click();
  await expect(page.getByText('One-off')).toBeVisible();
  const once = page.getByRole('listitem').filter({ hasText: 'One-off' });
  await once.getByRole('button', { name: 'Cancel' }).click();
  await dialog.getByRole('button', { name: 'Cancel session' }).click();
  await expect(once).toContainText('Cancelled');

  const nextWeek = page.getByRole('button', { name: 'Next week' });
  await nextWeek.click();
  await expect(page.getByText('Weekly · 2 of 3')).toBeVisible();
  await page.getByRole('button', { name: 'Move' }).click();
  await expect(dialog.getByLabel('Time zone')).toHaveValue('America/Chicago');
  await dialog.getByLabel('Start time').fill('10:00');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/2 of 3 · Moved/)).toBeVisible();
  await page.getByRole('button', { name: 'Previous week' }).click();
  await expect(page.getByText('Weekly · 1 of 3')).toBeVisible();
  await page.getByRole('button', { name: 'Move' }).click();
  await dialog.getByLabel('Apply to').selectOption('future');
  await dialog.getByLabel('Start time').fill('11:00');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('time').first()).toContainText('11:00');
  await page.screenshot({ path: 'test-results/playwright/appointment-week.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  const upcoming = page.getByRole('region', { name: 'Upcoming sessions' });
  await page.goto('/');
  await expect(upcoming).toContainText(client);
  await expect(upcoming.locator('time')).toHaveCount(3);
  await expect(upcoming.locator('time').first()).toContainText('11:00');
  await page.screenshot({ path: 'test-results/playwright/appointment-today.png', style: 'astro-dev-toolbar { display: none; }' });
  await page.locator('.today-client-name').filter({ hasText: client }).click();
  await expect(page.getByRole('region', { name: 'Session agenda' })).toBeVisible();
  await expect(upcoming.locator('time')).toHaveCount(2);
  await expect(upcoming.locator('time').nth(1)).toContainText('10:00');

  await page.screenshot({ path: 'test-results/playwright/appointment-cockpit.png', style: 'astro-dev-toolbar { display: none; }' });

  // Client reads go directly to the Worker. Make the coach app unreachable.
  await context.addCookies([{ name: 'coach-os-mock-email', value: email, url: worker }]);
  await page.route('http://127.0.0.1:4322/**', route => route.abort());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${worker}/dashboard`);
  await expect(page.getByText('No workouts published yet.')).toBeVisible();
  const next = page.getByRole('link', { name: /Next session/ });
  await expect(next).toContainText('Europe/London');
  await expect(next).toContainText('17:00');
  await next.click();
  await expect(upcoming.locator('time')).toHaveCount(3);
  for (const [index, hour] of ['17:00', '15:00', '16:00'].entries()) {
    await expect(upcoming.locator('time').nth(index)).toContainText(hour);
  }
  await expect(upcoming).toContainText('Europe/London');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/playwright/appointment-client.png', style: 'astro-dev-toolbar { display: none; }' });
  expect((await context.request.get(`${worker}/api/admin/appointments`)).status()).toBe(401);
  const endpoint = `${worker}/api/communication/appointments`;
  const { appointments } = await (await context.request.get(endpoint)).json();
  expect((await (await context.request.get(`${endpoint}?id=${appointments[0].id}`)).json()).appointment).toEqual(appointments[0]);
  await context.addCookies([{ name: 'coach-os-mock-email', value: 'coach@example.com', url: worker }]);
  expect((await context.request.get(`${endpoint}?id=${appointments[0].id}`)).status()).toBe(404);
  expect((await (await context.request.get(`${endpoint}?email=${email}`)).json()).appointments).toEqual([]);
});

test('client dashboard preview and coach confirmation share the migrated D1 occurrence', async ({ page, context }) => {
  const [db, local] = fixtureDatabases();
  const id = crypto.randomUUID();
  const start = Math.floor(Date.now() / 1000) + 300;
  db.prepare(`INSERT INTO session_appointments (id, client_email, starts_at, ends_at, time_zone, status, series_index, series_length)
    VALUES (?, ?, ?, ?, 'UTC', 'scheduled', 0, 1)`).run(id, email, start, start + 3000);
  db.close();
  local.close();
  const cockpit = await context.newPage();
  await cockpit.goto('/');
  await cockpit.locator('.today-client-name').filter({ hasText: client }).click();
  await expect(cockpit.getByRole('button', { name: /Start .* appointment/ })).toBeVisible();
  await context.addCookies([{ name: 'coach-os-mock-email', value: email, url: worker }]);
  await page.goto(`${worker}/dashboard`);
  await page.getByRole('button', { name: 'Join', exact: true }).click();
  const preview = page.getByLabel('Private camera preview');
  await expect.poll(() => preview.evaluate((el: HTMLVideoElement) => !el.paused && el.currentTime > 0)).toBe(true);
  const coach = 'http://127.0.0.1:4322';
  const { request } = context;
  const waiting = cockpit.getByText('Client waiting', { exact: true });
  await expect(cockpit.locator('.live-pane').getByText('Client waiting')).toBeVisible();
  await expect(cockpit.getByRole('region', { name: 'Upcoming sessions' })).toContainText('Client waiting');
  await page.getByRole('button', { name: 'Leave', exact: true }).click();
  await expect(waiting).toHaveCount(0);

  // Exercise the actual proxy and Worker with the HTTP provider fixture.
  // No SDK connects to the network with these synthetic tokens.
  const appointment = { id, revision: 1 };
  const headers = { Origin: coach };
  const response = await request.post(`${coach}/api/live-sessions`, { headers, data: { email, appointment } });
  expect(response.status(), await response.text()).toBe(201);
  const { session } = await response.json();
  const clientConfirm = await request.patch(`${worker}/api/admin/live-sessions`, {
    headers: { Origin: worker }, data: { sessionId: session.id },
  });
  expect(clientConfirm.status()).toBe(401);
  const confirm = await request.patch(`${coach}/api/live-sessions`, { headers, data: { sessionId: session.id } });
  expect(confirm.status(), await confirm.text()).toBe(200);
  const enter = await request.post(`${worker}/api/communication/live-sessions/wait`, {
    headers: { Origin: worker }, data: { ...appointment, action: 'enter', waitId: crypto.randomUUID() },
  });
  expect(await enter.json()).toMatchObject({ sessionId: session.id, token: 'test-participant' });
});
