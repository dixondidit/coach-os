import { readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';
import { formatDateKey, formatWeekMonthRange, getWeekKeys } from '../src/utils/date';

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter((file) => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

test('client sees explicit bilateral order, show-only ticks under impersonation, and authored ramp sets', async ({ page, request }) => {
  const email = 'e2e-side-order@example.com';
  // Today's key as the dashboard computes it (local time); the browser runs on this same clock.
  const now = new Date();
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const prescription = (name: string, perRound: Array<{ reps: string; load: string; rpe: string; duration?: string }>, uniform: boolean) => ({
    kind: 'prescription', occurrenceId: `occurrence:${name}`, name, perRound, uniform, notes: '',
  });
  const data = {
    name: 'Side Order Client', email, joined: '2026-01-01', trainingPlan: [{ date, title: 'Bilateral session', nodes: [{
      kind: 'group', title: 'Warm-up', rounds: 2, sideOrder: 'right-left', children: [
        prescription('Adductor hold', [{ reps: '', load: '', rpe: '', duration: '30s' }], true),
        prescription('Hip raise', [{ reps: '10', load: '', rpe: '' }], true),
      ],
    }, {
      kind: 'group', title: 'Strength', rounds: 1, children: [{ kind: 'group', rounds: 5, children: [
        prescription('Deadlift ramp', [
          { reps: '10', load: '160 lb', rpe: '' }, { reps: '12', load: '180 lb', rpe: '' },
          { reps: '15', load: '200 lb', rpe: '' }, { reps: '12', load: '180 lb', rpe: '' },
          { reps: '10', load: '160 lb', rpe: '' },
        ], false),
      ] }],
    }, {
      // A superset of two ramps: the block's rounds belong in the section header.
      kind: 'group', title: 'Set C', rounds: 1, children: [{ kind: 'group', rounds: 3, children: [
        prescription('Bench Press', [{ reps: '15', load: '100#', rpe: '' }, { reps: '12', load: '120#', rpe: '' }, { reps: '10', load: '140#', rpe: '' }], false),
        prescription('Bosu Plank Tilts', [{ reps: '10', load: '', rpe: '' }, { reps: '20', load: '', rpe: '' }, { reps: '30', load: '', rpe: '' }], false),
      ] }],
    }, {
      // A sided pair inside a superset (#311): one pass of both sides per round
      // of the block, so its own count is 1; save-plan refuses more (#314, #505).
      kind: 'group', title: 'Posterior Chain', rounds: 1, children: [{ kind: 'group', rounds: 3, children: [
        { kind: 'group', rounds: 1, sideOrder: 'left-right', children: [
          prescription('Seated Upright Shoulder Rotations with Shrug', [{ reps: '10', load: '15#', rpe: '' }], true),
          prescription('Loaded Prone Shoulder Hovers', [{ reps: '8-10', load: '2#', rpe: '' }], true),
        ] },
        { kind: 'group', rounds: 1, children: [
          prescription('floor press hover abductions', [{ reps: '10', load: '20#', rpe: '' }], true),
          prescription('Floor Press Hovers', [{ reps: '15', load: '20#', rpe: '' }], true),
        ] },
      ] }],
    }] }],
  };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
    data: { email, data: JSON.stringify(data) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}`);
  await page.waitForFunction(() => { const island = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return island && !island.hasAttribute('ssr'); });
  // One list, one side at a time: the switch starts on the authored first side.
  await expect(page.getByText('Do everything below on one side, then switch.')).toBeVisible();
  const warmUp = page.getByRole('region', { name: 'Warm-up' });
  await expect(warmUp.getByRole('button', { name: 'Right', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(warmUp.getByRole('button', { name: 'Left', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(warmUp.getByRole('heading', { name: 'Adductor hold' })).toBeVisible();
  await expect(warmUp.getByRole('heading', { name: 'Hip raise' })).toBeVisible();
  await expect(warmUp.getByText('30s', { exact: true })).toBeVisible();
  // Finishing a side moves to the other; finishing both ticks the round in the header.
  await warmUp.getByRole('button', { name: 'Right side done' }).click();
  await expect(warmUp.getByRole('button', { name: 'Left', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(warmUp.getByRole('img', { name: 'Round 1, in progress' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/playwright/workout-side-switch-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await warmUp.getByRole('button', { name: 'Left side done' }).click();
  await expect(warmUp.getByRole('img', { name: 'Round 1, done' })).toBeVisible();
  await expect(warmUp.getByRole('img', { name: 'Round 2, in progress' })).toBeVisible();
  // Impersonating a client shows their saved ticks but never writes (ADR 0045):
  // nothing was queued, and a reload starts over.
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('coach-os:completion-marks:pending')))).toEqual([]);
  await page.reload();
  await expect(page.getByRole('region', { name: 'Warm-up' }).getByRole('button', { name: 'Right', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: 'Warm-up' }).getByRole('img', { name: 'Round 1, in progress' })).toBeVisible();
  // The next section is collapsed to a row until opened.
  await page.getByRole('button', { name: /^Strength/ }).click();
  await expect(page.getByRole('columnheader', { name: 'Set', exact: true }).last()).toBeVisible();
  await expect(page.getByText('200 lb', { exact: true }).last()).toBeVisible();
  await expect(page.getByText('5 sets total', { exact: true }).last()).toBeVisible();
  // A straight-set block hoists its sets into the header, so the tracker says "Set".
  const strength = page.getByRole('region', { name: 'Strength' });
  await expect(strength.getByRole('img', { name: 'Set 1, in progress' })).toBeVisible();
  // A superset of ramps: the tracker says "Round", the block names itself and its order,
  // and the tracked round is lit in every ramp table at once.
  await page.getByRole('button', { name: /^Set C/ }).click();
  const setC = page.getByRole('region', { name: 'Set C' });
  await expect(setC.getByText('Superset · 3 rounds', { exact: true })).toBeVisible();
  await expect(setC.getByText('Back to back · each round changes')).toBeVisible();
  await expect(setC.getByRole('columnheader', { name: 'Round', exact: true })).toHaveCount(2);
  await expect(setC.getByRole('img', { name: 'Round 1, in progress' })).toBeVisible();
  await expect(setC.locator('tr[data-round-state="current"]')).toHaveCount(2);
  await expect(setC.locator('tr[data-round-state="current"]').first()).toContainText('100#');
  await setC.getByRole('button', { name: 'Round 1 done' }).click();
  await expect(setC.getByRole('img', { name: 'Round 2, in progress' })).toBeVisible();
  await expect(setC.locator('tr[data-round-state="current"]').first()).toContainText('120#');
  await expect(setC.locator('tr[data-round-state="done"]')).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/playwright/workout-superset-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  // A sided pair inside a superset reads left, then right, then the bilateral moves (#311):
  // the pair is inset under its own title, its own round count is not shown, and
  // the side starts over with each round of the block.
  await page.getByRole('button', { name: /^Posterior Chain/ }).click();
  const chain = page.getByRole('region', { name: 'Posterior Chain' });
  await expect(chain.getByText('Superset · 3 rounds', { exact: true })).toBeVisible();
  await expect(chain.getByText('Left side of Seated Upright Shoulder Rotations with Shrug and Loaded Prone Shoulder Hovers, then right, then floor press hover abductions, then Floor Press Hovers, back to back.')).toBeVisible();
  await expect(chain.getByText('Left, then right', { exact: true })).toBeVisible();
  await expect(chain.getByText('Do these 2 on your left, then your right.')).toBeVisible();
  await expect(chain.getByText('Then, both sides', { exact: true })).toBeVisible();
  await expect(chain.getByText(/Round 1 of 2/)).toHaveCount(0);
  await expect(chain.getByRole('button', { name: 'Left', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await chain.getByRole('button', { name: 'Left side done' }).click();
  await expect(chain.getByRole('button', { name: 'Right', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300); // let the switch's colour transition settle for the review image
  await page.screenshot({ path: 'test-results/playwright/workout-sided-superset-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await chain.getByRole('button', { name: 'Right side done' }).click();
  await expect(chain.getByRole('status')).toHaveText('Both sides done.');
  await chain.getByRole('button', { name: 'Round 1 done' }).click();
  await expect(chain.getByRole('img', { name: 'Round 2, in progress' })).toBeVisible();
  await expect(chain.getByRole('button', { name: 'Left', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(chain.getByRole('button', { name: 'Left side done' })).toBeVisible();
  await page.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.locator('#printable-workout').getByText('Adductor hold', { exact: true })).toHaveCount(2);
  await page.getByRole('heading', { name: 'Print Workout' }).locator('xpath=following-sibling::button').click();
  await expect(page.getByRole('heading', { name: 'Print Workout' })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/playwright/workout-side-order.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: 'test-results/playwright/workout-side-order-mobile.png', fullPage: true });
});

test('a signed-in client\'s exercise, round and side ticks are saved and survive a reload', async ({ page, request }) => {
  // Only the signed-in client writes Completion Marks, so this runs as the mock
  // user rather than through ?impersonate=, and puts that user's plan back after.
  const email = 'coach@example.com';
  const admin = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
  const planUrl = 'http://127.0.0.1:4324/api/admin/save-plan';
  const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
  expect(current.status(), await current.text()).toBe(200);
  const { data: original } = await current.json() as { data: string | null };
  const now = new Date();
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const prescription = (name: string) => ({
    kind: 'prescription', occurrenceId: `occurrence:marks:${name}`, name, perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '',
  });
  // The seeded plan predates the publish schema's `joined`; give it one so it can be saved, and restored after.
  const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
  const plan = {
    ...base,
    trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date !== date), { date, title: 'Saved ticks session', nodes: [
      { kind: 'group', title: 'Pair', rounds: 1, children: [{ kind: 'group', rounds: 2, children: [prescription('Goblet Squat'), prescription('Bench Press')] }] },
      { kind: 'group', title: 'Single leg', rounds: 1, sideOrder: 'left-right', children: [prescription('Split Squat')] },
    ] }],
  };
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  try {
    const island = () => page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return node && !node.hasAttribute('ssr'); });
    const savedTick = () => page.waitForResponse((response) => response.url().includes('/api/feedback/workout-checks') && response.request().method() === 'POST');
    const reloadClean = async () => {
      // Every tick reached the server, so what comes back after a reload is the saved state, not this device's queue.
      await expect.poll(() => page.evaluate(() => localStorage.getItem('coach-os:completion-marks:pending:coach@example.com'))).toBeNull();
      await page.reload();
      await island();
    };
    await page.goto('http://127.0.0.1:4323/dashboard');
    await island();
    const pair = page.getByRole('region', { name: 'Pair' });
    await expect(pair.getByRole('img', { name: 'Round 1, in progress' })).toBeVisible();

    // One exercise ticked inside round 1.
    let response = savedTick();
    await pair.getByRole('button', { name: 'Goblet Squat done' }).click();
    expect((await response).status()).toBe(200);
    await expect(pair.getByRole('button', { name: 'Goblet Squat done' })).toHaveAttribute('aria-pressed', 'true');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300); // let the tick's colour transition settle for the review image
    await page.screenshot({ path: 'test-results/playwright/workout-exercise-ticks-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
    await reloadClean();
    await expect(pair.getByRole('button', { name: 'Goblet Squat done' })).toHaveAttribute('aria-pressed', 'true');
    await expect(pair.getByRole('button', { name: 'Bench Press done' })).toHaveAttribute('aria-pressed', 'false');

    // Ticking the other exercise finishes the round; the rows move on to round 2.
    response = savedTick();
    await pair.getByRole('button', { name: 'Bench Press done' }).click();
    expect((await response).status()).toBe(200);
    await expect(pair.getByRole('img', { name: 'Round 1, done' })).toBeVisible();
    await expect(pair.getByRole('img', { name: 'Round 2, in progress' })).toBeVisible();
    await expect(pair.getByRole('button', { name: 'Goblet Squat done' })).toHaveAttribute('aria-pressed', 'false');

    // An untick is saved too.
    response = savedTick();
    await pair.getByRole('button', { name: 'Undo round 1' }).click();
    expect((await response).status()).toBe(200);
    await expect(pair.getByRole('img', { name: 'Round 1, in progress' })).toBeVisible();
    response = savedTick();
    await pair.getByRole('button', { name: 'Round 1 done' }).click();
    expect((await response).status()).toBe(200);

    // One side of the sided section.
    await page.getByRole('button', { name: /^Single leg/ }).click();
    const single = page.getByRole('region', { name: 'Single leg' });
    response = savedTick();
    await single.getByRole('button', { name: 'Left side done' }).click();
    expect((await response).status()).toBe(200);
    await expect(single.getByRole('button', { name: 'Right', exact: true })).toHaveAttribute('aria-pressed', 'true');

    await reloadClean();
    // The day reopens on its first unfinished section, with round 1 still done.
    await expect(pair.getByRole('img', { name: 'Round 1, done' })).toBeVisible();
    await expect(pair.getByRole('img', { name: 'Round 2, in progress' })).toBeVisible();
    await page.getByRole('button', { name: /^Single leg/ }).click();
    await expect(single.getByRole('button', { name: 'Right', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(single.getByRole('button', { name: 'Left', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await expect(single.getByRole('button', { name: 'Right side done' })).toBeVisible();

    // Leaving the day and coming back keeps everything, and reopens the first unfinished section.
    const todayLabel = await page.locator('button[aria-current="date"]').getAttribute('aria-label');
    await page.locator('.grid-cols-7 button:not([aria-current])').first().click();
    await expect(page.getByRole('region', { name: 'Pair' })).toHaveCount(0);
    await page.getByRole('button', { name: todayLabel!, exact: true }).click();
    await expect(pair.getByRole('img', { name: 'Round 1, done' })).toBeVisible();
    await expect(pair.getByRole('img', { name: 'Round 2, in progress' })).toBeVisible();

    // A save that fails waits for its retry rather than resending on every render.
    let attempts = 0;
    await page.route('**/api/feedback/workout-checks', (route) => { attempts += 1; return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }); });
    await pair.getByRole('button', { name: 'Goblet Squat done' }).click();
    await expect(page.getByText(/Your ticks are not saved yet/)).toBeVisible();
    await page.waitForTimeout(1_200);
    expect(attempts).toBe(1);
    response = savedTick();
    await page.unroute('**/api/feedback/workout-checks');
    expect((await response).status()).toBe(200);
    await expect(page.getByText(/Your ticks are not saved yet/)).toHaveCount(0);
    await reloadClean();
    await expect(pair.getByRole('button', { name: 'Goblet Squat done' })).toHaveAttribute('aria-pressed', 'true');

    // With both sides done, either side's rows can still be unticked one by one.
    await page.getByRole('button', { name: /^Single leg/ }).click();
    response = savedTick();
    await single.getByRole('button', { name: 'Right side done' }).click();
    expect((await response).status()).toBe(200);
    await expect(single.getByRole('status')).toHaveText('Both sides done.');
    await single.getByRole('button', { name: 'Left', exact: true }).click();
    await expect(single.getByRole('button', { name: 'Split Squat done' })).toHaveAttribute('aria-pressed', 'true');
    response = savedTick();
    await single.getByRole('button', { name: 'Split Squat done' }).click();
    expect((await response).status()).toBe(200);
    await expect(single.getByRole('button', { name: 'Left side done' })).toBeVisible();

    // "Mark whole workout done" (#319) ticks only what is left (Bench Press round 2 and the left
    // Split Squat), collapses the day, and offers Undo in its place rather than a confirm.
    response = savedTick();
    await page.getByRole('button', { name: 'Mark whole workout done' }).click();
    const sent = (await response).request().postDataJSON() as { marks: Array<{ occurrence: string; checked: boolean }> };
    expect(sent.marks.map((mark) => [mark.occurrence, mark.checked]).sort()).toEqual([['occurrence:marks:Bench Press', true], ['occurrence:marks:Split Squat', true]]);
    await expect(page.getByText('Marked 2 sets done', { exact: true })).toBeVisible();
    await expect(pair).toHaveCount(0);
    await expect(single).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: 'test-results/playwright/workout-whole-done-undo-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
    response = savedTick();
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    expect((await response).status()).toBe(200);
    await reloadClean();
    // Undo took back only the tap: the ticks made one by one are still there.
    await expect(pair.getByRole('img', { name: 'Round 1, done' })).toBeVisible();
    await expect(pair.getByRole('button', { name: 'Goblet Squat done' })).toHaveAttribute('aria-pressed', 'true');
    await expect(pair.getByRole('button', { name: 'Bench Press done' })).toHaveAttribute('aria-pressed', 'false');

    // Once every set is ticked the button gives way to a way to clear the day.
    response = savedTick();
    await page.getByRole('button', { name: 'Mark whole workout done' }).click();
    expect((await response).status()).toBe(200);
    await reloadClean();
    await expect(page.getByText('Whole workout done.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark whole workout done' })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: 'test-results/playwright/workout-whole-done-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 720 });
    response = savedTick();
    await page.getByRole('button', { name: 'Clear all ticks' }).click();
    expect((await response).status()).toBe(200);
    await reloadClean();
    await expect(pair.getByRole('img', { name: 'Round 1, in progress' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark whole workout done' })).toBeVisible();
  } finally {
    const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
    expect(restored.status(), await restored.text()).toBe(200);
  }
});

test('dashboard landmarks, skip link, contrast, week-strip labels, and 44px touch targets hold at 375px', async ({ page, request }) => {
  const email = 'e2e-workout-a11y@example.com';
  const now = new Date();
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const prescription = (name: string, notes = '') => ({
    kind: 'prescription', occurrenceId: `occurrence:a11y:${name}`, name, perRound: [{ reps: '10', load: '20#', rpe: '' }], uniform: true, notes,
  });
  const data = {
    name: 'A11y Client', email, joined: '2026-01-01', trainingPlan: [{ date, title: 'A11y ledger check', nodes: [
      { kind: 'group', title: 'Prep', rounds: 1, children: [
        prescription('Band Pull-apart', 'Keep ribs down and pause at full span.'),
        prescription('Scap Push-up', 'Protract smoothly without shrugging.'),
      ] },
      { kind: 'group', title: 'Strength', rounds: 1, children: [{ kind: 'group', rounds: 5, children: [
        prescription('Goblet Squat'),
        prescription('Split Squat'),
      ] }] },
    ] }],
  };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
    data: { email, data: JSON.stringify(data) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}#preserve-step`);
  await page.waitForFunction(() => { const island = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return island && !island.hasAttribute('ssr'); });

  const expectTargetAtLeast44 = async (locator: ReturnType<typeof page.locator>, label: string) => {
    const box = await locator.boundingBox();
    expect(box, `${label} bounding box`).not.toBeNull();
    expect(box!.width, `${label} width`).toBeGreaterThanOrEqual(44);
    expect(box!.height, `${label} height`).toBeGreaterThanOrEqual(44);
    return box!;
  };
  const expectNoOverlap = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }, label: string) => {
    const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    expect(overlapX > 0.5 && overlapY > 0.5, `${label} should not overlap`).toBe(false);
  };

  // First Tab reveals the skip link; Enter jumps past header/tabs into <main id="main-content">.
  await page.keyboard.press('Tab');
  const skipLink = page.getByRole('link', { name: 'Skip to main content' });
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toBeVisible();
  await expect(skipLink).toHaveAttribute('href', '#main-content');
  await expectTargetAtLeast44(skipLink, 'Skip to main content');
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('main-content');
  expect(await page.evaluate(() => location.hash)).toBe('#preserve-step');
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => {
    const main = document.getElementById('main-content');
    return Boolean(main && document.activeElement && document.activeElement !== main && main.contains(document.activeElement));
  })).toBe(true);

  // DashboardHeader renders as a <header> banner landmark, not a duplicate <nav>.
  const banner = page.getByRole('banner', { name: 'Dashboard header' });
  await expect(banner).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Dashboard header' })).toHaveCount(0);
  await expectTargetAtLeast44(banner.getByRole('link', { name: 'Settings' }), 'Settings');

  // Week-strip prev/next arrows are >= 44x44 and day labels announce today and workout vs rest day.
  const prevWeek = await expectTargetAtLeast44(page.getByRole('button', { name: 'Previous Week' }), 'Previous Week');
  const nextWeek = await expectTargetAtLeast44(page.getByRole('button', { name: 'Next Week' }), 'Next Week');
  expectNoOverlap(prevWeek, nextWeek, 'Previous Week vs Next Week');
  const todayButton = page.locator('button[aria-current="date"]');
  await expect(todayButton).toHaveAttribute('aria-label', /, today, workout scheduled$/);
  const restDayButton = page.locator('.grid-cols-7 button:not([aria-current])').first();
  await expect(restDayButton).toHaveAttribute('aria-label', /, nothing scheduled$/);
  const todayBox = (await todayButton.boundingBox())!;
  expectNoOverlap(prevWeek, todayBox, 'Previous Week vs day button');

  // Collapsed 'todo' StatusRing uses border-dash-control-edge (#8b8f95 -> rgb(139, 143, 149)).
  const collapsedStrength = page.getByRole('button', { name: /^Strength/ });
  const todoBorderColor = await collapsedStrength.locator('span[aria-hidden="true"]').first().evaluate((el) => getComputedStyle(el).borderTopColor);
  expect(todoBorderColor).toBe('rgb(139, 143, 149)');

  // Open single-round section: "Done" pill, exercise row ticks, and chevron-only RowStill buttons are >= 44x44 with no overlap.
  const prep = page.getByRole('region', { name: 'Prep' });
  const prepHeader = (await prep.locator('[data-section-header="0"]').boundingBox())!;
  const donePill = await expectTargetAtLeast44(prep.getByRole('button', { name: 'Done', exact: true }), 'Single-round Done pill');
  expectNoOverlap(prepHeader, donePill, 'Prep header vs Done pill');

  const tick1 = await expectTargetAtLeast44(prep.getByRole('button', { name: 'Band Pull-apart done' }), 'Band Pull-apart tick');
  const tick2 = await expectTargetAtLeast44(prep.getByRole('button', { name: 'Scap Push-up done' }), 'Scap Push-up tick');
  expectNoOverlap(tick1, tick2, 'Adjacent exercise ticks');

  const chevron1 = await expectTargetAtLeast44(prep.getByRole('button', { name: 'Show details for Band Pull-apart' }), 'Chevron RowStill 1');
  const chevron2 = await expectTargetAtLeast44(prep.getByRole('button', { name: 'Show details for Scap Push-up' }), 'Chevron RowStill 2');
  expectNoOverlap(chevron1, chevron2, 'Adjacent chevron RowStill buttons');
  await prep.getByRole('button', { name: 'Show details for Band Pull-apart' }).click();
  await expect(prep.getByText('Keep ribs down and pause at full span.')).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/workout-a11y-prep-375.png', fullPage: true });

  // Progress is read-only. The separate completion action is still a 44px target.
  await collapsedStrength.click();
  const strength = page.getByRole('region', { name: 'Strength' });
  const roundsGroup = strength.getByRole('group', { name: 'Rounds' });
  await expect(roundsGroup.getByRole('img')).toHaveCount(5);
  await expect(roundsGroup.getByRole('button')).toHaveCount(0);
  await expect(roundsGroup).toHaveText('Round 1 of 5');
  await expectTargetAtLeast44(strength.getByRole('button', { name: 'Mark Round 1 done' }), 'Finish round');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: 'test-results/playwright/workout-a11y-rounds-375.png', fullPage: true });
});

