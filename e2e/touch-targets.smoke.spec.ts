import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import { serviceIdentity } from './support/service-identity';
import { addDaysToKey, coachDay } from '../tools/coach-os/src/lib/dateKeys';

const TEST_TIME_ZONE = 'America/Chicago';

/**
 * Tap targets at phone width (#524 L4): the small controls in the client's
 * workout and Progress pages and in Coach OS's Today board, Cockpit agenda and
 * Session Review closeout each take a 44 px tap in both directions, without
 * one control's area covering its neighbour's. A tap area is measured from
 * what the browser hits (`elementFromPoint`), so a hit area grown past the
 * visible glyph counts and an overlapped one does not.
 */
test.use({ viewport: { width: 375, height: 812 }, timezoneId: TEST_TIME_ZONE, serviceWorkers: 'block' });

const TARGET = 44;
const app = 'http://127.0.0.1:4323';
const coachOs = 'http://127.0.0.1:4322';
const run = Date.now().toString(36);

/** How far a tap from the control's centre still lands on it, left to right and top to bottom, in CSS px. */
function tapArea(control: Locator) {
  return control.evaluate((element) => {
    // Centred in the window, clear of the sticky header and phone bar. Every try, since content loading above can move it.
    element.scrollIntoView({ block: 'center' });
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const lands = (atX: number, atY: number) => {
      const hit = document.elementFromPoint(atX, atY);
      return !!hit && element.contains(hit);
    };
    const step = 0.25;
    const reach = (dx: number, dy: number) => {
      let distance = 0;
      while (distance < 80 && lands(x + dx * (distance + step), y + dy * (distance + step))) distance += step;
      return distance;
    };
    return { width: reach(-1, 0) + reach(1, 0), height: reach(0, -1) + reach(0, 1) };
  });
}

/** Each control takes a 44 px tap both ways. Measures them all before failing, so a failure lists every size. */
async function expectTappable(page: Page, controls: Record<string, Locator>) {
  const sizes: Record<string, { width: number; height: number }> = {};
  for (const [name, control] of Object.entries(controls)) {
    await control.waitFor();
    // A page still settling (an island rendering, a font arriving) gets a few seconds before its size counts.
    let size = await tapArea(control);
    for (let tries = 0; tries < 12 && Math.min(size.width, size.height) < TARGET - 0.5; tries += 1) {
      await page.waitForTimeout(250);
      size = await tapArea(control);
    }
    sizes[name] = size;
  }
  console.log(`tap areas at ${page.viewportSize()?.width} px:`, JSON.stringify(sizes));
  for (const [name, size] of Object.entries(sizes)) {
    expect.soft(size.width, `${name} width`).toBeGreaterThanOrEqual(TARGET - 0.5);
    expect.soft(size.height, `${name} height`).toBeGreaterThanOrEqual(TARGET - 0.5);
  }
}

const hideToolbar = () => document.addEventListener('DOMContentLoaded', () => {
  const style = document.createElement('style');
  style.textContent = 'astro-dev-toolbar { display: none !important; }';
  document.head.appendChild(style);
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(hideToolbar);
});

// --- The client's dashboard -------------------------------------------------

const client = `touch-targets-${run}@example.com`;
// Today in the browser's zone (Coach's), whatever zone this runner is in.
const todayKey = coachDay(new Date(), TEST_TIME_ZONE);
/** Another day of this dashboard week (Sunday to Saturday), so today shows unselected. */
const otherDayThisWeek = addDaysToKey(todayKey, new Date(`${todayKey}T12:00:00Z`).getUTCDay() === 0 ? 1 : -1);
const twoWeeksOn = addDaysToKey(todayKey, 14);

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter((file) => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]), { timeout: 5_000 });
}

const prescription = (name: string, date: string) => ({
  kind: 'prescription', occurrenceId: `occurrence:touch:${name}:${date}`, exerciseStableId: `e2e-touch-${name}`, name,
  perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '',
});
// A one-pass section and a counted three-round circuit, every day the spec opens.
const workout = (date: string) => ({
  date, title: 'Touch Targets',
  nodes: [
    { kind: 'group', title: 'Warm-up', rounds: 1, children: [prescription('Cat Cow', date)] },
    { kind: 'group', title: 'Strength circuit', rounds: 3, children: [prescription('Goblet Squat', date), prescription('Push-up', date)] },
  ],
});

async function openWorkout(page: Page, date: string) {
  await page.goto(`${app}/dashboard?impersonate=${encodeURIComponent(client)}&date=${date}`);
  await page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return node && !node.hasAttribute('ssr'); });
}

