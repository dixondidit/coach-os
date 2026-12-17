import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import type { Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { serviceIdentity } from './support/service-identity';
import { openClientEditor } from './support/today-client-editor';

// Issue #419: a client with "Write workouts out round by round" on reads each
// superset and circuit one round at a time. A tick there is the Completion
// Mark today's view writes, and Coach's Coach OS preview follows the setting.

const admin = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const planUrl = 'http://127.0.0.1:4324/api/admin/save-plan';
const app = 'http://127.0.0.1:4323';
const coachOs = 'http://127.0.0.1:4322';

test.use({ viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar { display: none !important; }';
    document.head.appendChild(style);
  }));
  mkdirSync('test-results/playwright', { recursive: true });
});

// Today's key as the dashboard computes it (local time); the browser runs on this same clock.
const pad = (value: number) => String(value).padStart(2, '0');
const now = new Date();
const today = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-');

const prescription = (name: string, perRound: Array<{ reps: string; load: string; rpe: string; duration?: string }>) => ({
  kind: 'prescription', occurrenceId: `occurrence:written:${name}`, name, perRound, uniform: perRound.length === 1, notes: '',
});
/** The ramp superset from the client's own example, and a sided pair before two bilateral moves. */
const sections = [{
  kind: 'group', title: 'Superset', rounds: 1, children: [{ kind: 'group', rounds: 3, rest: '90s', children: [
    prescription('Bench Press', [{ reps: '15', load: '100#', rpe: '' }, { reps: '12', load: '120#', rpe: '' }, { reps: '10', load: '140#', rpe: '' }]),
    prescription('Bosu Plank Tilts', [{ reps: '10', load: '', rpe: '' }, { reps: '20', load: '', rpe: '' }, { reps: '30', load: '', rpe: '' }]),
  ] }],
}, {
  kind: 'group', title: 'Posterior Chain', rounds: 1, children: [{ kind: 'group', rounds: 3, children: [
    { kind: 'group', rounds: 1, sideOrder: 'left-right', children: [
      prescription('Shoulder Rotations', [{ reps: '10', load: '15#', rpe: '' }]),
      prescription('Prone Hovers', [{ reps: '8-10', load: '2#', rpe: '' }]),
    ] },
    prescription('Hover Abductions', [{ reps: '10', load: '20#', rpe: '' }]),
    prescription('Floor Press Hovers', [{ reps: '15', load: '20#', rpe: '' }]),
  ] }],
}];

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

/** The client's registry row in the Worker's D1, with the setting. */
function setWrittenOut(email: string, name: string, on: boolean) {
  const db = openD1();
  try {
    db.prepare("INSERT OR IGNORE INTO clients (email, name, status) VALUES (?, ?, 'active')").run(email, name);
    db.prepare('UPDATE clients SET rounds_written_out = ? WHERE lower(email) = ?').run(on ? 1 : 0, email);
  } finally { db.close(); }
}

/** The saved Completion Mark for one set, or undefined. */
function savedMark(email: string, occurrence: string, round: number, side: string) {
  const db = openD1();
  try {
    return db.prepare('SELECT checked FROM workout_checks WHERE client_email = ? AND workout_date = ? AND occurrence_key = ? AND round = ? AND side = ?')
      .get(email, today, occurrence, round, side) as { checked: number } | undefined;
  } finally { db.close(); }
}

function forgetToday(email: string) {
  const db = openD1();
  try { db.prepare('DELETE FROM workout_checks WHERE client_email = ? AND workout_date = ?').run(email, today); }
  finally { db.close(); }
}

const island = (page: Page) => page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return node && !node.hasAttribute('ssr'); });
const savedTick = (page: Page) => page.waitForResponse((response) => response.url().includes('/api/feedback/workout-checks') && response.request().method() === 'POST');

