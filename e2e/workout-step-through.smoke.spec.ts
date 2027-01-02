import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import type { Locator, Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { serviceIdentity } from './support/service-identity';

// Issue #126, piece 3: "Start workout" opens today's plan one exercise at a
// time, on a phone. The place survives a reload, a set can be logged from a
// step with the Ledger's own sheet, and the last screen leads back to the plan.

const admin = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const planUrl = 'http://127.0.0.1:4324/api/admin/save-plan';
const app = 'http://127.0.0.1:4323';
const TARGET = 44;

test.use({ viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar, #dev-client-switcher { display: none !important; }';
    document.head.appendChild(style);
  }));
  // The harness has no clip library: the step still has to give the demo its room.
  await page.context().route('https://anatomy-assets.example/**', (route) => route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: 'Not seeded' }));
});

// Today's key as the dashboard computes it (local time); the browser runs on this same clock.
const pad = (value: number) => String(value).padStart(2, '0');
const now = new Date();
const today = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join('-');

const occurrence = (name: string) => `occurrence:steps:${name}`;
const prescription = (name: string, reps: string, load = '', extra: Record<string, unknown> = {}) => ({
  kind: 'prescription', occurrenceId: occurrence(name), name, perRound: [{ reps, load, rpe: '' }], uniform: true, notes: '', ...extra,
});
const sections = [{
  kind: 'group', title: 'Strength Pair', rounds: 3, rest: '90s', children: [
    prescription('Goblet Squat', '10', '53 lb', {
      perRound: [{ reps: '10', load: '53 lb', rpe: '7.5' }],
      notes: 'Pause at the bottom.',
      anatomyDemo: { motionId: 'kettlebell-goblet-squat', cameraPreset: 'three_quarter', defaultPhase: null, playbackConfig: { speed: 1, autoPlay: true, autoMuscleHighlight: true }, poster: null },
    }),
    prescription('Dumbbell Row', '10', '45 lb'),
  ],
}, {
  kind: 'group', title: 'Finisher', rounds: 2, children: [prescription('Side Plank', '30s')],
}];

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter((file) => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

function forgetToday(email: string) {
  const db = openD1();
  try {
    db.prepare('DELETE FROM workout_checks WHERE client_email = ? AND workout_date = ?').run(email, today);
    db.prepare('DELETE FROM logged_sets WHERE client_email = ? AND workout_date = ?').run(email, today);
  } finally { db.close(); }
}

function savedSet(email: string, name: string) {
  const db = openD1();
  try {
    return db.prepare(`SELECT s.reps AS reps, s.weight_lb AS weightLb, c.checked AS ticked FROM logged_sets s
      LEFT JOIN workout_checks c ON c.client_email = s.client_email AND c.workout_date = s.workout_date AND c.occurrence_key = s.occurrence_key AND c.round = s.round AND c.side = s.side
      WHERE s.client_email = ? AND s.workout_date = ? AND s.occurrence_key = ? AND s.round = 1`).get(email, today, occurrence(name)) as { reps: number; weightLb: number; ticked: number } | undefined;
  } finally { db.close(); }
}

const island = (page: Page) => page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="WeeklyManager"]'); return node && !node.hasAttribute('ssr'); });

/** Nothing on the page or in the player scrolls sideways. */
const fitsWidth = (page: Page) => page.evaluate(() => {
  const body = document.querySelector('dialog[open] > header + div');
  return document.documentElement.scrollWidth <= window.innerWidth && (!body || body.scrollWidth <= body.clientWidth);
});

async function tapSize(control: Locator) {
  const box = (await control.boundingBox())!;
  return Math.min(box.width, box.height);
}

