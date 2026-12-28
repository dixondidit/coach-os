import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { devices, type APIRequestContext, type Locator, type Page, type Request } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';
import { savedDraftLabels, savedDraftShapes } from './support/markup-draft';

// Issue #289: Coach marks up a client's video in Coach OS. He slows it down,
// steps it frame by frame, grabs stills, draws on them, reloads mid-markup,
// and sends the flattened stills as one reply through #287's image path. The
// client's video is seeded through the client API and the fake Stream at
// 4321; its archive copy (#288) is a 30 fps test pattern on disk, which the
// real same-origin archive GET serves to the player.

test.use({ viewport: { width: 1280, height: 900 }, hasTouch: true });

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const email = `e2e-frame-markup-${randomUUID().slice(0, 8)}@example.com`;
const occurrenceId = 'occurrence:markup-squat';
const exercise = 'Markup Squat';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const shots = 'test-results/frame-markup';
const fixture = (name: string) => path.join('e2e', 'fixtures', name);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAARElEQVR42u3PQQkAAAgEsGthPQPY/20Fv8JgBZaafi0CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAlcLYJGkl3Pxl+UAAAAASUVORK5CYII=', 'base64');

/** A client form check, sent and processed the way the dashboard does it, without the client UI. */
async function seedClientVideo(request: APIRequestContext, bytes: Buffer, client = email) {
  const messageId = randomUUID();
  const asClient = `impersonate=${encodeURIComponent(client)}`;
  const headers = { Origin: app };
  const start = await request.post(`${app}/api/communication/videos?${asClient}`, { headers, data: { messageId, body: 'Is my knee caving at the bottom?', workoutDate: '2026-09-09', occurrenceId, sizeBytes: bytes.byteLength, durationSeconds: 2 } });
  expect(start.status(), await start.text()).toBe(200);
  const { upload } = await start.json() as { upload: { url: string } };
  const patch = await request.patch(upload.url, { headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' }, data: bytes });
  expect(patch.status()).toBe(204);
  const uploaded = await request.post(`${app}/api/communication/videos/${messageId}/uploaded?${asClient}`, { headers, data: {} });
  expect(uploaded.status(), await uploaded.text()).toBe(200);
  const streamUid = decodeURIComponent(new URL(upload.url).pathname.split('/').at(-1)!);
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(streamUid)}`)).status()).toBe(200);
  const webhookBody = JSON.stringify({ uid: streamUid, modified: new Date().toISOString(), readyToStream: true, status: { state: 'ready' }, meta: { kind: 'client_submission', messageId } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'e2e-stream-webhook-secret').update(`${timestamp}.${webhookBody}`).digest('hex');
  const webhook = await request.post('http://127.0.0.1:4321/api/media/stream/webhook', { data: webhookBody, headers: { 'Content-Type': 'application/json', 'Webhook-Signature': `time=${timestamp},sig1=${signature}` } });
  expect(webhook.status(), await webhook.text()).toBe(200);
  return messageId;
}

/** Stream's download host is unreachable here, so the on-demand archive POST answers "archived"; the copy is already on disk. */
async function answerArchive(page: Page, messageId: string, bytes: Buffer) {
  await page.route(url => new URL(url).pathname === `/api/client-communication/videos/${encodeURIComponent(messageId)}/archive`, route => route.request().method() === 'POST'
    ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'archived', sizeBytes: bytes.byteLength }) })
    : route.fallback());
}

const videoState = (dialog: Locator) => dialog.locator('video').evaluate(element => {
  const video = element as HTMLVideoElement;
  return { time: video.currentTime, rate: video.playbackRate, paused: video.paused, seeking: video.seeking, ready: video.readyState };
});
/** The still as drawn, read after two animation frames so the repaint React schedules after a change has run. */
const canvasPicture = (dialog: Locator) => dialog.locator('canvas').evaluate(async element => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return (element as HTMLCanvasElement).toDataURL();
});

/** Drag across the still between two points given as fractions of its on-screen box. */
async function drag(page: Page, canvas: Locator, from: [number, number], to: [number, number]) {
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  for (let step = 1; step <= 6; step++) {
    await page.mouse.move(box.x + box.width * (from[0] + (to[0] - from[0]) * step / 6), box.y + box.height * (from[1] + (to[1] - from[1]) * step / 6));
  }
  await page.mouse.up();
}

test('Coach grabs frames from a client video at 0.25×, draws on them, keeps the draft across a reload, and sends the flattened stills', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  const plan = { name: 'Markup Client', email, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId, name: exercise, uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const source = await readFile(fixture('markup-source-2s-30fps.webm'));
  const videoMessageId = await seedClientVideo(request, source);
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, `${videoMessageId}.mp4`), source);

  try {
    await answerArchive(page, videoMessageId, source);
    const imageUploads: Request[] = [];
    page.on('request', item => { const url = new URL(item.url()); if (item.method() === 'POST' && url.origin === 'http://127.0.0.1:4321' && url.pathname.startsWith('/test/cloudflare/upload/')) imageUploads.push(item); });

    await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
    await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
    const videoMessage = page.locator('.comm-messages li').filter({ hasText: 'Is my knee caving at the bottom?' });
    await videoMessage.getByRole('button', { name: 'Mark up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: "Mark up Markup Client's video" });
    await expect(dialog).toBeVisible();
    await expect.poll(async () => (await videoState(dialog)).ready, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    // The player reads the same-origin archive copy, never Stream.
    expect(new URL(await dialog.locator('video').getAttribute('src') ?? '', coachOs).pathname).toBe(`/api/client-communication/videos/${videoMessageId}/archive`);

    // Slow it down and step frame by frame. The test pattern is 30 fps.
    await dialog.getByRole('button', { name: '0.25×' }).click();
    expect((await videoState(dialog)).rate).toBe(0.25);
    await dialog.getByRole('button', { name: 'Play', exact: true }).click();
    await expect.poll(async () => (await videoState(dialog)).time).toBeGreaterThan(0.05);
    await dialog.getByRole('button', { name: 'Pause', exact: true }).click();
    await dialog.getByRole('slider', { name: 'Scrub' }).fill('0');
    await expect.poll(async () => { const state = await videoState(dialog); return !state.seeking && state.time; }).toBe(0);
    const time = dialog.getByLabel('Current time');
    for (let press = 0; press < 3; press++) await page.keyboard.press('ArrowRight');
    await expect(time).toHaveText('0:00.11 / 0:02.00');
    await page.keyboard.press('ArrowLeft');
    await expect(time).toHaveText('0:00.08 / 0:02.00');
    expect((await videoState(dialog)).paused).toBe(true);
    await page.screenshot({ path: `${shots}/player-stepped.png` });

    // Grab the frame shown: the still is the video's own 320×240.
    await dialog.getByRole('button', { name: 'Grab frame' }).click();
    const canvas = dialog.locator('canvas');
    await expect(canvas).toHaveAttribute('aria-label', 'Still at 0:00.08. Draw on it.');
    expect(await canvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height])).toEqual([320, 240]);
    const bare = await canvasPicture(dialog);
    // The still is the frame the player shows: drawn again from the paused video, it matches pixel for pixel.
    expect(await dialog.evaluate((element) => {
      const video = element.querySelector('video')!;
      const copy = Object.assign(document.createElement('canvas'), { width: video.videoWidth, height: video.videoHeight });
      copy.getContext('2d')!.drawImage(video, 0, 0);
      return copy.toDataURL();
    })).toBe(bare);

    // Freehand, line, arrow, circle and text, in red, yellow and white.
    await dialog.getByRole('button', { name: 'Freehand', exact: true }).click();
    await drag(page, canvas, [0.1, 0.1], [0.3, 0.25]);
    await dialog.getByRole('button', { name: 'Line', exact: true }).click();
    await drag(page, canvas, [0.1, 0.4], [0.9, 0.4]);
    await dialog.getByRole('button', { name: 'Yellow', exact: true }).click();
    await dialog.getByRole('button', { name: 'Arrow', exact: true }).click();
    await drag(page, canvas, [0.2, 0.8], [0.5, 0.6]);
    await dialog.getByRole('button', { name: 'Red', exact: true }).click();
    await dialog.getByRole('button', { name: 'Circle', exact: true }).click();
    const beforeCircle = await canvasPicture(dialog);
    await drag(page, canvas, [0.6, 0.55], [0.85, 0.85]);
    await expect.poll(() => canvasPicture(dialog)).not.toBe(beforeCircle);
    const withCircle = await canvasPicture(dialog);
    // The canvas repaints after React commits, so each check waits for it.
    await dialog.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(() => canvasPicture(dialog)).toBe(beforeCircle);
    await dialog.getByRole('button', { name: 'Redo', exact: true }).click();
    await expect.poll(() => canvasPicture(dialog)).toBe(withCircle);
    // ⌘Z on the Mac, Ctrl+Z on CI's Linux.
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => canvasPicture(dialog)).toBe(beforeCircle);
    await page.keyboard.press('Shift+ControlOrMeta+z');
    await expect.poll(() => canvasPicture(dialog)).toBe(withCircle);
    await dialog.getByRole('button', { name: 'White', exact: true }).click();
    await dialog.getByRole('button', { name: 'Text', exact: true }).click();
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.15);
    await dialog.getByLabel('Label text').fill('Knee');
    await page.keyboard.press('Enter');
    await expect(dialog.getByLabel('Label text')).toHaveCount(0);
    await expect.poll(() => canvasPicture(dialog)).not.toBe(withCircle);
    const marked = await canvasPicture(dialog);

    // A finger draws too.
    await dialog.getByRole('button', { name: 'Freehand', exact: true }).click();
    const cdp = await page.context().newCDPSession(page);
    const touch = async (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: box.x + box.width * x, y: box.y + box.height * y }] });
    await touch('touchStart', 0.7, 0.1);
    for (const x of [0.75, 0.8, 0.85, 0.9]) await touch('touchMove', x, 0.2);
    await touch('touchEnd', 0, 0);
    await expect.poll(() => canvasPicture(dialog)).not.toBe(marked);
    const firstStill = await canvasPicture(dialog);
    await page.screenshot({ path: `${shots}/still-marked.png` });

    // Up to four stills: the fifth grab is refused.
    for (const step of [1, 2, 3]) {
      await dialog.getByRole('button', { name: 'Video', exact: true }).click();
      for (let press = 0; press < step * 3; press++) await page.keyboard.press('ArrowRight');
      await expect.poll(async () => (await videoState(dialog)).seeking).toBe(false);
      await dialog.getByRole('button', { name: 'Grab frame' }).click();
      await expect(dialog.locator('canvas')).toBeVisible();
    }
    const stills = dialog.getByRole('list', { name: 'Stills' });
    await expect(stills.getByRole('button', { name: /^Still at/ })).toHaveCount(4);
    await dialog.getByRole('button', { name: 'Video', exact: true }).click();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await videoState(dialog)).seeking).toBe(false);
    await dialog.getByRole('button', { name: 'Grab frame' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('A reply carries up to 4 stills. Remove one to grab another.');
    // Keep two: the marked still and the next one.
    const secondLabel = (await stills.getByRole('button', { name: /^Still at/ }).nth(1).getAttribute('aria-label'))!;
    for (const index of [3, 2]) {
      await stills.getByRole('button', { name: /^Still at/ }).nth(index).click();
      await dialog.getByRole('button', { name: 'Remove this still' }).click();
    }
    await expect(stills.getByRole('button', { name: /^Still at/ })).toHaveCount(2);
    await dialog.getByLabel('Reply (optional)').fill('Watch the knee at the bottom.');
    await expect(dialog.getByRole('button', { name: 'Send 2 stills' })).toBeEnabled();

    // A reload mid-markup keeps everything, even a label still being typed on the second still.
    await stills.getByRole('button', { name: secondLabel }).click();
    await expect(canvas).toHaveAttribute('aria-label', `${secondLabel}. Draw on it.`);
    const secondBare = await canvasPicture(dialog);
    await dialog.getByRole('button', { name: 'Text', exact: true }).click();
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.5);
    await dialog.getByLabel('Label text').fill('Hips');
    // Reload only once the draft holds the label still being typed.
    await expect.poll(async () => (await savedDraftLabels(page, videoMessageId)).flat()).toContain('Hips');
    await page.reload();
    await answerArchive(page, videoMessageId, source);
    const waiting = page.getByRole('note').filter({ hasText: 'Unsent mark-up on Markup Squat: 2 stills.' });
    await expect(waiting).toBeVisible();
    await waiting.getByRole('button', { name: 'Resume mark-up' }).click();
    await expect(dialog).toBeVisible();
    await expect(stills.getByRole('button', { name: /^Still at/ })).toHaveCount(2);
    await expect(dialog.getByLabel('Reply (optional)')).toHaveValue('Watch the knee at the bottom.');
    await expect(canvas).toHaveAttribute('aria-label', 'Still at 0:00.08. Draw on it.');
    await expect.poll(() => canvasPicture(dialog)).toBe(firstStill);
    await page.screenshot({ path: `${shots}/resumed-after-reload.png` });
    await stills.getByRole('button', { name: secondLabel }).click();
    await expect.poll(() => canvasPicture(dialog)).not.toBe(secondBare);
    await expect(dialog.getByLabel('Label text')).toHaveCount(0);

    // Send: one reply, two JPEG stills at the video's size, each recording its source video and frame time.
    const started = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication/images');
    await dialog.getByRole('button', { name: 'Send 2 stills' }).click();
    const startResponse = await started;
    expect(startResponse.status(), await startResponse.text()).toBe(200);
    const sent = startResponse.request().postDataJSON() as { body: string; conversationId: string; images: { contentType: string; width: number; height: number; sourceVideoMessageId: string; sourceTimeMs: number }[] };
    expect(sent.body).toBe('Watch the knee at the bottom.');
    expect(sent.images).toHaveLength(2);
    for (const image of sent.images) expect(image).toMatchObject({ contentType: 'image/jpeg', width: 320, height: 240, sourceVideoMessageId: videoMessageId });
    expect(sent.images[0].sourceTimeMs).toBe(83);
    expect(sent.images[1].sourceTimeMs).toBeGreaterThan(83);
    const stored = await startResponse.json() as { message: { id: string; images: { source: { video_message_id: string; time_ms: number } | null }[] } };
    expect(stored.message.images.map(image => image.source)).toEqual(sent.images.map(image => ({ video_message_id: videoMessageId, time_ms: image.sourceTimeMs })));
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
    expect(imageUploads).toHaveLength(2);

    // The first upload is the marked still, flattened: where the marks changed the frame, the sent JPEG follows the marks.
    const multipart = imageUploads[0].postDataBuffer()!;
    const jpeg = multipart.subarray(multipart.indexOf(Buffer.from([0xff, 0xd8, 0xff])), multipart.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2);
    const flattened = await page.evaluate(async ({ jpeg, firstStill, bare }) => {
      const pixels = async (url: string) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
        const context = canvas.getContext('2d')!;
        context.drawImage(bitmap, 0, 0);
        return { size: [bitmap.width, bitmap.height], data: context.getImageData(0, 0, bitmap.width, bitmap.height).data };
      };
      const [sentStill, marked, plain] = await Promise.all([pixels(`data:image/jpeg;base64,${jpeg}`), pixels(firstStill), pixels(bare)]);
      const gap = (a: Uint8ClampedArray, b: Uint8ClampedArray, index: number) => Math.abs(a[index] - b[index]) + Math.abs(a[index + 1] - b[index + 1]) + Math.abs(a[index + 2] - b[index + 2]);
      let changed = 0, followsMarks = 0;
      for (let index = 0; index < marked.data.length; index += 4) {
        if (gap(marked.data, plain.data, index) < 200) continue;
        changed++;
        if (gap(sentStill.data, marked.data, index) < gap(sentStill.data, plain.data, index)) followsMarks++;
      }
      return { size: sentStill.size, changed, share: followsMarks / Math.max(1, changed) };
    }, { jpeg: jpeg.toString('base64'), firstStill, bare });
    expect(flattened.size).toEqual([320, 240]);
    expect(flattened.changed).toBeGreaterThan(500);
    expect(flattened.share).toBeGreaterThan(0.85);

    // Sent clears the draft: after a reload nothing is waiting and the video offers a fresh markup.
    await page.reload();
    await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
    await expect(videoMessage.getByRole('button', { name: 'Mark up', exact: true })).toBeVisible();
    await expect(page.getByRole('note').filter({ hasText: 'Unsent mark-up' })).toHaveCount(0);
    await expect(page.locator('.comm-messages li').filter({ hasText: 'Watch the knee at the bottom.' }).locator('.comm-images-2')).toBeVisible();

    // Discard clears it too.
    await answerArchive(page, videoMessageId, source);
    await videoMessage.getByRole('button', { name: 'Mark up', exact: true }).click();
    await expect.poll(async () => (await videoState(dialog)).ready, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    await dialog.getByRole('button', { name: 'Grab frame' }).click();
    await expect(canvas).toBeVisible();
    page.once('dialog', confirm => void confirm.accept());
    await dialog.getByRole('button', { name: 'Discard mark-up' }).click();
    await expect(dialog).toHaveCount(0);
    await page.reload();
    await expect(page.getByLabel('Message Markup Client', { exact: true })).toBeVisible();
    await expect(page.getByRole('note').filter({ hasText: 'Unsent mark-up' })).toHaveCount(0);

    // The client receives the stills as images on the reply.
    const clientContext = await browser.newContext({ ...devices['iPhone 12 Pro'] });
    const client = await clientContext.newPage();
    await client.route('https://imagedelivery.net/**', route => route.fulfill({ contentType: 'image/png', body: PNG }));
    await client.route('**/cdn-cgi/image/**', route => route.fulfill({ contentType: 'image/png', body: PNG }));
    await client.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(email)}`);
    await client.getByRole('button', { name: new RegExp(exercise) }).first().click();
    const reply = client.locator('.comm-messages li').filter({ hasText: 'Watch the knee at the bottom.' });
    await expect(reply.locator('.comm-images-2 img')).toHaveCount(2);
    await client.screenshot({ path: `${shots}/client-thread.png`, fullPage: true });
    await clientContext.close();
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
  }
});

