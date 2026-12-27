import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { registerClientFixture } from './support/plan-fixture';

// Issue #78: an agent marks where the movement starts with client:videos,
// leaving the message unread. The coach then plays from there on Stream and
// from the archive, and corrects the mark. The synthetic footage is ten
// seconds long and still for the first six.

test.use({ viewport: { width: 1280, height: 900 } });

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const shots = 'test-results/client-video-marks';
const footage = path.join('e2e', 'fixtures', 'client-video-still-opening-10s.webm');
const note = 'Does this look deep enough?';
/** A client of its own for each attempt, so a retry does not meet the last one's video. */
const clientEmail = (name: string) => `${name}-${randomUUID().slice(0, 8)}@example.com`;

/** A client's video, sent and processed the way the dashboard does it, with its archive copy on disk. */
async function seedVideo(request: APIRequestContext, email: string) {
  await registerClientFixture(request, email);
  const bytes = await readFile(footage);
  const messageId = randomUUID();
  const asClient = `impersonate=${encodeURIComponent(email)}`;
  const headers = { Origin: app };
  const start = await request.post(`${app}/api/communication/videos?${asClient}`, { headers, data: { messageId, body: note, sizeBytes: bytes.byteLength, durationSeconds: 10 } });
  expect(start.status(), await start.text()).toBe(200);
  const { message, upload } = await start.json() as { message: { conversation_id: string }; upload: { url: string } };
  expect((await request.patch(upload.url, { headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' }, data: bytes })).status()).toBe(204);
  expect((await request.post(`${app}/api/communication/videos/${messageId}/uploaded?${asClient}`, { headers, data: {} })).status()).toBe(200);
  const uid = decodeURIComponent(new URL(upload.url).pathname.split('/').at(-1)!);
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(uid)}`)).status()).toBe(200);
  const data = JSON.stringify({ uid, modified: new Date().toISOString(), readyToStream: true, status: { state: 'ready' }, meta: { kind: 'client_submission', messageId } });
  const time = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'e2e-stream-webhook-secret').update(`${time}.${data}`).digest('hex');
  expect((await request.post('http://127.0.0.1:4321/api/media/stream/webhook', { data, headers: { 'Content-Type': 'application/json', 'Webhook-Signature': `time=${time},sig1=${signature}` } })).status()).toBe(200);
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, `${messageId}.mp4`), bytes);
  return { messageId, conversationId: message.conversation_id, archiveDir };
}

/** The real command, as an agent runs it. */
async function clientVideos(...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/scripts/client-videos.ts', ...args, '--url', coachOs], { cwd: path.join('tools', 'coach-os') });
  return JSON.parse(stdout);
}

async function openThread(page: Page, email: string, conversationId: string, messageId: string): Promise<Locator> {
  await page.route('https://customer-e2e.cloudflarestream.com/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fake Stream player</title>' }));
  // The copy is already on disk; Stream's download host is unreachable here.
  await page.route(url => url.pathname === `/api/client-communication/videos/${messageId}/archive`, route => route.request().method() === 'POST'
    ? route.fulfill({ json: { status: 'archived', sizeBytes: 1 } }) : route.fallback());
  // Coach OS drops `conversation` from the address once open, so a reload would not come back here.
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages&conversation=${encodeURIComponent(conversationId)}`);
  const message = page.locator('.comm-messages li').filter({ hasText: note });
  await expect(message).toBeVisible();
  return message;
}

async function chooseMore(message: Locator, name: string) {
  await message.locator('.comm-video-more > summary').click();
  await message.getByRole('button', { name, exact: true }).click();
}

const seconds = (video: Locator) => video.evaluate(element => (element as HTMLVideoElement).currentTime);

test('an agent marks the start without reading the message; Stream playback skips to it and the coach corrects it', async ({ page, request }) => {
  const email = clientEmail('e2e-video-marks');
  const { messageId, conversationId, archiveDir } = await seedVideo(request, email);
  const ref = ['--email', email, '--message', messageId];
  const unread = async () => {
    const response = await request.get(`${coachOs}/api/client-communication?email=${encodeURIComponent(email)}&filter=unread`);
    return (await response.json() as { conversations: { id: string; unread: number }[] }).conversations.map(({ id, unread }) => ({ id, unread }));
  };
  try {
    const before = await unread();
    expect(before).toEqual([{ id: conversationId, unread: 1 }]);
    const listed = await clientVideos('list', '--email', email);
    expect(listed.videos).toMatchObject([{ messageId, note, unread: true, marks: null }]);
    const archived = await clientVideos('archive', ...ref);
    expect(archived.path).toBe(path.resolve(archiveDir, `${messageId}.mp4`));
    expect((await clientVideos('mark', ...ref, '--start', '6.2', '--dry-run')).dryRun).toBe(true);
    expect((await clientVideos('mark', ...ref, '--start', '6.2')).marks).toMatchObject({ startMs: 6200, setBy: 'agent' });
    expect(await unread()).toEqual(before);

    // Stream: a second before the start, to the nearest whole second.
    const message = await openThread(page, email, conversationId, messageId);
    await expect(message.locator('.comm-video-skip')).toContainText('Starts at 0:05');
    await page.screenshot({ path: `${shots}/stream-before-play.png` });
    await message.getByRole('button', { name: /^Play video/ }).click();
    const player = message.locator('iframe[title="Video message"]');
    await expect(player).toHaveAttribute('src', /startTime=5(&|$)/);
    await page.screenshot({ path: `${shots}/stream-playing.png` });
    await message.getByRole('button', { name: 'From the beginning' }).click();
    await expect(player).not.toHaveAttribute('src', /startTime/);
    await expect(message.locator('.comm-video-skip')).toHaveCount(0);

    // The coach corrects it where the movement really is, and an agent cannot take it back.
    await chooseMore(message, 'Correct movement start');
    const editor = message.getByRole('group', { name: 'Movement marks' });
    const video = editor.locator('video');
    // Until it is there, a second status says the video is being prepared.
    await expect(video).toBeVisible();
    await expect(editor.getByRole('status')).toHaveText('Start 0:06.2 · Set by an agent');
    await expect.poll(() => seconds(video)).toBeCloseTo(6.2, 1);
    await video.evaluate(element => { (element as HTMLVideoElement).currentTime = 7; });
    await editor.getByRole('button', { name: 'Set start here' }).click();
    await expect(editor.getByRole('status')).toHaveText('Start 0:07.0 · Set by you');
    await video.evaluate(element => { (element as HTMLVideoElement).currentTime = 9; });
    await editor.getByRole('button', { name: 'Set end here' }).click();
    await expect(editor.getByRole('status')).toHaveText('Start 0:07.0 · End 0:09.0 · Set by you');
    await page.screenshot({ path: `${shots}/marks-editor.png` });
    await expect(clientVideos('mark', ...ref, '--start', '1')).rejects.toThrow(/coach has set the marks/);
    await editor.getByRole('button', { name: 'Done' }).click();
    await message.getByRole('button', { name: /^Play video/ }).click();
    await expect(player).toHaveAttribute('src', /startTime=6(&|$)/);

    // The correction outlives a reload; clearing it goes back to playing from the start.
    await openThread(page, email, conversationId, messageId);
    await expect(message.locator('.comm-video-skip')).toContainText('Starts at 0:06');
    await chooseMore(message, 'Correct movement start');
    await editor.getByRole('button', { name: 'Clear marks' }).click();
    await editor.getByRole('button', { name: 'Done' }).click();
    await expect(message.locator('.comm-video-skip')).toHaveCount(0);
    await message.getByRole('button', { name: /^Play video/ }).click();
    await expect(player).toBeVisible();
    await expect(player).not.toHaveAttribute('src', /startTime/);

    // The client's own thread never hears of any of it.
    const client = await request.get(`${app}/api/communication?impersonate=${encodeURIComponent(email)}&conversationId=${encodeURIComponent(conversationId)}`);
    expect(await client.text()).not.toMatch(/marks|startMs|setBy/);
  } finally { await rm(archiveDir, { recursive: true, force: true }); }
});

test('the archive copy rests on the start and plays from before it, and plays as usual with a mark near zero, past the end or none', async ({ page, request }) => {
  const email = clientEmail('e2e-video-marks-archive');
  const { messageId, conversationId, archiveDir } = await seedVideo(request, email);
  // Stream has deleted the video: the thread says so, and the archive copy plays instead.
  await page.route(url => url.pathname === '/api/client-communication' && url.searchParams.has('conversationId'), async route => {
    const response = await route.fetch();
    const thread = await response.json();
    if (thread.messages?.[0]?.video) Object.assign(thread.messages[0].video, { status: 'expired', archived_at: 1, duration_seconds: 90 });
    return route.fulfill({ response, json: thread });
  });
  const mark = async (startMs: number) => {
    const response = await request.post(`${coachOs}/api/client-communication/videos/${messageId}/marks?email=${encodeURIComponent(email)}`, { headers: { Origin: coachOs }, data: { action: 'set', setBy: 'coach', startMs } });
    expect(response.status(), await response.text()).toBe(200);
  };
  try {
    const message = await openThread(page, email, conversationId, messageId);
    const video = message.locator('video');
    const settled = () => expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1);
    await settled();
    expect(await seconds(video)).toBe(0);

    // It rests on the start the coach set, then plays from a second before it. Precise here, unlike Stream.
    await mark(6200);
    await openThread(page, email, conversationId, messageId);
    await expect.poll(() => seconds(video)).toBeCloseTo(6.2, 1);
    await message.getByRole('button', { name: /^Play video/ }).click();
    await expect.poll(() => video.evaluate(element => !(element as HTMLVideoElement).paused)).toBe(true);
    expect(await seconds(video)).toBeGreaterThanOrEqual(5.2);
    expect(await seconds(video)).toBeLessThan(6.2);
    await expect(message.locator('.comm-video-skip')).toContainText('Starts at 0:05');
    await message.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shots}/archive.png` });
    await message.getByRole('button', { name: 'From the beginning' }).click();
    await expect.poll(() => video.evaluate(element => !(element as HTMLVideoElement).paused)).toBe(true);
    expect(await seconds(video)).toBeLessThan(4);

    // Near zero, and past the end of the archived file, which is shorter than Stream said.
    for (const [startMs, restsAt] of [[800, 0.8], [60_000, 0]]) {
      await mark(startMs);
      await openThread(page, email, conversationId, messageId);
      await settled();
      await expect(message.locator('.comm-video-skip')).toHaveCount(0);
      expect(await seconds(video)).toBeCloseTo(restsAt, 1);
      await message.getByRole('button', { name: /^Play video/ }).click();
      expect(await seconds(video)).toBeLessThan(0.8);
    }
  } finally { await rm(archiveDir, { recursive: true, force: true }); }
});

test('a tap on a still\'s time closes the editor mid-save without hiding a failed save, and only the latest playback request opens', async ({ page, request }) => {
  const email = clientEmail('e2e-video-marks-races');
  const { messageId, conversationId, archiveDir } = await seedVideo(request, email);
  await page.route(url => url.pathname === '/api/client-communication' && url.searchParams.has('conversationId'), async route => {
    const response = await route.fetch();
    const thread = await response.json();
    if (thread.messages?.[0]) thread.messages[0].images = [{ position: 0, status: 'ready', aspect: 1, source: { video_message_id: messageId, time_ms: 3000 } }];
    return route.fulfill({ response, json: thread });
  });
  const pixel = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
  await page.route(url => url.pathname.startsWith(`/api/client-communication/images/${messageId}`), route => route.fulfill({ json: { images: [{ position: 0, full: { url: pixel }, still: { url: pixel } }] } }));
  // Requests wait here until the test answers them, in the order it chooses.
  const held: { marks: (() => Promise<void>)[]; playback: (() => Promise<void>)[] } = { marks: [], playback: [] };
  await page.route(url => url.pathname === `/api/client-communication/videos/${messageId}/marks`, route => { held.marks.push(() => route.fulfill({ status: 502, json: { error: 'Synthetic save failure' } })); });
  let holding = false;
  await page.route(url => url.pathname === `/api/client-communication/videos/${messageId}/playback`, route => { if (holding) held.playback.push(() => route.fallback()); else return route.fallback(); });
  try {
    const message = await openThread(page, email, conversationId, messageId);
    const chip = message.getByRole('button', { name: 'Play the video from 0:03' });
    const player = message.locator('iframe[title="Video message"]');
    const editor = message.getByRole('group', { name: 'Movement marks' });

    await chooseMore(message, 'Set movement start');
    await editor.getByRole('button', { name: 'Set start here' }).click();
    await expect.poll(() => held.marks.length).toBe(1);
    await chip.click();
    await expect(editor).toHaveCount(0);
    await expect(player).toHaveAttribute('src', /startTime=3(&|$)/);
    // One save at a time: the editor cannot open again until this one settles.
    const reopen = message.getByRole('button', { name: 'Set movement start' });
    await message.locator('.comm-video-more > summary').click();
    await expect(reopen).toBeDisabled();
    await held.marks[0]();
    await expect(message.getByRole('alert')).toHaveText('Synthetic save failure');
    // Opening the editor again starts clean.
    await reopen.click();
    await expect(message.getByRole('alert')).toHaveCount(0);
    await editor.getByRole('button', { name: 'Done' }).click();

    // Play, then the chip before Play is answered: the chip's answer arrives first and stays.
    holding = true;
    await message.getByRole('button', { name: /^Play video/ }).click();
    await chip.click();
    await expect.poll(() => held.playback.length).toBe(2);
    await held.playback[1]();
    await expect(player).toHaveAttribute('src', /startTime=3(&|$)/);
    const late = page.waitForResponse(response => response.url().includes(`/videos/${messageId}/playback`));
    await held.playback[0]();
    await (await late).finished();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 250)));
    await expect(player).toHaveAttribute('src', /startTime=3(&|$)/);
  } finally { await rm(archiveDir, { recursive: true, force: true }); }
});

test('Mark up opens before the start with the marks on its scrub bar and as its loop, and the coach corrects them there', async ({ page, request }) => {
  const email = clientEmail('e2e-video-marks-markup');
  const { messageId, conversationId, archiveDir } = await seedVideo(request, email);
  const ref = ['--email', email, '--message', messageId];
  try {
    await clientVideos('mark', ...ref, '--start', '6.2', '--end', '8.5');
    const message = await openThread(page, email, conversationId, messageId);
    await message.getByRole('button', { name: 'Mark up' }).click();
    const dialog = page.getByRole('dialog', { name: /^Mark up / });
    const video = dialog.locator('video');
    const movement = dialog.getByRole('group', { name: 'Movement' });
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const left = (selector: string) => dialog.locator(selector).evaluate(element => parseFloat((element as HTMLElement).style.left));
    const loopEnd = () => dialog.locator('.comm-markup-loop').evaluate(element => 100 - parseFloat((element as HTMLElement).style.right));
    const moveTo = async (time: number) => {
      await dialog.getByLabel('Scrub').fill(String(time));
      await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).seeking ? -1 : (element as HTMLVideoElement).currentTime)).toBeCloseTo(time, 1);
    };

    // About a second before the start, with both marks shown and as the loop, which waits to be turned on.
    await expect.poll(() => seconds(video)).toBeCloseTo(5.2, 1);
    await expect(movement).toContainText('Movement 0:06.2 to 0:08.5');
    expect(await left('.comm-markup-mark[data-edge="start"]')).toBeCloseTo(62, 0);
    expect(await left('.comm-markup-mark[data-edge="end"]')).toBeCloseTo(85, 0);
    expect(await left('.comm-markup-loop')).toBeCloseTo(62, 0);
    await expect(button('Loop')).toHaveAttribute('aria-pressed', 'false');
    await page.screenshot({ path: `${shots}/markup-open.png` });
    await button('Loop').click();
    await page.keyboard.press('k');
    await expect.poll(() => seconds(video)).toBeGreaterThan(6.15);
    await page.keyboard.press('k');

    // One click corrects a mark, and the loop follows it.
    await moveTo(7);
    await button('Set start here').click();
    await expect(movement).toContainText('Movement 0:07.0 to 0:08.5');
    expect(await left('.comm-markup-mark[data-edge="start"]')).toBeCloseTo(70, 0);
    expect(await left('.comm-markup-loop')).toBeCloseTo(70, 0);
    await expect(button('Loop')).toHaveAttribute('aria-pressed', 'true');
    await moveTo(3);
    await button('Set end here').click();
    await expect(dialog.getByRole('alert')).toHaveText('The movement end must come after its start');
    // Mark up shows its own failures, so the page behind does not repeat one.
    await expect(page.locator('[role="alert"]')).toHaveCount(1);

    // Once the coach sets a loop edge, the loop is their own, even set right where the mark was.
    await button('Go to loop start').click();
    await expect.poll(() => seconds(video)).toBeCloseTo(7, 1);
    await button('Set loop start').click();
    await moveTo(7.5);
    await button('Set start here').click();
    await expect(movement).toContainText('Movement 0:07.5 to 0:08.5');
    expect(await left('.comm-markup-loop')).toBeCloseTo(70, 0);
    await moveTo(7);
    await button('Set start here').click();
    await expect(movement).toContainText('Movement 0:07.0 to 0:08.5');
    await moveTo(9);
    await button('Set end here').click();
    await expect(movement).toContainText('Movement 0:07.0 to 0:09.0');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    expect(await left('.comm-markup-loop')).toBeCloseTo(70, 0);
    expect(await loopEnd()).toBeCloseTo(85, 0);

    // They are the coach's now, and the thread behind plays from them.
    await expect(clientVideos('mark', ...ref, '--start', '1')).rejects.toThrow(/coach has set the marks/);
    // A save that fails after Mark up closes is still reported.
    let asks = 0;
    let fail = () => {};
    await page.route(url => url.pathname === `/api/client-communication/videos/${messageId}/marks`, route => {
      if (++asks > 1) return route.fallback();
      fail = () => void route.fulfill({ status: 502, json: { error: 'Synthetic save failure' } });
    });
    const asked = page.waitForRequest(request => request.url().includes(`/videos/${messageId}/marks`));
    await button('Set start here').click();
    await asked;
    await button('Close').click();
    await expect(dialog).toHaveCount(0);
    await expect(message.locator('.comm-video-skip')).toContainText('Starts at 0:06');
    // Meanwhile one from the message waits its turn, so the last one asked for wins.
    await chooseMore(message, 'Correct movement start');
    const editor = message.getByRole('group', { name: 'Movement marks' });
    await expect.poll(() => seconds(editor.locator('video'))).toBeCloseTo(7, 1);
    await editor.locator('video').evaluate(element => { (element as HTMLVideoElement).currentTime = 8; });
    await editor.getByRole('button', { name: 'Set start here' }).click();
    await expect(editor.getByRole('button', { name: 'Done' })).toBeDisabled();
    expect(asks).toBe(1);
    fail();
    await expect(editor.getByText('Start 0:08.0 · End 0:09.0 · Set by you')).toBeVisible();
    // Saved since, so that failure no longer matters.
    await expect(page.locator('[role="alert"]')).toHaveCount(0);
    await editor.getByRole('button', { name: 'Done' }).click();

    // Opened again from the video while a correction is being saved, Mark up waits and opens where that puts it.
    asks = 0;
    let hold = () => {};
    const slow = (url: URL) => url.pathname === `/api/client-communication/videos/${messageId}/marks`;
    await page.route(slow, route => { hold = () => void route.fallback(); asks = 1; });
    const reopen = async () => {
      await message.getByRole('button', { name: 'Mark up' }).click();
      await expect.poll(() => seconds(video)).toBeGreaterThan(6);
    };
    await reopen();
    await moveTo(8.4);
    await button('Set start here').click();
    await expect.poll(() => asks).toBe(1);
    await button('Close').click();
    await expect(dialog).toHaveCount(0);
    await message.getByRole('button', { name: 'Mark up' }).click();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
    await expect(dialog).toHaveCount(0);
    hold();
    await expect.poll(() => seconds(video)).toBeCloseTo(7.4, 1);
    await page.unroute(slow);
    await moveTo(8);
    await button('Set start here').click();
    await expect(movement).toContainText('Movement 0:08.0 to 0:09.0');
    await button('Close').click();
    await expect(dialog).toHaveCount(0);

    // With nothing saved since, the page says which video it was, until dismissed.
    asks = 0;
    await message.getByRole('button', { name: 'Mark up' }).click();
    await expect.poll(() => seconds(video)).toBeCloseTo(7, 1);
    await button('Set start here').click();
    await expect.poll(() => asks).toBe(1);
    await button('Close').click();
    await expect(dialog).toHaveCount(0);
    fail();
    const failure = page.getByRole('alert');
    await expect(failure).toContainText('were not saved. Synthetic save failure');
    await failure.getByRole('button', { name: 'Dismiss' }).click();
    await expect(failure).toHaveCount(0);

    // A draft resumed on a video from an earlier page than the thread loads still has its marks.
    await message.getByRole('button', { name: 'Mark up' }).click();
    await button('Grab frame').click();
    await expect(dialog.locator('canvas')).toBeVisible();
    await button('Close').click();
    await expect(dialog).toHaveCount(0);
    await page.route(url => url.pathname === '/api/client-communication' && url.searchParams.has('conversationId'), async route => {
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...await response.json(), messages: [] } });
    });
    await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
    await page.getByRole('button', { name: 'Resume mark-up' }).click();
    await dialog.getByRole('button', { name: 'Video', exact: true }).click();
    await expect(movement).toContainText('Movement 0:08.0 to 0:09.0');
    await expect.poll(() => seconds(video)).toBeCloseTo(7, 1);
    // Resumed again while a correction is still being saved, it waits for that one.
    let pass = () => {};
    await page.route(url => url.pathname === `/api/client-communication/videos/${messageId}/marks`, route => {
      if (route.request().method() === 'GET') return route.fallback();
      pass = () => void route.fallback();
    });
    await moveTo(8.5);
    const correcting = page.waitForRequest(request => request.method() === 'POST' && request.url().includes(`/videos/${messageId}/marks`));
    await button('Set start here').click();
    await correcting;
    await button('Close').click();
    await page.getByRole('button', { name: 'Resume mark-up' }).click();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
    await expect(dialog).toHaveCount(0);
    pass();
    await dialog.getByRole('button', { name: 'Video', exact: true }).click();
    await expect(movement).toContainText('Movement 0:08.5 to 0:09.0');
    // It gives way to anything the coach opens while it waits.
    await moveTo(8.2);
    const again = page.waitForRequest(request => request.method() === 'POST' && request.url().includes(`/videos/${messageId}/marks`));
    await button('Set start here').click();
    await again;
    await button('Close').click();
    await page.getByRole('button', { name: 'Resume mark-up' }).click();
    await page.getByRole('button', { name: 'New message', exact: true }).click();
    const saved = page.waitForResponse(response => response.request().method() === 'POST' && response.url().includes(`/videos/${messageId}/marks`));
    pass();
    await (await saved).finished();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 500)));
    await expect(dialog).toHaveCount(0);
  } finally { await rm(archiveDir, { recursive: true, force: true }); }
});

test('on a phone, Mark up opens at the beginning without a mark, and shows a mark set from the message', async ({ page, request }) => {
  const email = clientEmail('e2e-video-marks-phone');
  const { messageId, conversationId, archiveDir } = await seedVideo(request, email);
  try {
    await page.setViewportSize({ width: 390, height: 664 });
    const message = await openThread(page, email, conversationId, messageId);
    const dialog = page.getByRole('dialog', { name: /^Mark up / });
    const open = async () => {
      await message.getByRole('button', { name: 'Mark up' }).click();
      await expect.poll(() => dialog.locator('video').evaluate(element => (element as HTMLVideoElement).seeking ? 0 : (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
      // The video keeps the room, so the marks are set from the message here.
      await expect(dialog.getByRole('group', { name: 'Movement' })).toBeHidden();
    };
    await open();
    expect(await seconds(dialog.locator('video'))).toBe(0);
    await expect(dialog.locator('.comm-markup-mark, .comm-markup-loop')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close' }).click();

    await chooseMore(message, 'Set movement start');
    const editor = message.getByRole('group', { name: 'Movement marks' });
    await expect.poll(() => editor.locator('video').evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1);
    await editor.locator('video').evaluate(element => { (element as HTMLVideoElement).currentTime = 6; });
    await editor.getByRole('button', { name: 'Set start here' }).click();
    await expect(editor.getByText('Start 0:06.0 · Set by you')).toBeVisible();
    await editor.getByRole('button', { name: 'Done' }).click();
    await open();
    await expect.poll(() => seconds(dialog.locator('video'))).toBeCloseTo(5, 1);
    await expect(dialog.locator('.comm-markup-mark')).toHaveCount(1);
    await page.screenshot({ path: `${shots}/markup-phone.png` });
  } finally { await rm(archiveDir, { recursive: true, force: true }); }
});

test('a draft being resumed gives way to a video the coach opens before its conversation has finished loading', async ({ page, request }) => {
  const email = clientEmail('e2e-video-marks-resume');
  const { messageId, conversationId, archiveDir } = await seedVideo(request, email);
  try {
    const message = await openThread(page, email, conversationId, messageId);
    const dialog = page.getByRole('dialog', { name: /^Mark up / });
    const close = async () => { await dialog.getByRole('button', { name: 'Close' }).click(); await expect(dialog).toHaveCount(0); };
    await message.getByRole('button', { name: 'Mark up' }).click();
    await dialog.getByRole('button', { name: 'Grab frame' }).click();
    await expect(dialog.locator('canvas')).toBeVisible();
    await close();

    // The thread shows its messages before it is marked read; that answer waits here.
    let answer = () => {};
    await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
    await page.route(url => url.pathname === '/api/client-communication', route => {
      if (route.request().method() !== 'POST') return route.fallback();
      answer = () => void route.fallback();
    });
    const reading = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/client-communication');
    await page.locator('.comm-markup-draft').getByRole('button', { name: 'Resume mark-up' }).click();
    await reading;
    await message.getByRole('button', { name: 'Resume mark-up' }).click();
    await expect(dialog).toBeVisible();
    await close();
    const read = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication');
    answer();
    await (await read).finished();
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 1000)));
    await expect(dialog).toHaveCount(0);
  } finally { await rm(archiveDir, { recursive: true, force: true }); }
});
