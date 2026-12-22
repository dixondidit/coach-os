import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import type { Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { serviceIdentity } from './support/service-identity';

// Logged Sets (issue #330, ADR 0046): a client logs what they did beside the
// prescription, from a bottom sheet, on a phone.
test.use({ viewport: { width: 390, height: 844 } });

// The dev toolbar is a tooling overlay pinned to the bottom, where the sheet's Save button sits on a phone.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar { display: none !important; }';
    document.head.appendChild(style);
  }));
});

const admin = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const planUrl = 'http://127.0.0.1:4324/api/admin/save-plan';
const ENDPOINT = '/api/feedback/logged-sets';
const clientDarkBackground = 'rgb(0, 0, 0)';

// Day keys as the dashboard computes them (local time); the browser runs on this same clock.
const pad = (value: number) => String(value).padStart(2, '0');
const dateKey = (date: Date) => [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
const today = dateKey(new Date());
// A week back is always in the previous week strip, so the test reads the same on any weekday.
const earlier = dateKey(new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() - 7));
// The week strip's day buttons are named like "Monday, Nov 2, workout scheduled" (getReadableDate + status).
const dayLabel = (key: string) => {
  const [year, month, day] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date(year, month - 1, day));
};

const goblet = (occurrenceId: string) => ({
  kind: 'prescription', occurrenceId, exerciseStableId: 'e2e-logged-goblet-squat', name: 'Goblet Squat',
  perRound: [{ reps: '10', load: '25#', rpe: '' }], uniform: true, notes: '',
});
const rdl = {
  kind: 'prescription', occurrenceId: 'occurrence:logged:rdl:today', exerciseStableId: 'e2e-logged-rdl', name: 'Romanian Deadlift',
  perRound: [{ reps: '10', load: '95#', rpe: '' }, { reps: '8', load: '115#', rpe: '' }, { reps: '6', load: '135#', rpe: '' }], uniform: false, notes: '',
};
/** A straight-set block: one exercise, its sets hoisted into the section header. */
const straight = (title: string, prescription: object) => ({ kind: 'group', title, rounds: 1, children: [{ kind: 'group', rounds: 3, children: [prescription] }] });
const loggedDays = () => [
  { date: earlier, title: 'Earlier squat day', nodes: [straight('Squat', goblet('occurrence:logged:goblet:earlier'))] },
  { date: today, title: 'Logged sets session', nodes: [straight('Squat', goblet('occurrence:logged:goblet:today')), straight('Hinge', rdl)] },
];

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

function forgetDays(email: string) {
  const db = openD1();
  try {
    for (const table of ['logged_sets', 'workout_checks']) {
      db.prepare(`DELETE FROM ${table} WHERE client_email = ? AND workout_date IN (?, ?)`).run(email, today, earlier);
    }
  } finally { db.close(); }
}

const island = (page: Page) => page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return node && !node.hasAttribute('ssr'); });
const savedLog = (page: Page) => page.waitForResponse((response) => response.url().includes(ENDPOINT) && response.request().method() === 'POST');
/** The Did column of a row's Plan / Did table, set by set. */
const did = (page: Page, name: string) => page.getByRole('table', { name: `${name} plan and logged` }).locator('tbody td:nth-child(3)');
const plan = (page: Page, name: string) => page.getByRole('table', { name: `${name} plan and logged` }).locator('tbody td:nth-child(2)');

// Review images, only when asked for: LOGGED_SETS_SHOTS_DIR=/some/dir.
async function shot(page: Page, name: string) {
  const directory = process.env.LOGGED_SETS_SHOTS_DIR;
  if (!directory) return;
  await page.waitForTimeout(300); // let colour transitions settle
  await page.screenshot({ path: path.join(directory, name), fullPage: true, style: 'astro-dev-toolbar { display: none !important; }' });
}