test('a client steps through today\'s workout one exercise at a time and keeps their place', async ({ page, request }) => {
  // Only the signed-in client logs sets, so this runs as the mock user and puts that user's plan back after.
  const email = 'coach@example.com';
  const current = await request.get(`http://127.0.0.1:4324/api/admin/client-plan?email=${encodeURIComponent(email)}`, { headers: admin });
  expect(current.status(), await current.text()).toBe(200);
  const { data: original } = await current.json() as { data: string | null };
  const base = { joined: '2026-01-01', ...(original ? JSON.parse(original) : { name: 'E2E Coach', trainingPlan: [] }) };
  const seeded = { ...base, trainingPlan: [...(base.trainingPlan ?? []).filter((day: { date: string }) => day.date !== today), { date: today, title: 'Step through session', nodes: sections }] };
  forgetToday(email);
  const saved = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(seeded) } });
  expect(saved.status(), await saved.text()).toBe(200);
  try {
    await page.goto(`${app}/dashboard`);
    await island(page);
    // The full plan is still there, with the new way in above it.
    await expect(page.getByRole('heading', { name: 'Strength Pair' })).toBeVisible();
    const start = page.getByRole('button', { name: /^Start workout/ });
    expect(await tapSize(start)).toBeGreaterThanOrEqual(TARGET);
    await start.click();

    const player = page.getByRole('dialog', { name: 'Step through session, one exercise at a time' });
    const back = player.locator('footer').getByRole('button').first();
    const next = player.locator('footer').getByRole('button').last();
    await expect(player.getByRole('heading', { level: 2, name: 'Goblet Squat' })).toBeVisible();
    await expect(player.getByText('Exercise 1 of 3', { exact: true })).toBeVisible();
    await expect(player.getByRole('status')).toHaveText('Exercise 1 of 3: Goblet Squat');
    await expect(player.getByText('10 reps at 53 lb', { exact: true })).toBeVisible();
    await expect(player.getByRole('list').filter({ hasText: '3 rounds' })).toContainText('Effort 7.5 out of 10');
    await expect(player.getByText('Rest 90s between rounds')).toBeVisible();
    await expect(player.getByText('In rounds with Dumbbell Row')).toBeVisible();
    await expect(player.getByRole('heading', { name: 'Note from Coach' })).toBeVisible();
    await expect(player.getByText('Pause at the bottom.')).toBeVisible();
    await expect(player.getByText('RPE')).toHaveCount(0);

    // The demo gets the room between the words and the buttons, and the buttons stay on screen.
    const demo = player.locator('[data-step-demo]');
    await expect(demo.locator('[data-anatomy-motion="kettlebell-goblet-squat"]')).toBeVisible();
    const demoBox = (await demo.boundingBox())!;
    const nextBox = (await next.boundingBox())!;
    expect(demoBox.height).toBeGreaterThanOrEqual(380);
    expect(nextBox.y + nextBox.height).toBeLessThanOrEqual(844);
    await expect(back).toBeDisabled();
    await expect(next).toHaveAccessibleName('Next: Dumbbell Row');
    for (const control of [back, next, player.getByRole('button', { name: 'Close and go back to the full workout' })]) {
      expect(await tapSize(control)).toBeGreaterThanOrEqual(TARGET);
    }
    expect(await fitsWidth(page)).toBe(true);

    // An exercise with no demo is still a whole step.
    await next.click();
    await expect(player.getByRole('heading', { level: 2, name: 'Dumbbell Row' })).toBeVisible();
    await expect(player.getByRole('status')).toHaveText('Exercise 2 of 3: Dumbbell Row');
    await expect(player.getByText('In rounds with Goblet Squat')).toBeVisible();
    await expect(player.getByText('No demo for this one.').first()).toBeVisible();
    await expect(demo).toHaveCount(0);
    await expect(back).toHaveAccessibleName('Back to Goblet Squat');

    // A reload comes back to the same exercise, with the player open.
    await page.reload();
    await island(page);
    await expect(player.getByRole('heading', { level: 2, name: 'Dumbbell Row' })).toBeVisible();
    await expect(player.getByRole('status')).toHaveText('Exercise 2 of 3: Dumbbell Row');

    // Logging from a step is the Ledger's own sheet: it saves the set and ticks it.
    const log = page.waitForResponse((response) => response.url().includes('/api/feedback/logged-sets') && response.request().method() === 'POST');
    await player.getByRole('button', { name: 'Log Dumbbell Row' }).click();
    const sheet = page.getByRole('dialog', { name: 'Dumbbell Row', exact: true });
    await expect(sheet.getByLabel('Reps', { exact: true })).toHaveValue('10');
    await sheet.getByRole('button', { name: 'Save set 1 only', exact: true }).click();
    expect((await log).status()).toBe(200);
    await expect(player.getByText('1 of 3 logged')).toBeVisible();
    await expect.poll(() => savedSet(email, 'Dumbbell Row')).toEqual({ reps: 10, weightLb: 45, ticked: 1 });

    // Back and forward by keyboard; Escape leaves with the place kept.
    await back.focus();
    await page.keyboard.press('Enter');
    await expect(player.getByRole('heading', { level: 2, name: 'Goblet Squat' })).toBeVisible();
    await next.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(player.getByRole('heading', { level: 2, name: 'Side Plank' })).toBeVisible();
    await expect(player.getByText('2 sets of 30 seconds', { exact: true })).toBeVisible();
    await expect(next).toHaveAccessibleName('Finish');
    await page.keyboard.press('Escape');
    await expect(player).toBeHidden();
    const resume = page.getByRole('button', { name: /^Continue workout/ });
    await expect(resume).toContainText('Exercise 3 of 3');
    await expect(resume).toBeFocused();
    // The plan behind it opened on the section the client was in.
    await expect(page.getByRole('region', { name: 'Finisher' })).toBeVisible();

    // The end says what is left and leads back to the plan, where sets are ticked.
    await resume.click();
    await next.click();
    await expect(player.getByRole('heading', { level: 2, name: 'That is the whole workout' })).toBeVisible();
    await expect(player.getByText('7 of 8 sets are not ticked off yet. Tick them off and log your numbers in the full workout.')).toBeVisible();
    expect(await fitsWidth(page)).toBe(true);
    await expect(next).toHaveText('Back to full workout');
    await next.click();
    await expect(player).toBeHidden();
    await expect(page.getByRole('button', { name: /^Start workout/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark whole workout done' })).toBeVisible();
  } finally {
    const restored = await savePlanFixture(request, planUrl, { headers: admin, data: { email, data: JSON.stringify(base) } });
    expect(restored.status(), await restored.text()).toBe(200);
    forgetToday(email);
  }
});
