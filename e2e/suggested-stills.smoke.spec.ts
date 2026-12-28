import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { localD1File } from './support/d1-migrations.mjs';
import { NUMBERED, numberedFootage, numberShown } from './support/numbered-footage';
import { registerClientFixture } from './support/plan-fixture';

// Issue #84: an agent suggests stills with client:videos, and the coach finds
// them in Mark up in another browser. Every frame of the synthetic footage
// carries its own number, so a still says exactly which frame it is.
// client:drafts can also put the stills in the reply draft itself.

test.use({ viewport: { width: 1280, height: 900 }, actionTimeout: 15_000 });

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const shots = 'test-results/suggested-stills';
const question = 'How are my last two reps?';
const reason = 'Private: hips shift at the bottom';
const seconds = 3;

/** A client whose processed video is archived on disk. */
async function seed(request: APIRequestContext, fps: number) {
  const email = `e2e-suggested-${fps}-${randomUUID().slice(0, 8)}@example.com`;
  await registerClientFixture(request, email);
  const sent = await request.post(`${app}/api/communication?impersonate=${encodeURIComponent(email)}`, { headers: { Origin: app }, data: { action: 'send', messageId: randomUUID(), body: question } });
  expect(sent.status(), await sent.text()).toBe(200);
  const { id: messageId, conversation_id: conversationId } = (await sent.json()).message as { id: string; conversation_id: string };
  const db = new DatabaseSync(localD1File('.e2e-state/d1'));
  db.exec('PRAGMA busy_timeout = 5000');
  const now = Date.now();
  db.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, width, height, upload_expires_at, created_at, ready_at, scheduled_deletion_at, archived_at)
    VALUES (?, ?, ?, 'ready', 100, ?, ?, ?, 1, ?, ?, ?, ?)`).run(messageId, randomUUID().replaceAll('-', ''), email, seconds, NUMBERED.width, NUMBERED.height, now, now, now + 86_400_000, now);
  db.close();
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  await numberedFootage(path.join(archiveDir, `${messageId}.mp4`), { fps, seconds });
  return { email, messageId, conversationId, archiveDir };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

/** The real commands, as an agent runs them. */
async function run(script: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', `src/scripts/${script}.ts`, ...args, '--url', coachOs], { cwd: path.join('tools', 'coach-os') });
  return JSON.parse(stdout);
}
const clientVideos = (command: string, { email, messageId }: Seeded, ...args: string[]) => run('client-videos', command, '--email', email, '--message', messageId, ...args);
async function openThread(page: Page, { email, messageId, conversationId }: Seeded) {
  await page.route(url => url.pathname === `/api/client-communication/videos/${messageId}/archive`, route => route.request().method() === 'POST' ? route.fulfill({ json: { status: 'archived', sizeBytes: 1 } }) : route.fallback());
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages&conversation=${encodeURIComponent(conversationId)}`);
  const message = page.locator('.comm-messages li').filter({ hasText: question });
  await expect(message).toBeVisible();
  return message;
}
const strip = (dialog: Locator) => dialog.getByRole('region', { name: 'Suggested stills' });
const stills = (dialog: Locator) => dialog.getByRole('list', { name: 'Stills' }).locator('li');
/** The number of the frame in the still on screen. */
async function stillNumber(dialog: Locator) {
  const picture = await dialog.locator('canvas').evaluate(element => {
    const { width, height } = element as HTMLCanvasElement;
    const { data } = (element as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, width, height);
    return { width, height, grey: Array.from({ length: width * height }, (_, at) => data[at * 4]) };
  });
  expect([picture.width, picture.height]).toEqual([NUMBERED.width, NUMBERED.height]);
  return numberShown((x, y) => picture.grey[Math.floor(y * picture.height) * picture.width + Math.floor(x * picture.width)]);
}