test('a signed-in client logs one value or one per set, sees last time, and the numbers survive a reload and a failed save', async ({ page, request }) => {
  // Only the signed-in client writes, so this runs as the mock user and puts that user's plan back after.
  const email = 'coach@example.com';
  const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
  expect(current.status(), await current.text()).toBe(200);
  const { data: original } = await current.json() as { data: string | null };
  // The seeded plan predates the publish schema's `joined`; give it one so it can be saved, and restored after.
  const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
  const seeded = {
    ...base,
    trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date !== today && day.date !== earlier), ...loggedDays()],
  };
  forgetDays(email);
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(seeded) } });
  expect(saved.status(), await saved.text()).toBe(200);
  try {
    const reloadClean = async () => {
      // Everything reached the server, so what comes back after a reload is the saved state, not this device's queue.
      await expect.poll(() => page.evaluate(() => localStorage.getItem('coach-os:logged-sets:pending:coach@example.com'))).toBeNull();
      await expect.poll(() => page.evaluate(() => localStorage.getItem('coach-os:completion-marks:pending:coach@example.com'))).toBeNull();
      await page.reload();
      await island(page);
    };
    const goEarlier = async (status: 'workout scheduled' | 'workout done' = 'workout scheduled') => {
      await page.getByRole('button', { name: 'Previous Week' }).click();
      await page.getByRole('button', { name: `${dayLabel(earlier)}, ${status}`, exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Earlier squat day' })).toBeVisible();
    };
    const goToday = async () => {
      await page.getByRole('button', { name: 'Today', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Logged sets session' })).toBeVisible();
    };

    await page.goto('http://127.0.0.1:4323/dashboard');
    await island(page);
    await expect(page.getByRole('heading', { name: 'Logged sets session' })).toBeVisible();
    // Nothing logged yet: an unlogged icon button, no last time, the prescription as authored.
    await expect(page.getByRole('button', { name: 'Log Goblet Squat' })).toHaveAttribute('data-logged', 'false');
    await expect(page.getByText(/^last /)).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'Goblet Squat plan and logged' })).toHaveCount(0);

    // 1. Log the earlier day as prescribed: choose all three explicitly.
    await goEarlier();
    const earlierLogButton = page.getByRole('button', { name: 'Log Goblet Squat' });
    await earlierLogButton.click();
    let sheet = page.getByRole('dialog', { name: 'Goblet Squat' });
    // Native modal <dialog> anchored at the bottom on phones; focus lands on the sheet container, not an input (#481).
    expect(await sheet.evaluate((element) => element.tagName === 'DIALOG' && element.matches(':modal'))).toBe(true);
    expect(await page.evaluate(() => {
      const active = document.activeElement;
      return Boolean(active && active.closest('dialog[open]') && active.tagName !== 'INPUT');
    })).toBe(true);
    const sheetMobileBox = (await sheet.boundingBox())!;
    expect(Math.abs(sheetMobileBox.y + sheetMobileBox.height - 844)).toBeLessThanOrEqual(1);
    expect(sheetMobileBox.width).toBe(390);
    expect((await sheet.getByLabel('Weight in pounds', { exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await sheet.getByLabel('Reps', { exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // Tab focus stays trapped inside the native modal <dialog>.
    for (let step = 0; step < 12; step += 1) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => {
        const active = document.activeElement;
        return !active || active === document.body || Boolean(active.closest('dialog[open]'));
      })).toBe(true);
    }
    // Drag starting inside the sheet and releasing over the backdrop must not close it.
    await page.mouse.move(sheetMobileBox.x + 40, sheetMobileBox.y + 40);
    await page.mouse.down();
    await page.mouse.move(5, 5);
    await page.mouse.up();
    await expect(sheet).toBeVisible();
    // Backdrop tap closes and returns focus to the Log button; Escape does the same.
    await page.mouse.click(5, 5);
    await expect(sheet).toHaveCount(0);
    await expect(earlierLogButton).toBeFocused();
    await earlierLogButton.click();
    await expect(sheet).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(earlierLogButton).toBeFocused();

    await earlierLogButton.click();
    await expect(sheet.getByRole('button', { name: 'Set 1 only', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await sheet.getByRole('button', { name: 'All 3 sets' }).click();
    await expect(sheet.getByText('3 sets of 25 × 10')).toBeVisible();
    await expect(sheet.getByLabel('Weight in pounds', { exact: true })).toHaveValue('25');
    await expect(sheet.getByLabel('Reps', { exact: true })).toHaveValue('10');
    await expect(sheet.getByText(/^Last time/)).toHaveCount(0);
    let response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save all 3 sets' }).click();
    expect((await response).status()).toBe(200);
    await expect(sheet).toHaveCount(0);
    await expect(did(page, 'Goblet Squat')).toHaveText(['25 × 10', '25 × 10', '25 × 10']);

    // 2. Today shows last time beside the Log button, and the sheet offers to reuse it.
    await goToday();
    const squat = page.getByRole('region', { name: 'Squat', exact: true });
    await expect(squat.getByText('last 25 × 10', { exact: true })).toBeVisible();
    // Both Log and Form check carry >=44px layout tap targets with zero overlap even when wrapped on a phone (#486).
    const logBox = (await squat.getByRole('button', { name: 'Log Goblet Squat' }).boundingBox())!;
    const formCheckBox = (await squat.getByRole('link', { name: 'Form check for Goblet Squat', exact: true }).boundingBox())!;
    expect(logBox.height).toBeGreaterThanOrEqual(44);
    expect(logBox.width).toBeGreaterThanOrEqual(44);
    expect(formCheckBox.height).toBeGreaterThanOrEqual(44);
    const overlapX = Math.min(logBox.x + logBox.width, formCheckBox.x + formCheckBox.width) - Math.max(logBox.x, formCheckBox.x);
    const overlapY = Math.min(logBox.y + logBox.height, formCheckBox.y + formCheckBox.height) - Math.max(logBox.y, formCheckBox.y);
    expect(overlapX > 0.5 && overlapY > 0.5, 'Log and Form check tap boxes must not overlap').toBe(false);
    // On a phone the hint sits beside the prescription; it wraps rather than cutting off the number.
    expect(await squat.getByText('last 25 × 10', { exact: true }).evaluate((hint) => hint.scrollWidth <= hint.clientWidth)).toBe(true);
    await expect(page.getByRole('region', { name: 'Hinge', exact: true })).toHaveCount(0);
    await shot(page, '1-row-log-pill-last-hint.png');
    await squat.getByRole('button', { name: 'Log Goblet Squat' }).click();
    sheet = page.getByRole('dialog', { name: 'Goblet Squat' });
    await expect(sheet.getByText(/^Last time, /)).toContainText('25 × 10');
    const scope = sheet.getByRole('group', { name: 'Log scope' });
    await expect(scope.getByRole('button', { name: 'All 3 sets' })).toHaveAttribute('aria-pressed', 'false');
    await expect(scope.getByRole('button', { name: 'Set 1 only', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(scope.getByRole('button', { name: 'Each set' })).toHaveAttribute('aria-pressed', 'false');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('body.dashboard-shell')).toHaveCSS('background-color', clientDarkBackground);
    await expect(sheet).toHaveCSS('background-color', 'rgb(18, 19, 24)');
    await expect(sheet.getByRole('heading')).toHaveCSS('color', 'rgb(255, 255, 255)');
    await shot(page, '2-sheet-current-dark.png');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(sheet).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(sheet.getByRole('heading')).toHaveCSS('color', 'rgb(21, 33, 59)');
    await sheet.getByLabel('Weight in pounds', { exact: true }).fill('40');
    await sheet.getByRole('button', { name: 'Use last set' }).click();
    await expect(sheet.getByLabel('Weight in pounds', { exact: true })).toHaveValue('25');
    await sheet.getByRole('button', { name: 'Increase weight in pounds' }).click();
    await expect(sheet.getByLabel('Weight in pounds', { exact: true })).toHaveValue('30');

    // Save without touching the scope control. Only the current set should be written.
    response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save set 1 only', exact: true }).click();
    let sent = (await response).request().postDataJSON() as { date: string; sets: Array<{ occurrence: string; round: number; side: string; weightLb: number | null; reps: number | null; holdSeconds: number | null }> };
    expect(sent.date).toBe(today);
    expect(sent.sets.map(({ occurrence, round, side, weightLb, reps, holdSeconds }) => [occurrence, round, side, weightLb, reps, holdSeconds])).toEqual([['occurrence:logged:goblet:today', 1, '', 30, 10, null]]);
    await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '—', '—']);
    await expect(squat.getByRole('img', { name: 'Set 1, done' })).toBeVisible();
    await expect(squat.getByRole('img', { name: 'Set 2, in progress' })).toBeVisible();
    await expect(squat.getByRole('img', { name: 'Set 3', exact: true })).toBeVisible();

    // Now on Round 2: "Set 2 only" prefills Round 2's prescription (25 × 10) and writes/ticks only Round 2, leaving Round 1 and Round 3 alone.
    await squat.getByRole('button', { name: 'Log Goblet Squat' }).click();
    sheet = page.getByRole('dialog', { name: 'Goblet Squat' });
    await sheet.getByRole('button', { name: 'Set 2 only', exact: true }).click();
    await expect(sheet.getByLabel('Weight in pounds', { exact: true })).toHaveValue('25');
    await expect(sheet.getByLabel('Reps', { exact: true })).toHaveValue('10');
    response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save set 2 only', exact: true }).click();
    sent = (await response).request().postDataJSON();
    expect(sent.sets.map(({ round, weightLb, reps }) => [round, weightLb, reps])).toEqual([[2, 25, 10]]);
    await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '25 × 10', '—']);
    await expect(squat.getByRole('img', { name: 'Set 1, done' })).toBeVisible();
    await expect(squat.getByRole('img', { name: 'Set 2, done' })).toBeVisible();
    await expect(squat.getByRole('img', { name: 'Set 3, in progress' })).toBeVisible();

    // a. One value for the whole exercise: switching to "All 3 sets" applies to every set and ticks what is left.
    await squat.getByRole('button', { name: 'Log Goblet Squat' }).click();
    sheet = page.getByRole('dialog', { name: 'Goblet Squat' });
    await sheet.getByLabel('Weight in pounds', { exact: true }).fill('30');
    await sheet.getByRole('button', { name: 'All 3 sets' }).click();
    await expect(sheet.getByLabel('Weight in pounds', { exact: true })).toHaveValue('30');
    response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save all 3 sets' }).click();
    sent = (await response).request().postDataJSON();
    expect(sent.date).toBe(today);
    expect(sent.sets.map(({ occurrence, round, side, weightLb, reps, holdSeconds }) => [occurrence, round, side, weightLb, reps, holdSeconds])).toEqual([1, 2, 3].map((round) => ['occurrence:logged:goblet:today', round, '', 30, 10, null]));
    await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '30 × 10', '30 × 10']);
    await expect(plan(page, 'Goblet Squat')).toHaveText(['25 × 10', '25 × 10', '25 × 10']);
    for (const round of [1, 2, 3]) await expect(squat.getByRole('img', { name: `Set ${round}, done` })).toBeVisible();
    await expect(squat.getByRole('button', { name: 'Goblet Squat done' })).toHaveAttribute('aria-pressed', 'true');
    await expect(squat.getByText('All 3 sets done.')).toBeVisible();
    await expect(squat.getByRole('button', { name: 'Log Goblet Squat' })).toHaveAttribute('data-logged', 'true');
    // Last time stays the earlier day's, not today's.
    await expect(squat.getByText('last 25 × 10', { exact: true })).toBeVisible();

    // b. A ramp can still be edited one line per set; only set 3 changed.
    await page.getByRole('button', { name: /^Hinge/ }).click();
    const hinge = page.getByRole('region', { name: 'Hinge', exact: true });
    await expect(hinge.getByText(/^last /)).toHaveCount(0);
    await hinge.getByRole('button', { name: 'Log Romanian Deadlift' }).click();
    sheet = page.getByRole('dialog', { name: 'Romanian Deadlift' });
    await expect(sheet.getByRole('button', { name: 'All 3 sets' })).toHaveAttribute('aria-pressed', 'false');
    await expect(sheet.getByRole('button', { name: 'Set 1 only', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await sheet.getByRole('button', { name: 'Each set' }).click();
    await expect(sheet.getByRole('button', { name: 'Each set' })).toHaveAttribute('aria-pressed', 'true');
    await expect(sheet.getByLabel('Set 1 weight in pounds', { exact: true })).toHaveValue('95');
    await expect(sheet.getByLabel('Set 2 reps', { exact: true })).toHaveValue('8');
    await expect(sheet.getByLabel('Set 3 weight in pounds', { exact: true })).toHaveValue('135');
    await sheet.getByLabel('Set 3 weight in pounds', { exact: true }).fill('140');
    await sheet.getByLabel('Set 3 reps', { exact: true }).fill('5');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await shot(page, '3-sheet-split.png');
    response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save and tick 3 sets' }).click();
    sent = (await response).request().postDataJSON();
    expect(sent.sets.map(({ round, weightLb, reps }) => [round, weightLb, reps])).toEqual([[1, 95, 10], [2, 115, 8], [3, 140, 5]]);
    await expect(did(page, 'Romanian Deadlift')).toHaveText(['95 × 10', '115 × 8', '140 × 5']);
    await expect(plan(page, 'Romanian Deadlift')).toHaveText(['95 × 10', '115 × 8', '135 × 6']);
    await expect(hinge.getByText('All 3 sets done.')).toBeVisible();
    await shot(page, '4b-logged-hinge-plan-did.png');

    // Reopening a completed block targets the last set. Choose Each set to edit set 2.
    await page.getByRole('button', { name: /^Squat/ }).click();
    await squat.getByRole('button', { name: 'Log Goblet Squat' }).click();
    sheet = page.getByRole('dialog', { name: 'Goblet Squat' });
    await expect(sheet.getByRole('button', { name: 'Set 3 only', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(sheet.getByLabel('Weight in pounds', { exact: true })).toHaveValue('30');
    await sheet.getByRole('button', { name: 'Each set' }).click();
    await expect(sheet.getByLabel('Set 2 weight in pounds', { exact: true })).toHaveValue('30');
    await sheet.getByLabel('Set 2 reps', { exact: true }).fill('8');
    response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save and tick 3 sets' }).click();
    sent = (await response).request().postDataJSON();
    expect(sent.sets.map(({ round, weightLb, reps }) => [round, weightLb, reps])).toEqual([[1, 30, 10], [2, 30, 8], [3, 30, 10]]);
    await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '30 × 8', '30 × 10']);
    await shot(page, '4a-logged-squat-plan-did.png');

    // c. A reload brings back the saved numbers and ticks, and so does leaving the day and coming back.
    await reloadClean();
    await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '30 × 8', '30 × 10']);
    await expect(squat.getByText('All 3 sets done.')).toBeVisible();
    await expect(squat.getByText('last 25 × 10', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /^Hinge/ }).click();
    await expect(did(page, 'Romanian Deadlift')).toHaveText(['95 × 10', '115 × 8', '140 × 5']);
    await expect(hinge.getByText('All 3 sets done.')).toBeVisible();
    await goEarlier('workout done');
    await expect(did(page, 'Goblet Squat')).toHaveText(['25 × 10', '25 × 10', '25 × 10']);
    await goToday();
    await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '30 × 8', '30 × 10']);

    // d. A save that fails shows at once, says it is not saved, waits for its retry, then arrives.
    let attempts = 0;
    await page.route(`**${ENDPOINT}`, (route) => { attempts += 1; return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }); });
    await page.getByRole('button', { name: /^Hinge/ }).click();
    await hinge.getByRole('button', { name: 'Log Romanian Deadlift' }).click();
    sheet = page.getByRole('dialog', { name: 'Romanian Deadlift' });
    await expect(sheet.getByRole('button', { name: 'Set 3 only', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await sheet.getByRole('button', { name: 'Each set' }).click();
    await expect(sheet.getByLabel('Set 3 weight in pounds', { exact: true })).toHaveValue('140');
    await sheet.getByLabel('Set 1 reps', { exact: true }).fill('9');
    await sheet.getByRole('button', { name: 'Save and tick 3 sets' }).click();
    await expect(page.getByText('Your logged numbers are not saved yet. They will send when you are back online.')).toBeVisible();
    await expect(did(page, 'Romanian Deadlift')).toHaveText(['95 × 9', '115 × 8', '140 × 5']);
    expect(await page.evaluate(() => localStorage.getItem('coach-os:logged-sets:pending:coach@example.com'))).not.toBeNull();
    await page.waitForTimeout(1_200);
    expect(attempts).toBe(1);
    response = savedLog(page);
    await page.unroute(`**${ENDPOINT}`);
    expect((await response).status()).toBe(200);
    await expect(page.getByText(/Your logged numbers are not saved yet/)).toHaveCount(0);
    await reloadClean();
    await page.getByRole('button', { name: /^Hinge/ }).click();
    await expect(did(page, 'Romanian Deadlift')).toHaveText(['95 × 9', '115 × 8', '140 × 5']);
  } finally {
    const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
    expect(restored.status(), await restored.text()).toBe(200);
    forgetDays(email);
  }
});

test('impersonation and the Coach OS preview show logged numbers and last time, offer no Log button, and send nothing', async ({ page, request }) => {
  const email = 'e2e-logged-sets-view@example.com';
  const name = 'Logged Sets Viewer';
  const saved = await savePlanFixture(request, planUrl, {
    headers: admin,
    data: { email, data: JSON.stringify({ name, email, joined: '2026-01-01', trainingPlan: loggedDays() }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  // Seeded straight into the disposable D1: only the signed-in client can write through the API.
  const d1 = openD1();
  try {
    const insert = d1.prepare(`INSERT OR REPLACE INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, exercise_stable_id, exercise_name, changed_at)
      VALUES (?, ?, ?, ?, '', ?, ?, NULL, ?, ?, ?)`);
    const at = new Date().toISOString();
    for (const round of [1, 2, 3]) {
      insert.run(email, earlier, 'occurrence:logged:goblet:earlier', round, 25, 10, 'e2e-logged-goblet-squat', 'Goblet Squat', at);
      insert.run(email, today, 'occurrence:logged:goblet:today', round, 30, 10, 'e2e-logged-goblet-squat', 'Goblet Squat', at);
    }
    for (const [round, weight, reps] of [[1, 95, 10], [2, 115, 8], [3, 140, 5]]) {
      insert.run(email, today, 'occurrence:logged:rdl:today', round, weight, reps, 'e2e-logged-rdl', 'Romanian Deadlift', at);
    }
  } finally { d1.close(); }
  const writes: string[] = [];
  page.on('request', (outgoing) => { if (outgoing.url().includes(ENDPOINT)) writes.push(`${outgoing.method()} ${outgoing.url()}`); });

  // Impersonating: the client's numbers and last time show, but there is nothing to log with.
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}`);
  await island(page);
  const squat = page.getByRole('region', { name: 'Squat', exact: true });
  await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '30 × 10', '30 × 10']);
  await expect(squat.getByText('last 25 × 10', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Log Goblet Squat' })).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await shot(page, '5-impersonated.png');
  await page.getByRole('button', { name: /^Hinge/ }).click();
  await expect(did(page, 'Romanian Deadlift')).toHaveText(['95 × 10', '115 × 8', '140 × 5']);
  await expect(page.getByRole('button', { name: 'Log Romanian Deadlift' })).toHaveCount(0);
  await page.reload();
  await island(page);
  await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '30 × 10', '30 × 10']);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('coach-os:logged-sets:pending')))).toEqual([]);

  // The Coach OS preview reads the same rows through the admin dashboard route.
  const local = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  try {
    local.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'active') ON CONFLICT(email) DO UPDATE SET name=excluded.name, status='active'").run(email, name);
  } finally { local.close(); }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/builder/${encodeURIComponent(email)}?view=dashboard`);
  const frame = page.frameLocator(`iframe[title="${name}'s client dashboard"]`);
  await expect(frame.getByRole('heading', { name: 'Logged sets session' })).toBeVisible();
  // The preview follows the client's system theme independently of the coach workspace.
  await expect(frame.locator('body')).toHaveCSS('background-color', 'rgb(245, 246, 248)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(frame.locator('body')).toHaveCSS('background-color', clientDarkBackground);
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(23, 32, 50)');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(frame.getByRole('table', { name: 'Goblet Squat plan and logged' }).locator('tbody td:nth-child(3)')).toHaveText(['30 × 10', '30 × 10', '30 × 10']);
  await expect(frame.getByRole('region', { name: 'Squat', exact: true }).getByText('last 25 × 10', { exact: true })).toBeVisible();
  await expect(frame.getByRole('button', { name: 'Log Goblet Squat' })).toHaveCount(0);
  await expect(frame.getByRole('link', { name: /Form check/ })).toHaveCount(0);
  await frame.getByRole('button', { name: /^Hinge/ }).click();
  await expect(frame.getByRole('table', { name: 'Romanian Deadlift plan and logged' }).locator('tbody td:nth-child(3)')).toHaveText(['95 × 10', '115 × 8', '140 × 5']);
  await expect(frame.getByRole('button', { name: 'Log Romanian Deadlift' })).toHaveCount(0);
  await expect(frame.getByRole('link', { name: /Form check/ })).toHaveCount(0);
  await shot(page, '6-coach-os-preview.png');

  expect(writes).toEqual([]);
});

test('mid-workout logging preserves prior ticks on undo and defaults to the active side (#486)', async ({ page, request }) => {
  const email = 'coach@example.com';
  const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
  expect(current.status(), await current.text()).toBe(200);
  const { data: original } = await current.json() as { data: string | null };
  const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
  const supersetDay = {
    date: today,
    title: 'Superset single-round session',
    nodes: [
      {
        kind: 'group', title: 'Superset', rounds: 3, children: [
          goblet('occurrence:logged:superset:goblet'),
          { kind: 'prescription', occurrenceId: 'occurrence:logged:superset:row', name: 'Cable Row', perRound: [{ reps: '12', load: '60#', rpe: '' }], uniform: true, notes: '' },
        ],
      },
      {
        kind: 'group', title: 'Sided', rounds: 2, sideOrder: 'left-right', children: [
          { kind: 'prescription', occurrenceId: 'occurrence:logged:sided:split', name: 'Split Squat', perRound: [{ reps: '8', load: '20#', rpe: '' }], uniform: true, notes: '' },
          { kind: 'prescription', occurrenceId: 'occurrence:logged:sided:row', name: 'Single-arm Row', perRound: [{ reps: '10', load: '25#', rpe: '' }], uniform: true, notes: '' },
        ],
      },
    ],
  };
  const seeded = { ...base, trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date !== today), supersetDay] };
  forgetDays(email);
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(seeded) } });
  expect(saved.status(), await saved.text()).toBe(200);
  try {
    await page.goto('http://127.0.0.1:4323/dashboard');
    await island(page);
    const superset = page.getByRole('region', { name: 'Superset', exact: true });
    // Tick Goblet Squat in Round 1 first while Cable Row stays unticked, so Round 1 is still current.
    const tickSaved = page.waitForResponse((response) => response.url().includes('/api/feedback/workout-checks') && response.request().method() === 'POST');
    await superset.getByRole('button', { name: 'Goblet Squat done' }).click();
    expect((await tickSaved).status()).toBe(200);

    await superset.getByRole('button', { name: 'Log Goblet Squat' }).click();
    let sheet = page.getByRole('dialog', { name: 'Goblet Squat' });
    await expect(sheet.getByRole('button', { name: 'Set 1 only', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(sheet.getByRole('button', { name: 'Save set 1 only', exact: true })).toBeVisible();
    await sheet.getByRole('button', { name: 'Increase weight in pounds' }).click();
    let response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save set 1 only', exact: true }).click();
    let sent = (await response).request().postDataJSON() as { sets: Array<{ round: number; side: string; weightLb: number | null; reps: number | null }> };
    expect(sent.sets.map(({ round, side, weightLb, reps }) => [round, side, weightLb, reps])).toEqual([[1, '', 30, 10]]);
    await expect(did(page, 'Goblet Squat')).toHaveText(['30 × 10', '—', '—']);
    await expect(superset.getByRole('img', { name: 'Round 1, in progress' })).toBeVisible();

    await expect(superset.getByText('Next in round 1')).toBeVisible();
    response = savedLog(page);
    await superset.getByRole('button', { name: 'Undo', exact: true }).click();
    expect((await response).request().postDataJSON().sets).toMatchObject([{ round: 1, weightLb: null, reps: null }]);
    await expect(superset.getByRole('button', { name: 'Goblet Squat done' })).toHaveAttribute('aria-pressed', 'true');

    // Sided 2-round section: Set 1 L only logs/ticks Left side without touching Right side or Round 2.
    await page.getByRole('button', { name: /^Sided/ }).click();
    const sided = page.getByRole('region', { name: 'Sided', exact: true });
    await sided.getByRole('button', { name: 'Log Split Squat' }).click();
    sheet = page.getByRole('dialog', { name: 'Split Squat' });
    await expect(sheet.getByRole('button', { name: 'All 4 sets' })).toHaveAttribute('aria-pressed', 'false');
    await expect(sheet.getByRole('button', { name: 'Set 1 L only' })).toHaveAttribute('aria-pressed', 'true');
    await expect(sheet.getByRole('button', { name: 'Save set 1 left only', exact: true })).toBeVisible();
    response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save set 1 left only', exact: true }).click();
    sent = (await response).request().postDataJSON();
    expect(sent.sets.map(({ round, side, weightLb, reps }) => [round, side, weightLb, reps])).toEqual([[1, 'left', 20, 8]]);
    await expect(did(page, 'Split Squat')).toHaveText(['20 × 8', '—', '—', '—']);
    await expect(sided.getByRole('button', { name: 'Left side done' })).toBeVisible();
    await sided.getByRole('button', { name: 'Right', exact: true }).click();
    await expect(sided.getByRole('button', { name: 'Split Squat done' })).toHaveAttribute('aria-pressed', 'false');

    // Even after all 4 Split Squat sets are logged/ticked, Single-arm Row keeps Round 1 active, so Split Squat still offers Save set 1 only.
    await sided.getByRole('button', { name: 'Left', exact: true }).click();
    await sided.getByRole('button', { name: 'Log Split Squat' }).click();
    sheet = page.getByRole('dialog', { name: 'Split Squat' });
    await sheet.getByRole('button', { name: 'All 4 sets' }).click();
    response = savedLog(page);
    await sheet.getByRole('button', { name: 'Save all 4 sets' }).click();
    expect((await response).status()).toBe(200);
    await sided.getByRole('button', { name: 'Log Split Squat' }).click();
    sheet = page.getByRole('dialog', { name: 'Split Squat' });
    await expect(sheet.getByRole('button', { name: 'Set 1 L only' })).toHaveAttribute('aria-pressed', 'true');
    await expect(sheet.getByRole('button', { name: 'Save set 1 left only', exact: true })).toBeVisible();
    await sheet.getByRole('button', { name: 'Cancel' }).click();
  } finally {
    const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
    expect(restored.status(), await restored.text()).toBe(200);
    forgetDays(email);
  }
});

test.describe('an open sheet', () => {
  // No service worker: once one claims the page, the plan-days fetch these tests hold bypasses page.route.
  test.use({ viewport: { width: 375, height: 812 }, serviceWorkers: 'block' });

  const email = 'coach@example.com';
  // Five weeks on is past the weeks the page renders with, so the workout rides along as "Up next" and its week is fetched on arrival.
  const far = dateKey(new Date(new Date().getFullYear(), new Date().getMonth(), new Date().getDate() + 35));
  type SentSets = { date: string; sets: Array<{ occurrence: string; round: number; side: string; weightLb: number | null; reps: number | null }> };

  /**
   * Opens the far workout with its week's fetch held, after another tab has
   * saved `ticks` for it, and hands `run` the release. Restores the plan after.
   */
  async function withHeldWeek(
    { page, request }: { page: Page; request: import('@playwright/test').APIRequestContext },
    nodes: object[],
    ticks: Array<[occurrence: string, round: number, side: string]>,
    run: (release: () => Promise<void>) => Promise<void>,
    writtenOut = false,
  ) {
    const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
    expect(current.status(), await current.text()).toBe(200);
    const { data: original } = await current.json() as { data: string | null };
    const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
    // Today is a rest day and nothing comes between it and the far workout.
    const seeded = { ...base, trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date < today), { date: far, title: 'Frozen scope session', nodes }] };
    const touch = (write: (db: DatabaseSync) => void) => { const db = openD1(); try { write(db); } finally { db.close(); } };
    const forgetFar = () => touch((db) => { for (const table of ['logged_sets', 'workout_checks']) db.prepare(`DELETE FROM ${table} WHERE client_email = ? AND workout_date = ?`).run(email, far); });
    forgetFar();
    const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(seeded) } });
    expect(saved.status(), await saved.text()).toBe(200);
    if (writtenOut) touch((db) => db.prepare('UPDATE clients SET rounds_written_out = 1 WHERE lower(email) = ?').run(email));
    try {
      // Held from before the page loads: when the browser's day is a week ahead of the server's
      // (Saturday evening in Chicago is Sunday in UTC), the island fetches a week on load, and that
      // answer carries the far workout too.
      let open!: () => void;
      const held = new Promise<void>((resolve) => { open = resolve; });
      await page.route('**/api/feedback/plan-days**', async (route) => { await held; await route.continue(); });
      await page.goto('http://127.0.0.1:4323/dashboard');
      await island(page);
      // Another tab ticks after this page rendered, so only a held fetch can bring those ticks.
      touch((db) => {
        const insert = db.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, ?, ?, 1, 'E2E', ?)");
        for (const [occurrence, round, side] of ticks) insert.run(email, far, occurrence, round, side, new Date().toISOString());
      });
      await page.getByRole('region', { name: 'Up next' }).getByRole('button').click();
      await expect(page.getByRole('heading', { name: 'Frozen scope session', level: 1 })).toBeVisible();
      await run(async () => {
        const arrived = page.waitForResponse((response) => response.url().includes('/api/feedback/plan-days') && response.ok());
        open();
        await arrived;
      });
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      if (writtenOut) touch((db) => db.prepare('UPDATE clients SET rounds_written_out = 0 WHERE lower(email) = ?').run(email));
      const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
      expect(restored.status(), await restored.text()).toBe(200);
      forgetFar();
    }
  }

  /** Saves the open sheet and returns what it sent, once the server took it. */
  async function save(page: Page, button: import('@playwright/test').Locator) {
    const response = savedLog(page);
    await button.click();
    const answer = await response;
    expect(answer.status()).toBe(200);
    const sent = answer.request().postDataJSON() as SentSets;
    expect(sent.date).toBe(far);
    return sent.sets.map(({ occurrence, round, side, weightLb, reps }) => [occurrence, round, side, weightLb, reps]);
  }

  test('keeps the round it opened on when a held week brings an earlier tick (issue #524 L14)', async ({ page, request }) => {
    const occurrence = 'occurrence:logged:frozen:goblet';
    await withHeldWeek({ page, request }, [straight('Squat', goblet(occurrence))], [[occurrence, 1, '']], async (release) => {
      const squat = page.getByRole('region', { name: 'Squat', exact: true });
      await squat.getByRole('button', { name: 'Log Goblet Squat' }).click();
      const sheet = page.getByRole('dialog', { name: 'Goblet Squat' });
      await expect(sheet.getByRole('button', { name: 'Set 1 only', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await sheet.getByRole('textbox', { name: 'Weight in pounds' }).fill('37');
      await expect(sheet.getByRole('button', { name: 'Save set 1 only', exact: true })).toBeVisible();
      await release();
      // The tick arrived (set 1 now reads as ticked), and the sheet still targets set 1 with the typed number.
      await expect(sheet.getByRole('button', { name: 'Save set 1 only', exact: true })).toBeVisible();
      await expect(sheet.getByRole('button', { name: 'Set 1 only', exact: true })).toHaveAttribute('aria-pressed', 'true');
      await expect(sheet.getByRole('textbox', { name: 'Weight in pounds' })).toHaveValue('37');
      expect(await save(page, sheet.getByRole('button', { name: 'Save set 1 only', exact: true }))).toEqual([[occurrence, 1, '', 37, 10]]);
      await expect(did(page, 'Goblet Squat')).toHaveText(['37 × 10', '—', '—']);
    });
  });

  test('stays open on its side when a held week finishes the round of a sided pass around it', async ({ page, request }) => {
    const split = 'occurrence:logged:frozen:split', row = 'occurrence:logged:frozen:row';
    const nodes = [{
      kind: 'group', title: 'Superset', rounds: 2, children: [
        { kind: 'prescription', occurrenceId: row, name: 'Cable Row', perRound: [{ reps: '12', load: '60#', rpe: '' }], uniform: true, notes: '' },
        { kind: 'group', rounds: 1, sideOrder: 'left-right', children: [
          { kind: 'prescription', occurrenceId: split, name: 'Split Squat', perRound: [{ reps: '8', load: '20#', rpe: '' }], uniform: true, notes: '' },
        ] },
      ],
    }];
    await withHeldWeek({ page, request }, nodes, [[row, 1, ''], [split, 1, 'left'], [split, 1, 'right']], async (release) => {
      const superset = page.getByRole('region', { name: 'Superset', exact: true });
      await superset.getByRole('button', { name: 'Log Split Squat' }).click();
      const sheet = page.getByRole('dialog', { name: 'Split Squat' });
      await expect(sheet.getByRole('button', { name: 'Set 1 L only' })).toHaveAttribute('aria-pressed', 'true');
      await sheet.getByRole('textbox', { name: 'Weight in pounds' }).fill('37');
      await release();
      // Round 1 is done everywhere now, and the header has moved on; the sheet has not.
      await expect(superset.getByRole('button', { name: 'Round 2 done' })).toBeAttached();
      await expect(sheet.getByRole('textbox', { name: 'Weight in pounds' })).toHaveValue('37');
      expect(await save(page, sheet.getByRole('button', { name: 'Save set 1 left only', exact: true }))).toEqual([[split, 1, 'left', 37, 8]]);
    });
  });

  test('stays open on its set when a held week moves rounds written out past it', async ({ page, request }) => {
    const squat = 'occurrence:logged:frozen:written-goblet', row = 'occurrence:logged:frozen:written-row';
    const nodes = [{
      kind: 'group', title: 'Superset', rounds: 3, children: [
        goblet(squat),
        { kind: 'prescription', occurrenceId: row, name: 'Cable Row', perRound: [{ reps: '12', load: '60#', rpe: '' }], uniform: true, notes: '' },
      ],
    }];
    await withHeldWeek({ page, request }, nodes, [[squat, 1, ''], [row, 1, '']], async (release) => {
      const superset = page.getByRole('region', { name: 'Superset', exact: true });
      await expect(superset.getByRole('region', { name: 'Round 1' })).toHaveAttribute('data-round-state', 'current');
      await superset.getByRole('button', { name: 'Log Goblet Squat round 1' }).click();
      const sheet = page.getByRole('dialog', { name: 'Goblet Squat' });
      await sheet.getByRole('textbox', { name: 'Weight in pounds' }).fill('37');
      await release();
      await expect(superset.getByRole('region', { name: 'Round 2' })).toHaveAttribute('data-round-state', 'current');
      await expect(sheet.getByRole('textbox', { name: 'Weight in pounds' })).toHaveValue('37');
      expect(await save(page, sheet.getByRole('button', { name: /^Save/ }))).toEqual([[squat, 1, '', 37, 10]]);
      // Its Log button went with the round, so focus lands on the set's tick rather than the page.
      await expect(superset.getByRole('button', { name: 'Goblet Squat round 1 done' })).toBeFocused();

      // Likewise when the save itself finishes the round.
      await superset.getByRole('button', { name: 'Cable Row round 2 done' }).click();
      await superset.getByRole('button', { name: 'Log Goblet Squat round 2' }).click();
      expect(await save(page, sheet.getByRole('button', { name: /^Save and tick/ }))).toEqual([[squat, 2, '', 25, 10]]);
      await expect(superset.getByRole('region', { name: 'Round 3' })).toHaveAttribute('data-round-state', 'current');
      await expect(superset.getByRole('button', { name: 'Goblet Squat round 2 done' })).toBeFocused();
    }, true);
  });
});

test('a shared phone keeps each client\'s unsent ticks and numbers with that client (issue #516)', async ({ page, request, context }) => {
  // Two synthetic clients with the same workouts, so a write sent under the wrong one would be accepted by its plan.
  const first = 'e2e-shared-first@example.com';
  const second = 'e2e-shared-second@example.com';
  for (const [email, name] of [[first, 'Shared First'], [second, 'Shared Second']]) {
    const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify({ name, email, joined: '2026-01-01', trainingPlan: loggedDays() }) } });
    expect(saved.status(), await saved.text()).toBe(200);
    forgetDays(email);
  }
  const signInAs = (email: string) => context.addCookies([{ name: 'coach-os-mock-email', value: email, url: 'http://127.0.0.1:4323' }]);
  const savedRows = (email: string) => {
    const db = openD1();
    try {
      return ['logged_sets', 'workout_checks'].flatMap((table) => db.prepare(`SELECT occurrence_key, round FROM ${table} WHERE client_email = ? AND workout_date IN (?, ?) ORDER BY occurrence_key, round`).all(email, today, earlier).map((row) => `${table} ${row.occurrence_key} ${row.round}`));
    } finally { db.close(); }
  };
  const queues = () => page.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter((key) => key.includes(':pending')).sort().map((key) => [key, JSON.parse(localStorage.getItem(key)!)])));
  const sent: Array<{ url: string; owner: unknown }> = [];
  page.on('request', (outgoing) => {
    if (outgoing.method() === 'POST' && /\/api\/feedback\/(logged-sets|workout-checks)$/.test(outgoing.url())) sent.push({ url: outgoing.url(), owner: outgoing.postDataJSON()?.owner });
  });

  try {
    // Synthetic unsent work: the first client's numbers for the earlier day and a tick today,
    // plus ownerless entries queued before #516 that belong to no one we can name.
    const changedAt = new Date().toISOString();
    const loggedSet = (round: number, weightLb: number, reps: number) => ({
      date: earlier, occurrence: 'occurrence:logged:goblet:earlier', round, side: '', weightLb, reps, holdSeconds: null, level: null,
      exerciseStableId: 'e2e-logged-goblet-squat', exerciseName: 'Goblet Squat', changedAt,
    });
    const tick = (round: number) => ({ occurrence: 'occurrence:logged:goblet:today', round, side: '', date: today, checked: true, changedAt });
    const loggedQueue = (weightLb: number, reps: number) => Object.fromEntries([1, 2, 3].map((round) => [`${earlier}|occurrence:logged:goblet:earlier|${round}|`, loggedSet(round, weightLb, reps)]));
    const tickQueue = (round: number) => ({ [`${today}|occurrence:logged:goblet:today|${round}|`]: tick(round) });
    const seeded = {
      [`coach-os:completion-marks:pending:${first}`]: tickQueue(1),
      [`coach-os:logged-sets:pending:${first}`]: loggedQueue(45, 7),
      'coach-os:completion-marks:pending': tickQueue(2),
      'coach-os:logged-sets:pending': loggedQueue(99, 9),
    };
    await page.goto('http://127.0.0.1:4323/');
    await page.evaluate((entries) => { for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, JSON.stringify(value)); }, seeded);

    // 1. The second client signs in on the same browser: none of it shows, and none of it is sent.
    await signInAs(second);
    await page.goto('http://127.0.0.1:4323/dashboard');
    await island(page);
    const squat = page.getByRole('region', { name: 'Squat', exact: true });
    await expect(page.getByRole('heading', { name: 'Logged sets session' })).toBeVisible();
    await expect(squat.getByRole('button', { name: 'Log Goblet Squat' })).toHaveAttribute('data-logged', 'false');
    await expect(page.getByText(/^last /)).toHaveCount(0);
    await expect(squat.getByRole('img', { name: /^Set \d, done$/ })).toHaveCount(0);
    await page.waitForTimeout(1_000);
    expect(sent).toEqual([]);
    expect(await queues()).toEqual(seeded);

    // 2. Their own saves name them, and leave everyone else's queue alone.
    let response = savedLog(page);
    await squat.getByRole('button', { name: 'Log Goblet Squat' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'All 3 sets' }).click();
    await page.getByRole('dialog', { name: 'Goblet Squat' }).getByRole('button', { name: 'Save all 3 sets' }).click();
    expect((await response).status()).toBe(200);
    await expect.poll(() => savedRows(second)).toEqual([
      ...[1, 2, 3].map((round) => `logged_sets occurrence:logged:goblet:today ${round}`),
      ...[1, 2, 3].map((round) => `workout_checks occurrence:logged:goblet:today ${round}`),
    ]);
    expect(new Set(sent.map(({ owner }) => owner))).toEqual(new Set([second]));
    // The ticks are their own request, which may still be answering.
    await expect.poll(queues).toEqual(seeded);

    // 3. The first client signs in elsewhere while this page is still open: its next save is
    //    refused under their account and stays queued for the second client.
    await signInAs(first);
    sent.length = 0;
    const refused = page.waitForResponse((answer) => answer.url().includes(ENDPOINT) && answer.status() === 401);
    await page.getByRole('button', { name: /^Hinge/ }).click();
    const hinge = page.getByRole('region', { name: 'Hinge', exact: true });
    await hinge.getByRole('button', { name: 'Log Romanian Deadlift' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Each set' }).click();
    await page.getByRole('dialog', { name: 'Romanian Deadlift' }).getByRole('button', { name: 'Save and tick 3 sets' }).click();
    expect(await (await refused).json()).toEqual({ error: 'owner-mismatch' });
    await expect(page.getByText('Your sign-in has expired. Reload the page to sign in again; your logged numbers are kept on this device until then.')).toBeVisible();
    await expect(page.getByText('Your sign-in has expired. Reload the page to sign in again; your ticks are kept on this device until then.')).toBeVisible();
    expect(new Set(sent.map(({ owner }) => owner))).toEqual(new Set([second]));
    expect(savedRows(first)).toEqual([]);
    const secondsQueue = await queues();
    expect(Object.keys(secondsQueue[`coach-os:logged-sets:pending:${second}`])).toEqual([1, 2, 3].map((round) => `${today}|occurrence:logged:rdl:today|${round}|`));
    expect(Object.keys(secondsQueue[`coach-os:completion-marks:pending:${second}`])).toEqual([1, 2, 3].map((round) => `${today}|occurrence:logged:rdl:today|${round}|`));

    // 4. Back as the first client: their own work returns and is sent, the ownerless entries
    //    and the second client's unsent numbers stay where they are, unseen.
    // Leave first, so a retry from the second client's page cannot land in what is counted next.
    await page.goto('about:blank');
    sent.length = 0;
    await page.goto('http://127.0.0.1:4323/dashboard');
    await island(page);
    await expect(squat.getByText('last 45 × 7', { exact: true })).toBeVisible();
    await expect(squat.getByRole('img', { name: 'Set 1, done' })).toBeVisible();
    await expect(squat.getByRole('img', { name: 'Set 2, in progress' })).toBeVisible();
    await expect.poll(() => savedRows(first)).toEqual([
      ...[1, 2, 3].map((round) => `logged_sets occurrence:logged:goblet:earlier ${round}`),
      // A Logged Set ticks its Completion Mark in the same write.
      ...[1, 2, 3].map((round) => `workout_checks occurrence:logged:goblet:earlier ${round}`),
      'workout_checks occurrence:logged:goblet:today 1',
    ]);
    await page.getByRole('button', { name: /^Hinge/ }).click();
    await expect(hinge.getByRole('button', { name: 'Log Romanian Deadlift' })).toHaveAttribute('data-logged', 'false');
    expect(new Set(sent.map(({ owner }) => owner))).toEqual(new Set([first]));
    await expect.poll(queues).toEqual({
      'coach-os:completion-marks:pending': seeded['coach-os:completion-marks:pending'],
      [`coach-os:completion-marks:pending:${second}`]: secondsQueue[`coach-os:completion-marks:pending:${second}`],
      'coach-os:logged-sets:pending': seeded['coach-os:logged-sets:pending'],
      [`coach-os:logged-sets:pending:${second}`]: secondsQueue[`coach-os:logged-sets:pending:${second}`],
    });

    // 5. The second client signs back in: the save the first client's session refused shows and arrives.
    await signInAs(second);
    await page.goto('about:blank');
    sent.length = 0;
    await page.goto('http://127.0.0.1:4323/dashboard');
    await island(page);
    await page.getByRole('button', { name: /^Hinge/ }).click();
    await expect(did(page, 'Romanian Deadlift')).toHaveText(['95 × 10', '115 × 8', '135 × 6']);
    await expect.poll(() => savedRows(second)).toEqual([
      ...[1, 2, 3].map((round) => `logged_sets occurrence:logged:goblet:today ${round}`),
      ...[1, 2, 3].map((round) => `logged_sets occurrence:logged:rdl:today ${round}`),
      ...[1, 2, 3].map((round) => `workout_checks occurrence:logged:goblet:today ${round}`),
      ...[1, 2, 3].map((round) => `workout_checks occurrence:logged:rdl:today ${round}`),
    ]);
    expect(new Set(sent.map(({ owner }) => owner))).toEqual(new Set([second]));
    const recovered = openD1();
    try {
      expect(recovered.prepare('SELECT round, weight_lb, reps FROM logged_sets WHERE client_email = ? AND workout_date = ? AND occurrence_key = ? ORDER BY round').all(second, today, 'occurrence:logged:rdl:today'))
        .toEqual([{ round: 1, weight_lb: 95, reps: 10 }, { round: 2, weight_lb: 115, reps: 8 }, { round: 3, weight_lb: 135, reps: 6 }]);
    } finally { recovered.close(); }
    await expect.poll(queues).toEqual({
      'coach-os:completion-marks:pending': seeded['coach-os:completion-marks:pending'],
      'coach-os:logged-sets:pending': seeded['coach-os:logged-sets:pending'],
    });
  } finally {
    await context.clearCookies();
    forgetDays(first);
    forgetDays(second);
  }
});