test('a client who opts in reads rounds written out, and a tick there is the mark today\'s view writes', async ({ page, request }) => {
  // Only the signed-in client writes marks, so this runs as the mock user and puts that user's plan back after.
  const email = 'coach@example.com';
  const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
  expect(current.status(), await current.text()).toBe(200);
  const { data: original } = await current.json() as { data: string | null };
  const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
  const seeded = { ...base, trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date !== today), { date: today, title: 'Written out session', nodes: sections }] };
  forgetToday(email);
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(seeded) } });
  expect(saved.status(), await saved.text()).toBe(200);
  setWrittenOut(email, 'E2E Coach', true);
  try {
    await page.goto(`${app}/dashboard`);
    await island(page);
    const superset = page.getByRole('region', { name: 'Superset', exact: true });
    await expect(superset.getByText('3 rounds. Rest 90s between rounds.')).toBeVisible();
    const round1 = superset.getByRole('region', { name: 'Round 1' });
    await expect(round1).toHaveAttribute('data-round-state', 'current');
    await expect(round1).toContainText('15 Bench Press @ 100#');
    await expect(round1.getByRole('link', { name: 'Form check for Bench Press', exact: true })).toBeVisible();
    await expect(round1.getByRole('link', { name: 'Form check for Bosu Plank Tilts', exact: true })).toBeVisible();
    await expect(superset.getByRole('region', { name: 'Round 2' }).getByRole('link', { name: /Form check/ })).toHaveCount(0);
    await expect(superset.getByRole('region', { name: 'Round 3' }).getByRole('link', { name: /Form check/ })).toHaveCount(0);
    await expect(superset.getByRole('region', { name: 'Round 3' })).toContainText('10 Bench Press @ 140#');
    await expect(superset.getByRole('region', { name: 'Round 3' })).toContainText('30 Bosu Plank Tilts');
    await page.screenshot({ path: 'test-results/playwright/rounds-written-out-mobile.png', fullPage: true });

    // One line, one mark: Bench Press, round 1, no side.
    await page.setViewportSize({ width: 375, height: 812 });
    const benchTick = superset.getByRole('button', { name: 'Bench Press round 1 done' });
    const bosuTick = superset.getByRole('button', { name: 'Bosu Plank Tilts round 1 done' });
    const benchBox = (await benchTick.boundingBox())!;
    const bosuBox = (await bosuTick.boundingBox())!;
    expect(benchBox.width).toBeGreaterThanOrEqual(44);
    expect(benchBox.height).toBeGreaterThanOrEqual(44);
    expect(bosuBox.width).toBeGreaterThanOrEqual(44);
    expect(bosuBox.height).toBeGreaterThanOrEqual(44);
    expect(benchBox.y + benchBox.height).toBeLessThanOrEqual(bosuBox.y + 0.5);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await page.setViewportSize({ width: 390, height: 844 });
    let response = savedTick(page);
    await benchTick.click();
    expect((await response).status()).toBe(200);
    expect(savedMark(email, 'occurrence:written:Bench Press', 1, '')?.checked).toBe(1);

    // A sided pair reads Left, Right, then Both sides in each round, and each side ticks on its own.
    await page.getByRole('button', { name: /^Posterior Chain/ }).click();
    const chain = page.getByRole('region', { name: 'Posterior Chain', exact: true });
    await expect(chain.getByText('In each round, the left side, then the right, then both sides.')).toBeVisible();
    await expect(chain.getByRole('button', { name: 'Left side done' })).toHaveCount(0);
    response = savedTick(page);
    await chain.getByRole('button', { name: 'Shoulder Rotations right side round 1 done' }).click();
    expect((await response).status()).toBe(200);
    expect(savedMark(email, 'occurrence:written:Shoulder Rotations', 1, 'right')?.checked).toBe(1);
    await page.screenshot({ path: 'test-results/playwright/rounds-written-out-sided-mobile.png', fullPage: true });

    // Off: today's view reads the same mark on the same row, and unticking it there clears that row.
    await expect.poll(() => page.evaluate(() => localStorage.getItem('coach-os:completion-marks:pending:coach@example.com'))).toBeNull();
    setWrittenOut(email, 'E2E Coach', false);
    await page.reload();
    await island(page);
    const plain = page.getByRole('region', { name: 'Superset', exact: true });
    await expect(plain.getByRole('region', { name: 'Round 1' })).toHaveCount(0);
    const benchRow = plain.getByRole('button', { name: 'Bench Press done' });
    await expect(benchRow).toHaveAttribute('aria-pressed', 'true');
    response = savedTick(page);
    await benchRow.click();
    expect((await response).status()).toBe(200);
    expect(savedMark(email, 'occurrence:written:Bench Press', 1, '')?.checked).toBe(0);

    // On again: "Round 1 done" ticks the round and the next round becomes current.
    setWrittenOut(email, 'E2E Coach', true);
    await page.reload();
    await island(page);
    const rounds = page.getByRole('region', { name: 'Superset', exact: true });
    response = savedTick(page);
    await rounds.getByRole('region', { name: 'Round 1' }).getByRole('button', { name: 'Mark Round 1 done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(rounds.getByRole('region', { name: 'Round 1' })).toHaveAttribute('data-round-state', 'done');
    await expect(rounds.getByRole('region', { name: 'Round 2' })).toHaveAttribute('data-round-state', 'current');
    await expect(rounds.getByRole('img', { name: 'Round 1, done' })).toBeVisible();
  } finally {
    setWrittenOut(email, 'E2E Coach', false);
    const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
    expect(restored.status(), await restored.text()).toBe(200);
    forgetToday(email);
  }
});

test('the Coach OS toggle saves the setting, and the client preview follows it', async ({ page, request }) => {
  const email = 'e2e-written-out@example.com';
  const name = 'Written Out Client';
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify({ name, email, joined: '2026-01-01', trainingPlan: [{ date: today, title: 'Preview session', nodes: sections }] }) } });
  expect(saved.status(), await saved.text()).toBe(200);
  setWrittenOut(email, name, false);
  const mirror = new DatabaseSync(process.env.COACH_OS_DB_PATH ?? path.resolve('.e2e-state/coach.db'));
  try { mirror.prepare("INSERT OR IGNORE INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', 0)").run(email, name); }
  finally { mirror.close(); }

  await page.setViewportSize({ width: 1280, height: 900 });
  await openClientEditor(page, coachOs, name);
  const box = page.getByRole('checkbox', { name: /Write workouts out round by round/ });
  await expect(box).toBeEnabled();
  await expect(box).not.toBeChecked();
  await box.check();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/rounds-written-out-setting.png' });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${coachOs}/client-dashboard/${encodeURIComponent(email)}`);
  const superset = page.getByRole('region', { name: 'Superset', exact: true });
  await expect(superset.getByRole('region', { name: 'Round 1' })).toContainText('15 Bench Press @ 100#');
  // The preview never logs or offers Form check.
  await expect(superset.getByRole('button', { name: /^Log / })).toHaveCount(0);
  await expect(superset.getByRole('link', { name: /Form check/ })).toHaveCount(0);
});
