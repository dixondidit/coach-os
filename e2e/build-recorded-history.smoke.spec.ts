import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from './support/react-browser-test';

/**
 * Recorded history in Build (#532). The spec seeds a client's Logged Sets and
 * Completion Marks in the mirror, relative to today, and checks the canvas
 * row's "Last …" line, the History panel's Last logged strip and Recorded
 * band, and the same line in the Reuse a workout preview. Drag, edit and
 * copy keep their own coverage in plan-builder and workout-reuse specs.
 */

// Build names the year from the browser's date; read it on Coach's calendar, as the spec does.
test.use({ timezoneId: 'America/Chicago' });

const client = { email: 'issue-532-e2e@example.com', name: 'Rae Recorded' };
// The Seed workout in the disposable production plan (e2e/run.mjs) is this client's.
const reuseClient = 'coach@example.com';
const weekStart = '2026-08-31';

const prescribe = (name: string) => ({ kind: 'prescription' as const, name, perRound: [{ reps: '8', load: '25#', rpe: '' }], uniform: true, notes: '' });

function addDays(key: string, days: number) {
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** As Build writes a date: "Nov 24", with the year when it is not today's. */
const monthDay = (key: string, today: string) => new Date(`${key}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(key.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }), timeZone: 'UTC' });

test('Build shows what the client last recorded on the row, in History, and in the reuse preview', async ({ page, request }) => {
  mkdirSync('test-results/playwright', { recursive: true });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const lastWeek = addDays(today, -7);
  const twoWeeks = addDays(today, -14);
  // Inside the year Build reads, and outside every window the Today and Cockpit specs draw for the shared client.
  const longAgo = addDays(today, -150);

  const databasePath = process.env.COACH_OS_DB_PATH!;
  expect(databasePath).toContain('.e2e-state');
  const local = new DatabaseSync(databasePath);
  local.prepare("INSERT INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', 51) ON CONFLICT(email) DO UPDATE SET name = excluded.name, status = 'active'").run(client.email, client.name);
  for (const email of [client.email, reuseClient]) {
    local.prepare("DELETE FROM workout_checks WHERE client_email = ? AND occurrence_key LIKE 'issue-532-%'").run(email);
    local.prepare("DELETE FROM logged_sets WHERE client_email = ? AND occurrence_key LIKE 'issue-532-%'").run(email);
  }
  local.prepare('DELETE FROM history WHERE client_email = ?').run(client.email);
  const tick = local.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, ?, ?, 1, ?, '2030-01-02T18:00:00.000Z')");
  const log = local.prepare("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, exercise_stable_id, exercise_name, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, '2030-01-02T18:00:00.000Z')");
  // Split Squat, logged per side last week and two weeks ago; the older date is also in prescribed history.
  for (const [date, right] of [[twoWeeks, 7], [lastWeek, 9]] as const) {
    for (const round of [1, 2]) {
      tick.run(client.email, date, `issue-532-split-${date}`, round, 'left', 'E2E Split Squat');
      log.run(client.email, date, `issue-532-split-${date}`, round, 'left', 25, 10, 'E2E Split Squat');
      tick.run(client.email, date, `issue-532-split-${date}`, round, 'right', 'E2E Split Squat');
      log.run(client.email, date, `issue-532-split-${date}`, round, 'right', 25, right, 'E2E Split Squat');
    }
  }
  // Cable Row was only ticked.
  for (const round of [1, 2, 3]) tick.run(client.email, lastWeek, 'issue-532-row', round, '', 'E2E Cable Row');
  const splitSquat = local.prepare("SELECT id FROM exercises WHERE name = 'E2E Split Squat'").get() as { id: number };
  local.prepare("INSERT INTO history (client_email, date, exercise_id, sets, reps, load, notes) VALUES (?, ?, ?, '2', '10', '25#', NULL)").run(client.email, twoWeeks, splitSquat.id);
  for (const round of [1, 2, 3]) log.run(reuseClient, longAgo, 'issue-532-reuse', round, '', 30, 8, 'E2E Split Squat');
  local.close();

  const draft = await request.post('/api/draft', {
    data: {
      email: client.email,
      weekStart,
      weekPlan: [{ date: weekStart, title: 'Recorded', nodes: [{ kind: 'group', rounds: 1, title: 'Main Work', children: [
        { kind: 'group', rounds: 2, children: [prescribe('E2E Split Squat')] },
        { kind: 'group', rounds: 3, children: [prescribe('E2E Cable Row')] },
        { kind: 'group', rounds: 3, children: [prescribe('E2E Ghost Curl')] },
      ] }] }],
      coachNotes: '',
    },
  });
  expect(draft.status(), await draft.text()).toBe(200);

  await page.setViewportSize({ width: 1440, height: 1100 });
  // The reuse preview shows the same line, as text: the drawer is modal, so it opens nothing.
  await page.goto(`/builder/${encodeURIComponent(reuseClient)}?view=build`);
  await page.getByRole('button', { name: 'Reuse workout' }).click();
  const drawer = page.getByRole('dialog', { name: 'Reuse a workout' });
  await drawer.getByPlaceholder('Exercise, workout name, or date').fill('E2E Split Squat');
  await expect(drawer.getByText(/^Last .*: 30 lb × 8, 8, 8$/)).toBeVisible();
  await expect(drawer.getByRole('button', { name: /Open history for/ })).toHaveCount(0);

  await page.goto(`/builder/${encodeURIComponent(client.email)}?view=build`);
  const mainWork = page.getByRole('region', { name: 'Main Work section' });
  await expect(mainWork).toBeVisible();

  // The row line: the latest date, Left and Right apart; ticked-only says so; nothing recorded adds nothing.
  const splitLine = mainWork.getByRole('button', { name: /^Last .*Open history for E2E Split Squat$/ });
  await expect(splitLine).toHaveText(`Last ${monthDay(lastWeek, today)}: L 25 lb × 10, 10 · R 25 lb × 9, 9`);
  await expect(mainWork.getByRole('button', { name: /Open history for E2E Cable Row$/ })).toHaveText(`✓ ${monthDay(lastWeek, today)}: 3 sets ticked (no numbers)`);
  await expect(mainWork.getByRole('button', { name: /Open history for E2E Ghost Curl$/ })).toHaveCount(0);
  await expect(mainWork).not.toContainText(/missed|skipped/i);

  // The line opens History, which returns focus to it on close.
  await splitLine.click();
  const panel = page.getByRole('region', { name: 'History for E2E Split Squat' }).first();
  await expect(panel).toBeVisible();
  const strip = panel.getByLabel('Last logged');
  await expect(strip).toContainText(`Last logged · ${monthDay(lastWeek, today)}`);
  await expect(strip).toContainText('L 25 lb × 10, 10 · R 25 lb × 9, 9');
  await expect(strip).toContainText('Mirror ');

  // Last week is recorded but not prescribed: its own card. Two weeks ago has both, Recorded beneath Prescribed.
  const recent = panel.getByLabel(`Recorded ${lastWeek}`);
  await expect(recent).toContainText('R1 25 × 9');
  const older = panel.getByLabel(`Recorded ${twoWeeks}`);
  await expect(older).toContainText('Left');
  await expect(older).toContainText('Right');
  await expect(older).toContainText('R2 25 × 7');
  await expect(panel).toContainText(`${twoWeeks} · Prescribed`);
  await expect(panel).not.toContainText(/missed|skipped|%/i);
  await page.screenshot({ path: 'test-results/playwright/build-recorded-history.png', fullPage: false });

  await panel.getByRole('button', { name: 'Close history for E2E Split Squat' }).click();
  await expect(splitLine).toBeFocused();

  // An edit still works with the line in the row.
  await mainWork.getByTitle('Expand grid').first().click();
  await mainWork.getByPlaceholder('Cues / notes…').first().fill('Slow lower');
  await expect(mainWork.getByText('Slow lower', { exact: true })).toBeVisible();
  await expect(splitLine).toBeVisible();
});
