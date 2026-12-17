import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import type { Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { serviceIdentity } from './support/service-identity';
import { openClientEditor } from './support/today-client-editor';

// Issue #485: opt-in rest timer with per-client auto-start setting.
// Every client can tap parseable rest chips manually; Coach OS controls per-client
// auto-start on "Round N done" / second side done; Coach OS preview stays read-only.

const admin = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const planUrl = 'http://127.0.0.1:4324/api/admin/save-plan';
const app = 'http://127.0.0.1:4323';
const coachOs = 'http://127.0.0.1:4322';

test.use({ viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = 'astro-dev-toolbar, #dev-client-switcher { display: none !important; }';
      document.head.appendChild(style);
    });
    // Freeze Date.now() so wall-clock countdown assertions are exact regardless of screenshot/CI speed.
    const fixedNow = Date.now();
    (window as unknown as { __now: number }).__now = fixedNow;
    Date.now = () => (window as unknown as { __now: number }).__now;
    // Record optional gentle vibration without relying on headless hardware support.
    const calls: unknown[] = [];
    (window as unknown as { __vibrateCalls: unknown[] }).__vibrateCalls = calls;
    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      value: (pattern: unknown) => {
        calls.push(pattern);
        return true;
      },
    });
  });
  mkdirSync('test-results/playwright', { recursive: true });
});

const pad = (value: number) => String(value).padStart(2, '0');
const now = new Date();
const today = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-');

const prescription = (name: string, reps = '10') => ({
  kind: 'prescription',
  occurrenceId: `occurrence:rest:${name}`,
  name,
  perRound: [{ reps, load: '', rpe: '' }],
  uniform: true,
  notes: '',
});

