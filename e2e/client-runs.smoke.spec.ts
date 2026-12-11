import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import { serviceIdentity } from './support/service-identity';
import { addDaysToKey, coachDay, weekStartOf } from '../tools/coach-os/src/lib/dateKeys';
import { formatTotalMiles, milesToMeters } from '../src/lib/clientRuns';

const TEST_TIME_ZONE = 'America/Chicago';
test.use({ timezoneId: TEST_TIME_ZONE });

const WORKER_ORIGIN = process.env.E2E_WORKER_ORIGIN || 'http://127.0.0.1:4324';
const CLIENT_ORIGIN = process.env.E2E_CLIENT_ORIGIN || 'http://127.0.0.1:4323';
const clientEmail = 'e2e-runner@example.com';
const clientName = 'Jordan Rivera';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter((file) => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

test('Logged Runs flow end-to-end across Coach OS and the client dashboard', async ({ page, request }) => {
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar { display: none !important; }';
    document.head.appendChild(style);
  }));
  mkdirSync('test-results/playwright', { recursive: true });

  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const monday = weekStartOf(today);
  const longRunDate = addDaysToKey(today, -6);
  // Pick distinct days inside Coach OS's Monday-to-Sunday week that are not today
  // or longRunDate (on Sunday, longRunDate falls on Monday). On Monday every other
  // day in the week is in the future, so restRunDate falls back to Tuesday.
  const weekDays = Array.from({ length: 7 }, (_, i) => addDaysToKey(monday, i));
  const restRunDate = weekDays.find((date) => date !== today && date !== longRunDate && date <= today)
    ?? weekDays.find((date) => date !== today && date !== longRunDate)!;
  const earlierWorkoutDate = weekDays.find((date) => date !== today && date !== restRunDate && date !== longRunDate)!;

  // Register synthetic client in both local mirror and production D1.
  const local = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  const d1 = openD1();
  const trainingPlan = [
    {
      date: today,
      title: 'Lower Strength',
      nodes: [
        {
          kind: 'group',
          rounds: 3,
          title: 'Main',
          children: [
            { kind: 'prescription', occurrenceId: 'occ-split-squat', name: 'Rear-Foot Elevated Split Squat', uniform: true, perRound: [{ reps: '8', load: '30#', rpe: '' }], notes: 'Controlled descent' },
            { kind: 'prescription', occurrenceId: 'occ-calf-raise', name: 'Single-Leg Calf Raise', uniform: true, perRound: [{ reps: '12', load: 'BW', rpe: '' }], notes: '' },
          ],
        },
      ],
    },
    {
      date: earlierWorkoutDate,
      title: 'Upper & Core',
      nodes: [
        { kind: 'prescription', occurrenceId: 'occ-row', name: 'Seated Cable Row', uniform: true, perRound: [{ reps: '10', load: '85#', rpe: '' }], notes: '' },
      ],
    },
  ];
  const planJson = JSON.stringify({ name: clientName, email: clientEmail, joined: '2026-01-01', trainingPlan });
  try {
    for (const db of [local, d1]) {
      db.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'active') ON CONFLICT(email) DO UPDATE SET name=excluded.name, status='active'").run(clientEmail, clientName);
      db.prepare('DELETE FROM client_runs WHERE client_email = ?').run(clientEmail);
    }
    local.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1) ON CONFLICT(email) DO UPDATE SET data=excluded.data').run(clientEmail, planJson);
    const stamp = new Date().toISOString();
    for (const db of [local, d1]) {
      db.prepare("INSERT OR REPLACE INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, 'occ-row', 1, '', 1, 'Seated Cable Row', ?)").run(clientEmail, earlierWorkoutDate, stamp);
      db.prepare("INSERT OR REPLACE INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, level, exercise_stable_id, exercise_name, changed_at) VALUES (?, ?, 'occ-row', 1, '', 85, 10, NULL, NULL, 'ex-row', 'Seated Cable Row', ?)").run(clientEmail, earlierWorkoutDate, stamp);
    }
  } finally {
    local.close();
    d1.close();
  }

  const savedPlan = await savePlanFixture(request, `${WORKER_ORIGIN}/api/admin/save-plan`, {
    headers: serviceHeaders,
    data: { email: clientEmail, data: planJson },
  });
  expect(savedPlan.status(), await savedPlan.text()).toBe(200);

  // Seed two earlier synthetic runs via the Worker admin API and mirror them via Coach OS flow below.
  const seedRuns = [
    {
      runDate: restRunDate,
      distanceMeters: milesToMeters(3.5),
      durationSeconds: 1890,
      avgHr: 148,
      maxHr: 162,
      avgCadence: 174,
      title: 'Recovery jog',
      clientNote: 'Kept it super easy on the trail.',
      sourceUrl: 'https://connect.garmin.com/modern/activity/99001122331',
    },
    {
      runDate: longRunDate,
      distanceMeters: milesToMeters(6.25),
      durationSeconds: 3480,
      avgHr: 158,
      maxHr: 175,
      avgCadence: 171,
      title: 'Long run',
      clientNote: 'Last two miles felt heavy; right calf slightly tight.',
      sourceUrl: 'https://connect.garmin.com/modern/activity/99001122332',
    },
  ];
  const localSync = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  try {
    for (const run of seedRuns) {
      const created = await request.post(`${WORKER_ORIGIN}/api/admin/runs?email=${encodeURIComponent(clientEmail)}`, {
        headers: serviceHeaders,
        data: run,
      });
      expect(created.status(), await created.text()).toBe(201);
      const { run: stored } = (await created.json()) as { run: any };
      localSync.prepare(`
        INSERT OR REPLACE INTO client_runs (id, client_email, run_date, distance_meters, duration_seconds, avg_hr, max_hr, avg_cadence, title, client_note, source, source_url, external_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        stored.id, stored.clientEmail, stored.runDate, stored.distanceMeters, stored.durationSeconds,
        stored.avgHr, stored.maxHr, stored.avgCadence, stored.title, stored.clientNote,
        stored.source, stored.sourceUrl, stored.externalId, stored.createdAt, stored.updatedAt,
      );
    }
  } finally {
    localSync.close();
  }

  // 1. Coach OS Cockpit: log today's run through the UI modal.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/builder/${encodeURIComponent(clientEmail)}`);
  await expect(page.getByRole('heading', { name: clientName })).toBeVisible();
  // Wait for client hydration and initial week ledger load before clicking.
  await expect(page.getByText(/live from production|local mirror/)).toBeVisible();
  await page.getByRole('button', { name: '+ Log run' }).click();

  const dialog = page.getByRole('dialog', { name: 'Log run' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Distance (mi)').fill('4.2');
  await dialog.getByLabel(/Duration/).fill('38:15');
  await expect(dialog.getByText('9:06/mi')).toBeVisible();
  await dialog.getByLabel('Avg HR (bpm)').fill('152');
  await dialog.getByLabel('Max HR (bpm)').fill('168');
  await dialog.getByLabel('Cadence (spm)').fill('176');
  await dialog.getByLabel(/Title/).fill('Easy aerobic');
  await dialog.getByLabel(/Garmin share link/).fill('https://connect.garmin.com/modern/activity/99001122333');
  await dialog.getByLabel(/Client note/).fill('Felt smooth, calf stayed quiet.');
  await page.screenshot({ path: 'test-results/playwright/coach-os-log-run-dialog.png' });

  await dialog.getByRole('button', { name: 'Save run' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Easy aerobic')).toBeVisible();
  await expect(page.getByText('4.2 mi · 38:15 · 9:06/mi · HR 152 avg / 168 max · 176 spm')).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/coach-os-cockpit-run.png' });

  // 2. Coach OS Today + Program Peek on the rest-day run.
  await page.goto('/');
  await expect(page.getByText('logged run')).toBeVisible();
  const restDot = page.locator(`a.today-dot[data-peek-email="${clientEmail}"][data-peek-date="${restRunDate}"]`);
  await expect(restDot).toBeVisible();
  await restDot.click();
  const peek = page.getByRole('dialog', { name: clientName });
  await expect(peek).toBeVisible();
  await expect(peek.getByText('Recovery jog')).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/coach-os-today-peek-run.png' });
  await peek.getByRole('button', { name: 'Close' }).click();

  // Both Progress views count only runs on or before today; on Monday restRunDate
  // falls on Tuesday (tomorrow), so Progress shows 2 runs instead of 3.
  const progressRuns = [{ runDate: today, distanceMeters: milesToMeters(4.2) }, ...seedRuns]
    .filter((run) => run.runDate <= today);
  const expectedProgressSummary = `${progressRuns.length} ${progressRuns.length === 1 ? 'run' : 'runs'} · ${formatTotalMiles(progressRuns)}`;

  // 3. Coach OS Progress view with Runs table.
  await page.goto(`/builder/${encodeURIComponent(clientEmail)}?view=progress`);
  await expect(page.getByRole('heading', { name: /Runs/ })).toBeVisible();
  await expect(page.getByText(`${expectedProgressSummary} in the last 12 weeks`)).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/coach-os-progress-runs.png', fullPage: true });

  // 4. Client Dashboard (mobile viewport): Workout day with logged run.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${CLIENT_ORIGIN}/dashboard?impersonate=${encodeURIComponent(clientEmail)}&date=${today}`);
  await expect(page.getByRole('heading', { name: 'Lower Strength' })).toBeVisible();
  await expect(page.getByText('Easy aerobic', { exact: true })).toBeVisible();
  await expect(page.getByText('4.2 mi · 38:15 · 9:06/mi', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/client-dashboard-workout-run.png' });

  // 5. Client Dashboard (mobile viewport): Rest day with logged run.
  await page.goto(`${CLIENT_ORIGIN}/dashboard?impersonate=${encodeURIComponent(clientEmail)}&date=${restRunDate}`);
  await expect(page.getByRole('heading', { name: 'Recovery jog' })).toBeVisible();
  await expect(page.getByText('3.5 mi · 31:30 · 9:00/mi', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/client-dashboard-rest-day-run.png' });

  // 6. Client Dashboard (mobile viewport): Progress tab with Runs section.
  await page.goto(`${CLIENT_ORIGIN}/dashboard/progress?impersonate=${encodeURIComponent(clientEmail)}`);
  await expect(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  await expect(page.getByText(expectedProgressSummary, { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/client-dashboard-progress-runs.png', fullPage: true });
});

test('Garmin bookmarklet page installs bookmarklet and imports a pre-filled run with duplicate detection', async ({ page }) => {
  const local = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  const d1 = openD1();
  try {
    for (const db of [local, d1]) {
      db.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'active') ON CONFLICT(email) DO UPDATE SET name=excluded.name, status='active'").run(clientEmail, clientName);
      db.prepare('DELETE FROM client_runs WHERE client_email = ?').run(clientEmail);
    }
  } finally {
    local.close();
    d1.close();
  }

  // 1. Setup view without hash exposes draggable javascript: bookmarklet.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/runs/import');
  await expect(page.getByRole('heading', { name: 'Garmin Connect bookmarklet' })).toBeVisible();
  const pill = page.locator('a[data-bookmarklet-link]');
  await expect(pill).toHaveText('Log Garmin Run');
  const href = await pill.getAttribute('href');
  expect(href).toBeTruthy();
  expect(href!.startsWith('javascript:')).toBe(true);
  expect(href!.includes('#')).toBe(false);

  // 2. Opening /runs/import with bookmarklet hash pre-fills fields, strips hash, and saves.
  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const params = new URLSearchParams({
    d: today,
    m: String(milesToMeters(5.1)),
    s: '2754',
    hr: '154',
    mhr: '171',
    cad: '176',
    t: 'Morning Tempo',
    u: 'https://connect.garmin.com/modern/activity/99001122444',
  });
  await page.goto(`/runs/import#${params.toString()}`);
  await expect(page.getByRole('heading', { name: 'Review and save run' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('');
  await expect(page.getByLabel('Distance (mi)')).toHaveValue('5.1');
  await expect(page.getByLabel(/Duration/)).toHaveValue('45:54');
  await expect(page.getByText('9:00/mi')).toBeVisible();
  await expect(page.getByLabel('Avg HR (bpm)')).toHaveValue('154');
  await expect(page.getByLabel('Max HR (bpm)')).toHaveValue('171');
  await expect(page.getByLabel('Cadence (spm)')).toHaveValue('176');
  await expect(page.getByLabel(/Title/)).toHaveValue('Morning Tempo');

  await page.getByRole('combobox', { name: 'Client' }).selectOption(clientEmail);
  await page.getByLabel(/Client note/).fill('Felt strong on the hills.');
  const saveRunButton = page.getByRole('button', { name: 'Save run' });
  await expect(saveRunButton).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await saveRunButton.click();

  await expect(page.getByText('Saved to Coach OS')).toBeVisible();
  await expect(page.getByText('5.1 mi · 45:54 · 9:00/mi · HR 154 avg / 171 max · 176 spm')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Cockpit →' })).toHaveAttribute(
    'href',
    `/builder/${encodeURIComponent(clientEmail)}?date=${today}`,
  );

  // 3. Re-opening the same Garmin activity warns immediately and remembers the last client.
  await page.goto(`/runs/import#${params.toString()}`);
  await expect(page.getByRole('combobox', { name: 'Client' })).toHaveValue(clientEmail);
  await expect(page.getByText(/This Garmin activity is already logged/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save run' })).toBeDisabled();
});
