import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from './support/react-browser-test';

/**
 * Browser coverage of the Coach OS Today landing page (`/`): the week board,
 * the "Waiting on you" queue, the Library panel, the Build deep link and the
 * wordmark. The seed has no clients, so the spec seeds two of its own with
 * published plans in the mirror (this week's days for one, a single old day for
 * the other) and ticks one day through; the unread badge arrives after render
 * and is not asserted. It also drives Program Peek (#461) and the Cockpit it
 * opens.
 */

// Display order deliberately disagrees with name order so the board proves it
// sorts by display_order, not by name.
const boardClient = { email: 'today-board@example.com', name: 'Zoe Today Board', order: 1 };
const staleClient = { email: 'today-stale@example.com', name: 'Abe Today Stale', order: 2 };
const staleLastDate = '2026-07-10'; // seeded below: the only published day this client has
const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

test('session search and the settings drawer stay legible on a narrow coach workspace', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/builder/e2e-client%40example.com?view=sessions');
  const search = page.getByRole('searchbox', { name: 'Search session history' });
  await expect(search).toHaveCSS('background-color', 'rgb(23, 32, 50)');
  await expect(search).toHaveCSS('border-top-color', 'rgb(128, 150, 178)');
  await expect(search).toHaveCSS('color', 'rgb(240, 245, 252)');
  expect(await search.evaluate(input => getComputedStyle(input, '::placeholder').color)).toBe('rgb(190, 205, 225)');
  await search.fill('squat');
  await expect(search).toHaveCSS('outline-style', 'solid');

  await page.getByLabel('Settings', { exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Client settings' });
  await expect(settings).toHaveCSS('background-color', 'rgb(34, 46, 67)');
  await expect(settings).toHaveCSS('color', 'rgb(240, 245, 252)');
});

function dateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function addDays(key: string, days: number) {
  const [year, month, day] = key.split('-').map(Number);
  return dateKey(new Date(year!, month! - 1, day! + days));
}

test('Today lists the week board, the queue and the Library, and its Build link opens the Program Builder', async ({ page }) => {
  // Dev toolbars are tooling overlays, not part of the page under review.
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar { display: none !important; }';
    document.head.appendChild(style);
  }));
  mkdirSync('test-results/playwright', { recursive: true });

  // Today as the server names it: in Coach's time zone, whatever zone this runner is in.
  const now = new Date();
  const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(now);
  const todayIndex = (new Date(`${todayKey}T12:00:00Z`).getUTCDay() + 6) % 7;
  const weekStart = addDays(todayKey, -todayIndex);
  const prescribedDays = [...new Set([weekStart, todayKey])];

  const databasePath = process.env.COACH_OS_DB_PATH!;
  expect(databasePath).toContain('.e2e-state');
  const local = new DatabaseSync(databasePath);
  for (const client of [boardClient, staleClient]) {
    local.prepare("INSERT INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', ?) ON CONFLICT(email) DO UPDATE SET name = excluded.name, status = 'active', display_order = excluded.display_order")
      .run(client.email, client.name, client.order);
  }
  const exercise = (name: string, occurrenceId: string) => ({
    kind: 'prescription', name, perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '', occurrenceId,
  });
  const recordedDay = { date: weekStart, title: 'Lower A', nodes: [exercise('Seed Squat', 'seed-squat'), exercise('Seed Row', 'seed-row')] };
  const openDay = { date: todayKey, title: 'Upper B', nodes: [exercise('Seed Press', 'seed-press')] };
  const publish = (email: string, trainingPlan: unknown[]) => local.prepare(
    'INSERT INTO published_client_plans (email, data, updated_at) VALUES (?, ?, 1) ON CONFLICT(email) DO UPDATE SET data = excluded.data, updated_at = 1',
  ).run(email, JSON.stringify({ trainingPlan }));
  for (const client of [boardClient, staleClient]) {
    local.prepare('DELETE FROM workout_checks WHERE client_email = ?').run(client.email);
    local.prepare('DELETE FROM logged_sets WHERE client_email = ?').run(client.email);
    local.prepare('DELETE FROM history WHERE client_email = ?').run(client.email);
  }
  publish(boardClient.email, prescribedDays.map((date) => (date === weekStart ? recordedDay : openDay)));
  publish(staleClient.email, [{ date: staleLastDate, title: 'Old day', nodes: [exercise('Seed Squat', 'old-squat')] }]);
  // Every slot of the week-start day is ticked, so that day reads recorded.
  for (const node of recordedDay.nodes) {
    local.prepare("INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES (?, ?, ?, 1, '', 1, ?, '2030-01-02T18:00:00.000Z')")
      .run(boardClient.email, weekStart, node.occurrenceId, node.name);
  }
  local.close();

  const ledgerRequests: string[] = [];
  let communicationRequests = 0;
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === '/api/day-ledger') ledgerRequests.push(request.url());
    // Unsent drafts are on this machine, so the Cockpit may read them; the client's messages come from the Worker.
    if (pathname.startsWith('/api/client-communication') && pathname !== '/api/client-communication/drafts') communicationRequests += 1;
  });
  // The Cockpit's client-file card reads a file that does not exist on the test machine.
  await page.route('**/api/client-file-context**', route => route.fulfill({
    json: {
      email: boardClient.email,
      available: true,
      lastEditedAt: '2026-11-21T15:00:00.000Z',
      currentBlock: ['- Focus: single-leg strength'],
      openThreads: ['Ask about the knee'],
      guardrails: null,
      body: ['- Right knee: sore on stairs [intake 2026-09-02]'],
    },
  }));

  await page.goto('/');
  await expect(page).toHaveTitle('Today | Coach OS');
  await expect(page.locator('.today-eyebrow')).toHaveText('Today');
  const longDate = now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/Chicago' });
  await expect(page.getByRole('heading', { level: 1, name: longDate, exact: true })).toBeVisible();

  // This week: seeded clients in display order, seven day cells each.
  const board = page.getByRole('region', { name: 'This week' });
  await expect(board).toHaveCSS('background-color', 'rgb(34, 46, 67)');
  await expect(board).toHaveCSS('border-top-color', 'rgb(59, 78, 102)');
  await expect(board.getByRole('button', { name: 'Add client', exact: true })).toBeVisible();
  const names = await board.locator('article.today-client .today-client-name').allTextContents();
  expect(names.filter(name => [boardClient.name, staleClient.name].includes(name))).toEqual([boardClient.name, staleClient.name]);
  for (const row of await board.locator('article.today-client').all()) {
    await expect(row.locator('li.today-day')).toHaveCount(7);
    await expect(row.locator('li.today-day[data-today]')).toHaveCount(1);
    await expect(row.locator('li.today-day').nth(todayIndex)).toHaveAttribute('data-today');
  }
  await expect(board.locator('.today-week-labels li[data-today]')).toHaveCount(1);

  const boardRow = board.locator('article.today-client').filter({ has: page.getByRole('link', { name: boardClient.name, exact: true }) });
  await expect(boardRow.getByRole('list', { name: `${boardClient.name}, this week` })).toBeVisible();
  await expect(boardRow.locator('li.today-day[data-prescribed]')).toHaveCount(prescribedDays.length);
  const cellOn = (date: string) => boardRow.locator('li.today-day').nth(date === weekStart ? 0 : todayIndex);
  const recordedCell = cellOn(weekStart);
  await expect(recordedCell).toHaveAttribute('data-state', 'recorded');
  await expect(recordedCell.locator('.today-dot')).toHaveAttribute('aria-label', /, recorded$/);
  await expect(recordedCell.locator('a.today-dot')).toHaveAttribute('href', `/builder/${encodeURIComponent(boardClient.email)}?date=${weekStart}`);
  await expect(recordedCell.locator('a.today-dot')).toHaveAttribute('data-peek-email', boardClient.email);
  await expect(recordedCell.locator('a.today-dot')).toHaveAttribute('data-peek-name', boardClient.name);
  await expect(recordedCell.locator('a.today-dot')).toHaveAttribute('data-peek-date', weekStart);
  if (todayKey !== weekStart) {
    const openCell = cellOn(todayKey);
    await expect(openCell).toHaveAttribute('data-state', 'prescribed');
    await expect(openCell).toHaveAttribute('data-prescribed');
    await expect(openCell.locator('.today-dot')).toHaveAttribute('aria-label', new RegExp(`^${weekdays[todayIndex]} .*: Upper B$`));
  }
  await expect(boardRow.locator('li.today-day[data-state=rest]').first().locator('.today-dot')).toHaveAttribute('aria-label', /: rest$/);
  await expect(boardRow.locator('li.today-day[data-state=rest]').first().locator('span[role=img]')).toHaveCount(1);
  await expect(boardRow.locator('.today-programme')).toHaveText('Ends today');
  await expect(boardRow.locator('.today-programme')).toHaveAttribute('data-tone', 'ends');
  await expect(boardRow.getByRole('link', { name: 'Build next week' })).toBeVisible();
  const moreActions = boardRow.getByLabel(`More actions for ${boardClient.name}`);
  await moreActions.click();
  await expect(boardRow.getByRole('link', { name: 'Build', exact: true })).toHaveAttribute('href', `/builder/${encodeURIComponent(boardClient.email)}?view=build`);
  await expect(boardRow.getByRole('link', { name: 'Messages', exact: true })).toHaveAttribute('href', `/builder/${encodeURIComponent(boardClient.email)}?view=messages`);
  await expect(boardRow.getByRole('link', { name: boardClient.name, exact: true })).toHaveAttribute('href', `/builder/${encodeURIComponent(boardClient.email)}`);
  await expect(boardRow.getByRole('link', { name: 'Sessions', exact: true })).toHaveAttribute('href', `/builder/${encodeURIComponent(boardClient.email)}?view=sessions`);

  await moreActions.click();
  const staleRow = board.locator('article.today-client').filter({ has: page.getByRole('link', { name: staleClient.name, exact: true }) });
  await expect(staleRow.locator('li.today-day[data-prescribed]')).toHaveCount(0);
  await expect(staleRow.locator('.today-programme')).toHaveAttribute('data-tone', 'stale');
  await expect(staleRow.locator('.today-programme')).toContainText('Nothing ahead');
  await expect(staleRow.locator('.today-programme-detail')).toHaveText('Last Fri, Jul 10');

  // The key explains the dots, and the board and Production data panel say how fresh the mirror is.
  const dotKey = board.getByRole('list', { name: 'What the dots mean' });
  await expect(dotKey).toBeVisible();
  await expect(dotKey.locator('li')).toHaveCount(7);
  await expect(dotKey).toContainText('recorded');
  await expect(dotKey).toContainText('logged run');
  await expect(board.locator('.today-asof')).toHaveText(/^mirror (as of .+|last successful sync unknown)$/);
  await expect(page.locator('.today-sync-asof')).toHaveText(/^Mirror (as of .+|last successful sync unknown)$/);

  // Follow-ups is a plain primary-nav link with no count badge, and has left the More menu.
  const nav = page.getByRole('navigation', { name: 'Coach OS' });
  const followUps = nav.locator('.coach-shell-primary').getByRole('link', { name: 'Follow-ups', exact: true });
  await expect(followUps).toHaveCount(1);
  await expect(followUps).toHaveText('Follow-ups');
  await expect(followUps).toHaveAttribute('href', '/follow-ups');
  await expect(nav.locator('.coach-shell-secondary').getByRole('link', { name: /Follow-ups/ })).toHaveCount(0);

  // Waiting on you includes both overdue plans and a plan ending today.
  const queue = page.getByRole('region', { name: 'Waiting on you' });
  await expect(queue.getByRole('heading', { name: 'Waiting on you' })).toBeVisible();
  await queue.getByRole('button', { name: 'Waiting on you' }).click();
  const staleItem = queue.locator('.today-queue li').filter({ hasText: staleClient.name });
  await expect(staleItem).toHaveCount(1);
  await expect(staleItem).toContainText('Nothing scheduled since Fri, Jul 10');
  await expect(staleItem.getByRole('link')).toHaveAttribute('href', `/builder/${encodeURIComponent(staleClient.email)}?view=build`);
  await expect(queue.locator('.today-queue li').filter({ hasText: boardClient.name })).toContainText('Plan ends today');

  // Library: the exercise count links into the Library.
  const library = page.getByRole('region', { name: 'Library' });
  await expect(library.getByRole('heading', { name: 'Library' })).toBeVisible();
  await expect(library.getByRole('link', { name: 'Open →' })).toHaveAttribute('href', '/library');
  await expect(library.locator('.today-library-count')).toHaveText(/^[1-9]\d* exercises$/);
  await expect(library.locator('.today-library-count')).toHaveAttribute('href', '/library');

  await page.screenshot({ path: 'test-results/playwright/today.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });

  // Program Peek: nothing of it loads until a workout dot is clicked.
  expect(ledgerRequests).toEqual([]);
  await recordedCell.locator('a.today-dot').click();
  const peek = page.locator('dialog.program-peek');
  await expect(peek).toHaveAttribute('open', '');
  await expect(peek).toHaveCSS('background-color', 'rgb(34, 46, 67)');
  await expect(peek.getByRole('heading', { name: boardClient.name, exact: true })).toBeVisible();
  await expect(peek.locator('.cockpit-day')).toHaveCount(7);
  await expect(peek.locator('.cockpit-day[aria-pressed=true]')).toHaveAttribute('aria-label', /: Lower A, recorded$/);
  await expect(peek.locator('.ledger-status')).toContainText('recorded');
  await expect(peek.locator('.peek-fresh')).toHaveText(/^Local mirror · (as of .+|last successful sync unknown)$/);
  const squat = peek.locator('.ledger-row').filter({ hasText: 'Seed Squat' });
  await expect(squat).toHaveCount(1);
  // The visual column headings are hidden from screen readers, so each value names its column.
  await expect(squat.locator('.ledger-plan')).toHaveText(/^Plan: \S/);
  await expect(squat.locator('.ledger-did')).toHaveText('Did: ticked');
  await expect(squat.locator('.ledger-did .sr-only')).toHaveCSS('position', 'absolute');
  await expect(squat).toMatchAriaSnapshot('- text: "Seed Squat Plan: 8 reps Did: ticked"');
  await expect(peek.locator('.ledger-row')).toHaveCount(2);
  expect(ledgerRequests).toHaveLength(1);
  expect(new URL(ledgerRequests[0]!).searchParams.get('live')).toBeNull();
  await expect(peek.getByRole('link', { name: 'Open Cockpit →' })).toHaveAttribute('href', `/builder/${encodeURIComponent(boardClient.email)}?date=${weekStart}`);
  await expect(peek.getByRole('link', { name: 'Edit in Build' })).toHaveAttribute('href', `/builder/${encodeURIComponent(boardClient.email)}?view=build&date=${weekStart}`);
  await page.screenshot({ path: 'test-results/playwright/today-peek.png', style: 'astro-dev-toolbar { display: none; }' });

  // Escape closes it; opening it again and following Open Cockpit keeps the date.
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog.program-peek')).toHaveCount(0);
  await recordedCell.locator('a.today-dot').click();
  await expect(peek).toHaveAttribute('open', '');
  await expect(peek.locator('.ledger-row')).toHaveCount(2);
  await peek.getByRole('link', { name: 'Open Cockpit →' }).click();
  await expect(page).toHaveURL(new RegExp(`/builder/${encodeURIComponent(boardClient.email)}\\?date=${weekStart}$`));
  await expect(page.getByRole('button', { name: 'Cockpit', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator(`.cockpit-day[aria-pressed=true]`)).toHaveCount(1);
  await expect(page.locator('.cockpit-day[aria-pressed=true]')).toHaveAttribute('aria-label', /: Lower A, recorded$/);
  await expect(page.locator('.client-cockpit .ledger-row').filter({ hasText: 'Seed Squat' }).locator('.ledger-did')).toHaveText('Did: ticked');

  // Cockpit: client heading, freshness, week navigation, the client-file card.
  const cockpit = page.locator('.client-cockpit');
  await expect(cockpit.getByRole('heading', { level: 1, name: boardClient.name, exact: true })).toBeVisible();
  await expect(cockpit.locator('.cockpit-fresh')).toContainText(/live from production|local mirror/);
  for (const name of ['Previous week', 'Next week']) await expect(cockpit.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(cockpit.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  const fileCard = cockpit.locator('section[aria-label="Client file"]');
  await expect(fileCard.getByRole('heading', { name: 'Current block' })).toBeVisible();
  await expect(fileCard).toContainText('Focus: single-leg strength');
  await expect(fileCard.getByRole('heading', { name: 'Open threads' })).toBeVisible();
  await expect(fileCard).toContainText('Ask about the knee');
  await expect(fileCard.getByRole('heading', { name: 'Guardrails' })).toHaveCount(0);
  await expect(fileCard.getByText('Right knee: sore on stairs')).toBeHidden();
  await fileCard.getByText('Body', { exact: true }).click();
  await expect(fileCard.getByText('Right knee: sore on stairs')).toBeVisible();
  await expect(cockpit.getByRole('heading', { name: 'Workout completion' })).toBeVisible();

  // Wide window: the rail sits beside the program. Half width: it drops below.
  const program = cockpit.locator('section[aria-label="Program"]');
  await page.setViewportSize({ width: 1280, height: 900 });
  const wide = { program: (await program.boundingBox())!, file: (await fileCard.boundingBox())! };
  expect(wide.file.x).toBeGreaterThanOrEqual(wide.program.x + wide.program.width - 1);
  await page.screenshot({ path: 'test-results/playwright/client-cockpit.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });
  await page.setViewportSize({ width: 720, height: 900 });
  await expect.poll(async () => (await fileCard.boundingBox())!.y).toBeGreaterThanOrEqual(wide.program.y + 1);
  const half = { program: (await program.boundingBox())!, file: (await fileCard.boundingBox())! };
  expect(half.file.y).toBeGreaterThanOrEqual(half.program.y + half.program.height - 1);
  await page.screenshot({ path: 'test-results/playwright/client-cockpit-half.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });
  await page.setViewportSize({ width: 1280, height: 900 });

  // Unread protection: the client name link lands on the Cockpit, which never touches Communication.
  await page.goto('/');
  await boardRow.getByRole('link', { name: boardClient.name, exact: true }).click();
  communicationRequests = 0;
  await expect(page).toHaveURL(new RegExp(`/builder/${encodeURIComponent(boardClient.email)}$`));
  await expect(page.getByRole('button', { name: 'Cockpit', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.client-cockpit .ledger-row').first()).toBeVisible();
  await expect(page.locator('.client-cockpit .cockpit-fresh')).toBeVisible();
  expect(communicationRequests).toBe(0);
  await page.goto('/');
  await moreActions.click();
  await boardRow.getByRole('link', { name: 'Messages', exact: true }).click();
  await expect(page).toHaveURL(/\?view=messages$/);
  await expect(page.getByRole('button', { name: 'Messages', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/');

  // Build opens the Program Builder directly, not Communication.
  await boardRow.getByRole('link', { name: 'Build next week', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('view')).toBe('build');
  await expect.poll(() => new URL(page.url()).searchParams.get('date')).toBe(addDays(weekStart, 7));
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await expect(page.getByRole('button', { name: 'Build', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Cockpit', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('button', { name: 'Program Builder', exact: true })).toBeVisible();
  await expect(page.getByPlaceholder('Search Exercises...')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  // The wordmark is the way back to Today.
  const wordmark = page.getByRole('navigation', { name: 'Coach OS' }).getByRole('link', { name: 'Coach OS, today' });
  await expect(wordmark).toHaveAttribute('href', '/');
  await wordmark.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('.today-eyebrow')).toHaveText('Today');
});

// Issue #453: Today edits clients in place of the retired Clients page.
// `/api/clients` writes production D1, so every call is stubbed: the stub
// records the request and applies it to the local mirror, which is what Today
// redraws from after each reload.
test('Today edits, archives, restores and adds clients through the Edit Client dialog, and /clients lands on Today', async ({ page }) => {
  const editClient = { email: 'today-edit@example.com', name: 'Edit Me Today' };
  const added = { email: 'today-added@example.com', name: 'Added From Today' };
  const databasePath = process.env.COACH_OS_DB_PATH!;
  expect(databasePath).toContain('.e2e-state');
  const local = new DatabaseSync(databasePath);
  const cleanup = () => { for (const email of [editClient.email, added.email]) local.prepare('DELETE FROM clients WHERE email = ?').run(email); };
  cleanup();
  local.prepare("INSERT INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', 3)").run(editClient.email, editClient.name);

  const calls: { method: string; body: Record<string, unknown> }[] = [];
  await page.route('**/api/clients', async (route) => {
    const method = route.request().method();
    const body = route.request().postDataJSON() as Record<string, string | number | null>;
    calls.push({ method, body });
    if (method === 'DELETE') local.prepare("UPDATE clients SET status = 'archived' WHERE email = ?").run(body.email as string);
    else if (method === 'PUT') local.prepare('UPDATE clients SET name = ?, status = ? WHERE email = ?').run(body.name as string, body.status as string, body.email as string);
    else local.prepare('INSERT INTO clients (email, name, status, display_order) VALUES (?, ?, ?, ?)').run(body.email as string, body.name as string, body.status as string, Number(body.displayOrder) || 0);
    const row = local.prepare('SELECT email, name, phone, joined_on AS joinedOn, status, display_order AS displayOrder, summary, created_at AS createdAt, updated_at AS updatedAt FROM clients WHERE email = ?').get(body.email as string);
    await route.fulfill({ status: method === 'POST' ? 201 : 200, json: method === 'DELETE' ? { success: true } : { client: row } });
  });

  try {
    // The retired Clients page lands on Today, and the nav no longer offers it.
    await page.goto('/clients');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('navigation', { name: 'Coach OS' }).getByRole('link', { name: 'Clients', exact: true })).toHaveCount(0);

    const board = page.getByRole('region', { name: 'This week' });
    const rowNamed = (name: string) => board.locator('article.today-client').filter({ has: page.getByRole('link', { name, exact: true }) });
    const openEditor = async (name: string) => {
      const row = rowNamed(name);
      await expect(row.locator('astro-island[component-url*="ClientEditButton"]:not([ssr])')).toHaveCount(1);
      await row.getByRole('button', { name: `Edit ${name}`, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Edit Client' });
      await expect(dialog).toBeVisible();
      return dialog;
    };

    // The dialog is modal: focus moves in, and Escape closes it and returns focus to the pencil.
    let dialog = await openEditor(editClient.name);
    await expect.poll(() => page.evaluate(() => Boolean(document.activeElement?.closest('dialog[open]')))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(rowNamed(editClient.name).getByRole('button', { name: `Edit ${editClient.name}`, exact: true })).toBeFocused();

    // Edit: the dialog opens filled in, Save sends the edit, and the row redraws.
    dialog = await openEditor(editClient.name);
    await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(editClient.name);
    await expect(dialog.getByLabel('Email', { exact: true })).toBeDisabled();
    await expect(dialog.getByRole('link', { name: 'Preview dashboard' })).toHaveAttribute('href', `/builder/${encodeURIComponent(editClient.email)}?view=dashboard`);
    await page.screenshot({ path: 'test-results/playwright/today-client-edit-dialog.png', style: 'astro-dev-toolbar { display: none; }' });
    await dialog.getByLabel('Name', { exact: true }).fill('Edited On Today');
    await dialog.getByRole('button', { name: 'Save Changes' }).click();
    await expect(rowNamed('Edited On Today')).toHaveCount(1);
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { email: editClient.email, name: 'Edited On Today', status: 'active' } });

    // Archive asks first: dismissing sends nothing, confirming archives and the row leaves the board.
    dialog = await openEditor('Edited On Today');
    const callsBefore = calls.length;
    page.once('dialog', (confirm) => confirm.dismiss());
    await dialog.getByRole('button', { name: 'Archive…' }).click();
    await expect(dialog).toBeVisible();
    expect(calls).toHaveLength(callsBefore);
    page.once('dialog', (confirm) => {
      expect(confirm.message()).toBe('Archive Edited On Today? Their plans and history will be preserved.');
      return confirm.accept();
    });
    await dialog.getByRole('button', { name: 'Archive…' }).click();
    await expect(rowNamed('Edited On Today')).toHaveCount(0);
    expect(calls.at(-1)).toEqual({ method: 'DELETE', body: { email: editClient.email } });

    // Archived clients wait, closed, under the board; Restore brings one back.
    const archived = board.locator('details.today-archived');
    await expect(archived.locator('summary')).toHaveText(/^Archived \(\d+\)$/);
    await archived.locator('summary').click();
    const archivedItem = archived.locator('li').filter({ hasText: 'Edited On Today' });
    await archivedItem.scrollIntoViewIfNeeded();
    await expect(archivedItem.locator('astro-island:not([ssr])')).toHaveCount(1);
    await board.screenshot({ path: 'test-results/playwright/today-archived.png', style: 'astro-dev-toolbar { display: none; }' });
    await archivedItem.getByRole('button', { name: 'Restore Edited On Today' }).click();
    await expect(rowNamed('Edited On Today')).toHaveCount(1);
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', body: { email: editClient.email, status: 'active' } });

    // Add client, here reached the way the new-intake queue item reaches it.
    await page.goto('/#add-client');
    dialog = page.getByRole('dialog', { name: 'Add Client' });
    await expect(dialog).toBeVisible();
    // This dialog is mounted directly on the document body, outside the board.
    await expect(dialog).toHaveCSS('background-color', 'rgb(34, 46, 67)');
    await expect(dialog.getByRole('button', { name: 'Add Client' })).toHaveCSS('color', 'rgb(0, 0, 0)');
    await expect(dialog.getByRole('button', { name: 'Archive…' })).toHaveCount(0);
    await dialog.getByLabel('Name', { exact: true }).fill(added.name);
    await dialog.getByLabel('Email', { exact: true }).fill(added.email);
    await dialog.getByRole('button', { name: 'Add Client' }).click();
    await expect(rowNamed(added.name)).toHaveCount(1);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', body: { email: added.email, name: added.name } });
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // The header button opens the same dialog, and Cancel sends nothing.
    await expect(board.locator('astro-island[component-url*="ClientEditButton"]:not([ssr])').first()).toHaveCount(1);
    await board.getByRole('button', { name: 'Add client', exact: true }).click();
    await page.getByRole('dialog', { name: 'Add Client' }).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    await page.screenshot({ path: 'test-results/playwright/today-client-edit.png', fullPage: true, style: 'astro-dev-toolbar { display: none; }' });
  } finally {
    cleanup();
    local.close();
  }
});