const sections = [
  {
    kind: 'group',
    title: 'Superset',
    rounds: 1,
    children: [{
      kind: 'group',
      rounds: 3,
      rest: '90s',
      children: [prescription('Bench Press', '12'), prescription('Seated Row', '12')],
    }],
  },
  {
    kind: 'group',
    title: 'Circuit',
    rounds: 3,
    rest: '60-90s',
    children: [prescription('Goblet Squat', '10'), prescription('Dead Bug', '8')],
  },
  {
    kind: 'group',
    title: 'Sided Warm-up',
    rounds: 2,
    sideOrder: 'left-right',
    rest: '45 sec',
    children: [prescription('Side Plank', '30s')],
  },
  {
    kind: 'group',
    title: 'Heavy',
    rounds: 2,
    rest: 'as needed',
    children: [prescription('Trap Bar Deadlift', '5')],
  },
  {
    kind: 'group',
    title: 'Nested Sided',
    rounds: 1,
    children: [{
      kind: 'group',
      rounds: 2,
      rest: '60s',
      children: [{
        kind: 'group',
        rounds: 1,
        sideOrder: 'left-right',
        children: [prescription('Bird Dog', '8')],
      }],
    }],
  },
  {
    kind: 'group',
    title: 'Outer Rest Only',
    rounds: 1,
    rest: '2 min',
    children: [{
      kind: 'group',
      rounds: 2,
      children: [prescription('Face Pull', '15'), prescription('Curl', '12')],
    }],
  },
  {
    kind: 'group',
    title: 'Tracked Multi',
    rounds: 1,
    children: [
      {
        kind: 'group',
        rounds: 2,
        rest: '60s',
        children: [{
          kind: 'group',
          rounds: 1,
          sideOrder: 'left-right',
          children: [prescription('Pallof Press', '10')],
        }],
      },
      prescription('Farmer Carry', '40m'),
    ],
  },
];

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter((file) => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

function setClientFlags(email: string, name: string, { autoRestTimer = false, roundsWrittenOut = false } = {}) {
  const db = openD1();
  try {
    db.prepare("INSERT OR IGNORE INTO clients (email, name, status) VALUES (?, ?, 'active')").run(email, name);
    db.prepare('UPDATE clients SET auto_rest_timer = ?, rounds_written_out = ? WHERE lower(email) = ?')
      .run(autoRestTimer ? 1 : 0, roundsWrittenOut ? 1 : 0, email);
  } finally {
    db.close();
  }
}

function forgetToday(email: string) {
  const db = openD1();
  try {
    db.prepare('DELETE FROM workout_checks WHERE client_email = ? AND workout_date = ?').run(email, today);
  } finally {
    db.close();
  }
}

const island = (page: Page) => page.waitForFunction(() => {
  const node = document.querySelector('astro-island[component-url*="WeeklyManager"]');
  return node && !node.hasAttribute('ssr');
});

const savedTick = (page: Page) => page.waitForResponse(
  (response) => response.url().includes('/api/feedback/workout-checks') && response.request().method() === 'POST',
);

const advanceClock = (page: Page, deltaMs: number) => page.evaluate((ms) => {
  (window as unknown as { __now: number }).__now += ms;
  document.dispatchEvent(new Event('visibilitychange'));
}, deltaMs);

test('manual rest chip taps, wall-clock accuracy across screen lock, nudges, and RoundsWrittenOut dividers', async ({ page, request }) => {
  const email = 'coach@example.com';
  const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
  expect(current.status(), await current.text()).toBe(200);
  const { data: original } = await current.json() as { data: string | null };
  const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
  const seeded = {
    ...base,
    trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date !== today), { date: today, title: 'Rest timer session', nodes: sections }],
  };

  forgetToday(email);
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(seeded) } });
  expect(saved.status(), await saved.text()).toBe(200);
  setClientFlags(email, 'E2E Coach', { autoRestTimer: false, roundsWrittenOut: false });

  try {
    await page.goto(`${app}/dashboard`);
    await island(page);

    // 1. NestedGroup badge row rest chip ("Rest 90s") has >=44px hit height and starts 1:30 countdown.
    const superset = page.getByRole('region', { name: 'Superset', exact: true });
    const nestedChip = superset.getByRole('button', { name: /Start rest timer: Rest 90s/ });
    await expect(nestedChip).toBeVisible();
    const nestedBox = (await nestedChip.boundingBox())!;
    expect(nestedBox.height).toBeGreaterThanOrEqual(44);

    // With autoRestTimer OFF, tapping "Round 1 done" does NOT auto-start the timer.
    let response = savedTick(page);
    await superset.getByRole('button', { name: 'Mark Round 1 done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(page.getByRole('region', { name: 'Rest timer' })).toHaveCount(0);

    // Tap the chip manually.
    await nestedChip.click();
    const bar = page.getByRole('region', { name: 'Rest timer' });
    await expect(bar).toBeVisible();
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('1:30');
    await page.screenshot({ path: 'test-results/playwright/rest-timer-mobile.png' });

    // No horizontal overflow at 375px with sticky bar visible.
    await page.setViewportSize({ width: 375, height: 812 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await page.setViewportSize({ width: 390, height: 844 });

    // Simulate 76s phone screen lock + wake via visibilitychange -> wall clock shows exact 0:14.
    await advanceClock(page, 76_000);
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('0:14');

    // +15s and -15s nudges work immediately.
    await bar.getByRole('button', { name: 'Add 15 seconds' }).click();
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('0:29');
    const subtract = bar.getByRole('button', { name: 'Subtract 15 seconds' });
    await subtract.focus();
    await page.keyboard.press('Enter');
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('0:14');

    // Reaching 0:00 switches to quiet "Rest over" (role="status") + gentle vibration, without blocking ticks.
    // -15s goes away with it, so its keyboard focus moves to Done (#524 L3).
    await advanceClock(page, 20_000);
    await expect(bar).toHaveAttribute('data-rest-timer-state', 'done');
    await expect(subtract).toHaveCount(0);
    await expect(bar.getByRole('button', { name: 'Dismiss rest timer' })).toBeFocused();
    await expect(bar.getByRole('status')).toHaveText('Rest over');
    const vibrateCalls = await page.evaluate(() => (window as unknown as { __vibrateCalls: unknown[] }).__vibrateCalls);
    expect(vibrateCalls).toEqual([150]);
    await page.screenshot({ path: 'test-results/playwright/rest-timer-done-mobile.png' });

    // Workout interaction stays unblocked while the bar is visible.
    response = savedTick(page);
    await superset.getByRole('button', { name: 'Bench Press done' }).click();
    expect((await response).status()).toBe(200);

    // 1-tap Done dismisses the bar, and keyboard focus goes back to the chip that started it.
    await bar.getByRole('button', { name: 'Dismiss rest timer' }).focus();
    await page.keyboard.press('Enter');
    await expect(bar).toHaveCount(0);
    await expect(nestedChip).toBeFocused();

    // 2. GroupPreamble range chip ("Rest 60-90s") starts at lower bound (1:00) and Skip dismisses.
    await page.getByRole('button', { name: /^Circuit/ }).click();
    const circuit = page.getByRole('region', { name: 'Circuit', exact: true });
    const rangeChip = circuit.getByRole('button', { name: /Start rest timer: Rest 60-90s/ });
    await expect(rangeChip).toBeVisible();
    await rangeChip.click();
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('1:00');
    // Skip turns into Done in place at 0:00, so a keyboard user waiting on it keeps focus (#524 L3).
    const skip = bar.getByRole('button', { name: 'Skip rest timer' });
    await skip.focus();
    await advanceClock(page, 61_000);
    await expect(bar).toHaveAttribute('data-rest-timer-state', 'done');
    await expect(bar.getByRole('button', { name: 'Dismiss rest timer' })).toBeFocused();
    await bar.getByRole('button', { name: 'Add 15 seconds' }).click();
    // Skip by keyboard removes the bar and returns focus to the chip.
    await skip.focus();
    await page.keyboard.press('Enter');
    await expect(bar).toHaveCount(0);
    await expect(rangeChip).toBeFocused();

    // 3. Non-parseable prose ("as needed") stays plain text with no timer button.
    await page.getByRole('button', { name: /^Heavy/ }).click();
    const heavy = page.getByRole('region', { name: 'Heavy', exact: true });
    await expect(heavy.getByText('rest as needed')).toBeVisible();
    await expect(heavy.getByRole('button', { name: /Start rest timer/ })).toHaveCount(0);

    // 4. RoundsWrittenOut dividers render as tappable chips passing R1 -> R2 context.
    forgetToday(email);
    setClientFlags(email, 'E2E Coach', { autoRestTimer: false, roundsWrittenOut: true });
    await page.reload();
    await island(page);
    const written = page.getByRole('region', { name: 'Superset', exact: true });
    const dividerChips = written.getByRole('button', { name: /Start rest timer: Rest 90s/ });
    await expect(dividerChips).toHaveCount(2);
    const dividerBox = (await dividerChips.first().boundingBox())!;
    expect(dividerBox.height).toBeGreaterThanOrEqual(44);
    await dividerChips.first().click();
    await expect(bar).toContainText('Rest · R1 → R2');
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('1:30');
    await bar.getByRole('button', { name: 'Skip rest timer' }).click();
    await expect(bar).toHaveCount(0);

    // 5. With autoRestTimer ON: Round N done and second side done auto-start the rest bar, final round does not.
    forgetToday(email);
    setClientFlags(email, 'E2E Coach', { autoRestTimer: true, roundsWrittenOut: false });
    await page.reload();
    await island(page);
    const autoSuperset = page.getByRole('region', { name: 'Superset', exact: true });
    response = savedTick(page);
    await autoSuperset.getByRole('button', { name: 'Mark Round 1 done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('Rest · R1 → R2');
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('1:30');

    // Desktop layout check too.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({ path: 'test-results/playwright/rest-timer-desktop.png' });
    await page.setViewportSize({ width: 390, height: 844 });

    await bar.getByRole('button', { name: 'Skip rest timer' }).click();
    await expect(bar).toHaveCount(0);

    response = savedTick(page);
    await autoSuperset.getByRole('button', { name: 'Mark Round 2 done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toContainText('Rest · R2 → R3');
    await bar.getByRole('button', { name: 'Skip rest timer' }).click();

    // Final round (Round 3 of 3) finishes the section and does NOT start a rest timer.
    response = savedTick(page);
    await autoSuperset.getByRole('button', { name: 'Mark Round 3 done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toHaveCount(0);

    // Side-ordered section: first side ("Left side done") does NOT start timer; second side ("Right side done") does!
    await page.getByRole('button', { name: /^Sided Warm-up/ }).click();
    const sided = page.getByRole('region', { name: 'Sided Warm-up', exact: true });
    response = savedTick(page);
    await sided.getByRole('button', { name: 'Left side done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toHaveCount(0);

    response = savedTick(page);
    await sided.getByRole('button', { name: 'Right side done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('Rest · R1 → R2');
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('0:45');
    await bar.getByRole('button', { name: 'Skip rest timer' }).click();
    await expect(bar).toHaveCount(0);

    // Nested SidedPass completing the enclosing block's round starts the enclosing block's rest.
    await page.getByRole('button', { name: /^Nested Sided/ }).click();
    const nestedSided = page.getByRole('region', { name: 'Nested Sided', exact: true });
    response = savedTick(page);
    await nestedSided.getByRole('button', { name: 'Left side done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toHaveCount(0);
    response = savedTick(page);
    await nestedSided.getByRole('button', { name: 'Right side done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('Rest · S1 → S2');
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('1:00');
    await bar.getByRole('button', { name: 'Skip rest timer' }).click();
    await expect(bar).toHaveCount(0);

    // A one-pass section's own rest does NOT auto-start between rounds of an inner block with no rest of its own.
    await page.getByRole('button', { name: /^Outer Rest Only/ }).click();
    const outerOnly = page.getByRole('region', { name: 'Outer Rest Only', exact: true });
    response = savedTick(page);
    await outerOnly.getByRole('button', { name: 'Mark Round 1 done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toHaveCount(0);

    // SidedPass inside a self-tracked repeating block (one-pass section with multiple children) auto-starts that block's rest.
    await page.getByRole('button', { name: /^Tracked Multi/ }).click();
    const trackedMulti = page.getByRole('region', { name: 'Tracked Multi', exact: true });
    response = savedTick(page);
    await trackedMulti.getByRole('button', { name: 'Left side done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toHaveCount(0);
    response = savedTick(page);
    await trackedMulti.getByRole('button', { name: 'Right side done', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('Rest · R1 → R2');
    await expect(bar.getByTestId('rest-timer-remaining')).toHaveText('1:00');
  } finally {
    setClientFlags(email, 'E2E Coach', { autoRestTimer: false, roundsWrittenOut: false });
    const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
    expect(restored.status(), await restored.text()).toBe(200);
    forgetToday(email);
  }
});

test('Coach OS Edit Client toggle saves auto-start rest timer, and ClientDashboardScreen preview stays read-only', async ({ page, request }) => {
  const email = 'e2e-rest-timer@example.com';
  const name = 'Rest Timer Client';
  const saved = await savePlanFixture(request, planUrl, {
    headers: admin,
    data: { email, data: JSON.stringify({ name, email, joined: '2026-01-01', trainingPlan: [{ date: today, title: 'Preview rest session', nodes: sections }] }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  setClientFlags(email, name, { autoRestTimer: false, roundsWrittenOut: false });
  const mirror = new DatabaseSync(process.env.COACH_OS_DB_PATH ?? path.resolve('.e2e-state/coach.db'));
  try {
    mirror.prepare("INSERT OR IGNORE INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', 0)").run(email, name);
  } finally {
    mirror.close();
  }

  // Toggle starts off in Edit Client dialog, saves straight to D1, and persists across reopen.
  await page.setViewportSize({ width: 1280, height: 900 });
  await openClientEditor(page, coachOs, name);
  const toggle = page.getByRole('checkbox', { name: /Auto-start rest timer/ });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/rest-timer-setting.png' });

  // Confirm persisted via settings endpoint.
  const settingsResp = await request.get(`${coachOs}/api/client-communication?email=${encodeURIComponent(email)}&view=settings`);
  expect(settingsResp.status(), await settingsResp.text()).toBe(200);
  expect((await settingsResp.json()).autoRestTimer).toBe(true);

  // Coach OS ClientDashboardScreen preview stays read-only: plain text rest, never starts a timer.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${coachOs}/client-dashboard/${encodeURIComponent(email)}`);
  const superset = page.getByRole('region', { name: 'Superset', exact: true });
  await expect(superset).toBeVisible();
  await expect(superset.getByText('rest 90s')).toBeVisible();
  await expect(superset.getByRole('button', { name: /Start rest timer/ })).toHaveCount(0);
  await superset.getByRole('button', { name: 'Mark Round 1 done', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Rest timer' })).toHaveCount(0);
});
