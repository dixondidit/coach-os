import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { addDaysToKey, coachDay } from '../tools/coach-os/src/lib/dateKeys';
import type { SessionAgenda } from '../tools/coach-os/src/lib/sessionAgendaStore';
import { formatShortDate } from '../tools/coach-os/src/lib/todayDashboard';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

/**
 * The Cockpit's Session Agenda and live note, and their read-only copy in
 * Session Review (issue #463), against the real `/api/session-agenda` store.
 * Each test has its own client, so one test's agendas never show in another.
 */

const TEST_TIME_ZONE = 'America/Chicago';
test.use({ timezoneId: TEST_TIME_ZONE });

const coachOs = 'http://127.0.0.1:4322';
// Session data outlives a local run (`tools/coach-os/.session-data`), so each run names its own clients.
const run = Date.now().toString(36);
const today = coachDay(new Date(), TEST_TIME_ZONE);
const bullets = [
  { id: 'hip', text: 'Recheck left hip internal rotation', tag: 'check', checked: false },
  { id: 'stance', text: 'Ask how the split squat stance felt', tag: 'talk', checked: false },
  { id: 'travel', text: 'Plan the hotel sessions', tag: 'talk', checked: false },
];

function registerClient(email: string, name: string) {
  const path = process.env.COACH_OS_DB_PATH!;
  expect(path).toContain('.e2e-state');
  const database = new DatabaseSync(path);
  database.prepare("INSERT OR IGNORE INTO clients (email,name,status) VALUES (?,?,'active')").run(email, name);
  database.close();
}

async function write(request: APIRequestContext, path: string, data: Record<string, unknown>) {
  const response = await request.post(`${coachOs}${path}`, { headers: { Origin: coachOs }, data });
  expect(response.ok(), `${path} ${JSON.stringify(data)} answered ${response.status()}`).toBe(true);
  return response.json();
}

async function seedAgenda(request: APIRequestContext, email: string, scheduledDate: string, items = bullets): Promise<SessionAgenda> {
  return (await write(request, '/api/session-agenda', { action: 'create', email, agendaId: randomUUID(), scheduledDate, items })).agenda;
}

async function stored(request: APIRequestContext, agenda: Pick<SessionAgenda, 'clientEmail' | 'agendaId'>): Promise<SessionAgenda> {
  const response = await request.get(`${coachOs}/api/session-agenda?${new URLSearchParams({ email: agenda.clientEmail, id: agenda.agendaId })}`);
  return (await response.json()).agenda;
}

/** Opens the client's Cockpit and waits until React owns the page, so a click is not lost to hydration. */
async function openCockpit(page: Page, email: string) {
  await page.goto(`/builder/${encodeURIComponent(email)}`);
  await page.waitForFunction(() => {
    const selector = document.querySelector('select[aria-label="Switch client workspace"]');
    return selector?.closest('astro-island') && !selector.closest('astro-island')?.hasAttribute('ssr');
  });
  return page.getByRole('region', { name: 'Session agenda' });
}

/** Makes every agenda write fail to reach the server until the returned function is called. Counts the attempts. */
async function cutAgendaWrites(page: Page) {
  const state = { failing: true, attempts: 0 };
  await page.route('**/api/session-agenda', (route) => {
    if (route.request().method() !== 'POST' || !state.failing) return route.fallback();
    state.attempts += 1;
    return route.abort('connectionfailed');
  });
  return state;
}