for (const fps of [30, 60]) test(`stills suggested by command show the intended ${fps} fps frames in the coach's own browser`, async ({ page, request }) => {
  test.setTimeout(120_000);
  const video = await seed(request, fps);
  // Late in its frame, where a clock that rounds up would show the next one.
  const at = (frame: number) => String((frame + 0.8) / fps);
  const frames = [7, fps + 1, fps * 2 + 11, fps * 3 - 1];
  try {
    const suggested = await clientVideos('suggest', video, ...frames.flatMap((frame, index) => ['--still', `${at(frame)} ${reason} ${index + 1}`]));
    expect(suggested.suggestions).toHaveLength(4);
    const message = await openThread(page, video);
    await expect(message.getByText('4 suggested stills waiting in Mark up')).toBeVisible();
    await message.getByRole('button', { name: 'Mark up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /^Mark up / });
    const go = (index: number) => strip(dialog).getByRole('button', { name: new RegExp(`^Go to .*${reason} ${index + 1}$`) });
    const grab = dialog.getByRole('button', { name: 'Grab frame' });
    for (const [index, frame] of frames.entries()) {
      await go(index).click();
      await expect(go(index)).toHaveAttribute('aria-pressed', 'true');
      // The video has never played, so only the suggestion says how long a frame is. The last frame has none after it.
      const steps = index === 1 ? 2 : index === 2 ? -1 : 0;
      for (let step = 0; step < Math.abs(steps); step++) {
        await expect(grab).toBeEnabled();
        await dialog.getByRole('button', { name: steps > 0 ? 'Next frame' : 'Previous frame' }).click();
      }
      await expect(grab).toBeEnabled();
      await grab.click();
      await expect(dialog.locator('canvas')).toBeVisible();
      await expect(stills(dialog)).toHaveCount(index + 2);
      expect(await stillNumber(dialog)).toBe(frame + steps);
      await expect(go(index)).toHaveAccessibleName(/, added:/);
    }
    if (fps === 60) await page.screenshot({ path: `${shots}/four-stills.png` });
    // Closed and resumed, a still grabbed a step away is still the suggestion's.
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await message.getByRole('button', { name: 'Resume mark-up' }).click();
    await expect(go(1)).toHaveAccessibleName(/, added:/);
  } finally { await rm(video.archiveDir, { recursive: true, force: true }); }
});

test('stills an agent puts in the draft open in Mark up as the frames asked for, ready to draw on and send', async ({ page, request }) => {
  test.setTimeout(120_000);
  const video = await seed(request, 60);
  const target = ['--email', video.email, '--video', video.messageId];
  const at = (frame: number) => String((frame + 0.8) / 60);
  const saved = async () => (await (await request.get(`${coachOs}/api/client-communication/drafts?email=${encodeURIComponent(video.email)}`)).json()).drafts[0] as { writtenBy: string; revision: number; content: { frames: { shapes: unknown[] }[] } };
  try {
    await expect(run('client-drafts', 'write', '--email', video.email, '--conversation', video.conversationId, '--text', 'Hi', '--still', '1')).rejects.toThrow(/Stills go with --video/);
    await expect(run('client-drafts', 'write', ...target, '--pair', '1')).rejects.toThrow(/--pair is two times/);
    await run('client-drafts', 'write', ...target, '--text', 'Knees out at the bottom', '--notify', 'no', '--still', at(7), '--pair', `${at(150)},${at(40)}`);

    const message = await openThread(page, video);
    await message.getByRole('button', { name: 'Resume mark-up' }).click();
    const dialog = page.getByRole('dialog', { name: /^Mark up / });
    await expect(stills(dialog)).toHaveCount(3);
    await expect(dialog.getByLabel('Reply (optional)')).toHaveValue('Knees out at the bottom');
    await expect(dialog.locator('canvas')).toBeVisible();
    expect(await stillNumber(dialog)).toBe(7);
    await page.screenshot({ path: `${shots}/agent-still.png` });
    await stills(dialog).getByRole('button', { name: /^Compare: / }).first().click();
    await expect(dialog.locator('canvas')).toHaveAttribute('aria-label', 'Compare: Still at 0:00.67 and Still at 0:02.50. Draw on it.');
    await page.screenshot({ path: `${shots}/agent-pair.png` });
    // Looking changes nothing: it is still the agent's.
    await page.waitForTimeout(1500);
    await expect(dialog.getByText('Written by an agent.')).toBeVisible();
    expect(await saved()).toMatchObject({ writtenBy: 'agent', revision: 1 });

    const box = (await dialog.locator('canvas').boundingBox())!;
    await dialog.getByRole('button', { name: /^Line/ }).click();
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.7, { steps: 5 });
    await page.mouse.up();
    await expect(dialog.getByText('Written by an agent.')).toHaveCount(0);
    await expect.poll(async () => { const { writtenBy, content } = await saved(); return [writtenBy, content.frames.map(({ shapes }) => shapes.length)]; }).toEqual(['coach', [0, 1]]);
    await dialog.getByRole('button', { name: 'Send 2 stills' }).click();
    await expect(dialog).toHaveCount(0, { timeout: 20_000 });
    await expect.poll(saved).toBeUndefined();
  } finally { await rm(video.archiveDir, { recursive: true, force: true }); }
});

test('suggestions wait apart from the draft; the coach compares a pair, meets the 4-still limit, dismisses, and sends without the reasons', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  const video = await seed(request, 30);
  const elsewhere = await browser.newContext({ viewport: { width: 390, height: 664 } });
  const drafts = async () => (await (await request.get(`${coachOs}/api/client-communication/drafts?email=${encodeURIComponent(video.email)}`)).json()).drafts as { content: { body: string; frames: unknown[] } }[];
  try {
    await expect(clientVideos('suggest', video, '--still', `${seconds} ${reason}`)).rejects.toThrow(/3\.00 seconds long; 3 is outside it/);
    await clientVideos('suggest', video, '--pair', `0.51,2.51 ${reason} pair`, ...[0.9, 1.3, 1.7, 2.1].flatMap(time => ['--still', `${time} ${reason} ${time}`]));
    const message = await openThread(page, video);
    await expect(message.getByText('6 suggested stills waiting in Mark up')).toBeVisible();
    await expect(message.getByRole('button', { name: 'Mark up', exact: true })).toHaveClass(/comm-primary/);
    await message.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shots}/message.png` });
    expect(await drafts()).toEqual([]);

    await message.getByRole('button', { name: 'Mark up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /^Mark up / });
    const items = strip(dialog).getByRole('listitem');
    const grab = dialog.getByRole('button', { name: 'Grab frame' });
    const take = async (time: string) => {
      await strip(dialog).getByRole('button', { name: new RegExp(`^Go to ${time}`) }).click();
      await expect(dialog.getByLabel('Current time')).toContainText(time);
      await expect(grab).toBeEnabled();
      await grab.click();
    };
    await expect(items).toHaveCount(5);
    await expect(dialog.getByLabel('Reply (optional)')).toHaveValue('');
    await page.screenshot({ path: `${shots}/strip.png` });

    // A pair goes through the ordinary compare still, once both frames are grabbed.
    const compare = strip(dialog).getByRole('button', { name: 'Compare', exact: true });
    await take('0:00.51');
    await expect(compare).toBeDisabled();
    await take('0:02.51');
    // From a playing video, which waits where it was like for any other still.
    await dialog.getByRole('button', { name: 'Video', exact: true }).click();
    await dialog.locator('video').evaluate(element => { (element as HTMLVideoElement).currentTime = 0; return (element as HTMLVideoElement).play(); });
    await compare.click();
    await expect(dialog.locator('video')).toHaveJSProperty('paused', true);
    await expect(dialog.locator('canvas')).toHaveAttribute('aria-label', 'Compare: Still at 0:00.51 and Still at 0:02.51. Draw on it.');
    await expect(compare).toHaveCount(0);
    await expect(stills(dialog)).toHaveCount(2);
    await page.screenshot({ path: `${shots}/pair.png` });

    // The reply still carries four.
    for (const time of ['0:00.91', '0:01.31', '0:01.71']) await take(time);
    await expect(stills(dialog)).toHaveCount(5);
    await take('0:02.11');
    await expect(dialog.getByRole('alert')).toHaveText('A reply carries up to 4 stills. Remove one to grab another.');
    await expect(stills(dialog)).toHaveCount(5);

    // One dismissed; it stays gone when an agent suggests it again.
    await strip(dialog).getByRole('button', { name: `Dismiss 0:02.11: ${reason} 2.1` }).click();
    await expect(items).toHaveCount(4);
    expect((await clientVideos('suggest', video, '--still', `2.1 ${reason}`, '--still', `2.8 ${reason} late`, '--still', `0.2 ${reason} early`)).skipped).toEqual(['2117']);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(message.getByText('5 suggested stills waiting in Mark up')).toBeVisible();

    // A phone: opened there, they are the ones waiting now. All dismissed at once, and the draft keeps its stills.
    const phone = await elsewhere.newPage();
    await (await openThread(phone, video)).getByRole('button', { name: 'Resume mark-up' }).click();
    const there = phone.getByRole('dialog', { name: /^Mark up / });
    await expect(strip(there).getByRole('listitem')).toHaveCount(2);
    await there.getByRole('button', { name: 'Video', exact: true }).click();
    await expect(there.locator('video')).toBeInViewport({ ratio: 0.9 });
    await expect(strip(there)).toBeInViewport({ ratio: 1 });
    await expect(there.getByRole('button', { name: 'Grab frame' })).toBeInViewport({ ratio: 1 });
    await phone.screenshot({ path: `${shots}/phone.png` });
    await strip(there).getByRole('button', { name: 'Dismiss all' }).click();
    await expect(strip(there)).toHaveCount(0);
    await expect(stills(there)).toHaveCount(5);
    await phone.close();

    // Sending is done with the ones on screen. No reason went anywhere.
    await clientVideos('suggest', video, '--still', `2.9 ${reason} last`);
    await message.getByRole('button', { name: 'Resume mark-up' }).click();
    await expect(items).toHaveCount(1);
    const [draft] = await drafts();
    expect([draft.content.body, draft.content.frames.length]).toEqual(['', 4]);
    expect(JSON.stringify(draft)).not.toContain('Private');
    await dialog.getByLabel('Reply (optional)').fill('Knees out at the bottom');
    await dialog.getByRole('button', { name: 'Send 4 stills' }).click();
    await expect(dialog).toHaveCount(0, { timeout: 20_000 });
    await expect(message.locator('.comm-video-suggested')).toHaveCount(0);
    // The stills are still landing, and the local database answers one writer at a time.
    let client = '';
    await expect.poll(async () => {
      const response = await request.get(`${app}/api/communication?impersonate=${encodeURIComponent(video.email)}&conversationId=${encodeURIComponent(video.conversationId)}`);
      client = await response.text();
      return response.status();
    }).toBe(200);
    expect(client).toContain(question);
    expect(client).toContain('Knees out at the bottom');
    expect(client).not.toMatch(/Private|suggest/i);
  } finally {
    await elsewhere.close();
    await rm(video.archiveDir, { recursive: true, force: true });
  }
});
