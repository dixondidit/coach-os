import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { APIRequestContext, Page } from '@playwright/test';
import { appointmentClock } from '../src/lib/appointmentTime';
import { laterDay } from '../src/lib/messageLater';
import { addDaysToKey, coachDay } from '../tools/coach-os/src/lib/dateKeys';
import { localD1File } from './support/d1-migrations.mjs';
import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import { serviceIdentity } from './support/service-identity';

/**
 * Later on a client message (issue #82) as Coach uses it: the menu and both
 * dialogs, Undo, the replies that close it, and the agenda bullet in the
 * Cockpit. e2e/message-later.test.ts covers the days, moves and cancellations.
 */

const TEST_TIME_ZONE = 'America/Chicago';
test.use({ timezoneId: TEST_TIME_ZONE, viewport: { width: 1280, height: 900 }, actionTimeout: 15_000 });

const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const today = coachDay(new Date(), TEST_TIME_ZONE);
const tomorrow = addDaysToKey(today, 1);
const source = path.join('e2e', 'fixtures', 'markup-source-2s-30fps.webm');

function database(file: string) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

async function addClient(request: APIRequestContext, name: string) {
  const email = `later-${randomUUID()}@example.com`;
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify({ name, email, joined: '2026-01-01', trainingPlan: [] }) } });
  expect(saved.status(), await saved.text()).toBe(200);
  return email;
}

async function clientWrites(request: APIRequestContext, email: string, body: string, conversationId?: string) {
  const response = await request.post(`${app}/api/communication?impersonate=${encodeURIComponent(email)}`, { headers: { Origin: app }, data: { action: 'send', messageId: randomUUID(), conversationId, body } });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).message as { id: string; conversation_id: string };
}