test('bullets tick and the one live note autosaves through a failed save, a mode switch and a reload', async ({ page, request }) => {
  const email = `agenda-live-${run}@example.com`;
  registerClient(email, 'Agenda Live');
  const agenda = await seedAgenda(request, email, today);
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => { dialogs.push(`${dialog.type()}: ${dialog.message()}`); void dialog.accept(); });

  const card = await openCockpit(page, email);
  await expect(card.getByText(formatShortDate(today))).toBeVisible();
  const second = card.getByRole('checkbox', { name: /Ask how the split squat stance felt/ });
  const note = card.getByLabel('Live note');
  const status = card.getByRole('status');

  // Clicking a bullet ticks it and stores it at once; clicking again unticks.
  await second.check();
  await expect.poll(async () => (await stored(request, agenda)).items.map((item) => item.checked)).toEqual([false, true, false]);
  await second.uncheck();
  await expect.poll(async () => (await stored(request, agenda)).items.map((item) => item.checked)).toEqual([false, false, false]);

  // One box, no Save button: it stores itself after a pause.
  await note.pressSequentially('Hip IR about 35 degrees left.');
  await expect(status).toHaveText(/^Saved/);
  expect((await stored(request, agenda)).liveNote).toBe('Hip IR about 35 degrees left.');

  // The one-tap reference ticks the bullet and drops "#2 ✓ " on its own line, ready to type after.
  await card.getByRole('button', { name: 'Tick bullet 2 and add it to the note' }).click();
  await expect(second).toBeChecked();
  await expect(note).toBeFocused();
  await page.keyboard.type('wider stance feels stable');
  await expect(note).toHaveValue('Hip IR about 35 degrees left.\n#2 ✓ wider stance feels stable');
  await expect(status).toHaveText(/^Saved/);

  // Coach OS stops answering: the text stays, the status says so, and it keeps trying by itself.
  const network = await cutAgendaWrites(page);
  await note.pressSequentially(' Keep it.');
  await expect(status).toContainText('Not saved.');
  await expect(card.getByRole('button', { name: 'Retry now' })).toBeVisible();
  await expect.poll(() => network.attempts, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
  expect((await stored(request, agenda)).liveNote).toBe('Hip IR about 35 degrees left.\n#2 ✓ wider stance feels stable');

  // Leaving the Cockpit for another mode and coming back keeps the unsaved text and its status.
  await page.getByRole('button', { name: 'Client preview', exact: true }).click();
  await expect(card).toBeHidden();
  await page.getByRole('button', { name: 'Cockpit', exact: true }).click();
  await expect(note).toHaveValue('Hip IR about 35 degrees left.\n#2 ✓ wider stance feels stable Keep it.');
  await expect(status).toContainText('Not saved.');

  // Coach OS is back: Retry now stores it.
  network.failing = false;
  await card.getByRole('button', { name: 'Retry now' }).click();
  await expect(status).toHaveText(/^Saved/);
  const saved = await stored(request, agenda);
  expect(saved.liveNote).toBe('Hip IR about 35 degrees left.\n#2 ✓ wider stance feels stable Keep it.');
  expect(saved.items.map((item) => item.checked)).toEqual([false, true, false]);

  // Once it says Saved, a reload asks nothing and reads everything back.
  await page.reload();
  await expect(card.getByLabel('Live note')).toHaveValue('Hip IR about 35 degrees left.\n#2 ✓ wider stance feels stable Keep it.');
  await expect(card.getByRole('checkbox', { name: /Ask how the split squat stance felt/ })).toBeChecked();
  await expect(card.getByRole('checkbox', { name: /Recheck left hip/ })).not.toBeChecked();
  expect(dialogs).toEqual([]);
});