test('week-strip completion states, spanning-month header, session progress, and ?date= continuity', async ({ page, request }) => {
  const email = 'e2e-week-strip@example.com';
  const now = new Date();
  const today = formatDateKey(now);
  const currentWeek = getWeekKeys(now);
  const otherDays = currentWeek.filter((day) => day.dateKey !== today);
  const doneDate = otherDays[0].dateKey;
  const inProgressDate = otherDays[1].dateKey;
  const scheduledOtherDate = otherDays[2].dateKey;

  // Find a spanning-month week outside the current week within the +/- 3 month plan window.
  let spanningTarget: Date | null = null;
  for (const monthOffset of [1, 2, 0, -1, 3]) {
    const candidate = new Date(now.getFullYear(), now.getMonth() + monthOffset, 1);
    const candidateWeek = getWeekKeys(candidate);
    if (candidate.getDay() !== 0 && candidateWeek[0].dateKey !== currentWeek[0].dateKey) {
      spanningTarget = candidate;
      break;
    }
  }
  expect(spanningTarget).not.toBeNull();
  const spanningWeek = getWeekKeys(spanningTarget!);
  const spanningDate = formatDateKey(spanningTarget!);
  const expectedSpanningHeader = formatWeekMonthRange(spanningWeek[0].date, spanningWeek[6].date);

  const prescription = (occurrenceId: string, name: string, notes = '') => ({
    kind: 'prescription', occurrenceId, name, perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes,
  });
  const data = {
    name: 'Week Strip Client',
    email,
    joined: '2026-01-01',
    trainingPlan: [
      {
        date: today,
        title: 'Today ledger workout',
        nodes: [
          {
            kind: 'group',
            title: 'Prep',
            rounds: 1,
            children: [
              prescription('occ:ws:band', 'Band Pull-apart'),
              prescription('occ:ws:bug', 'Dead Bug'),
            ],
          },
          {
            kind: 'group',
            title: 'Strength',
            rounds: 1,
            children: [prescription('occ:ws:squat', 'Goblet Squat')],
          },
        ],
      },
      {
        date: doneDate,
        title: 'Completed workout',
        nodes: [
          {
            kind: 'group',
            title: 'Main',
            rounds: 1,
            children: [
              prescription('occ:ws:row', 'Cable Row'),
              prescription('occ:ws:plank', 'Plank'),
            ],
          },
          {
            kind: 'group',
            title: 'Notes',
            rounds: 1,
            children: [],
          },
        ],
      },
      {
        date: inProgressDate,
        title: 'Partial workout',
        nodes: [
          {
            kind: 'group',
            title: 'Main',
            rounds: 1,
            children: [
              prescription('occ:ws:lunge', 'Split Lunge'),
              prescription('occ:ws:press', 'Overhead Press'),
            ],
          },
        ],
      },
      {
        date: scheduledOtherDate,
        title: 'Scheduled workout',
        nodes: [
          {
            kind: 'group',
            title: 'Main',
            rounds: 1,
            children: [prescription('occ:ws:split', 'Split Squat', 'Drive through the front heel.')],
          },
        ],
      },
      {
        date: spanningDate,
        title: 'Spanning week workout',
        nodes: [
          {
            kind: 'group',
            title: 'Main',
            rounds: 1,
            children: [prescription('occ:ws:bridge', 'Hip Bridge')],
          },
        ],
      },
    ],
  };

  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
    data: { email, data: JSON.stringify(data) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  // Pre-seed Completion Marks in D1: doneDate fully ticked, inProgressDate partially ticked.
  const d1 = openD1();
  try {
    d1.prepare('DELETE FROM workout_checks WHERE client_email = ?').run(email);
    const changedAt = new Date().toISOString();
    const insert = d1.prepare(
      "INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, 1, '', 1, ?, ?)",
    );
    insert.run(email, doneDate, 'occ:ws:row', 'Cable Row', changedAt);
    insert.run(email, doneDate, 'occ:ws:plank', 'Plank', changedAt);
    insert.run(email, inProgressDate, 'occ:ws:lunge', 'Split Lunge', changedAt);
  } finally {
    d1.close();
  }

  const island = () => page.waitForFunction(() => {
    const node = document.querySelector('astro-island[component-url*="WeeklyManager"]');
    return node && !node.hasAttribute('ssr');
  });

  const apiRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/feedback/workout-checks') || req.url().includes('/api/admin/')) {
      apiRequests.push(`${req.method()} ${req.url()}`);
    }
  });

  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}`);
  await island();

  // Week strip renders all 4 states from existing Completion Marks with accessible labels and distinct visual indicators.
  const dayButtons = page.locator('.grid-cols-7 button');
  await expect(dayButtons).toHaveCount(7);
  const doneButton = dayButtons.nth(currentWeek.findIndex((d) => d.dateKey === doneDate));
  const inProgressButton = dayButtons.nth(currentWeek.findIndex((d) => d.dateKey === inProgressDate));
  const todayButton = page.locator('button[aria-current="date"]');
  const scheduledButton = dayButtons.nth(currentWeek.findIndex((d) => d.dateKey === scheduledOtherDate));
  const restDate = otherDays[3].dateKey;
  const restButton = dayButtons.nth(currentWeek.findIndex((d) => d.dateKey === restDate));

  const indicator = (button: typeof todayButton) => button.locator('> span[aria-hidden="true"]');

  await expect(doneButton).toHaveAttribute('aria-label', /, workout done$/);
  await expect(indicator(doneButton).locator('.bg-dash-ink svg')).toHaveCount(1);
  await expect(inProgressButton).toHaveAttribute('aria-label', /, workout in progress$/);
  await expect(indicator(inProgressButton).locator('.border-dash-accent .bg-dash-accent')).toHaveCount(1);
  await expect(todayButton).toHaveAttribute('aria-label', /, today, workout scheduled$/);
  await expect(indicator(todayButton).locator('.bg-dash-ink')).toHaveCount(1);
  await expect(indicator(todayButton).locator('.bg-dash-accent')).toHaveCount(0);
  await expect(scheduledButton).toHaveAttribute('aria-label', /, workout scheduled$/);
  await expect(indicator(scheduledButton).locator('.bg-dash-ink')).toHaveCount(1);
  await expect(restButton).toHaveAttribute('aria-label', /, nothing scheduled$/);
  await expect(indicator(restButton).locator('> *')).toHaveCount(0);

  // "Today" pill is hidden while today is selected in the current week.
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toHaveCount(0);

  // Session header subtitle updates as the client progresses through sections.
  await expect(page.getByText('2 sections · 3 exercises', { exact: true })).toBeVisible();
  const prep = page.getByRole('region', { name: 'Prep' });
  await prep.getByRole('button', { name: 'Band Pull-apart done' }).click();
  await expect(page.getByText('0 of 2 sections done · 3 exercises', { exact: true })).toBeVisible();
  await expect(todayButton).toHaveAttribute('aria-label', /, today, workout in progress$/);
  await expect(indicator(todayButton).locator('.border-dash-accent .bg-dash-accent')).toHaveCount(1);

  // Direct Form check link works on bare rows too (no media/notes/guides) and never appears in RowDetails (#486).
  const bareRow = prep.locator('[data-exercise-occurrence="occ:ws:bug"]');
  await expect(bareRow.getByRole('button', { name: /Show details/ })).toHaveCount(0);
  const bareFormCheck = bareRow.getByRole('link', { name: 'Form check for Dead Bug', exact: true });
  await expect(bareFormCheck).toBeVisible();
  await expect(bareFormCheck).toHaveAttribute('href', new RegExp(`/dashboard/messages\\?.*workoutDate=${today}.*occurrenceId=occ%3Aws%3Abug.*formCheck=1`));
  expect((await bareFormCheck.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await prep.getByRole('button', { name: 'Dead Bug done' }).click();
  await expect(page.getByText('1 of 2 sections done · 3 exercises', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/playwright/week-strip-progress-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });

  await page.getByRole('button', { name: 'Mark whole workout done' }).click();
  await expect(page.getByText('All 2 sections done · 3 exercises', { exact: true })).toBeVisible();
  await expect(todayButton).toHaveAttribute('aria-label', /, today, workout done$/);
  await expect(indicator(todayButton).locator('.bg-dash-ink svg')).toHaveCount(1);

  // Switching dates inside the current week shows "Today", updates ?date= via replaceState without history clutter, and preserves ?impersonate=.
  const historyLengthBefore = await page.evaluate(() => window.history.length);
  await dayButtons.nth(currentWeek.findIndex((d) => d.dateKey === doneDate)).click();
  await expect(page.getByRole('heading', { name: 'Completed workout' })).toBeVisible();
  await expect(page.getByText('1 section done · 2 exercises', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  const doneUrl = new URL(page.url());
  expect(doneUrl.searchParams.get('date')).toBe(doneDate);
  expect(doneUrl.searchParams.get('impersonate')).toBe(email);
  expect(await page.evaluate(() => window.history.length)).toBe(historyLengthBefore);

  // Clicking "Today" jumps back to today and hides the pill.
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Today ledger workout' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get('date')).toBe(today);
  expect(new URL(page.url()).searchParams.get('impersonate')).toBe(email);

  // Switch to scheduledOtherDate, open Form check directly from the row without expanding details (ADR 0039 preserved), and go Back — selected day and ?impersonate= are preserved.
  await dayButtons.nth(currentWeek.findIndex((d) => d.dateKey === scheduledOtherDate)).click();
  await expect(page.getByRole('heading', { name: 'Scheduled workout' })).toBeVisible();
  const splitDetails = page.getByRole('button', { name: 'Show details for Split Squat' });
  await expect(splitDetails).toHaveAttribute('aria-expanded', 'false');
  const splitFormCheck = page.getByRole('link', { name: 'Form check for Split Squat', exact: true });
  await expect(splitFormCheck).toBeVisible();
  await expect(splitFormCheck).toHaveAttribute('href', new RegExp(`workoutDate=${scheduledOtherDate}`));
  await splitFormCheck.click();
  const sheet = page.getByRole('dialog', { name: 'Form check' });
  await expect(sheet.getByRole('textbox')).toBeVisible();
  await sheet.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(splitFormCheck).toBeFocused();
  await expect(page.getByRole('heading', { name: 'Scheduled workout' })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('date')).toBe(scheduledOtherDate);
  expect(new URL(page.url()).searchParams.get('impersonate')).toBe(email);
  // Expanding details shows notes without repeating "Send a form check".
  await page.getByRole('button', { name: 'Show details for Split Squat' }).click();
  await expect(page.getByText('Send a form check')).toHaveCount(0);

  // Exercise Library never shows Form check links.
  await page.goto(`http://127.0.0.1:4323/dashboard/library?impersonate=${encodeURIComponent(email)}`);
  await expect(page.getByRole('heading', { name: 'Library', level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /Form check/ })).toHaveCount(0);
  await page.goBack();
  await island();
  await expect(page.getByRole('heading', { name: 'Scheduled workout' })).toBeVisible();

  // Navigating to a Guide and returning preserves the selected day too.
  await page.goto('http://127.0.0.1:4323/dashboard/guides/squat');
  await page.goBack();
  await island();
  await expect(page.getByRole('heading', { name: 'Scheduled workout' })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('date')).toBe(scheduledOtherDate);

  // No extra completion/plan API requests were triggered by week-strip derivation or date switching.
  expect(apiRequests).toEqual([]);

  // Opening /dashboard?date=YYYY-MM-DD directly lands on that day and its spanning-month week.
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}&date=${spanningDate}`);
  await island();
  await expect(page.getByRole('heading', { name: 'Spanning week workout' })).toBeVisible();
  await expect(page.getByText(expectedSpanningHeader, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Today ledger workout' })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('date')).toBe(today);
});

test('rest-day bridge shows up-next and unfinished catch-up cards, jumps across weeks, and hides catch-up once completed or on future days', async ({ page, request }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const email = 'e2e-rest-bridge@example.com';
  const now = new Date();
  const shiftKey = (days: number) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
    return formatDateKey(d);
  };
  const today = shiftKey(0);
  const recentUnfinishedDate = shiftKey(-2);
  const tomorrowDate = shiftKey(1);
  const futureEmptyDate = shiftKey(3);
  // 7 days after futureEmptyDate guarantees a cross-week jump regardless of today's weekday.
  const nextWeekDate = shiftKey(10);

  const prescription = (occurrenceId: string, name: string) => ({
    kind: 'prescription', occurrenceId, name, perRound: [{ reps: '10', load: '', rpe: '' }], uniform: true, notes: '',
  });

  const data = {
    name: 'Rest Bridge Client',
    email,
    joined: '2026-01-01',
    trainingPlan: [
      {
        date: recentUnfinishedDate,
        title: 'Early Week Lower',
        nodes: [
          {
            kind: 'group',
            title: 'Prep',
            rounds: 1,
            children: [prescription('occ:rb:prep', 'Hip CARs')],
          },
          {
            kind: 'group',
            title: 'Strength',
            rounds: 1,
            children: [
              prescription('occ:rb:squat', 'Goblet Squat'),
              prescription('occ:rb:rdl', 'Romanian Deadlift'),
            ],
          },
        ],
      },
      {
        date: tomorrowDate,
        title: 'Tomorrow Upper',
        nodes: [
          {
            kind: 'group',
            title: 'Main',
            rounds: 1,
            children: [
              prescription('occ:rb:press', 'Dumbbell Press'),
              prescription('occ:rb:row', 'Chest-Supported Row'),
            ],
          },
        ],
      },
      {
        date: nextWeekDate,
        title: 'Next Week Full Body',
        nodes: [
          {
            kind: 'group',
            title: 'Main',
            rounds: 1,
            children: [prescription('occ:rb:dl', 'Trap Bar Deadlift')],
          },
        ],
      },
    ],
  };

  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
    data: { email, data: JSON.stringify(data) },
  });
  expect(saved.status(), await saved.text()).toBe(200);

  // A published next step sits below the upcoming workout. Other recap text stays in Sessions.
  const recap = {
    publicationId: '51f6bd42-2495-4650-82fc-ccb8e7dc9d32', sessionId: 'rest-day-recap', revision: 1,
    date: recentUnfinishedDate, clientEmail: email, overview: 'Recap overview', topics: [],
    recap: { takeaways: 'Longer session details', feedback: '', nextSteps: '- **Pause** at the bottom.\n- Second cue.' },
  };
  const d1 = openD1();
  try {
    d1.prepare('DELETE FROM workout_checks WHERE client_email = ?').run(email);
    const changedAt = new Date().toISOString();
    d1.prepare(
      "INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, 1, '', 1, ?, ?)",
    ).run(email, recentUnfinishedDate, 'occ:rb:prep', 'Hip CARs', changedAt);
    d1.prepare('INSERT OR IGNORE INTO session_recap_sessions (session_id, client_email) VALUES (?, ?)').run(recap.sessionId, email);
    d1.prepare('INSERT OR REPLACE INTO session_recap_publications (publication_id, revision, session_id, client_email, payload, published_at) VALUES (?, 1, ?, ?, ?, ?)')
      .run(recap.publicationId, recap.sessionId, email, JSON.stringify(recap), Date.now());
  } finally {
    d1.close();
  }

  const island = () => page.waitForFunction(() => {
    const node = document.querySelector('astro-island[component-url*="WeeklyManager"]');
    return node && !node.hasAttribute('ssr');
  });

  // 1. Today has no session. Show the next workout first and offer to resume the partially completed workout.
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}`);
  await island();
  await expect(page.getByRole('heading', { name: 'Nothing scheduled', level: 1 })).toBeVisible();
  await expect(page.getByText(/Take it easy today/)).toHaveCount(0);

  const upNext = page.getByRole('region', { name: 'Up next' });
  await expect(upNext).toBeVisible();
  await expect(upNext.getByText(/^Up next · Tomorrow · /)).toBeVisible();
  await expect(upNext.getByRole('heading', { name: 'Tomorrow Upper', level: 2 })).toBeVisible();
  await expect(upNext.getByText('1 section · 2 exercises', { exact: true })).toBeVisible();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(upNext).toHaveCSS('background-color', 'rgb(18, 19, 24)');
  await expect(upNext.getByRole('heading')).toHaveCSS('color', 'rgb(255, 255, 255)');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(upNext).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  const previewNextBtn = upNext.getByRole('button', { name: 'Preview workout' });
  await expect(previewNextBtn).toBeVisible();
  expect((await previewNextBtn.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  const note = page.getByRole('complementary', { name: 'Coach note' });
  await expect(note).toContainText('Pause at the bottom.');
  await expect(note).not.toContainText('Second cue');
  await expect(note.getByRole('link', { name: 'Read full recap' })).toHaveAttribute('href', /sessions\?session=rest-day-recap&impersonate=/);
  const catchUp = page.getByRole('region', { name: 'In progress' });
  await expect(catchUp).toBeVisible();
  await expect(catchUp.getByRole('heading', { name: 'Early Week Lower', level: 2 })).toBeVisible();
  await expect(catchUp.getByText(/^1 of 2 sections done · .* next$/)).toBeVisible();
  const resumeBtn = catchUp.getByRole('button', { name: 'Resume' });
  await expect(resumeBtn).toBeVisible();
  expect((await resumeBtn.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: 'test-results/playwright/rest-day-bridge-mobile.png', fullPage: true });

  // 2. Tapping Up next jumps straight to tomorrow's workout and updates ?date=.
  // By keyboard the card goes away with its button, so focus lands on the workout heading (#524 L3).
  await previewNextBtn.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Tomorrow Upper', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Tomorrow Upper', level: 1 })).toBeFocused();
  expect(new URL(page.url()).searchParams.get('date')).toBe(tomorrowDate);

  // 3. Future empty day never shows the unfinished catch-up card, only Up next (jumping to next week).
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(email)}&date=${futureEmptyDate}`);
  await island();
  await expect(page.getByRole('heading', { name: 'Nothing scheduled', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'In progress' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Resume' })).toHaveCount(0);

  const futureUpNext = page.getByRole('region', { name: 'Up next' });
  await expect(futureUpNext.getByRole('heading', { name: 'Next Week Full Body', level: 2 })).toBeVisible();
  await futureUpNext.getByRole('button', { name: 'Preview workout' }).click();
  await expect(page.getByRole('heading', { name: 'Next Week Full Body', level: 1 })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('date')).toBe(nextWeekDate);
  await expect(page.locator('button[aria-current="date"]')).toHaveAttribute('aria-label', /, workout scheduled$/);

  // 4. Jump back to today, tap Resume to jump to the unfinished workout, complete it, and verify the catch-up card disappears.
  // The Today pill hides once today is shown, so keyboard focus moves to the day heading.
  await page.getByRole('button', { name: 'Today', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Nothing scheduled', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Nothing scheduled', level: 1 })).toBeFocused();
  await page.getByRole('region', { name: 'In progress' }).getByRole('button', { name: 'Resume' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Early Week Lower', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Early Week Lower', level: 1 })).toBeFocused();
  expect(new URL(page.url()).searchParams.get('date')).toBe(recentUnfinishedDate);

  await page.getByRole('button', { name: 'Mark whole workout done' }).click();
  await expect(page.getByText('All 2 sections done · 3 exercises', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Nothing scheduled', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'In progress' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Up next' }).getByRole('heading', { name: 'Tomorrow Upper', level: 2 })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/rest-day-bridge-caught-up-mobile.png', fullPage: true });

  // Without ticks this is history, and a paused plan offers no training prompts.
  const registry = openD1();
  try {
    registry.prepare('DELETE FROM workout_checks WHERE client_email = ?').run(email);
    await page.reload();
    await island();
    await expect(page.getByRole('region', { name: 'Previous workout' }).getByRole('button', { name: /^View / })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Resume workout' })).toHaveCount(0);
    registry.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'paused') ON CONFLICT(email) DO UPDATE SET status = 'paused'").run(email, data.name);
    await page.reload();
    await island();
    await expect(page.getByRole('heading', { name: 'Plan paused' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'View past workouts' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Message coach' })).toBeVisible();
    await expect(upNext).toHaveCount(0);
    await expect(note).toHaveCount(0);
  } finally {
    registry.prepare("UPDATE clients SET status = 'active' WHERE email = ?").run(email);
    registry.close();
  }
});
