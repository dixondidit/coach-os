import { expect, test } from './support/react-browser-test';
import type { Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * The client's own Progress tab (#466) on the live dashboard, at phone width:
 * a new client's first state, a client with two logged days (numbers, no
 * line yet), and a third day that draws the line. Another client's rows sit
 * in the same database and must never show. The rows go straight into the
 * disposable D1, relative to today in Coach's zone, as the server reads it.
 */
test.use({ viewport: { width: 375, height: 812 } });

const app = 'http://127.0.0.1:4323';
const client = 'e2e-progress-dashboard@example.com';
const other = 'e2e-progress-other@example.com';
// Words that would turn a count into a scorecard (the issue's "never").
const JUDGING = /miss|skipp|behind|overdue|streak|%|fail|incomplete/i;

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
const daysAgo = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

function withD1(work: (db: DatabaseSync) => void) {
  const db = openD1();
  try { work(db); } finally { db.close(); }
}

function logRow(db: DatabaseSync, email: string, date: string, name: string, weightLb: number, reps: number, round = 1) {
  const occurrence = `occurrence:${name}:${date}`;
  const at = new Date().toISOString();
  db.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, ?, '', 1, ?, ?) ON CONFLICT DO NOTHING").run(email, date, occurrence, round, name, at);
  db.prepare("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, level, exercise_stable_id, exercise_name, changed_at) VALUES (?, ?, ?, ?, '', ?, ?, NULL, NULL, ?, ?, ?) ON CONFLICT DO NOTHING").run(email, date, occurrence, round, weightLb, reps, `e2e-progress:${name}`, name, at);
}

/** The Progress page itself, without the layout or dev tooling around it. */
const progress = (page: Page) => page.locator('astro-island[component-url*="ClientProgressView"]');

const open = async (page: Page) => {
  await page.goto(`${app}/dashboard/progress?impersonate=${encodeURIComponent(client)}`);
  await expect(page.getByRole('heading', { name: 'Your progress', level: 1 })).toBeVisible();
  await page.waitForFunction(() => { const node = document.querySelector('astro-island[component-url*="ClientProgressView"]'); return node && !node.hasAttribute('ssr'); });
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar { display: none !important; }';
    document.head.appendChild(style);
  }));
  mkdirSync('test-results/playwright', { recursive: true });
});