test('leaving the client is guarded only while the live note is unsaved', async ({ page, request }) => {
  const email = `agenda-guard-${run}@example.com`;
  const other = `agenda-guard-other-${run}@example.com`;
  registerClient(email, 'Agenda Guard');
  registerClient(other, 'Agenda Guard Other');
  const agenda = await seedAgenda(request, email, today);
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => { dialogs.push(`${dialog.type()}: ${dialog.message()}`); void dialog.dismiss(); });

  const card = await openCockpit(page, email);
  const note = card.getByLabel('Live note');
  const selector = page.getByLabel('Switch client workspace');

  // A write still on its way holds the page too.
  let release = () => {};
  let arrived = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const inFlight = new Promise<void>((resolve) => { arrived = resolve; });
  const slow = async (route: Route) => { if (route.request().method() === 'POST') { arrived(); await held; } return route.fallback(); };
  await page.route('**/api/session-agenda', slow);
  await note.pressSequentially('Typed ');
  await inFlight;
  await expect(card.getByRole('status')).toHaveText('Saving…');
  await selector.selectOption(other);
  expect(dialogs).toEqual(['confirm: Switch clients? Unsaved changes in this workspace will be lost.']);
  await expect(page).toHaveURL(new RegExp(`/builder/${encodeURIComponent(email)}$`));
  release();
  await expect(card.getByRole('status')).toHaveText(/^Saved/);
  await page.unroute('**/api/session-agenda', slow);
  dialogs.length = 0;

  const network = await cutAgendaWrites(page);
  await note.pressSequentially('while Coach OS was unreachable.');
  await expect(card.getByRole('status')).toContainText('Not saved.');

  // A failed save holds the page: the client switch asks, and so does a reload.
  await selector.selectOption(other);
  expect(dialogs).toEqual(['confirm: Switch clients? Unsaved changes in this workspace will be lost.']);
  await expect(page).toHaveURL(new RegExp(`/builder/${encodeURIComponent(email)}$`));
  await page.evaluate(() => { window.location.reload(); });
  await expect.poll(() => dialogs.filter((dialog) => dialog.startsWith('beforeunload')).length).toBe(1);
  await expect(note).toHaveValue('Typed while Coach OS was unreachable.');

  const otherNote = `Written in another window. ${'x'.repeat(400)}\n${'A line.\n'.repeat(30)}`;
  // Meanwhile the note is changed from another window. Nothing is overwritten until the coach has seen both and chosen.
  const current = await stored(request, agenda);
  await write(request, '/api/session-agenda', { action: 'update', email, agendaId: agenda.agendaId, revision: current.revision, liveNote: otherNote });
  network.failing = false;
  await card.getByRole('button', { name: 'Retry now' }).click();
  await expect(card.getByRole('status')).toHaveText('Changed elsewhere.');
  await expect(card.getByLabel('The other note')).toHaveText(/^Written in another window\./);
  // A long other note scrolls in place and never widens the page.
  expect((await card.getByLabel('The other note').boundingBox())!.height).toBeLessThanOrEqual(100);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(note).toHaveValue('Typed while Coach OS was unreachable.');
  expect((await stored(request, agenda)).liveNote).toBe(otherNote);
  await selector.selectOption(other);
  expect(dialogs).toHaveLength(3);
  await expect(page).toHaveURL(new RegExp(`/builder/${encodeURIComponent(email)}$`));

  // Keep mine stores it, and the same switch now goes through with no question.
  await card.getByRole('button', { name: 'Keep mine' }).click();
  await expect(card.getByRole('status')).toHaveText(/^Saved/);
  expect((await stored(request, agenda)).liveNote).toBe('Typed while Coach OS was unreachable.');
  await selector.selectOption(other);
  await expect(page).toHaveURL(new RegExp(`/builder/${encodeURIComponent(other)}$`));
  expect(dialogs).toHaveLength(3);
});