test('Coach moves through a rep with jumps, a loop, the scrub bar and shortcuts', async ({ page, request }) => {
  test.setTimeout(150_000);
  const client = `e2e-frame-playback-${randomUUID().slice(0, 8)}@example.com`;
  const source = await readFile(fixture('markup-source-2s-30fps.webm'));
  const plan = { name: 'Playback Client', email: client, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId, name: exercise, uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: client, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const videoMessageId = await seedClientVideo(request, source, client);
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', client);
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, `${videoMessageId}.mp4`), source);
  try {
    await answerArchive(page, videoMessageId, source);
    await page.goto(`${coachOs}/builder/${encodeURIComponent(client)}?view=messages`);
    await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
    await page.locator('.comm-messages li').filter({ hasText: 'Is my knee caving at the bottom?' }).getByRole('button', { name: 'Mark up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: "Mark up Playback Client's video" });
    await expect.poll(async () => (await videoState(dialog)).ready, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    const time = dialog.getByLabel('Current time');
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const settled = () => expect.poll(async () => (await videoState(dialog)).seeking).toBe(false);
    const rate = async () => (await videoState(dialog)).rate;
    const paused = async () => (await videoState(dialog)).paused;

    // On the last frame Chrome reports either its middle or the video's length.
    const atEnd = /^0:0(1\.98|2\.00) \/ 0:02\.00$/;
    // Jumps are whole frames, and stop on the first and last frames.
    await button('Forward half a second').click();
    await expect(time).toHaveText('0:00.51 / 0:02.00');
    await page.keyboard.press('Shift+ArrowRight');
    await expect(time).toHaveText('0:01.01 / 0:02.00');
    await page.keyboard.press('l');
    await expect(time).toHaveText(atEnd);
    await button('Forward 2 seconds').click();
    await settled();
    await expect(time).toHaveText(atEnd);
    await page.keyboard.press('Shift+ArrowLeft');
    await expect(time).toHaveText('0:01.48 / 0:02.00');
    await button('Back 2 seconds').click();
    await expect(time).toHaveText('0:00.00 / 0:02.00');
    await page.keyboard.press('j');
    await settled();
    await expect(time).toHaveText('0:00.00 / 0:02.00');

    // Held, an arrow keeps stepping, one frame a repeat. A held Space plays once.
    for (let repeat = 0; repeat < 10; repeat++) await page.keyboard.down('ArrowRight');
    await page.keyboard.up('ArrowRight');
    await expect(time).toHaveText('0:00.35 / 0:02.00');
    await settled();
    for (let repeat = 0; repeat < 4; repeat++) await page.keyboard.down(' ');
    await page.keyboard.up(' ');
    expect(await paused()).toBe(false);
    await page.keyboard.press('k');
    expect(await paused()).toBe(true);

    // Speed stops at each end.
    for (let press = 0; press < 4; press++) await page.keyboard.press('[');
    expect(await rate()).toBe(0.1);
    for (let press = 0; press < 6; press++) await page.keyboard.press(']');
    expect(await rate()).toBe(2);
    // Space plays even with a button just clicked, and does not click it again. A button reached with Tab keeps Space.
    await button('0.1×').click();
    await page.keyboard.press(']');
    await page.keyboard.press(' ');
    await expect.poll(paused).toBe(false);
    expect(await rate()).toBe(0.25);
    await page.keyboard.press(' ');
    await expect.poll(paused).toBe(true);
    await button('0.1×').click();
    await page.keyboard.press('Tab');
    await expect(button('0.25×')).toBeFocused();
    await page.keyboard.press(' ');
    expect(await rate()).toBe(0.25);
    expect(await paused()).toBe(true);

    // Loop frames 15 to 20 at 0.1×: nothing outside the loop is shown, and it goes back from its last frame.
    await dialog.getByRole('slider', { name: 'Scrub' }).fill('0');
    await settled();
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('i');
    for (let press = 0; press < 5; press++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('o');
    await expect(button('Loop')).toHaveAttribute('aria-pressed', 'true');
    await button('0.1×').click();
    // Played from before the loop, it starts at the loop's start.
    await dialog.getByRole('slider', { name: 'Scrub' }).fill('0');
    await settled();
    const recording = await dialog.locator('video').evaluateHandle((element) => {
      const video = element as HTMLVideoElement;
      const frames: number[] = [];
      let resolve: (frames: number[]) => void;
      const done = new Promise<number[]>((settle) => { resolve = settle; });
      const onFrame = (_now: number, meta: VideoFrameCallbackMetadata) => {
        frames.push(Math.round(meta.mediaTime * 30));
        if (frames.length < 15) video.requestVideoFrameCallback(onFrame); else resolve(frames);
      };
      // The frame at 0 may be reported again before the seek to the loop.
      video.addEventListener('seeked', () => video.requestVideoFrameCallback(onFrame), { once: true });
      return { done };
    });
    await page.keyboard.press('k');
    const shown = await recording.evaluate(({ done }) => done);
    expect(Math.min(...shown), shown.join()).toBeGreaterThanOrEqual(15);
    expect(Math.max(...shown), shown.join()).toBe(20);
    const wrapped = shown.filter((_frame, index) => shown[index + 1] < shown[index]);
    expect(wrapped.length, shown.join()).toBeGreaterThanOrEqual(2);
    expect([...new Set(wrapped)], shown.join()).toEqual([20]);
    // A jump out of the playing loop lands on its start.
    await page.keyboard.press('j');
    await settled();
    expect((await videoState(dialog)).time).toBeGreaterThanOrEqual(0.5);
    expect((await videoState(dialog)).time).toBeLessThan(0.7);
    expect(await paused()).toBe(false);
    await page.keyboard.press('Shift+O');
    await expect(time).toHaveText('0:00.68 / 0:02.00');
    expect(await paused()).toBe(true);
    // Off, the video plays on past the loop, to its end.
    await page.keyboard.press('p');
    await button('2×').click();
    await page.keyboard.press('k');
    await expect(time).toHaveText('0:02.00 / 0:02.00');
    expect(await paused()).toBe(true);
    // On with no end set, it comes round from the end of the video too.
    await dialog.getByRole('slider', { name: 'Scrub' }).fill('1.5');
    await page.keyboard.press('i');
    await page.keyboard.press('p');
    await expect(button('Loop')).toHaveAttribute('aria-pressed', 'true');
    // Going to the end while paused shows the last frame and stays there.
    await page.keyboard.press('Shift+O');
    await expect(time).toHaveText(atEnd);
    await page.waitForTimeout(300);
    expect(await paused()).toBe(true);
    await page.keyboard.press('k');
    await page.waitForTimeout(1000);
    expect(await paused()).toBe(false);
    expect((await videoState(dialog)).time).toBeGreaterThanOrEqual(1.5);
    await page.keyboard.press('k');
    await page.keyboard.press('p');

    // Dragging the scrub bar shows frames on the way, and a playing video waits for the drag to end.
    await button('0.25×').click();
    await dialog.getByRole('slider', { name: 'Scrub' }).fill('0');
    await settled();
    await dialog.locator('video').evaluate(element => {
      const video = element as HTMLVideoElement & { seen: number[] };
      video.seen = [];
      video.addEventListener('seeked', () => video.seen.push(video.currentTime));
    });
    await page.keyboard.press('k');
    const bar = (await dialog.getByRole('slider', { name: 'Scrub' }).boundingBox())!;
    await page.mouse.move(bar.x + bar.width * 0.2, bar.y + bar.height / 2);
    await page.mouse.down();
    expect(await paused()).toBe(true);
    for (let move = 1; move <= 12; move++) {
      await page.mouse.move(bar.x + bar.width * (0.2 + move * 0.05), bar.y + bar.height / 2);
      await page.waitForTimeout(40);
    }
    await expect.poll(async () => Math.abs((await videoState(dialog)).time - 1.6)).toBeLessThan(0.05);
    expect(await dialog.locator('video').evaluate(element => (element as HTMLVideoElement & { seen: number[] }).seen.filter(at => at > 0.45 && at < 1.55).length)).toBeGreaterThan(3);
    await page.mouse.up();
    await expect.poll(paused).toBe(false);
    await page.keyboard.press('k');

    // Grab, choose tools, walk the stills, and go back to the video.
    await settled();
    await page.keyboard.press('g');
    const canvas = dialog.locator('canvas');
    await expect(canvas).toBeVisible();
    await page.keyboard.press('1');
    await expect(button('Freehand')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('v');
    await expect(canvas).toHaveCount(0);
    await page.keyboard.press('Shift+ArrowLeft');
    await settled();
    await page.keyboard.press('g');
    const stills = dialog.getByRole('list', { name: 'Stills' }).getByRole('button', { name: /^Still at/ });
    await expect(stills.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('ArrowDown');
    await expect(stills.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('ArrowUp');
    await expect(stills.nth(0)).toHaveAttribute('aria-pressed', 'true');
    // A stroke being drawn is kept while its still stays open, and does not land on another one.
    const surface = (await canvas.boundingBox())!;
    await page.mouse.move(surface.x + 40, surface.y + 40);
    await page.mouse.down();
    await page.mouse.move(surface.x + 120, surface.y + 90);
    await page.keyboard.press('ArrowUp');
    await page.mouse.up();
    await expect(button('Clear')).toBeEnabled();
    await page.mouse.move(surface.x + 40, surface.y + 40);
    await page.mouse.down();
    await page.mouse.move(surface.x + 120, surface.y + 90);
    await page.keyboard.press('ArrowDown');
    await expect(stills.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await page.mouse.up();
    await expect(button('Clear')).toBeDisabled();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('v');
    // A still opened in the middle of a drag leaves the video paused.
    await page.keyboard.press('k');
    await expect.poll(paused).toBe(false);
    await page.mouse.move(bar.x + bar.width * 0.3, bar.y + bar.height / 2);
    await page.mouse.down();
    await page.keyboard.press('ArrowDown');
    await expect(canvas).toBeVisible();
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await paused()).toBe(true);
    await page.keyboard.press('v');
    await expect(dialog.locator('.comm-markup-tick')).toHaveCount(2);
    await page.screenshot({ path: `${shots}/player-loop.png` });

    // Nothing fires while typing in the reply, or with Ctrl held.
    const before = await time.textContent();
    const reply = dialog.getByLabel('Reply (optional)');
    await reply.pressSequentially('jl kgv[]p?1 io');
    await expect(reply).toHaveValue('jl kgv[]p?1 io');
    await button('Loop').focus();
    await page.keyboard.press('Control+ArrowRight');
    await page.keyboard.press('Alt+p');
    await expect(time).toHaveText(before!);
    await expect(button('Loop')).toHaveAttribute('aria-pressed', 'false');
    expect(await paused()).toBe(true);
    await expect(stills).toHaveCount(2);

    // ? lists the shortcuts and holds them back; ? or Esc closes only the list.
    const help = page.getByRole('dialog', { name: 'Mark up shortcuts' });
    await page.keyboard.press('?');
    await expect(help).toBeVisible();
    await page.keyboard.press('l');
    await expect(time).toHaveText(before!);
    await page.screenshot({ path: `${shots}/shortcuts.png` });
    await page.keyboard.press('?');
    await expect(help).toHaveCount(0);
    await page.keyboard.press('?');
    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);
    await expect(dialog).toBeVisible();
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
  }
});

test('Coach measures angles by mouse and touch, adjusts marks, compares two stills, and sends what he sees', async ({ page, request }) => {
  test.setTimeout(150_000);
  const client = `e2e-frame-angles-${randomUUID().slice(0, 8)}@example.com`;
  const source = await readFile(fixture('markup-source-2s-30fps.webm'));
  const plan = { name: 'Angle Client', email: client, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId, name: exercise, uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: client, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const videoMessageId = await seedClientVideo(request, source, client);
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', client);
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, `${videoMessageId}.mp4`), source);
  try {
    await answerArchive(page, videoMessageId, source);
    const imageUploads: Request[] = [];
    page.on('request', item => { const url = new URL(item.url()); if (item.method() === 'POST' && url.origin === 'http://127.0.0.1:4321' && url.pathname.startsWith('/test/cloudflare/upload/')) imageUploads.push(item); });
    await page.goto(`${coachOs}/builder/${encodeURIComponent(client)}?view=messages`);
    await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
    await page.locator('.comm-messages li').filter({ hasText: 'Is my knee caving at the bottom?' }).getByRole('button', { name: 'Mark up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: "Mark up Angle Client's video" });
    await expect.poll(async () => (await videoState(dialog)).ready, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const canvas = dialog.locator('canvas');
    const readout = dialog.locator('.comm-markup-angles');
    const cdp = await page.context().newCDPSession(page);
    /** A point of the still, in its own 320×240 pixels, on screen. */
    const onScreen = async (x: number, y: number) => {
      const box = (await canvas.boundingBox())!;
      const [width, height] = await canvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height]);
      return { x: box.x + x * box.width / width, y: box.y + y * box.height / height };
    };
    const click = async (x: number, y: number) => { const at = await onScreen(x, y); await page.mouse.click(at.x, at.y); };
    const dragTo = async (from: [number, number], to: [number, number]) => {
      const [start, end] = [await onScreen(...from), await onScreen(...to)];
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move((start.x + end.x) / 2, (start.y + end.y) / 2);
      await page.mouse.move(end.x, end.y);
      await page.mouse.up();
    };
    const finger = async (...points: [number, number][]) => {
      const [first, ...rest] = await Promise.all(points.map(point => onScreen(...point)));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [first] });
      for (const point of rest) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
      // Held still before it lifts, so Chrome starts no fling that would swallow the next tap.
      if (rest.length) { await page.waitForTimeout(150); await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [rest.at(-1)!] }); }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    const pixel = (x: number, y: number) => canvas.evaluate(async (element, [x, y]) => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return Array.from((element as HTMLCanvasElement).getContext('2d')!.getImageData(x, y, 1, 1).data.slice(0, 3));
    }, [x, y]);
    const isRed = ([r, g, b]: number[]) => r > 200 && g < 110 && b < 110;
    const shapes = async (still = 0) => (await savedDraftShapes(page, videoMessageId))[still] ?? [];

    // By mouse: hip, knee, ankle. Undo takes back a point, then Esc the rest, before the mark-up would close.
    await button('Grab frame').click();
    await expect(canvas).toBeVisible();
    await button('Red').click();
    await page.keyboard.press('7');
    await expect(button('Angle')).toHaveAttribute('aria-pressed', 'true');
    await click(160, 40);
    await click(160, 120);
    await page.keyboard.press('ControlOrMeta+z');
    await click(160, 100);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(button('Undo')).toBeDisabled();
    await click(160, 40);
    await click(160, 120);
    await expect(readout).toHaveCount(0);
    await click(240, 120);
    await expect(readout).toContainText('Angle in the picture: 90°.');
    await expect(readout).toContainText('It depends on where the camera was.');
    // Placed, it is done with the mouse.
    const placed = await canvasPicture(dialog);
    const away = await onScreen(60, 60);
    await page.mouse.move(away.x, away.y);
    expect(await canvasPicture(dialog)).toBe(placed);
    // Any point can be dragged as soon as it is placed.
    await dragTo([240, 120], [240, 200]);
    await expect(readout).toContainText('135°');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(readout).toContainText('90°');
    await page.keyboard.press('Shift+ControlOrMeta+z');
    await expect(readout).toContainText('135°');

    // By touch: Select, tap the angle, and drag its point back up.
    await button('Select').tap();
    await finger([200, 160]);
    await expect(button('Delete')).toBeEnabled();
    await finger([240, 200], [240, 160], [240, 120]);
    await expect(readout).toContainText('90°');
    await page.screenshot({ path: `${shots}/angle.png` });
    // A finger places one too, and Delete removes it.
    await button('Angle').tap();
    await page.keyboard.press('Escape');
    for (const point of [[40, 200], [80, 200], [80, 160]] as [number, number][]) await finger(point);
    await expect(readout).toContainText('Angles in the picture: 90°, 90°.');
    await button('Delete').tap();
    await expect(readout).toContainText('Angle in the picture: 90°.');

    // Shift keeps a line level. Moved with Select, it leaves where it was, and Delete removes it.
    await button('Line').click();
    await page.keyboard.down('Shift');
    await dragTo([20, 200], [120, 214]);
    await page.keyboard.up('Shift');
    await expect.poll(async () => isRed(await pixel(110, 200))).toBe(true);
    await button('Select').click();
    await dragTo([70, 200], [70, 220]);
    // Read left of the note at the bottom, which is wider in some fonts.
    await expect.poll(async () => isRed(await pixel(40, 220))).toBe(true);
    expect(isRed(await pixel(70, 200))).toBe(false);
    // A finger that lands while the mouse holds a mark does not take it over.
    const held = await onScreen(70, 220);
    await page.mouse.move(held.x, held.y);
    await page.mouse.down();
    await finger([200, 200], [220, 150]);
    await page.mouse.up();
    expect(isRed(await pixel(40, 220))).toBe(true);
    // A click only selects, even with Shift: it adds nothing to undo.
    const middle = await onScreen(100, 220);
    await page.mouse.move(middle.x, middle.y);
    await page.mouse.down();
    await page.keyboard.press('Shift');
    await page.mouse.up();
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(async () => isRed(await pixel(70, 200))).toBe(true);
    await click(70, 200);
    await page.keyboard.press('Delete');
    await expect.poll(async () => isRed(await pixel(70, 200))).toBe(false);

    // A spotlight dims the picture outside it and leaves the inside as it was.
    const [inside, outside] = [await pixel(200, 80), await pixel(30, 100)];
    await button('Spotlight').click();
    await dragTo([110, 20], [290, 180]);
    await expect.poll(async () => (await pixel(30, 100)).reduce((a, b) => a + b)).toBeLessThan(outside.reduce((a, b) => a + b) * 0.6);
    expect(await pixel(200, 80)).toEqual(inside);

    // A reload keeps the angle, and it can still be adjusted.
    await expect.poll(async () => (await shapes()).map(shape => shape.tool)).toEqual(['angle', 'spotlight']);
    const picture = await canvasPicture(dialog);
    await page.reload();
    await answerArchive(page, videoMessageId, source);
    await page.getByRole('button', { name: 'Resume mark-up' }).click();
    await expect(readout).toContainText('90°');
    await expect.poll(() => canvasPicture(dialog)).toBe(picture);
    await button('Select').click();
    await click(160, 80);
    await dragTo([240, 120], [240, 40]);
    await expect(readout).toContainText('45°');

    // A second still at another angle, then the two compared: both values and the difference, in either layout.
    await button('Video').click();
    await expect.poll(async () => (await videoState(dialog)).ready, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    await button('Forward half a second').click();
    await expect.poll(async () => (await videoState(dialog)).seeking).toBe(false);
    await button('Grab frame').click();
    await expect(canvas).toBeVisible();
    await button('Angle').click();
    for (const point of [[60, 120], [160, 120], [160, 40]] as [number, number][]) await click(...point);
    await expect(readout).toContainText('90°');
    await button('Compare with…').click();
    // Its loading line leaves once the library answers, which moves the still.
    await expect(dialog.getByText('Finding library stills…')).toHaveCount(0);
    // The pictures are slow to come together. A point moved meanwhile is kept, and so is a label still being typed, on its own picture.
    await page.evaluate(() => {
      const make = window.createImageBitmap.bind(window) as (source: ImageBitmapSource) => Promise<ImageBitmap>;
      window.createImageBitmap = (async (source: ImageBitmapSource) => { await new Promise(resolve => setTimeout(resolve, 800)); return make(source); }) as typeof window.createImageBitmap;
    });
    await dialog.getByRole('group', { name: 'Compare with' }).getByRole('button', { name: /^Still at/ }).click();
    await button('Select').click();
    await click(110, 120);
    await dragTo([160, 40], [240, 40]);
    await expect(readout).toContainText('Angle in the picture: 135°.');
    await button('Text').click();
    await click(20, 60);
    await dialog.getByLabel('Label text').fill('Hip');
    await expect(readout).toContainText('Angles in the pictures: 45° and 135°. Difference: 90°.');
    await expect(dialog.getByLabel('Label text')).toHaveCount(0);
    await expect.poll(async () => (await shapes()).find(shape => shape.text === 'Hip')?.at).toEqual({ x: 20, y: 303 });
    // Two frames of one video: nothing to warn about.
    await expect(readout.locator('strong')).toHaveCount(0);
    await button('Side by side').click();
    await expect.poll(() => canvas.evaluate(element => (element as HTMLCanvasElement).width)).toBe(642);
    await expect(readout).toContainText('Difference: 90°.');
    // The second picture's angle is still in hand's reach in its new place.
    await button('Select').click();
    await click(322 + 110, 120);
    await dragTo([322 + 60, 120], [322 + 80, 200]);
    await expect(readout).toContainText('45° and 180°. Difference: 135°.');
    await page.screenshot({ path: `${shots}/angles-compared.png` });
    await page.keyboard.press('Escape');
    const seen = await canvasPicture(dialog);

    // The client gets what the coach sees, without the handles.
    await button('Send still').click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
    const multipart = imageUploads[0].postDataBuffer()!;
    const jpeg = multipart.subarray(multipart.indexOf(Buffer.from([0xff, 0xd8, 0xff])), multipart.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2);
    await writeFile(`${shots}/angles-sent.jpg`, jpeg);
    const gap = await page.evaluate(async (urls) => {
      const [sent, seen] = await Promise.all(urls.map(async (url) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        const context = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height }).getContext('2d')!;
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      }));
      // The first angle's red degrees, over blue and yellow at the bottom left of its middle point.
      const degrees = (data: Uint8ClampedArray) => {
        let red = 0;
        for (let y = 125; y < 160; y++) for (let x = 125; x < 170; x++) { const index = (y * 642 + x) * 4; if (data[index] > 170 && data[index + 1] < 120 && data[index + 2] < 120) red++; }
        return red;
      };
      return { overall: sent.reduce((sum, value, index) => sum + Math.abs(value - seen[index]), 0) / sent.length, sent: degrees(sent), seen: degrees(seen) };
    }, [`data:image/jpeg;base64,${jpeg.toString('base64')}`, seen]);
    expect(gap.overall).toBeLessThan(6);
    expect(gap.seen).toBeGreaterThan(80);
    expect(gap.sent / gap.seen).toBeGreaterThan(0.6);
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
  }
});
