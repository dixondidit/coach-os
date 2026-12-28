import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { localD1File } from './support/d1-migrations.mjs';
import { NUMBERED, numberedFootage, numberShown } from './support/numbered-footage';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

// Issue #85: an agent writes a private review brief with client:videos, and the
// coach works from it beside the video. Every frame of the synthetic footage
// carries its own number, so the player says exactly where it is.

test.use({ viewport: { width: 1280, height: 900 }, actionTimeout: 15_000 });

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const shots = 'test-results/review-brief';
const headers = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const DAY = 86_400_000;
const today = new Date().toISOString().slice(0, 10);
const FPS = 30;

async function setup(request: APIRequestContext) {
  const email = `e2e-form-${randomUUID().slice(0, 8)}@example.com`;
  const day = { date: today, title: 'Lower B', nodes: [{ kind: 'group', title: 'Strength', rounds: 2, children: [
    { kind: 'prescription', occurrenceId: 'squat', name: 'Back squat', uniform: true, perRound: [{ reps: '5', load: '20 kg', rpe: '' }], notes: '' },
  ] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers, data: { email, data: JSON.stringify({ name: 'Form Client', email, joined: '2026-01-01', trainingPlan: [day] }) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  return {
    email, archiveDir,
    /** A processed video, archived on disk. `tagged` names its exercise. */
    async video(note: string, { conversationId, tagged = false, daysAgo = 0 }: { conversationId?: string; tagged?: boolean; daysAgo?: number } = {}) {
      const sent = await request.post(`${app}/api/communication?impersonate=${encodeURIComponent(email)}`, { headers: { Origin: app }, data: { action: 'send', messageId: randomUUID(), body: note, conversationId } });
      expect(sent.status(), await sent.text()).toBe(200);
      const { id: messageId, conversation_id: thread } = (await sent.json()).message as { id: string; conversation_id: string };
      const now = Date.now(), at = now - daysAgo * DAY;
      const db = new DatabaseSync(localD1File('.e2e-state/d1'));
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('UPDATE client_messages SET created_at = ? WHERE id = ?').run(at, messageId);
      db.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, width, height, upload_expires_at, created_at, ready_at, scheduled_deletion_at, archived_at, exercise_name)
        VALUES (?, ?, ?, 'ready', 100, 3, ?, ?, 1, ?, ?, ?, ?, ?)`).run(messageId, randomUUID().replaceAll('-', ''), email, NUMBERED.width, NUMBERED.height, at, at, now + 80 * DAY, now, tagged ? 'Back squat' : null);
      db.close();
      await numberedFootage(path.join(archiveDir, `${messageId}.mp4`), { fps: FPS, seconds: 3 });
      return { messageId, conversationId: thread };
    },
    async command(name: string, messageId: string, ...args: string[]): Promise<any> {
      if (name === 'brief') args.push('--stream-uid', (await this.command('facts', messageId)).streamUid);
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/scripts/client-videos.ts', name, '--email', email, '--message', messageId, ...args, '--url', coachOs], { cwd: path.join('tools', 'coach-os') });
      return JSON.parse(stdout);
    },
  };
}

async function openThread(page: Page, email: string, conversationId: string, note: string) {
  await page.route(url => url.pathname.endsWith('/archive'), route => route.request().method() === 'POST' ? route.fulfill({ json: { status: 'archived', sizeBytes: 1 } }) : route.fallback());
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages&conversation=${encodeURIComponent(conversationId)}`);
  const message = page.locator('.comm-messages li[data-message-id]').filter({ hasText: note });
  await expect(message).toBeVisible();
  return message;
}

test('the coach works from a brief beside the video: moves it, confirms the exercise, compares, and dismisses', async ({ page, request }) => {
  test.setTimeout(150_000);
  const client = await setup(request);
  try {
    const earlier = await client.video('Last week', { tagged: true, daysAgo: 7 });
    const note = 'My left knee pinches. Is my depth better?';
    const { messageId, conversationId } = await client.video(note);
    await client.command('brief', messageId, '--question', 'Private: is the depth better?', '--pain', 'knee pinches', '--workout', today, '--occurrence', 'squat', '--set', '1',
      '--rep', '0.51', '--rep', '1.51', '--check', '2.11 left knee at the bottom of rep 2');

    const message = await openThread(page, client.email, conversationId, note);
    const brief = message.locator('.comm-brief');
    const lines = brief.locator(':scope > ul > li');
    const player = message.locator('.comm-video-media video[aria-label="Video message"]');
    /** The number of the frame the video is resting on. */
    const frame = () => player.evaluate((element, size) => {
      const canvas = Object.assign(document.createElement('canvas'), size);
      const context = canvas.getContext('2d')!;
      context.drawImage(element as HTMLVideoElement, 0, 0, size.width, size.height);
      return Array.from(context.getImageData(0, 0, size.width, size.height).data).filter((_, index) => index % 4 === 0);
    }, { width: NUMBERED.width, height: NUMBERED.height }).then(grey => numberShown((x, y) => grey[Math.floor(y * NUMBERED.height) * NUMBERED.width + Math.floor(x * NUMBERED.width)]));

    await expect(brief.getByText('Private: is the depth better?')).toBeVisible();
    await expect(brief.locator('q').filter({ hasText: 'My left knee pinches.' })).toBeVisible();
    await expect(brief.getByText('Back squat · Lower B')).toBeVisible();
    // Mark up stays the one main action, and the brief is beside the video.
    await expect(message.locator('.comm-primary')).toHaveText('Mark up');
    const beside = async () => (await brief.boundingBox())!.x >= (await message.locator('.comm-video-media').boundingBox())!.x + (await message.locator('.comm-video-media').boundingBox())!.width;
    expect(await beside()).toBe(true);
    await page.screenshot({ path: `${shots}/brief.png` });

    // A point to check rests on its exact frame. A rep moves the same player and plays from there.
    await brief.getByRole('button', { name: '0:02.1' }).click();
    await expect.poll(frame).toBe(63);
    await expect(player).toHaveJSProperty('paused', true);
    expect(await beside()).toBe(true);
    await player.evaluate(element => { element.dataset.same = 'yes'; element.addEventListener('seeked', () => { element.dataset.from ??= String((element as HTMLVideoElement).currentTime); }); });
    await brief.getByRole('button', { name: 'Rep 1 at 0:00.5' }).click();
    await expect(player).toHaveAttribute('data-same', 'yes');
    await expect.poll(async () => Number(await player.getAttribute('data-from'))).toBeCloseTo(0.517, 1);
    await page.screenshot({ path: `${shots}/moved.png` });

    // Nothing is attached before Confirm.
    const attached = async () => (await client.command('facts', messageId)).exercise;
    expect(await attached()).toBeNull();
    await brief.getByRole('button', { name: 'Confirm' }).click();
    await expect(brief.getByText('Set 1: planned 20 kg × 5, nothing logged')).toBeVisible();
    expect((await attached()).name).toBe('Back squat');

    // One click puts last week's video beside this one, each from its start.
    await brief.getByRole('button', { name: 'Compare' }).click();
    const previous = message.locator('.comm-brief-previous video');
    await expect(previous).toHaveAttribute('src', new RegExp(earlier.messageId));
    await expect.poll(() => previous.evaluate(element => (element as HTMLVideoElement).videoWidth)).toBe(NUMBERED.width);
    const [left, right] = [(await player.boundingBox())!, (await previous.boundingBox())!];
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    await page.screenshot({ path: `${shots}/compare.png` });
    await message.locator('.comm-brief-previous').getByRole('button', { name: 'Close' }).click();
    await expect(previous).toHaveCount(0);

    // Reopening reloads Work and Previous video. Count the complete brief before collapsing it.
    const count = await lines.count();
    await brief.locator('summary').click();
    await expect(lines.first()).toBeHidden();
    await brief.locator('summary').click();
    const dismissAsked = brief.getByRole('button', { name: 'Dismiss Asked' });
    await dismissAsked.click();
    await expect(dismissAsked).toHaveCount(0);
    await expect(lines).toHaveCount(count - 1);
    await client.command('brief', messageId, '--question', 'Private: again?', '--rep', '0.51');
    await openThread(page, client.email, conversationId, note);
    await expect(brief.getByRole('button', { name: /^Rep 1/ })).toBeVisible();
    await expect(brief.getByText('Private')).toHaveCount(0);
    await brief.getByRole('button', { name: 'Dismiss brief' }).click();
    await expect(brief).toHaveCount(0);
    expect((await client.command('brief', messageId, '--question', 'Private: once more?')).dismissed).toBe(true);
    const seen = await request.get(`${app}/api/communication?impersonate=${encodeURIComponent(client.email)}&conversationId=${encodeURIComponent(conversationId)}`);
    expect(await seen.text()).not.toMatch(/Private|brief/i);
  } finally { await rm(client.archiveDir, { recursive: true, force: true }); }
});

test('on a phone the brief sits under the video, and Today puts a question before pain, in their words', async ({ page, request }) => {
  test.setTimeout(120_000);
  const client = await setup(request);
  try {
    const hurts = await client.video('My hip aches on these.');
    const asks = await client.video('Deep enough?');
    const plain = await client.video('Set 3', { conversationId: asks.conversationId });
    // Today lists the clients in Coach OS's own mirror.
    const local = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
    local.exec('PRAGMA busy_timeout = 5000');
    local.prepare("INSERT INTO clients (email, name, status) VALUES (?, 'Form Client', 'active')").run(client.email);
    local.close();
    await page.goto(coachOs);
    const queue = page.getByRole('region', { name: 'Waiting on you' });
    await queue.getByRole('button', { name: 'Waiting on you' }).click();
    const mine = queue.locator(`a[href*="${encodeURIComponent(client.email)}"][href*="conversation="]`);
    await expect(mine).toHaveCount(3);
    await expect(mine.nth(0)).toHaveAttribute('href', new RegExp(asks.messageId));
    await expect(mine.nth(1).locator('q')).toHaveText('My hip aches on these.');
    // Two videos in one conversation are two rows, each in its own place.
    await expect(mine.nth(2)).toHaveAttribute('href', new RegExp(plain.messageId));
    await page.screenshot({ path: `${shots}/today.png` });
    // Answered, then written to again: what waits is the message, not the video.
    const db = new DatabaseSync(localD1File('.e2e-state/d1'));
    db.exec('PRAGMA busy_timeout = 5000');
    const add = db.prepare("INSERT INTO client_messages (id, conversation_id, sender, body, created_at) VALUES (?, ?, ?, ?, ?)");
    add.run(randomUUID(), asks.conversationId, 'coach', 'Yes, both.', Date.now() + 1000);
    add.run(randomUUID(), asks.conversationId, 'client', 'Thanks!', Date.now() + 2000);
    db.close();
    await page.reload();
    await queue.getByRole('button', { name: 'Waiting on you' }).click();
    await expect(mine).toHaveCount(2);
    await expect(mine.nth(0)).toContainText('Review video');
    await expect(mine.nth(1)).toContainText('Read message');

    await client.command('brief', hurts.messageId, '--no-question', '--rep', '1');
    await page.setViewportSize({ width: 390, height: 780 });
    // Marking the thread read takes a line out of the list above, here just as the video is moved.
    let markRead = () => {};
    const moved = new Promise<void>(done => { markRead = done; });
    await page.route(url => url.pathname === '/api/client-communication', async route => { if (route.request().method() === 'POST') await moved; await route.fallback(); });
    const message = await openThread(page, client.email, hurts.conversationId, 'My hip aches');
    const brief = message.locator('.comm-brief');
    await expect(brief.getByText('No question with this video.')).toBeVisible();
    await brief.getByRole('button', { name: 'Rep 1 at 0:01.0' }).click();
    const fresh = page.locator('.communication').getByText('New', { exact: true });
    await expect(fresh).toHaveCount(3);
    markRead();
    await expect(fresh).toHaveCount(2);
    const player = message.locator('.comm-video-media video');
    // Moved from below, the video comes back into view just under the workspace's sticky header.
    const strip = page.locator('.workspace-strip');
    await expect.poll(async () => Math.abs((await player.boundingBox())!.y - (await strip.boundingBox())!.y - (await strip.boundingBox())!.height - 8)).toBeLessThan(2);
    await expect(player).toBeInViewport({ ratio: 0.99 });
    const [video, note] = [(await player.boundingBox())!, (await brief.boundingBox())!];
    expect(note.y).toBeGreaterThanOrEqual(video.y + video.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `${shots}/phone.png` });
  } finally {
    const local = new DatabaseSync(process.env.COACH_OS_DB_PATH!);
    local.exec('PRAGMA busy_timeout = 5000');
    local.prepare('DELETE FROM clients WHERE email = ?').run(client.email);
    local.close();
    await rm(client.archiveDir, { recursive: true, force: true });
  }
});