test('several agendas in a week: switch between them, reschedule one, and close one with no recording', async ({ page, request }) => {
  const email = `agenda-week-${run}@example.com`;
  registerClient(email, 'Agenda Week');
  const first = await seedAgenda(request, email, today);
  const later = await seedAgenda(request, email, addDaysToKey(today, 3), [{ id: 'deload', text: 'Talk through the deload week', tag: 'talk', checked: false }]);

  const card = await openCockpit(page, email);
  const pill = (date: string) => card.getByRole('button', { name: formatShortDate(date), exact: true });
  // It opens on today's agenda, with one pill per active agenda.
  await expect(pill(today)).toHaveAttribute('aria-pressed', 'true');
  await expect(card.getByRole('checkbox')).toHaveCount(3);
  await card.getByLabel('Live note').pressSequentially('Note on the first agenda.');

  await pill(addDaysToKey(today, 3)).click();
  await expect(card.getByRole('checkbox')).toHaveCount(1);
  await expect(card.getByRole('checkbox', { name: /Talk through the deload week/ })).toBeVisible();
  await expect(card.getByLabel('Live note')).toHaveValue('');
  // Switching away stored the first agenda's note.
  await expect.poll(async () => (await stored(request, first)).liveNote).toBe('Note on the first agenda.');

  // A date another active agenda holds is refused and says why; a free date moves it.
  await card.getByRole('button', { name: 'Reschedule' }).click();
  await card.getByLabel('New session date').fill(today);
  await card.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(card.getByRole('alert')).toContainText('already has an active agenda on that date');
  expect((await stored(request, later)).scheduledDate).toBe(addDaysToKey(today, 3));
  await card.getByLabel('New session date').fill(addDaysToKey(today, 5));
  await card.getByRole('button', { name: 'Move', exact: true }).click();
  await expect(pill(addDaysToKey(today, 5))).toHaveAttribute('aria-pressed', 'true');
  await expect(pill(addDaysToKey(today, 3))).toHaveCount(0);
  expect((await stored(request, later)).scheduledDate).toBe(addDaysToKey(today, 5));

  // Close session needs no recording, and Reopen is right there.
  await card.getByRole('button', { name: 'Close session' }).click();
  await expect(card.getByRole('button', { name: 'Reopen' })).toBeVisible();
  const closed = await stored(request, later);
  expect([closed.status, closed.linkedSessionId]).toEqual(['closed', null]);
  expect((await (await request.get(`${coachOs}/api/sessions?email=${encodeURIComponent(email)}`)).json()).sessions).toEqual([]);
  await card.getByRole('button', { name: 'Reopen' }).click();
  await expect(card.getByRole('button', { name: 'Close session' })).toBeVisible();
  expect((await stored(request, later)).status).toBe('active');
  await card.getByRole('button', { name: 'Close session' }).click();
  await expect(card.getByRole('button', { name: 'Reopen' })).toBeVisible();

  // After a reload the closed agenda is gone and the remaining one shows with its note.
  await page.reload();
  await expect(card.getByText(formatShortDate(today))).toBeVisible();
  await expect(card.getByRole('checkbox')).toHaveCount(3);
  await expect(card.getByLabel('Live note')).toHaveValue('Note on the first agenda.');
  await expect(card.getByRole('button', { name: formatShortDate(addDaysToKey(today, 5)) })).toHaveCount(0);

  // Closing the agenda the Cockpit opened on keeps it on screen too, with its note and Reopen.
  await card.getByRole('button', { name: 'Close session' }).click();
  await expect(card.getByRole('button', { name: 'Reopen' })).toBeVisible();
  await expect(card.getByLabel('Live note')).toHaveValue('Note on the first agenda.');
  expect((await stored(request, first)).status).toBe('closed');
});

test('with no approved agenda, Start a note for today gives the live note somewhere to live', async ({ page, request }) => {
  const email = `agenda-blank-${run}@example.com`;
  registerClient(email, 'Agenda Blank');

  const card = await openCockpit(page, email);
  await expect(card).toContainText('No approved agenda. Approve one in chat.');
  await expect(card.getByLabel('Live note')).toHaveCount(0);

  // The first try is stored but its answer never arrives. Trying again finds that agenda instead of being refused the date.
  let lost = 0;
  await page.route('**/api/session-agenda', async (route) => {
    if (route.request().method() !== 'POST' || lost > 0) return route.fallback();
    lost += 1;
    await route.fetch();
    return route.abort('connectionfailed');
  });
  await card.getByRole('button', { name: 'Start a note for today' }).click();
  await expect(card.getByRole('alert')).toBeVisible();
  await card.getByRole('button', { name: 'Start a note for today' }).click();
  await card.getByLabel('Live note').pressSequentially('Unplanned check-in call.');
  await expect(card.getByRole('status')).toHaveText(/^Saved/);

  const { agendas } = await (await request.get(`${coachOs}/api/session-agenda?email=${encodeURIComponent(email)}`)).json() as { agendas: SessionAgenda[] };
  expect(agendas.map((agenda) => [agenda.scheduledDate, agenda.status, agenda.items.length, agenda.liveNote])).toEqual([[today, 'active', 0, 'Unplanned check-in call.']]);
});