test('bike intervals log RPM alongside resistance level, while non-bike cardio logs level only', async ({ page, request }) => {
  const email = 'coach@example.com';
  const bike = {
    kind: 'prescription', occurrenceId: 'occurrence:logged:bike:today', exerciseStableId: 'e2e-logged-bike', name: 'Bike Intervals',
    perRound: [{ reps: '1:00 hard, 1:00 easy', load: '', rpe: '' }], uniform: true, notes: '',
  };
  const rower = {
    kind: 'prescription', occurrenceId: 'occurrence:logged:rower:today', exerciseStableId: 'e2e-logged-rower', name: 'Concept2 Rower',
    perRound: [{ reps: '1:00 hard, 1:00 easy', load: '', rpe: '' }], uniform: true, notes: '',
  };
  forgetDays(email);
  const savedPlan = await savePlanFixture(request, planUrl, {
    headers: admin,
    data: {
      email,
      data: JSON.stringify({
        name: 'Cardio Client',
        email,
        joined: '2026-01-01',
        trainingPlan: [{
          date: today,
          title: 'Cardio session',
          nodes: [straight('Bike', bike), straight('Row', rower)],
        }],
      }),
    },
  });
  expect(savedPlan.status(), await savedPlan.text()).toBe(200);
  try {
    await page.goto('http://127.0.0.1:4323/dashboard');
    await island(page);

    // Bike Intervals opens with both Level and RPM inputs (no "Add RPM" toggle).
    await page.getByRole('button', { name: 'Log Bike Intervals' }).click();
    const bikeSheet = page.getByRole('dialog', { name: 'Bike Intervals' });
    await expect(bikeSheet.getByLabel('Level', { exact: true })).toBeVisible();
    await expect(bikeSheet.getByLabel('RPM', { exact: true })).toBeVisible();
    await expect(bikeSheet.getByRole('button', { name: 'Add RPM' })).toHaveCount(0);
    await bikeSheet.getByLabel('Level', { exact: true }).fill('10');
    await bikeSheet.getByLabel('RPM', { exact: true }).fill('80');
    const saved = page.waitForResponse((response) => response.url().includes(ENDPOINT) && response.ok());
    await bikeSheet.getByRole('button', { name: 'All 3 sets' }).click();
    await bikeSheet.getByRole('button', { name: 'Save all 3 sets' }).click();
    await saved;
    await expect(did(page, 'Bike Intervals')).toHaveText(['L10 · 80 rpm', 'L10 · 80 rpm', 'L10 · 80 rpm']);

    // Non-bike cardio (Rower) shows Level only, with no RPM field or Add RPM toggle.
    await page.getByRole('button', { name: /^Row/ }).click();
    await page.getByRole('button', { name: 'Log Concept2 Rower' }).click();
    const rowerSheet = page.getByRole('dialog', { name: 'Concept2 Rower' });
    await expect(rowerSheet.getByLabel('Level', { exact: true })).toBeVisible();
    await expect(rowerSheet.getByLabel('RPM', { exact: true })).toHaveCount(0);
    await expect(rowerSheet.getByRole('button', { name: 'Add RPM' })).toHaveCount(0);
    await rowerSheet.getByRole('button', { name: 'Cancel' }).click();

    // Reload confirms Level + RPM persisted in D1 and renders again (Bike is now done, so reopen it).
    await page.reload();
    await island(page);
    await page.getByRole('button', { name: /^Bike/ }).click();
    await expect(did(page, 'Bike Intervals')).toHaveText(['L10 · 80 rpm', 'L10 · 80 rpm', 'L10 · 80 rpm']);
    const db = openD1();
    try {
      expect(db.prepare('SELECT round, level, rpm FROM logged_sets WHERE client_email = ? AND workout_date = ? AND occurrence_key = ? ORDER BY round').all(email, today, 'occurrence:logged:bike:today'))
        .toEqual([{ round: 1, level: 10, rpm: 80 }, { round: 2, level: 10, rpm: 80 }, { round: 3, level: 10, rpm: 80 }]);
    } finally { db.close(); }
  } finally {
    forgetDays(email);
  }
});