/** Gives a stored message a processed video, with its archive copy on this machine. */
async function addVideo(email: string, messageId: string) {
  const db = database(localD1File('.e2e-state/d1'));
  db.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, width, height, upload_expires_at, created_at, ready_at, scheduled_deletion_at, archived_at)
    VALUES (?, ?, ?, 'ready', 100, 2, 320, 240, 1, ?, ?, ?, ?)`).run(messageId, randomUUID().replaceAll('-', ''), email, Date.now(), Date.now(), Date.now() + 86_400_000, Date.now());
  db.close();
  const directory = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(directory, { recursive: true });
  await copyFile(source, path.join(directory, `${messageId}.mp4`));
  return () => rm(directory, { recursive: true, force: true });
}

function book(email: string, startsAt: number, id = randomUUID()) {
  const db = database(localD1File('.e2e-state/d1'));
  db.prepare(`INSERT INTO session_appointments (id, client_email, starts_at, ends_at, time_zone, status, series_index, series_length)
    VALUES (?, ?, ?, ?, ?, 'scheduled', 0, 1)`).run(id, email, startsAt, startsAt + 3000, TEST_TIME_ZONE);
  db.close();
  return coachDay(new Date(startsAt * 1000), TEST_TIME_ZONE);
}

async function openMessages(page: Page, email: string, text: string) {
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
  await page.locator('.comm-inbox').getByRole('button', { name: new RegExp(text) }).click();
  return page.locator('.comm-messages li').filter({ hasText: text });
}

const inReview = (page: Page) => page.locator('.comm-inbox li');

test('Reply later names its day, leaves To review, undoes, and closes when a reply or a mark-up is sent', async ({ page, request }) => {
  test.setTimeout(120_000);
  const email = await addClient(request, 'Later Client');
  const clock = appointmentClock(TEST_TIME_ZONE);
  book(email, clock.instant(tomorrow, '09:00')!);
  book(email, clock.instant(tomorrow, '20:00')!);
  const sent = await clientWrites(request, email, 'Is my knee caving at the bottom?');
  const removeVideo = await addVideo(email, sent.id);
  try {
    const message = await openMessages(page, email, 'Is my knee caving');
    await expect(page.getByRole('button', { name: /Add to agenda|Follow up/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'To review', exact: true }).click();
    await expect(inReview(page)).toHaveCount(1);

    const menu = message.locator('.comm-later summary');
    await menu.click();
    await expect(message.getByRole('button', { name: 'Discuss next session' })).toBeVisible();
    await page.screenshot({ path: 'test-results/playwright/message-later-menu.png', style: 'astro-dev-toolbar { display: none; }' });
    await page.keyboard.press('Escape');
    await expect(message.getByRole('button', { name: 'Discuss next session' })).toBeHidden();
    await expect(menu).toBeFocused();

    const replyLater = async () => {
      await menu.click();
      await message.getByRole('button', { name: 'Reply later', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Reply later' });
      await expect(dialog.getByLabel('Due date')).toHaveValue(tomorrow);
      await expect(dialog.getByLabel('Follow-up')).toHaveValue('Is my knee caving at the bottom?');
      await dialog.getByRole('button', { name: 'Save follow-up' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(message.getByText(`Reply due ${laterDay(tomorrow)}`, { exact: true })).toBeVisible();
      // Undo has taken the menu's place, so focus is on the group that holds it.
      await expect(message.locator('.comm-later')).toBeFocused();
    };
    await replyLater();
    await expect(inReview(page)).toHaveCount(0);
    await page.screenshot({ path: 'test-results/playwright/message-later-waiting.png', style: 'astro-dev-toolbar { display: none; }' });
    await message.getByRole('button', { name: /^Undo/ }).click();
    await expect(inReview(page)).toHaveCount(1);
    await expect(message.locator('.comm-later-state')).toHaveCount(0);

    // A text reply from Messages.
    await replyLater();
    await page.getByLabel('Reply', { exact: true }).fill('Slow the descent down.');
    await page.getByRole('button', { name: 'Send reply', exact: true }).click();
    await expect(message.locator('.comm-later-state')).toHaveCount(0);
    await expect(inReview(page)).toHaveCount(0);

    // Stills from Mark up. Stream's download host is unreachable here; the archive copy is already on disk.
    await replyLater();
    await page.route(url => url.pathname.endsWith('/archive'), route => (route.request().method() === 'POST' ? route.fulfill({ json: { status: 'archived', sizeBytes: 100 } }) : route.fallback()));
    await message.getByRole('button', { name: 'Mark up', exact: true }).click();
    const markup = page.getByRole('dialog', { name: "Mark up Later Client's video" });
    await expect.poll(() => markup.locator('video').evaluate(video => (video as HTMLVideoElement).readyState), { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    await markup.getByRole('button', { name: 'Grab frame' }).click();
    await markup.getByRole('button', { name: 'Send still', exact: true }).click();
    await expect(markup).toHaveCount(0, { timeout: 20_000 });
    await expect(message.locator('.comm-later-state')).toHaveCount(0);
    await expect(message.locator('.comm-later summary')).toBeVisible();
  } finally { await removeVideo(); }
});

test('Discuss next session offers the booked sessions, and the Cockpit bullet opens the message and its video and resolves it', async ({ page, request }) => {
  test.setTimeout(120_000);
  const email = await addClient(request, 'Discuss Client');
  const sent = await clientWrites(request, email, 'Can we talk about my squat stance?');
  const removeVideo = await addVideo(email, sent.id);
  try {
    let message = await openMessages(page, email, 'squat stance');
    const discuss = async () => {
      await message.locator('.comm-later summary').click();
      await message.getByRole('button', { name: 'Discuss next session' }).click();
      return page.getByRole('dialog', { name: 'Discuss next session' });
    };
    // With no session booked it asks for a date.
    let dialog = await discuss();
    await expect(dialog.getByText('No session is booked. Choose a date.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Add to agenda' })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    const soon = Math.floor(Date.now() / 1000) + 300;
    const next = book(email, soon);
    const following = book(email, soon + 7 * 86_400);
    dialog = await discuss();
    await expect(dialog.getByRole('combobox', { name: 'Session' }).locator('option')).toHaveText([new RegExp(`^${laterDay(next)}, .*\\(next\\)$`), new RegExp(`^${laterDay(following)}, `), 'Another date…']);
    await expect(dialog.getByRole('combobox', { name: 'Session' }).locator('option:checked')).toHaveText(/\(next\)$/);
    await dialog.getByRole('combobox', { name: 'Session' }).selectOption({ index: 2 });
    await expect(dialog.getByLabel('Session date')).toBeVisible();
    await dialog.getByRole('combobox', { name: 'Session' }).selectOption({ index: 0 });
    await dialog.getByLabel('Agenda bullet').fill('Talk through squat stance');
    await page.screenshot({ path: 'test-results/playwright/message-later-discuss.png', style: 'astro-dev-toolbar { display: none; }' });
    await dialog.getByRole('button', { name: 'Add to agenda' }).click();
    await expect(message.getByText(`On the agenda for ${laterDay(next)}`, { exact: true })).toBeVisible();

    // The bullet's video plays over the Cockpit, so a call there is never reloaded.
    await page.route(url => url.pathname === `/api/client-communication/videos/${sent.id}/playback`, route => route.fulfill({ json: { delivery: { iframeUrl: 'about:blank#stream' } } }));
    await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}`);
    const card = page.getByRole('region', { name: 'Session agenda' });
    await expect(card.getByRole('link', { name: 'Open message: Talk through squat stance' })).toBeVisible();
    await page.screenshot({ path: 'test-results/playwright/message-later-bullet.png', style: 'astro-dev-toolbar { display: none; }' });
    await card.getByRole('button', { name: 'Play video: Talk through squat stance' }).click();
    const video = page.getByRole('dialog', { name: 'Video: Talk through squat stance' });
    await expect(video.locator('iframe')).toHaveAttribute('src', /about:blank/);
    await video.getByRole('button', { name: 'Close' }).click();
    await page.evaluate(() => { (window as unknown as { sameDocument: boolean }).sameDocument = true; });
    await card.getByRole('link', { name: 'Open message: Talk through squat stance' }).click();
    message = page.locator('.comm-messages li').filter({ hasText: 'squat stance' });
    await expect(message).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument)).toBe(true);

    // Messages stays mounted behind the Cockpit, and hears about the tick on return.
    await expect(message.getByText(`On the agenda for ${laterDay(next)}`, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Cockpit', exact: true }).click();
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/session-agenda' && response.request().method() === 'POST');
    await card.getByRole('checkbox').check();
    expect((await saved).ok()).toBe(true);
    await card.getByRole('link', { name: 'Open message: Talk through squat stance' }).click();
    await expect(message.getByText(`Discussed ${laterDay(next)}`, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible();

    // The client sees none of it.
    await page.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(email)}`);
    await page.getByRole('button', { name: /squat stance/ }).click();
    await expect(page.locator('.comm-messages, .comm-chat-stream').getByText('Can we talk about my squat stance?')).toBeVisible();
    await expect(page.locator('.comm-later')).toHaveCount(0);
    await expect(page.getByText('Discussed')).toHaveCount(0);
  } finally { await removeVideo(); }
});

test('a shared date requires a session choice and only the chosen discussion follows a move', async ({ page, request }) => {
  const email = await addClient(request, 'Two Sessions');
  const first = await clientWrites(request, email, 'Morning warmup');
  const second = await clientWrites(request, email, 'Evening cooldown', first.conversation_id);
  const clock = appointmentClock(TEST_TIME_ZONE);
  const morning = randomUUID();
  const evening = randomUUID();
  book(email, clock.instant(tomorrow, '09:00')!, morning);
  book(email, clock.instant(tomorrow, '20:00')!, evening);

  const cooldown = await openMessages(page, email, 'Evening cooldown');
  const warmup = page.locator('.comm-messages li').filter({ hasText: 'Morning warmup' });
  const dialog = page.getByRole('dialog', { name: 'Discuss next session' });
  const session = dialog.getByRole('combobox', { name: 'Session' });
  const save = dialog.getByRole('button', { name: 'Add to agenda' });
  await cooldown.locator('.comm-later summary').click();
  await cooldown.getByRole('button', { name: 'Discuss next session' }).click();
  await session.selectOption('');
  await dialog.getByLabel('Session date').fill(tomorrow);
  await expect(save).toBeDisabled();
  await expect(dialog.getByRole('status')).toContainText('Choose a session');
  await dialog.screenshot({ path: 'test-results/playwright/message-later-shared-date.png' });
  await session.selectOption({ index: 1 });
  await save.click();
  await expect(cooldown.getByText(`On the agenda for ${laterDay(tomorrow)}`)).toBeVisible();

  await warmup.locator('.comm-later summary').click();
  await warmup.getByRole('button', { name: 'Discuss next session' }).click();
  await expect(session).toHaveValue(morning);
  await save.click();
  await expect(warmup.getByText(`On the agenda for ${laterDay(tomorrow)}`)).toBeVisible();

  async function bullets(date: string) {
    const response = await request.get(`${coachOs}/api/session-agenda`, { params: { email, date } });
    return (await response.json()).agenda.items;
  }
  const morningBullet = expect.objectContaining({ message: expect.objectContaining({ messageId: first.id, session: { id: morning, date: tomorrow } }) });
  const eveningBullet = (date: string) => expect.objectContaining({ message: expect.objectContaining({ messageId: second.id, session: { id: evening, date } }) });
  expect(await bullets(tomorrow)).toEqual([eveningBullet(tomorrow), morningBullet]);

  // Simulate a schedule change in the fixture. Opening Messages reconciles the agendas.
  const moved = addDaysToKey(tomorrow, 1);
  const start = clock.instant(moved, '20:00')!;
  const db = database(localD1File('.e2e-state/d1'));
  db.prepare('UPDATE session_appointments SET starts_at = ?, ends_at = ?, revision = revision + 1 WHERE id = ?').run(start, start + 3000, evening);
  db.close();
  await openMessages(page, email, 'Evening cooldown');
  await expect(cooldown.getByText(`On the agenda for ${laterDay(moved)}`)).toBeVisible();
  await expect(warmup.getByText(`On the agenda for ${laterDay(tomorrow)}`)).toBeVisible();
  expect(await bullets(tomorrow)).toEqual([morningBullet]);
  expect(await bullets(moved)).toEqual([eveningBullet(moved)]);
});

for (const matches of [0, 1, 2]) {
  test(`Another date with ${matches} matching sessions saves the expected agenda link`, async ({ page, request }) => {
    const email = await addClient(request, 'Manual Date');
    await clientWrites(request, email, 'Check technique');
    const id = randomUUID();
    // Put the manual date at the edge of the four-session preview.
    const clock = appointmentClock(TEST_TIME_ZONE);
    for (let i = 0; i < 3; i++) book(email, clock.instant(addDaysToKey(tomorrow, i), '09:00')!);
    const date = addDaysToKey(tomorrow, 3);
    if (matches) book(email, clock.instant(date, '09:00')!, id);
    const evening = randomUUID();
    if (matches === 2) book(email, clock.instant(date, '20:00')!, evening);
    const message = await openMessages(page, email, 'Check technique');
    await message.locator('.comm-later summary').click();
    await message.getByRole('button', { name: 'Discuss next session' }).click();
    const dialog = page.getByRole('dialog', { name: 'Discuss next session' });
    const session = dialog.getByRole('combobox', { name: 'Session' });
    await session.selectOption('');
    await dialog.getByLabel('Session date').fill(date);
    const save = dialog.getByRole('button', { name: 'Add to agenda' });
    if (matches === 2) {
      await expect(save).toBeDisabled();
      await session.selectOption(evening);
    }
    await save.click();
    await expect(message.getByText(`On the agenda for ${laterDay(date)}`)).toBeVisible();
    const response = await request.get(`${coachOs}/api/session-agenda`, { params: { email, date } });
    const expected = matches === 2 ? evening : id;
    expect((await response.json()).agenda.items[0].message.session).toEqual(matches ? { id: expected, date } : undefined);
  });
}