test('another day\'s agenda on screen still leaves Start a note for today, and stays to switch back to', async ({ page, request }) => {
  const email = `agenda-later-${run}@example.com`;
  registerClient(email, 'Agenda Later');
  const later = await seedAgenda(request, email, addDaysToKey(today, 3));

  const card = await openCockpit(page, email);
  // No agenda today, so the Cockpit falls back to the next one coming, labelled with its own date.
  await expect(card.getByText(formatShortDate(addDaysToKey(today, 3)), { exact: true })).toBeVisible();
  await expect(card.getByText(bullets[0].text)).toBeVisible();
  await card.getByRole('button', { name: 'Start a note for today' }).click();

  const pill = (day: string) => card.getByRole('button', { name: formatShortDate(day) });
  await expect(pill(today)).toHaveAttribute('aria-pressed', 'true');
  await expect(card.getByRole('button', { name: 'Start a note for today' })).toHaveCount(0);
  await card.getByLabel('Live note').pressSequentially('Unplanned visit.');
  await expect(card.getByRole('status')).toHaveText(/^Saved/);

  await pill(addDaysToKey(today, 3)).click();
  await expect(card.getByText(bullets[0].text)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Start a note for today' })).toHaveCount(0);

  const { agendas } = await (await request.get(`${coachOs}/api/session-agenda?email=${encodeURIComponent(email)}`)).json() as { agendas: SessionAgenda[] };
  expect(agendas.map((agenda) => [agenda.scheduledDate, agenda.status, agenda.liveNote])).toEqual([[today, 'active', 'Unplanned visit.'], [later.scheduledDate, 'active', '']]);
});

test('at half a laptop screen the agenda and note stay beside the workout and on screen as it scrolls', async ({ page, request }) => {
  const email = `agenda-half-${run}@example.com`;
  registerClient(email, 'Agenda Half');
  await seedAgenda(request, email, today);
  await page.setViewportSize({ width: 720, height: 800 });

  const card = await openCockpit(page, email);
  const program = page.locator('.client-cockpit section[aria-label="Program"]');
  const note = card.getByLabel('Live note');
  await expect(note).toBeVisible();
  await expect(program.locator('.cockpit-dayhead')).toBeVisible();
  const box = async (locator: typeof card) => (await locator.boundingBox())!;

  // Side by side, both starting on the first screen, and nothing wider than the window.
  const [programBox, cardBox, noteBox, dayBox] = [await box(program), await box(card), await box(note), await box(program.locator('.cockpit-dayhead'))];
  expect(cardBox.x).toBeGreaterThanOrEqual(programBox.x + programBox.width - 1);
  expect(Math.abs(cardBox.y - programBox.y)).toBeLessThanOrEqual(2);
  expect(noteBox.y + noteBox.height).toBeLessThanOrEqual(800);
  expect(dayBox.y + dayBox.height).toBeLessThanOrEqual(800);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(card.getByRole('checkbox')).toHaveCount(3);
  // The rest of the rail is below both.
  const file = await box(page.locator('.cockpit-rail-rest'));
  expect(file.y).toBeGreaterThanOrEqual(Math.max(programBox.y + programBox.height, cardBox.y + cardBox.height) - 1);
  await page.screenshot({ path: 'test-results/playwright/cockpit-agenda-half.png', style: 'astro-dev-toolbar { display: none; }' });

  // The same holds in a 640px window, half of a 1280px screen.
  await page.setViewportSize({ width: 640, height: 800 });
  await expect.poll(async () => (await box(card)).x).toBeGreaterThanOrEqual((await box(program)).x + (await box(program)).width - 1);
  expect(Math.abs((await box(card)).y - (await box(program)).y)).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 720, height: 800 });

  // A long workout: scrolling through it keeps the whole card, note included, on screen and usable.
  await page.addStyleTag({ content: '.client-cockpit section[aria-label="Program"] { min-height: 2400px; }' });
  await page.evaluate(() => window.scrollTo(0, 1200));
  await expect.poll(async () => (await box(card)).y).toBeGreaterThanOrEqual(0);
  const stuck = { card: await box(card), note: await box(note) };
  expect(stuck.card.y).toBeLessThan(200);
  expect(stuck.note.y + stuck.note.height).toBeLessThanOrEqual(800);
  await note.pressSequentially('Typed mid-scroll.');
  await expect(card.getByRole('status')).toHaveText(/^Saved/);

  // Past the end of the workout the card lets go: it never covers the rest of the rail under it.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(async () => (await box(page.locator('.cockpit-rail-rest'))).y - ((await box(card)).y + (await box(card)).height)).toBeGreaterThanOrEqual(-1);
  await page.evaluate(() => window.scrollTo(0, 1200));

  // A shorter window caps the card to what fits under the mode strip, so the note is still whole.
  await page.setViewportSize({ width: 720, height: 520 });
  await expect.poll(async () => { const short = await box(note); return short.y + short.height; }).toBeLessThanOrEqual(520);
  expect((await box(card)).y).toBeGreaterThanOrEqual(0);
  await page.evaluate(() => window.scrollTo(0, 0));

  // Full width: the rail is back in one column beside the program.
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(async () => (await box(page.locator('.cockpit-rail-rest'))).x).toBeGreaterThanOrEqual((await box(program)).x + (await box(program)).width - 1);
  expect(Math.abs((await box(card)).x - (await box(page.locator('.cockpit-rail-rest'))).x)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: 'test-results/playwright/cockpit-agenda-full.png', style: 'astro-dev-toolbar { display: none; }' });

  // At full width the whole rail stays on screen through a long workout, and in a window too short for it the rail scrolls on its own, so what sits under the agenda is still reachable and never covered.
  await page.setViewportSize({ width: 1280, height: 520 });
  await page.evaluate(() => window.scrollTo(0, 1200));
  await expect.poll(async () => (await box(card)).y).toBeGreaterThanOrEqual(0);
  expect((await box(card)).y).toBeLessThan(200);
  const rest = page.locator('.cockpit-rail-rest');
  await rest.evaluate((element) => element.parentElement!.scrollTo(0, element.parentElement!.scrollHeight));
  const railEnd = await box(rest);
  expect(railEnd.y + railEnd.height).toBeLessThanOrEqual(520);
  expect(await rest.evaluate((element) => { const { left, top, width, height } = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(left + width / 2, top + height / 2)); })).toBe(true);
});

