import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { serviceIdentity } from './support/service-identity';
import { coachDay } from '../tools/coach-os/src/lib/dateKeys';
import { addWeeks, formatDateKey, getWeekKeys, parseDateKey } from '../src/utils/date';

const TEST_TIME_ZONE = 'America/Chicago';
// Seed "today" in the tenant's configured zone and show the pages in that zone, so the seed and
// the dashboard agree whatever zone the machine runs in (#380).
test.use({ timezoneId: TEST_TIME_ZONE });

const clientEmail = 'e2e-client@example.com';
const otherEmail = 'e2e-preview-other@example.com';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };

function openD1() {
  const directory = path.resolve('.e2e-state/d1/v3/d1/miniflare-D1DatabaseObject');
  const files = readdirSync(directory).filter(file => /^[a-f0-9]{64}\.sqlite$/.test(file));
  expect(files).toHaveLength(1);
  return new DatabaseSync(path.join(directory, files[0]));
}

function visitCount() {
  const db = openD1();
  try { return db.prepare('SELECT COUNT(*) AS count FROM client_activity WHERE client_email = ?').get(clientEmail)!.count; }
  finally { db.close(); }
}

// One Watch and one Read row, no Equipment, so both surfaces must hide the empty group.
// Seeded straight into the disposable stores: the Coach OS resources API writes to production D1.
const groupedResources = [
  { title: 'Preview watch resource', type: 'video', url: 'https://example.invalid/watch' },
  { title: 'Preview read resource', type: 'article', url: 'https://example.invalid/read' },
];
function seedResources(local: DatabaseSync) {
  const d1 = openD1();
  try {
    for (const resource of groupedResources) {
      d1.prepare('INSERT INTO client_resources (client_email, title, type, url, description) VALUES (?, ?, ?, ?, NULL)').run(clientEmail, resource.title, resource.type, resource.url);
      local.prepare('INSERT INTO client_resources (client_email, title, type, url, description, stable_id) VALUES (?, ?, ?, ?, NULL, ?)').run(clientEmail, resource.title, resource.type, resource.url, crypto.randomUUID());
    }
  } finally { d1.close(); }
}

// Legacy client_notes rows stay in D1 and the mirror, but no surface shows them any more (#342).
const legacyNotes = { static: 'Legacy intake note text', dynamic: 'Legacy progress update text' };
function seedLegacyNotes(local: DatabaseSync) {
  const d1 = openD1();
  try {
    for (const db of [d1, local]) {
      for (const [type, content] of Object.entries(legacyNotes)) db.prepare('INSERT INTO client_notes (client_email, note_type, content) VALUES (?, ?, ?)').run(clientEmail, type, content);
    }
  } finally { d1.close(); }
}

// One logged set for each client, for the Progress tab (#466): the preview must show only the selected client's.
const progressLifts = { [clientEmail]: 'Preview progress lift', [otherEmail]: 'Other client progress lift' };
function seedProgress() {
  const d1 = openD1();
  try {
    for (const [email, name] of Object.entries(progressLifts)) {
      const occurrence = `occurrence:progress:${email}`;
      for (const table of ['workout_checks', 'logged_sets']) d1.prepare(`DELETE FROM ${table} WHERE client_email = ? AND occurrence_key = ?`).run(email, occurrence);
      d1.prepare("INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, exercise_stable_id, exercise_name, changed_at) VALUES (?, ?, ?, 1, '', 40, 10, ?, ?, ?)").run(email, coachDay(new Date(), TEST_TIME_ZONE), occurrence, `e2e-progress:${email}`, name, new Date().toISOString());
    }
  } finally { d1.close(); }
}

