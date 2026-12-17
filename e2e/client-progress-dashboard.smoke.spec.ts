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
    const plan = { trainingPlan: [{ date: daysAgo(7), title: 'Upper body day', nodes: [
      { kind: 'prescription', name: 'Seated Row Machine', perRound: [{ reps: '8', load: '180 lb', rpe: '' }], uniform: true, notes: '' },
    ] }] };
    db.prepare('INSERT OR REPLACE INTO client_plans (email, data) VALUES (?, ?)').run(client, JSON.stringify(plan));
    // Another client's heavy lift: it must never reach this client's page.
    logRow(db, other, daysAgo(3), 'Other Client Secret Lift', 900, 1);
  });

  // A client who has not recorded anything yet sees where the first workout goes, and nothing judging.
  await open(page);
  await expect(page.getByText('Your first workout goes here. Tick off a set and it starts.')).toBeVisible();
  await expect(progress(page)).not.toContainText(JUDGING);
  // Five tabs on the phone bar; Library contains the client’s resources.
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
  await expect(page.getByText('2 days logged · 2 sets', { exact: true })).toBeVisible();
  await expect(page.getByText(/Seated Row Machine 180 lb × 8/)).toBeVisible();
  await expect(page.getByText('+30 lb', { exact: true })).toBeVisible();
  // Segmented switch defaults to Highlights on the left, with Exercises on the right.
  const switcher = page.getByRole('group', { name: 'Progress view' });
  await expect(switcher.getByRole('button', { name: 'Highlights' })).toHaveAttribute('aria-pressed', 'true');
  await expect(switcher.getByRole('button', { name: 'Exercises (1)' })).toHaveAttribute('aria-pressed', 'false');
  // Eight bars fit inside their card at phone width.
  const bars = page.getByRole('list', { name: 'Days logged each week' });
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

  // Desktop: the top row keeps the same five tabs.
  await page.setViewportSize({ width: 1280, height: 900 });
  const topRow = page.getByRole('navigation', { name: 'Dashboard', exact: true });
  await expect(topRow.getByRole('link')).toHaveText(['Workout', 'Progress', 'Messages', 'Library', 'Sessions']);
  await page.screenshot({ path: 'test-results/playwright/client-progress-dashboard-desktop.png', fullPage: true });

  await page.setViewportSize({ width: 640, height: 812 });
  const strip = topRow.locator('div').first();
  expect(await strip.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('region', { name: "Exercises you've logged" }).getByRole('button', { name: /Seated Row Machine/ }).click();
  const dates = page.getByRole('table').getByRole('link', { name: /workout/ });
  await expect(dates).toHaveCount(1);
  await dates.click();
  await expect(page.getByRole('heading', { name: 'Upper body day' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to exercise history' }).click();
  await expect(page.getByRole('heading', { name: 'Seated Row Machine', level: 1 })).toBeVisible();
  await page.getByRole('navigation', { name: 'Dashboard', exact: true }).getByRole('link', { name: 'Library' }).click();
  await expect(page.getByRole('link', { name: /Exercises.*exercise/i })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/client-library-375.png' });
  await page.getByRole('link', { name: /Shared files/ }).click();
  await expect(page.getByRole('heading', { name: 'Shared files', exact: true })).toBeVisible();
});

test('opening a recap marks only that revision read and links back from its workout', async ({ page }) => {
  const clientEmail = 'coach@example.com';
  const recaps = ['First visit', 'Second visit'].map((overview, index) => ({
    publicationId: crypto.randomUUID(), sessionId: crypto.randomUUID(), clientEmail, revision: 1,
    date: index ? '2026-07-01' : '2026-06-30', overview, topics: [],
    recap: { takeaways: 'Hold at the top.', feedback: '', nextSteps: '' },
  }));
  withD1(db => {
    for (const recap of recaps) {
      db.prepare('INSERT INTO session_recap_sessions (session_id, client_email) VALUES (?, ?)').run(recap.sessionId, clientEmail);
      db.prepare('INSERT INTO session_recap_publications (publication_id, revision, session_id, client_email, payload, published_at) VALUES (?, 1, ?, ?, ?, ?)')
        .run(recap.publicationId, recap.sessionId, clientEmail, JSON.stringify(recap), Date.now());
    }
  });
  try {
    const badge = page.locator('[data-tab-count="/dashboard/sessions"]:visible');
    await page.goto(`${app}/dashboard/sessions`);
    await expect(page.getByText('● New')).toHaveCount(2);
    await expect(badge).toHaveText('2');
    await page.getByRole('link', { name: /Second visit/ }).click();
    await expect(badge).toHaveText('1');
    await page.getByRole('link', { name: /Jul 1.*workout/ }).click();
    await expect(page).toHaveURL(/date=2026-07-01&recap=/);
    await page.getByRole('link', { name: /Back to .*recap/i }).click();
    await expect(page.getByText('Hold at the top.')).toBeVisible();
    await page.getByRole('link', { name: 'Sessions', exact: true }).click();
    await expect(page.getByText('● New')).toHaveCount(1);
    await page.getByRole('link', { name: /New.*First visit/ }).click();
    await expect(page.getByText('Hold at the top.')).toBeVisible();
    await expect(badge).toHaveCount(0);
  } finally {
    withD1(db => {
      for (const recap of recaps) {
        db.prepare('DELETE FROM session_recap_publications WHERE publication_id = ?').run(recap.publicationId);
        db.prepare('DELETE FROM session_recap_sessions WHERE session_id = ?').run(recap.sessionId);
      }
    });
  }
});