test('Session Review shows the ticked bullets and live note of the linked or same-day agenda above the private note', async ({ page, request }) => {
  const email = `agenda-review-${run}@example.com`;
  registerClient(email, 'Agenda Review');
  const day = addDaysToKey(today, -1);
  const createSession = async (date: string, title: string) => (await write(request, '/api/sessions', { email, date, title })).session.id as string;

  // Same-day match: a closed, unrecorded agenda on the session's date.
  const sameDay = await seedAgenda(request, email, day);
  await write(request, '/api/session-agenda', {
    action: 'update', email, agendaId: sameDay.agendaId, revision: 1, status: 'closed',
    items: bullets.map((item, index) => ({ ...item, checked: index < 2 })), liveNote: 'Hip IR about 35 degrees left.\n#2 ✓ wider stance feels stable.',
  });
  await createSession(day, 'Same-day session');
  // Link: an agenda scheduled on another date, linked to its recording session.
  const linked = await seedAgenda(request, email, addDaysToKey(today, -6), [{ id: 'carry', text: 'Check the carry distance', tag: 'check', checked: true }]);
  const linkedSession = await createSession(addDaysToKey(today, -8), 'Linked session');
  await write(request, '/api/session-agenda', { action: 'update', email, agendaId: linked.agendaId, revision: 1, liveNote: 'Carries were easy at 40 m.' });
  await write(request, '/api/session-agenda', { action: 'link', email, agendaId: linked.agendaId, revision: 2, sessionId: linkedSession });
  await createSession(addDaysToKey(today, -12), 'No agenda session');

  await page.goto(`/builder/${encodeURIComponent(email)}?view=sessions`);
  const capture = page.getByRole('region', { name: 'Live capture' });
  const history = (title: string) => page.getByRole('button', { name: new RegExp(title) });

  await history('Same-day session').click();
  await expect(capture).toContainText(`agenda for ${formatShortDate(day)} · 2 of 3 ticked`);
  await expect(capture.locator('li[data-ticked="true"]')).toHaveText([/Recheck left hip internal rotation/, /Ask how the split squat stance felt/]);
  await expect(capture.locator('li[data-ticked="false"]')).toHaveText([/Plan the hotel sessions/]);
  await expect(capture.getByLabel('Live note')).toHaveText('Hip IR about 35 degrees left.\n#2 ✓ wider stance feels stable.');
  // Read-only, and above the private coach note in the same column.
  await expect(capture.getByRole('textbox')).toHaveCount(0);
  await expect(capture.getByRole('checkbox')).toHaveCount(0);
  const privateNote = page.getByRole('heading', { name: 'Private coach note' });
  const [captureBox, privateBox] = [(await capture.boundingBox())!, (await privateNote.boundingBox())!];
  expect(captureBox.y + captureBox.height).toBeLessThanOrEqual(privateBox.y);
  expect(Math.abs(captureBox.x - privateBox.x)).toBeLessThan(40);
  await page.screenshot({ path: 'test-results/playwright/session-review-live-capture.png', style: 'astro-dev-toolbar { display: none; }' });

  await history('Linked session').click();
  await expect(capture).toContainText(`agenda for ${formatShortDate(addDaysToKey(today, -6))} · 1 of 1 ticked`);
  await expect(capture.getByLabel('Live note')).toHaveText('Carries were easy at 40 m.');

  // A note added in the Cockpit shows here on the way back, with no reload.
  await page.getByRole('button', { name: 'Cockpit', exact: true }).click();
  const card = page.getByRole('region', { name: 'Session agenda' });
  await card.getByLabel('Live note').evaluate((box: HTMLTextAreaElement) => { box.focus(); box.setSelectionRange(box.value.length, box.value.length); });
  // The save is held until Session Review is back on screen with the old capture; it reads again once the save is stored.
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const slow = async (route: Route) => { if (route.request().method() === 'POST') await held; return route.fallback(); };
  await page.route('**/api/session-agenda', slow);
  await page.keyboard.type(' Go to 50 m.');
  await page.getByRole('button', { name: 'Sessions', exact: true }).click();
  await expect(capture.getByLabel('Live note')).toHaveText('Carries were easy at 40 m.');
  release();
  await expect(capture.getByLabel('Live note')).toHaveText('Carries were easy at 40 m. Go to 50 m.');
  await page.unroute('**/api/session-agenda', slow);

  await history('No agenda session').click();
  await expect(privateNote).toBeVisible();
  await expect(page.getByLabel('Date', { exact: true })).toHaveValue(addDaysToKey(today, -12));
  await expect(capture).toHaveCount(0);
});