test('Progress counts up from a new client to a drawn line, and shows only the signed-in client\'s work', async ({ page }) => {
  withD1((db) => {
    for (const email of [client, other]) {
      db.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'active') ON CONFLICT(email) DO UPDATE SET status = 'active'").run(email, email === client ? 'Progress Client' : 'Other Client');
      for (const table of ['workout_checks', 'logged_sets']) db.prepare(`DELETE FROM ${table} WHERE client_email = ?`).run(email);
    }
    // Another client's heavy lift: it must never reach this client's page.
    logRow(db, other, daysAgo(3), 'Other Client Secret Lift', 900, 1);
  });

  // A client who has not recorded anything yet sees where the first workout goes, and nothing judging.
  await open(page);
  await expect(page.getByText('Your first workout goes here. Tick off a set and it starts.')).toBeVisible();
  await expect(progress(page)).not.toContainText(JUDGING);
  // Five tabs on the phone bar; Resources moved off it and Sessions links to it.
  const phoneBar = page.getByRole('navigation', { name: 'Dashboard', exact: true });
  await expect(phoneBar.getByRole('link')).toHaveText(['Workout', 'Progress', 'Messages', 'Library', 'Sessions']);
  await expect(phoneBar.getByRole('link', { name: 'Progress' })).toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: 'test-results/playwright/client-progress-empty-375.png', fullPage: true });

  // Two logged days: numbers and a best, but no line yet.
  withD1((db) => {
    // Seven weeks back, so the page draws all eight week bars.
    logRow(db, client, daysAgo(49), 'Seated Row Machine', 150, 10);
    logRow(db, client, daysAgo(7), 'Seated Row Machine', 180, 8);
  });
  await open(page);
  await expect(page.getByText('2 workouts · 2 sets', { exact: true })).toBeVisible();
  await expect(page.getByText(/Seated Row Machine 180 lb × 8/)).toBeVisible();
  await expect(page.getByText('+30 lb', { exact: true })).toBeVisible();
  // Segmented switch defaults to Highlights on the left, with Exercises on the right.
  const switcher = page.getByRole('group', { name: 'Progress view' });
  await expect(switcher.getByRole('button', { name: 'Highlights' })).toHaveAttribute('aria-pressed', 'true');
  await expect(switcher.getByRole('button', { name: 'Exercises (1)' })).toHaveAttribute('aria-pressed', 'false');
  // Eight bars fit inside their card at phone width.
  const bars = page.getByRole('list', { name: 'Workouts each week' });
  await expect(bars.getByRole('listitem')).toHaveCount(8);
  expect(await bars.evaluate((list) => list.scrollWidth <= list.clientWidth)).toBe(true);
  await expect(page.getByText('Other Client Secret Lift')).toHaveCount(0);
  await expect(page.getByText('900')).toHaveCount(0);
  await expect(progress(page)).not.toContainText(JUDGING);
  await page.screenshot({ path: 'test-results/playwright/client-progress-sparse-375.png', fullPage: true });

  // The page renders with an index of exercises; one's days arrive when it is opened (#524 L9).
  expect(await progress(page).getAttribute('props')).not.toContain('sessions');
  const detail = page.waitForResponse((response) => response.url().includes('/api/feedback/progress-exercise?') && response.ok());
  await page.getByRole('button', { name: 'Seated Row Machine' }).first().click();
  await expect(page.getByRole('heading', { name: 'Seated Row Machine', level: 1 })).toBeVisible();
  expect(new URL((await detail).url()).searchParams.get('exercise')).toBe('id:e2e-progress:Seated Row Machine');
  await expect(page.getByText('2 days · best 180 × 8 · Line starts at 3')).toBeVisible();
  await expect(page.getByRole('img', { name: 'lb over time' })).toHaveCount(0);
  await expect(page.getByRole('row')).toHaveCount(3);

  // A third day draws the line.
  withD1((db) => logRow(db, client, daysAgo(1), 'Seated Row Machine', 185, 8));
  await open(page);
  // Switch to the Exercises tab (sort toggle stays hidden when only one exercise exists), then open Seated Row Machine; a failed fetch offers a retry.
  await page.getByRole('button', { name: 'Exercises (1)' }).click();
  await expect(page.getByRole('group', { name: 'Sort exercises' })).toHaveCount(0);
  await page.route('**/api/feedback/progress-exercise**', (route) => route.abort('internetdisconnected'));
  await page.getByRole('region', { name: "Exercises you've logged" }).getByRole('button', { name: /Seated Row Machine/ }).click();
  await expect(page.getByRole('heading', { name: 'Seated Row Machine', level: 1 })).toBeFocused();
  await expect(page.getByRole('alert')).toContainText("This exercise couldn't load.");
  await page.screenshot({ path: 'test-results/playwright/client-progress-exercise-failed-375.png', fullPage: true });
  await page.unroute('**/api/feedback/progress-exercise**');
  await page.getByRole('button', { name: 'Try again' }).click();
  // The retry button goes away, so focus stays on the exercise's heading.
  await expect(page.getByRole('heading', { name: 'Seated Row Machine', level: 1 })).toBeFocused();
  await expect(page.getByText('3 days · best 185 × 8', { exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'lb over time' })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/client-progress-line-375.png', fullPage: true });
  await page.getByRole('button', { name: 'Progress', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your progress', level: 1 })).toBeVisible();
  // Returning keeps the Exercises tab open and restores focus to the exact row button.
  await expect(page.getByRole('region', { name: "Exercises you've logged" }).getByRole('button', { name: /Seated Row Machine/ })).toBeFocused();

  // Desktop: the top row keeps all six tabs.
  await page.setViewportSize({ width: 1280, height: 900 });
  const topRow = page.getByRole('navigation', { name: 'Dashboard', exact: true });
  await expect(topRow.getByRole('link')).toHaveText(['Workout', 'Progress', 'Messages', 'Library', 'Sessions', 'Resources']);
  await page.screenshot({ path: 'test-results/playwright/client-progress-dashboard-desktop.png', fullPage: true });

  // On a phone, Sessions is the way to Resources.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(`${app}/dashboard/sessions`);
  await page.getByRole('link', { name: 'Resources and guides' }).click();
  await expect(page).toHaveURL(/\/dashboard\/resources$/);
});