test('the workout and Progress controls take a 44 px tap at 375 px', async ({ page, request }) => {
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
    data: { email: client, data: JSON.stringify({ name: 'Touch Targets', email: client, joined: '2026-01-01', trainingPlan: [todayKey, otherDayThisWeek, twoWeeksOn].map(workout) }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  const db = openD1();
  try {
    for (const [index, name] of ['Goblet Squat', 'Push-up', 'Seated Row'].entries()) {
      db.prepare("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, exercise_stable_id, exercise_name, changed_at) VALUES (?, ?, ?, 1, '', 30, 10, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(client, addDaysToKey(todayKey, -1 - index), `occurrence:touch:${name}:log`, `e2e-touch-${name}`, name, new Date().toISOString());
      db.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, 1, '', 1, ?, ?) ON CONFLICT DO NOTHING")
        .run(client, addDaysToKey(todayKey, -1 - index), `occurrence:touch:${name}:log`, name, new Date().toISOString());
    }
  } finally { db.close(); }

  // Another week: the Today button takes you back.
  await openWorkout(page, twoWeeksOn);
  const today = page.getByRole('button', { name: 'Today', exact: true });
  await expect(today).toBeVisible();
  await expectTappable(page, {
    'Previous week': page.getByRole('button', { name: 'Previous Week' }),
    'Today button': today,
    'Next week': page.getByRole('button', { name: 'Next Week' }),
  });

  // This week, another day selected: today's date keeps the stronger control edge.
  await openWorkout(page, otherDayThisWeek);
  const todayDate = page.getByRole('button', { name: /, today/ }).locator('span').nth(1);
  await expect.soft(todayDate).toHaveCSS('border-top-color', 'rgb(139, 143, 149)');

  // Each open section's header button, beside its round tracker. One section is open at a time.
  const warmUp = page.getByRole('region', { name: 'Warm-up' });
  await expect(warmUp.locator('[data-section-header]')).toHaveAttribute('aria-expanded', 'true');
  await expectTappable(page, {
    'Warm-up toggle': warmUp.locator('[data-section-header]'),
    'Warm-up Done': warmUp.getByRole('button', { name: 'Done', exact: true }).first(),
  });
  await page.locator('[data-section-header][aria-expanded="false"]').click();
  const circuit = page.getByRole('region', { name: 'Strength circuit' });
  await expectTappable(page, {
    'Circuit toggle': circuit.locator('[data-section-header]'),
    'Circuit round 1': circuit.getByRole('group', { name: 'Rounds' }).getByRole('button').first(),
    'Circuit round 3': circuit.getByRole('group', { name: 'Rounds' }).getByRole('button').last(),
  });
  await page.screenshot({ path: 'test-results/playwright/touch-targets-workout-375.png', fullPage: true });

  // Progress: segmented switch, sort controls, and each logged exercise's row.
  await page.goto(`${app}/dashboard/progress?impersonate=${encodeURIComponent(client)}`);
  await page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="ClientProgressView"]'); return node && !node.hasAttribute('ssr'); });
  const switcher = page.getByRole('group', { name: 'Progress view' });
  await expectTappable(page, {
    'Progress Highlights tab': switcher.getByRole('button', { name: 'Highlights' }),
    'Progress Exercises tab': switcher.getByRole('button', { name: 'Exercises (3)' }),
  });
  await switcher.getByRole('button', { name: 'Exercises (3)' }).click();
  const sortGroup = page.getByRole('group', { name: 'Sort exercises' });
  await expect(sortGroup.getByRole('button', { name: 'Recent' })).toHaveAttribute('aria-pressed', 'true');
  await expectTappable(page, {
    'Progress sort Recent': sortGroup.getByRole('button', { name: 'Recent' }),
    'Progress sort A–Z': sortGroup.getByRole('button', { name: 'A–Z' }),
  });
  const rows = page.getByRole('region', { name: "Exercises you've logged" }).getByRole('list').getByRole('button');
  await expect(rows).toHaveCount(3);
  await expectTappable(page, Object.fromEntries((await rows.all()).map((row, index) => [`Progress row ${index + 1}`, row])));
  await page.screenshot({ path: 'test-results/playwright/touch-targets-progress-375.png', fullPage: true });
});

// --- Coach OS ---------------------------------------------------------------

function coachDb() {
  const databasePath = process.env.COACH_OS_DB_PATH!;
  expect(databasePath).toContain('.e2e-state');
  return new DatabaseSync(databasePath);
}

async function write(request: APIRequestContext, route: string, data: Record<string, unknown>) {
  const response = await request.post(`${coachOs}${route}`, { headers: { Origin: coachOs }, data });
  expect(response.ok(), `${route} answered ${response.status()}`).toBe(true);
  return response.json();
}

async function hydrated(page: Page) {
  await page.waitForFunction(() => {
    const selector = document.querySelector('select[aria-label="Switch client workspace"]');
    return selector?.closest('astro-island') && !selector.closest('astro-island')?.hasAttribute('ssr');
  });
}

test('the Today board dots, agenda shortcuts and closeout actions take a 44 px tap at 375 px, and the live note is 16 px', async ({ page, request }) => {
  const email = `touch-coach-${run}@example.com`;
  const paused = `touch-paused-${run}@example.com`;
  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const monday = addDaysToKey(today, -((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7));
  const local = coachDb();
  try {
    const day = (date: string) => ({ date, title: 'Touch', nodes: [{ kind: 'prescription', name: 'Touch Squat', perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '', occurrenceId: `touch-${date}` }] });
    for (const [address, name, status] of [[email, 'Tess Touch', 'active'], [paused, 'Pia Paused', 'paused']]) {
      local.prepare('INSERT INTO clients (email, name, status, display_order) VALUES (?, ?, ?, 0) ON CONFLICT(email) DO UPDATE SET status = excluded.status, display_order = 0').run(address, name, status);
      local.prepare('INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1) ON CONFLICT(email) DO UPDATE SET data = excluded.data, updated_at = 1')
        .run(address, JSON.stringify({ trainingPlan: [0, 1, 2].map((offset) => day(addDaysToKey(monday, offset))) }));
    }
  } finally { local.close(); }

  // Today: the week dots of each client's row, three published days side by side. A paused client's dots are greyed with a filter.
  await page.goto('/');
  for (const name of ['Tess Touch', 'Pia Paused']) {
    const dots = page.getByRole('list', { name: `${name}, this week` }).locator('a.today-dot');
    await expect(dots).toHaveCount(3);
    await expectTappable(page, Object.fromEntries((await dots.all()).map((dot, index) => [`${name} dot ${index + 1}`, dot])));
  }
  await page.getByRole('list', { name: 'Tess Touch, this week' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/playwright/touch-targets-today-375.png', fullPage: true });

  // Cockpit with no agenda yet: Start a note for today.
  await page.goto(`/builder/${encodeURIComponent(email)}`);
  await hydrated(page);
  await expectTappable(page, { 'Start a note': page.getByRole('button', { name: 'Start a note for today' }) });

  // Cockpit: two agendas this week, so the date pills are buttons.
  const items = [
    { id: 'hip', text: 'Recheck hip rotation', tag: 'check', checked: false },
    { id: 'stance', text: 'Ask about the split squat stance', tag: 'talk', checked: false },
  ];
  await write(request, '/api/session-agenda', { action: 'create', email, agendaId: randomUUID(), scheduledDate: today, items });
  await write(request, '/api/session-agenda', { action: 'create', email, agendaId: randomUUID(), scheduledDate: addDaysToKey(today, 3), items: items.slice(0, 1) });
  await page.goto(`/builder/${encodeURIComponent(email)}`);
  await hydrated(page);
  const card = page.getByRole('region', { name: 'Session agenda' });
  const pills = card.getByRole('group', { name: 'Agenda date' }).getByRole('button');
  await expect(pills).toHaveCount(2);
  await expect.soft(card.getByLabel('Live note')).toHaveCSS('font-size', '16px');
  await expectTappable(page, {
    'Agenda date 1': pills.first(),
    'Agenda date 2': pills.last(),
    'Bullet 1': card.locator('.agenda-items label').first(),
    'Bullet 1 to note': card.getByRole('button', { name: 'Tick bullet 1 and add it to the note' }),
    'Bullet 2': card.locator('.agenda-items label').last(),
    'Bullet 2 to note': card.getByRole('button', { name: 'Tick bullet 2 and add it to the note' }),
    Reschedule: card.getByRole('button', { name: 'Reschedule' }),
    'Close session': card.getByRole('button', { name: 'Close session' }),
  });
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/playwright/touch-targets-agenda-375.png', fullPage: true });

  // Closeout of an agenda closed with no recording: its promise row and panel actions.
  const closedId = randomUUID();
  await write(request, '/api/session-agenda', { action: 'create', email, agendaId: closedId, scheduledDate: addDaysToKey(today, -1), items });
  await write(request, '/api/session-agenda', { action: 'update', email, agendaId: closedId, revision: 1, status: 'closed', liveNote: 'send the band link' });
  await page.goto(`/builder/${encodeURIComponent(email)}?view=sessions`);
  await hydrated(page);
  await page.getByRole('button', { name: /Closeout.*0 of 2 ticked/ }).click();
  const panel = page.getByRole('region', { name: 'Closeout' });
  const promise = panel.getByRole('region', { name: 'Promises' }).locator('li', { hasText: 'send the band link' });
  await expect(promise).toBeVisible();
  await expectTappable(page, {
    'Workshop this session': panel.getByRole('button', { name: 'Workshop this session' }),
    Queue: promise.getByRole('button', { name: 'Queue' }),
    Edit: promise.getByRole('button', { name: 'Edit' }),
    Decline: promise.getByRole('button', { name: 'Decline' }),
    Add: panel.getByRole('button', { name: 'Add', exact: true }),
    'Queue note': panel.getByRole('button', { name: 'Queue note' }),
  });
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/playwright/touch-targets-closeout-375.png', fullPage: true });
});