test('the Run screen on a phone logs sets into the live note, holds the steppers to their bounds and saves the note by itself', async ({ page, request }) => {
  const email = `run-screen-${run}@example.com`;
  registerClient(email, 'Robin Run');
  const set = (reps: string, load: string) => ({ reps, load, rpe: '' });
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret },
    data: { email, data: JSON.stringify({ name: 'Robin Run', email, joined: '2026-01-01', trainingPlan: [{ date: today, title: 'Run Day', nodes: [
      { kind: 'group', rounds: 2, title: 'Main', children: [{ kind: 'prescription', occurrenceId: 'run-squat', name: 'Goblet Squat', uniform: true, perRound: [set('8', '35 lb')], notes: '' }] },
      { kind: 'prescription', occurrenceId: 'run-swing', name: 'Kettlebell Swing', uniform: true, perRound: [set('10', '24 kg')], notes: '' },
    ] }] }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  const agenda = await seedAgenda(request, email, today);
  const note = async () => (await stored(request, agenda)).liveNote;
  await page.setViewportSize({ width: 390, height: 844 });

  // Today's workout in the Cockpit is the one way in.
  await openCockpit(page, email);
  await page.getByRole('button', { name: 'Run session' }).click();
  await expect(page).toHaveURL(/[?&]view=run\b/);
  const screen = page.locator('.srun');
  await screen.getByRole('button', { name: 'Start session' }).click();
  const heading = screen.getByRole('heading', { level: 2 });
  const reps = screen.getByRole('textbox', { name: 'Reps' });
  const load = screen.getByRole('textbox', { name: /^Load in/ });
  const box = screen.getByRole('textbox', { name: 'Note' });
  const logSet = screen.getByRole('button', { name: 'Log set' });
  await expect(heading).toHaveText('Goblet Squat');
  await expect(screen.getByText('Set 1 of 2')).toBeVisible();
  await expect(screen.getByText('Plan 8 reps at 35 lb')).toBeVisible();
  await expect(reps).toHaveValue('8');
  await expect(load).toHaveValue('35');
  await expect(load).toHaveAccessibleName('Load in lb');

  // A phone: nothing scrolls sideways, and everything a thumb presses is at least 44 px each way.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await screen.locator('button:visible, input[type=text]:visible, textarea:visible, .srun-agenda label:visible')
    .evaluateAll((controls) => controls.map((control) => control.getBoundingClientRect()).filter((size) => size.width < 44 || size.height < 44).length)).toBe(0);

  // The steppers move one rep and five pounds a tap, and stop at zero and at the most the client's own log allows.
  await screen.getByRole('button', { name: 'Increase reps' }).click();
  await expect(reps).toHaveValue('9');
  await screen.getByRole('button', { name: 'Decrease load' }).click();
  await expect(load).toHaveValue('30');
  await reps.fill('0');
  await expect(screen.getByRole('button', { name: 'Decrease reps' })).toBeDisabled();
  await reps.fill('5000');
  await reps.blur();
  await expect(reps).toHaveValue('1000');
  await expect(screen.getByRole('button', { name: 'Increase reps' })).toBeDisabled();
  await load.fill('-5');
  await load.blur();
  await expect(load).toHaveValue('0');
  await expect(screen.getByRole('button', { name: 'Decrease load' })).toBeDisabled();
  await load.fill('99999');
  await load.blur();
  await expect(load).toHaveValue('2000');
  await expect(screen.getByRole('button', { name: 'Increase load' })).toBeDisabled();
  await reps.fill('7');
  await load.fill('32.5');

  // Log set writes one line into the session's note, which stores itself, and moves to the next set with the same numbers.
  const first = 'Goblet Squat, set 1: 7 reps at 32.5 lb (plan 35 × 8)';
  await logSet.click();
  await expect(box).toHaveValue(first);
  await expect.poll(note).toBe(first);
  await expect(screen.getByText('Set 2 of 2')).toBeVisible();
  await expect(reps).toHaveValue('7');
  await expect(load).toHaveValue('32.5');

  // Undo takes the set and its line back.
  await screen.getByRole('button', { name: 'Undo' }).click();
  await expect(screen.getByText('Set 1 of 2')).toBeVisible();
  await expect(box).toHaveValue('');
  await expect.poll(note).toBe('');
  await logSet.click();
  await expect.poll(note).toBe(first);

  // The note is one box with no Save button: typing lands after the logged line and stores itself.
  await box.click();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.keyboard.press('Enter');
  await page.keyboard.type('Knees tracked well.');
  await expect(screen.locator('.srun-note').getByRole('status')).toHaveText(/^Saved/);
  expect(await note()).toBe(`${first}\nKnees tracked well.`);

  // The last set of one exercise leads to the next, which is planned in kilograms and counted in them.
  await logSet.click();
  await expect(heading).toHaveText('Kettlebell Swing');
  await expect(screen.getByText('Plan 10 reps at 24 kg')).toBeVisible();
  await expect(load).toHaveAccessibleName('Load in kg');
  await expect(load).toHaveValue('24');
  await screen.getByRole('button', { name: 'Increase load' }).click();
  await expect(load).toHaveValue('26.5');
  await logSet.click();
  await expect(heading).toHaveText('Last set logged');
  await expect(heading).toBeFocused();
  await expect.poll(note).toBe([first, 'Knees tracked well.', 'Goblet Squat, set 2: 7 reps at 32.5 lb (plan 35 × 8)', 'Kettlebell Swing, set 1: 10 reps at 26.5 kg (plan 24 kg × 10)'].join('\n'));

  // The agenda's bullets tick from here too.
  await screen.getByRole('checkbox', { name: /Recheck left hip/ }).check();
  await expect.poll(async () => (await stored(request, agenda)).items.map((item) => item.checked)).toEqual([true, false, false]);

  // A reload, or a phone that slept, comes back to the same place; End closes the session.
  await page.reload();
  await expect(heading).toHaveText('Last set logged');
  await screen.getByRole('button', { name: 'End session' }).click();
  await expect(heading).toHaveText('3 sets logged with Robin');
  await expect.poll(async () => (await stored(request, agenda)).status).toBe('closed');
  await expect(screen.getByRole('link', { name: 'Open closeout' })).toBeVisible();
});