test('Dashboard renders the selected client inside Coach OS with local navigation and no client writes', async ({ page, request }) => {
  // Dev toolbars are tooling overlays, not part of the client's dashboard.
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar { display: none !important; }';
    document.head.appendChild(style);
  }));
  mkdirSync('test-results/playwright', { recursive: true });
  const local = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const previewWeek = getWeekKeys(parseDateKey(today)!);
  const previewOtherDays = previewWeek.filter((day) => day.dateKey !== today);
  const previewDoneDate = previewOtherDays[0].dateKey;
  const previewScheduledDate = previewOtherDays[1].dateKey;
  const previewNextWeekDate = formatDateKey(addWeeks(parseDateKey(today)!, 1));
  for (const [email, name] of [[clientEmail, 'Preview E2E Client'], [otherEmail, 'Other Preview Client']]) {
    local.prepare("INSERT INTO clients (email, name, status) VALUES (?, ?, 'active') ON CONFLICT(email) DO UPDATE SET name=excluded.name, status='active'").run(email, name);
    const trainingPlan = email === clientEmail
      ? [
          {
            date: today,
            title: `${name} workout`,
            nodes: [
              { kind: 'prescription', occurrenceId: `occurrence:${email}`, name: 'Preview fixture exercise', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' },
              { kind: 'prescription', occurrenceId: `occurrence:${email}:2`, name: 'Preview second exercise', uniform: true, perRound: [{ reps: '10', load: '', rpe: '' }], notes: '' },
            ],
          },
          {
            date: previewDoneDate,
            title: 'Preview Completed Workout',
            nodes: [{ kind: 'prescription', occurrenceId: `occurrence:${email}:done`, name: 'Preview done exercise', uniform: true, perRound: [{ reps: '10', load: '', rpe: '' }], notes: '' }],
          },
          {
            date: previewScheduledDate,
            title: 'Preview Scheduled Workout',
            nodes: [{ kind: 'prescription', occurrenceId: `occurrence:${email}:sched`, name: 'Preview scheduled exercise', uniform: true, perRound: [{ reps: '12', load: '', rpe: '' }], notes: '' }],
          },
          {
            date: previewNextWeekDate,
            title: 'Preview Next Week Workout',
            nodes: [{ kind: 'prescription', occurrenceId: `occurrence:${email}:nextweek`, name: 'Preview next week exercise', uniform: true, perRound: [{ reps: '10', load: '', rpe: '' }], notes: '' }],
          },
        ]
      : [{ date: today, title: `${name} workout`, nodes: [{ kind: 'prescription', occurrenceId: `occurrence:${email}`, name: 'Preview fixture exercise', uniform: true, perRound: [{ reps: '8', load: '', rpe: '' }], notes: '' }] }];
    const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
      headers: serviceHeaders,
      data: { email, data: JSON.stringify({ name, email, joined: '2026-01-01', trainingPlan }) },
    });
    expect(saved.status(), await saved.text()).toBe(200);
  }
  seedResources(local);
  seedLegacyNotes(local);
  seedProgress();
  local.close();
  const message = 'Preview unread coach message';
  const sent = await request.post(`http://127.0.0.1:4324/api/admin/communication?email=${encodeURIComponent(clientEmail)}`, { headers: serviceHeaders, data: { action: 'send', messageId: crypto.randomUUID(), workoutDate: previewDoneDate, body: message, notify: false } });
  expect(sent.status(), await sent.text()).toBe(200);
  const recap = await request.post('http://127.0.0.1:4324/api/admin/session-recaps', {
    headers: serviceHeaders,
    data: { publicationId: crypto.randomUUID(), sessionId: 'session:preview', clientEmail, revision: 1, date: today, overview: 'Preview session recap overview', topics: ['Strength'], recap: { takeaways: 'Preview session takeaway', feedback: '', nextSteps: 'Preview next steps' } },
  });
  expect(recap.status(), await recap.text()).toBe(200);
  const visitsBefore = visitCount();
  const unexpectedMutations: string[] = [];
  page.on('request', outgoing => { if (outgoing.url().includes('/api/client-dashboard/') && outgoing.method() !== 'GET') unexpectedMutations.push(outgoing.url()); });

  await page.goto(`/builder/${encodeURIComponent(clientEmail)}?view=dashboard`);
  const frame = page.frameLocator('iframe[title="Preview E2E Client\'s client dashboard"]');
  await expect(page.getByRole('button', { name: 'Client preview', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('link', { name: 'Open client dashboard' })).toHaveCount(0);
  await expect(frame.getByRole('heading', { name: 'Preview E2E Client workout' })).toBeVisible();
  expect(page.context().pages()).toHaveLength(1);
  expect(page.frames()[1].url()).toContain(`${new URL(page.url()).origin}/client-dashboard/`);
  await expect(page).toHaveURL(new RegExp('/builder/'));
  await expect(frame.getByRole('heading', { name: /E2E Coach/ })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/playwright/coach-dashboard-entry.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });

  for (const name of ['Progress', 'Library', 'Sessions', 'Workout']) {
    const navigation = frame.getByRole('navigation', { name: 'Client dashboard', exact: true });
    await navigation.getByRole('link', { name, exact: true }).click();
    await expect(navigation.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(frame.getByText('Loading client dashboard…', { exact: true })).toHaveCount(0);
    await expect(frame.getByRole('alert')).toHaveCount(0);
    expect(page.frames()[1].url()).toContain(`${new URL(page.url()).origin}/client-dashboard/`);
    // The client's Progress, read-only from their own rows (#466).
    if (name === 'Progress') {
      await expect(frame.getByRole('heading', { name: 'Your progress', level: 1 })).toBeVisible();
      await expect(frame.getByText('1 day logged · 1 set', { exact: true })).toBeVisible();
      await expect(frame.getByRole('button', { name: progressLifts[clientEmail] }).first()).toBeVisible();
      await expect(frame.getByText(progressLifts[otherEmail])).toHaveCount(0);
      // An exercise's days load through the preview's proxy when it is opened (#524 L9).
      await frame.getByRole('button', { name: 'Exercises (1)' }).click();
      await frame.getByRole('region', { name: "Exercises you've logged" }).getByRole('button', { name: new RegExp(progressLifts[clientEmail]) }).click();
      await expect(frame.getByRole('heading', { name: progressLifts[clientEmail], level: 1 })).toBeVisible();
      await expect(frame.getByRole('row')).toHaveCount(2);
      await expect(frame.getByRole('cell', { name: '40 × 10' }).first()).toBeVisible();
      await frame.getByRole('button', { name: 'Progress', exact: true }).click();
      await expect(frame.getByRole('heading', { name: 'Your progress', level: 1 })).toBeVisible();
    }
    if (name === 'Library') {
      await expect(frame.getByRole('heading', { name: 'Library', level: 1, exact: true })).toBeVisible();
      await frame.getByRole('link', { name: /^Exercises/ }).click();
      await expect(frame.getByRole('searchbox', { name: 'Search exercises' })).toBeVisible();
      await expect(frame.getByRole('group', { name: 'Filter exercises' })).toHaveCount(0);
      await expect(frame.locator('[aria-live="polite"]')).toContainText(/\d+ exercises?/);
    }
    if (name === 'Sessions') {
      await expect(frame.getByText('Preview session recap overview')).toBeVisible();
      await expect(frame.getByRole('article').first()).toContainText('Preview session recap overview');
      await expect(frame.getByText(legacyNotes.dynamic)).toHaveCount(0);
    }
    // Built-in guides appear for every client and open inside the preview.
    if (name === 'Library') {
      await navigation.getByRole('link', { name: 'Library', exact: true }).click();
      await frame.getByRole('link', { name: /^Movement guides/ }).click();
      await expect(frame.getByRole('link', { name: /CARs/ })).toHaveAttribute('href', `/client-dashboard/${encodeURIComponent(clientEmail)}/guides/cars`);
      await expect(frame.getByRole('link', { name: /PAILs & RAILs/ })).toHaveAttribute('href', `/client-dashboard/${encodeURIComponent(clientEmail)}/guides/pails-rails`);
      // The preview has no service worker, so it offers no notifications toggle.
      await expect(frame.getByText('Get notified when Coach writes')).toHaveCount(0);
      await frame.getByRole('link', { name: '‹ Library' }).click();
      await frame.getByRole('link', { name: /^Shared files/ }).click();
      await expect(frame.getByRole('heading', { level: 2 })).toHaveText(['Watch', 'Read']);
      await expect(frame.getByRole('region', { name: 'Watch', exact: true }).getByRole('link', { name: /Preview watch resource/ })).toBeVisible();
      await expect(frame.getByRole('region', { name: 'Read', exact: true }).getByRole('link', { name: /Preview read resource/ })).toBeVisible();
      await expect(frame.getByRole('heading', { name: 'Equipment', exact: true })).toHaveCount(0);
      await frame.getByRole('region', { name: 'Watch', exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: 'test-results/playwright/client-resources-grouped.png', style: 'astro-dev-toolbar { display: none; }' });
      await frame.getByRole('link', { name: 'Settings', exact: true }).click();
      await expect(frame.getByRole('switch')).toHaveCount(0);
      await expect(frame.getByRole('link', { name: /Install the app/ })).toHaveAttribute('href', `/client-dashboard/${encodeURIComponent(clientEmail)}/guides/install`);
    }
  }
  await expect(frame.getByRole('heading', { name: 'Preview E2E Client workout' })).toBeVisible();
  // Latest session recap no longer squats on the workout page; open Sessions from the nav instead.
  await expect(frame.getByRole('link').filter({ hasText: 'Latest session recap' })).toHaveCount(0);
  await frame.getByRole('navigation', { name: 'Client dashboard' }).first().getByRole('link', { name: 'Sessions' }).click();
  await frame.getByRole('article').first().getByRole('link').click();
  await expect(frame.getByText('Preview session takeaway', { exact: true })).toBeVisible();
  await expect.poll(() => page.frames()[1].url()).toContain('/sessions?session=');
  // Seed completion marks before returning to Workout so the earlier Progress check stays on its single logged set,
  // while the Workout preview renders all 4 week-strip completion states without mutating the preview URL (#483).
  const checksDb = openD1();
  try {
    checksDb.prepare('DELETE FROM workout_checks WHERE client_email = ?').run(clientEmail);
    const changedAt = new Date().toISOString();
    const insertCheck = checksDb.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, 1, '', 1, ?, ?)");
    insertCheck.run(clientEmail, today, `occurrence:${clientEmail}`, 'Preview fixture exercise', changedAt);
    insertCheck.run(clientEmail, previewDoneDate, `occurrence:${clientEmail}:done`, 'Preview done exercise', changedAt);
  } finally {
    checksDb.close();
  }
  await frame.getByRole('link', { name: 'Today’s workout', exact: true }).click();
  await expect(frame.getByRole('heading', { name: 'Preview E2E Client workout' })).toBeVisible();
  const previewDayButtons = frame.locator('.grid-cols-7 button');
  const previewTodayButton = previewDayButtons.nth(previewWeek.findIndex((day) => day.dateKey === today));
  const previewDoneButton = previewDayButtons.nth(previewWeek.findIndex((day) => day.dateKey === previewDoneDate));
  const previewScheduledButton = previewDayButtons.nth(previewWeek.findIndex((day) => day.dateKey === previewScheduledDate));
  const previewRestButton = previewDayButtons.nth(previewWeek.findIndex((day) => day.dateKey === previewOtherDays[2].dateKey));
  await expect(previewTodayButton).toHaveAttribute('aria-label', /, today, workout in progress$/);
  await expect(previewTodayButton.locator('> span[aria-hidden="true"] .border-dash-accent .bg-dash-accent')).toHaveCount(1);
  await expect(previewDoneButton).toHaveAttribute('aria-label', /, workout done$/);
  await expect(previewDoneButton.locator('> span[aria-hidden="true"] .bg-dash-ink svg')).toHaveCount(1);
  await expect(previewScheduledButton).toHaveAttribute('aria-label', /, workout scheduled$/);
  await expect(previewScheduledButton.locator('> span[aria-hidden="true"] .bg-dash-ink')).toHaveCount(1);
  await expect(previewRestButton).toHaveAttribute('aria-label', /, nothing scheduled$/);
  await expect(previewRestButton.locator('> span[aria-hidden="true"] > *')).toHaveCount(0);
  const previewUrlBeforeDateClick = page.frames()[1].url();
  await previewDoneButton.click();
  await expect(frame.getByRole('heading', { name: 'Preview Completed Workout' })).toBeVisible();
  await expect(frame.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  expect(page.frames()[1].url()).toBe(previewUrlBeforeDateClick);
  await frame.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(frame.getByRole('heading', { name: 'Preview E2E Client workout' })).toBeVisible();
  expect(page.frames()[1].url()).toBe(previewUrlBeforeDateClick);

  // Rest-day bridge works inside the Coach OS preview without mutating the preview URL (#484).
  const previewRestDate = previewOtherDays[2].dateKey;
  const expectedPreviewNext = [
    { date: today, title: 'Preview E2E Client workout' },
    { date: previewDoneDate, title: 'Preview Completed Workout' },
    { date: previewScheduledDate, title: 'Preview Scheduled Workout' },
    { date: previewNextWeekDate, title: 'Preview Next Week Workout' },
  ].filter((entry) => entry.date > previewRestDate).sort((a, b) => a.date.localeCompare(b.date))[0];
  await previewRestButton.click();
  const previewUpNext = frame.getByRole('region', { name: 'Up next' });
  await expect(previewUpNext).toBeVisible();
  await expect(previewUpNext.getByRole('heading', { name: expectedPreviewNext.title, level: 2 })).toBeVisible();
  const nextAction = expectedPreviewNext.date === today ? "Open today's workout" : 'Preview workout';
  await previewUpNext.getByRole('button', { name: nextAction, exact: true }).click();
  await expect(frame.getByRole('heading', { name: expectedPreviewNext.title, level: 1 })).toBeVisible();
  expect(page.frames()[1].url()).toBe(previewUrlBeforeDateClick);
  if (expectedPreviewNext.date !== today) {
    await frame.getByRole('button', { name: 'Today', exact: true }).click();
    await expect(frame.getByRole('heading', { name: 'Preview E2E Client workout' })).toBeVisible();
    expect(page.frames()[1].url()).toBe(previewUrlBeforeDateClick);
  }

  await frame.getByRole('button', { name: 'Log Feedback' }).click();
  await expect(frame.getByRole('button', { name: 'Submit Feedback' })).toBeDisabled();
  await frame.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.screenshot({ path: 'test-results/playwright/client-dashboard-preview.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });

  await frame.getByRole('navigation', { name: 'Client dashboard', exact: true }).getByRole('link', { name: 'Messages' }).click();
  await expect(frame.getByLabel('Message Coach', { exact: true })).toBeDisabled();
  await frame.getByRole('button').filter({ hasText: 'Preview Completed Workout' }).click();
  await expect(frame.locator('.comm-messages').getByText(message, { exact: true })).toBeVisible();
  await expect(frame.locator('.comm-conversation')).toHaveAttribute('aria-busy', 'false');
  await expect(frame.getByLabel('Reply', { exact: true })).toBeDisabled();
  // Coach OS dashboard preview matches /dashboard/messages Ledger styling, 16px inputs, and 44px controls (#480).
  const previewMessageStyles = await frame.locator('body').evaluate(() => {
    const h1 = document.querySelector('h1')!;
    const list = document.querySelector('.comm-client-list')!;
    const conversation = document.querySelector('.comm-conversation')!;
    const primary = document.querySelector('.communication button.comm-primary')!;
    const attach = document.querySelector('.communication .comm-attach')!;
    const textarea = document.querySelector('.communication textarea')!;
    const buttons = Array.from(document.querySelectorAll('.communication button'));
    return {
      h1Text: h1.textContent?.trim(),
      h1FontSize: getComputedStyle(h1).fontSize,
      h1Color: getComputedStyle(h1).color,
      listBg: getComputedStyle(list).backgroundColor,
      conversationBg: getComputedStyle(conversation).backgroundColor,
      primaryBg: getComputedStyle(primary).backgroundColor,
      textareaFontSize: getComputedStyle(textarea).fontSize,
      attachHeight: attach.getBoundingClientRect().height,
      minButtonHeight: Math.min(...buttons.map(button => button.getBoundingClientRect().height)),
    };
  });
  expect(previewMessageStyles.h1Text).toBe('Messages');
  expect(previewMessageStyles.h1FontSize).toBe('24px');
  expect(previewMessageStyles.h1Color).toBe('rgb(21, 33, 59)');
  expect(previewMessageStyles.listBg).toBe('rgb(255, 255, 255)');
  expect(previewMessageStyles.conversationBg).toBe('rgb(255, 255, 255)');
  expect(previewMessageStyles.primaryBg).toBe('rgb(40, 80, 200)');
  expect(previewMessageStyles.textareaFontSize).toBe('16px');
  expect(previewMessageStyles.attachHeight).toBeGreaterThanOrEqual(44);
  expect(previewMessageStyles.minButtonHeight).toBeGreaterThanOrEqual(44);
  await frame.getByRole('button', { name: 'Refresh conversations' }).click();
  await expect(frame.locator('.comm-conversation')).toHaveAttribute('aria-busy', 'false');
  const previewWorkoutLink = frame.getByRole('link', { name: /workout →/ });
  await expect(previewWorkoutLink).toHaveAttribute('href', `/client-dashboard/${encodeURIComponent(clientEmail)}?date=${encodeURIComponent(previewDoneDate)}`);
  expect(unexpectedMutations).toEqual([]);
  expect(visitCount()).toBe(visitsBefore);

  await page.getByRole('button', { name: 'Mobile preview' }).click();
  await expect.poll(() => page.locator('iframe').evaluate(el => el.getBoundingClientRect().width)).toBeLessThanOrEqual(390);
  await expect(frame.getByRole('button', { name: 'Back to messages', exact: true })).toBeVisible();
  await expect(frame.locator('.comm-inbox')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/playwright/client-dashboard-preview-mobile.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });
  await frame.getByRole('button', { name: 'Back to messages', exact: true }).click();
  await expect(frame.locator('.comm-inbox')).toBeVisible();
  await expect(frame.locator('.comm-conversation')).toHaveCount(0);
  expect(await frame.locator('.comm-inbox ul').evaluate(el => getComputedStyle(el).maxHeight)).toBe('none');
  await frame.getByRole('button').filter({ hasText: 'Preview Completed Workout' }).click();
  await previewWorkoutLink.click();
  await expect.poll(() => page.frames()[1].url()).toContain(`?date=${encodeURIComponent(previewDoneDate)}`);
  await expect(frame.getByRole('heading', { name: 'Preview Completed Workout' })).toBeVisible();
  await expect(frame.getByRole('heading', { name: 'Preview done exercise', level: 3 })).toBeVisible();
  expect(unexpectedMutations).toEqual([]);
  expect(visitCount()).toBe(visitsBefore);

  await page.getByLabel('Switch client workspace').selectOption(otherEmail);
  await expect(page.getByRole('button', { name: 'Client preview', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.frameLocator('iframe').getByRole('heading', { name: 'Other Preview Client workout' })).toBeVisible();
  expect(page.context().pages()).toHaveLength(1);

  const blocked = await request.post(`/api/client-dashboard/${encodeURIComponent(clientEmail)}/communication`, { data: { action: 'send', body: 'must not be sent' } });
  expect(blocked.status()).toBe(405);
  const unauthorized = await request.get(`http://127.0.0.1:4321/api/admin/client-dashboard?email=${encodeURIComponent(clientEmail)}&resource=workout`);
  expect(unauthorized.status()).toBe(401);

  // The client's own Sessions page no longer server-renders old progress updates (#342). Recaps load
  // in the browser without the impersonation query, so the server HTML is what this checks.
  const sessionsPage = await request.get(`http://127.0.0.1:4323/dashboard/sessions?impersonate=${encodeURIComponent(clientEmail)}`);
  expect(sessionsPage.status()).toBe(200);
  expect(visitCount()).toBe(visitsBefore);
  const sessionsHtml = await sessionsPage.text();
  expect(sessionsHtml).toContain('>Sessions</h1>');
  expect(sessionsHtml).not.toContain(legacyNotes.dynamic);
  expect(sessionsHtml).not.toContain('No session updates yet.');

  // A dashboard visit two minutes ago in production, and an older one in the mirror (#343).
  const d1 = openD1();
  try { d1.prepare("INSERT INTO client_activity (client_email, path, created_at) VALUES (?, '/dashboard/nutrition', unixepoch() - 120)").run(clientEmail); }
  finally { d1.close(); }
  const mirror = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
  try { mirror.prepare("INSERT INTO client_activity (client_email, path, createdAt) VALUES (?, '/dashboard/resources', unixepoch() - 180)").run(clientEmail); }
  finally { mirror.close(); }

  // Build has two tabs; Client Resources shows resources, never the old notes or Dashboard Activity.
  await page.goto(`/builder/${encodeURIComponent(clientEmail)}?view=build`);
  await expect(page.getByRole('button', { name: 'Program Builder', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Client Notes & History' })).toHaveCount(0);
  // Under the client's name: when they last loaded their dashboard, read live from production.
  const lastVisit = page.getByTestId('dashboard-visits');
  await expect(lastVisit).toHaveText(/^Visited (just now|\d+m ago)$/);
  await expect(lastVisit).toHaveAttribute('title', /Last visit .*Coach visits and previews are excluded/);
  await lastVisit.click();
  const visits = page.getByRole('dialog', { name: 'Dashboard visits' });
  await expect(visits.getByText('From production.')).toBeVisible();
  const latestDay = visits.getByRole('region').first();
  await expect(latestDay.getByText(/^\d+ visits?$/)).toBeVisible();
  await expect(visits.getByText('Nutrition', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/playwright/coach-dashboard-visits.png', style: 'astro-dev-toolbar { display: none; }' });
  await page.keyboard.press('Escape');
  await expect(visits).toHaveCount(0);
  await expect(lastVisit).toBeFocused();
  // Coach OS's Resources tab uses the same grouping and headings as the client page.
  await page.getByRole('button', { name: 'Client Resources', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard Activity' })).toHaveCount(0);
  for (const text of [legacyNotes.static, legacyNotes.dynamic, 'Static Intake & History', 'Progress & Session Updates']) await expect(page.getByText(text)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Watch', exact: true }).getByText('Preview watch resource')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Read', exact: true }).getByText('Preview read resource')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Equipment', exact: true })).toHaveCount(0);
  await page.getByRole('region', { name: 'Read', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/playwright/coach-resources-grouped.png', style: 'astro-dev-toolbar { display: none; }' });

  // With production out of reach, the indicator falls back to the mirror and says so, and never reads as live.
  await page.route('**/api/client-dashboard/*/activity*', route => route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"unavailable"}' }));
  await page.reload();
  await expect(lastVisit).toHaveText(/^Visited \d+m ago\s*· as of last sync$/);
  await lastVisit.click();
  await expect(visits.getByText('Production could not be reached. This is as of the last sync.')).toBeVisible();
  await expect(visits.getByText('Resources', { exact: true }).first()).toBeVisible();
});
