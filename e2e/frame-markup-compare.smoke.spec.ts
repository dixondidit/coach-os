import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { APIRequestContext, Locator, Page, Request } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';
import { savedDraftLabels } from './support/markup-draft';

// Issue #293: in Coach OS frame markup, Coach puts two pictures together as one
// compare still: rep 1 beside rep 8 of the client's video, or a frame beside
// the Exercise's library demo still. He draws across it, switches between side
// by side and stacked, reloads, and sends it as one image of the reply. The
// client's video is seeded as in frame-markup.smoke.spec.ts.

test.use({ viewport: { width: 1280, height: 900 } });

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const email = `e2e-frame-compare-${randomUUID().slice(0, 8)}@example.com`;
const occurrenceId = 'occurrence:compare-squat';
const exercise = 'Compare Squat';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const shots = 'test-results/frame-markup-compare';

async function seedClientVideo(request: APIRequestContext, bytes: Buffer) {
  const messageId = randomUUID();
  const asClient = `impersonate=${encodeURIComponent(email)}`;
  const headers = { Origin: app };
  const start = await request.post(`${app}/api/communication/videos?${asClient}`, { headers, data: { messageId, body: 'Rep 1 or rep 8, which looks better?', workoutDate: '2026-09-09', occurrenceId, sizeBytes: bytes.byteLength, durationSeconds: 2 } });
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

/**
 * Cloudflare Images is unreachable here, so the library demo still is a
 * portrait 180×320 PNG with a green top half, served as Coach OS's route would.
 */
async function answerDemoStill(page: Page, asked: URL[]) {
  const png = Buffer.from((await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 180, height: 320 });
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#20c040'; context.fillRect(0, 0, 180, 160);
    context.fillStyle = '#2040c0'; context.fillRect(0, 160, 180, 160);
    return canvas.toDataURL('image/png');
  })).split(',')[1], 'base64');
  await page.route(url => new URL(url).pathname === '/api/client-communication/demo-still', route => {
    asked.push(new URL(route.request().url()));
    return route.fulfill({ contentType: 'image/png', body: png, headers: { 'Cache-Control': 'private, no-store' } });
  });
}

const videoState = (dialog: Locator) => dialog.locator('video').evaluate(element => {
  const video = element as HTMLVideoElement;
  return { time: video.currentTime, seeking: video.seeking, ready: video.readyState };
});
const canvasPicture = (dialog: Locator) => dialog.locator('canvas').evaluate(async element => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return (element as HTMLCanvasElement).toDataURL();
});
const canvasSize = (dialog: Locator) => dialog.locator('canvas').evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height]);
/** The colour of one pixel of the still. */
const pixelAt = (dialog: Locator, x: number, y: number) => dialog.locator('canvas').evaluate(async (element, [x, y]) => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return Array.from((element as HTMLCanvasElement).getContext('2d')!.getImageData(x, y, 1, 1).data.slice(0, 3));
}, [x, y]);

async function drag(page: Page, canvas: Locator, from: [number, number], to: [number, number]) {
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  for (let step = 1; step <= 6; step++) {
    await page.mouse.move(box.x + box.width * (from[0] + (to[0] - from[0]) * step / 6), box.y + box.height * (from[1] + (to[1] - from[1]) * step / 6));
  }
  await page.mouse.up();
}

async function grabAt(page: Page, dialog: Locator, frames: number) {
  await dialog.getByRole('button', { name: 'Video', exact: true }).click();
  await dialog.getByRole('slider', { name: 'Scrub' }).fill('0');
  await expect.poll(async () => { const state = await videoState(dialog); return !state.seeking && state.time; }).toBe(0);
  for (let press = 0; press < frames; press++) await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await videoState(dialog)).seeking).toBe(false);
  await dialog.getByRole('button', { name: 'Grab frame' }).click();
  await expect(dialog.locator('canvas')).toBeVisible();
}

test('Coach compares two frames, and a frame with the library demo still, draws across each, reloads, and sends each as one image', async ({ page, request }) => {
  test.setTimeout(150_000);
  const plan = { name: 'Compare Client', email, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId, name: exercise, uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const source = await readFile(path.join('e2e', 'fixtures', 'markup-source-2s-30fps.webm'));
  const videoMessageId = await seedClientVideo(request, source);
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, `${videoMessageId}.mp4`), source);

  try {
    // Coach OS's own route reads the client's workout through the Worker: this
    // prescription has no library media, so it answers that there is no still.
    const route = await request.get(`${coachOs}/api/client-communication/demo-still?email=${encodeURIComponent(email)}&workoutDate=2026-09-09&occurrenceId=${encodeURIComponent(occurrenceId)}&exercise=${encodeURIComponent(exercise)}`);
    expect(route.status(), await route.text()).toBe(404);
    expect(await route.json()).toEqual({ error: 'This exercise has no library demo still.' });

    await answerArchive(page, videoMessageId, source);
    const imageUploads: Request[] = [];
    page.on('request', item => { const url = new URL(item.url()); if (item.method() === 'POST' && url.origin === 'http://127.0.0.1:4321' && url.pathname.startsWith('/test/cloudflare/upload/')) imageUploads.push(item); });
    await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
    const demoAsks: URL[] = [];
    await answerDemoStill(page, demoAsks);
    await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
    await page.locator('.comm-messages li').filter({ hasText: 'Rep 1 or rep 8' }).getByRole('button', { name: 'Mark up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: "Mark up Compare Client's video" });
    await expect.poll(async () => (await videoState(dialog)).ready, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    const canvas = dialog.locator('canvas');
    const stills = dialog.getByRole('list', { name: 'Stills' });

    // "Rep 1" at 0:00.08, circled (its left edge crosses pixel 64,96); "rep 8" at 0:01.01.
    await grabAt(page, dialog, 2);
    await expect(canvas).toHaveAttribute('aria-label', 'Still at 0:00.08. Draw on it.');
    const bare = await pixelAt(dialog, 64, 96);
    await dialog.getByRole('button', { name: 'Circle', exact: true }).click();
    await drag(page, canvas, [0.2, 0.2], [0.5, 0.6]);
    await expect(dialog.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
    const circled = await pixelAt(dialog, 64, 96);
    expect(circled).not.toEqual(bare);
    await grabAt(page, dialog, 30);
    await expect(stills.getByRole('button', { name: /^Still at/ })).toHaveCount(2);

    // Compare the later still with the earlier one: one compare still, earlier frame first. 320×240 frames stack.
    await dialog.getByRole('button', { name: 'Compare with…' }).click();
    const picker = dialog.getByRole('group', { name: 'Compare with' });
    await expect(picker.getByRole('button', { name: `${exercise} demo` })).toBeVisible();
    await page.screenshot({ path: `${shots}/compare-picker.png` });
    await picker.getByRole('button', { name: 'Still at 0:00.08' }).click();
    await expect(stills.getByRole('button', { name: /^Still at/ })).toHaveCount(0);
    const pairLabel = 'Compare: Still at 0:00.08 and Still at 0:01.01';
    const pair = stills.getByRole('button', { name: pairLabel, exact: true });
    await expect(pair).toHaveCount(1);
    await expect(pair).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByRole('button', { name: 'Stacked' })).toHaveAttribute('aria-pressed', 'true');
    expect(await canvasSize(dialog)).toEqual([320, 483]);
    // The circle came with the earlier frame into the top panel.
    expect(await pixelAt(dialog, 64, 96)).toEqual(circled);
    // An arrow across both panels, then side by side: the marks move with their panels.
    await dialog.getByRole('button', { name: 'Arrow', exact: true }).click();
    await drag(page, canvas, [0.7, 0.2], [0.7, 0.8]);
    const stacked = await canvasPicture(dialog);
    await dialog.getByRole('button', { name: 'Side by side' }).click();
    await expect.poll(() => canvasSize(dialog)).toEqual([642, 240]);
    expect(await pixelAt(dialog, 64, 96)).toEqual(circled);
    await page.screenshot({ path: `${shots}/two-frames-side-by-side.png` });
    await dialog.getByRole('button', { name: 'Stacked' }).click();
    await expect.poll(() => canvasPicture(dialog)).toBe(stacked);
    await page.screenshot({ path: `${shots}/two-frames-stacked.png` });

    // A frame beside the library demo still: the portrait demo puts them side by side at the frame's 240 px height.
    await grabAt(page, dialog, 15);
    await dialog.getByRole('button', { name: 'Compare with…' }).click();
    await expect(picker.getByRole('button', { name: /^Compare:/ })).toHaveCount(0);
    await picker.getByRole('button', { name: `${exercise} demo` }).click();
    const withDemo = stills.getByRole('button', { name: 'Compare: Still at 0:00.51 and Compare Squat demo', exact: true });
    await expect(withDemo).toHaveAttribute('aria-pressed', 'true');
    await expect(dialog.getByRole('button', { name: 'Side by side' })).toHaveAttribute('aria-pressed', 'true');
    expect(await canvasSize(dialog)).toEqual([457, 240]);
    // The demo is the right panel, shrunk to 135×240: green above, blue below.
    expect(await pixelAt(dialog, 400, 48)).toEqual([32, 192, 64]);
    expect(await pixelAt(dialog, 400, 192)).toEqual([32, 64, 192]);
    expect(demoAsks).toHaveLength(1);
    expect(Object.fromEntries(demoAsks[0].searchParams)).toEqual({ email, workoutDate: '2026-09-09', occurrenceId, exercise });
    // An angle in each picture: Coach is told the demo's camera was not the client's.
    const box = (await canvas.boundingBox())!;
    await dialog.getByRole('button', { name: 'Angle', exact: true }).click();
    for (const left of [0.1, 0.75]) for (const [x, y] of [[0, 0.3], [0.1, 0.3], [0.1, 0.6]]) await page.mouse.click(box.x + box.width * (left + x), box.y + box.height * y);
    await expect(dialog.locator('.comm-markup-angles')).toContainText('Difference: 0°. These angles may not be comparable: the demo was seen from another camera.');
    await page.screenshot({ path: `${shots}/angles-with-demo.png` });
    for (let press = 0; press < 2; press++) await page.keyboard.press('ControlOrMeta+z');
    await expect(dialog.locator('.comm-markup-angles')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Text', exact: true }).click();
    await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.5);
    await dialog.getByLabel('Label text').fill('Hips');
    await page.keyboard.press('Enter');
    await expect(dialog.getByLabel('Label text')).toHaveCount(0);
    const demoPicture = await canvasPicture(dialog);
    await page.screenshot({ path: `${shots}/frame-and-demo.png` });

    // A reload keeps both compare stills, their layouts and their marks, once the draft holds the last mark.
    await expect.poll(async () => (await savedDraftLabels(page, videoMessageId)).flat()).toContain('Hips');
    await page.reload();
    await answerArchive(page, videoMessageId, source);
    const waiting = page.getByRole('note').filter({ hasText: `Unsent mark-up on ${exercise}: 2 stills.` });
    await waiting.getByRole('button', { name: 'Resume mark-up' }).click();
    await expect(stills.getByRole('button', { name: /^Compare:/ })).toHaveCount(2);
    await expect(stills.getByRole('button', { name: pairLabel })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => canvasPicture(dialog)).toBe(stacked);
    await expect(dialog.getByRole('button', { name: 'Stacked' })).toHaveAttribute('aria-pressed', 'true');
    await withDemo.click();
    await expect.poll(() => canvasPicture(dialog)).toBe(demoPicture);
    // The layout can still change after a reload.
    await dialog.getByRole('button', { name: 'Stacked' }).click();
    await expect.poll(() => canvasSize(dialog)).toEqual([180, 457]);
    await dialog.getByRole('button', { name: 'Side by side' }).click();
    await expect.poll(() => canvasPicture(dialog)).toBe(demoPicture);

    // Send: one reply, each compare still one JPEG at its own size, linked to its earliest frame.
    const started = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication/images');
    await dialog.getByLabel('Reply (optional)').fill('Rep 1 against rep 8, and you against the demo.');
    await dialog.getByRole('button', { name: 'Send 2 stills' }).click();
    const startResponse = await started;
    expect(startResponse.status(), await startResponse.text()).toBe(200);
    const sent = startResponse.request().postDataJSON() as { images: { contentType: string; width: number; height: number; sourceVideoMessageId: string; sourceTimeMs: number }[] };
    expect(sent.images.map(image => [image.contentType, image.width, image.height, image.sourceVideoMessageId])).toEqual([
      ['image/jpeg', 320, 483, videoMessageId],
      ['image/jpeg', 457, 240, videoMessageId],
    ]);
    expect(sent.images[0].sourceTimeMs).toBe(83);
    expect(sent.images[1].sourceTimeMs).toBeGreaterThan(450);
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
    expect(imageUploads).toHaveLength(2);
    const multipart = imageUploads[1].postDataBuffer()!;
    const jpeg = multipart.subarray(multipart.indexOf(Buffer.from([0xff, 0xd8, 0xff])), multipart.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2);
    const flattened = await page.evaluate(async (data) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${data}`)).blob());
      const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
      const context = canvas.getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      return { size: [bitmap.width, bitmap.height], demo: Array.from(context.getImageData(400, 48, 1, 1).data.slice(0, 3)) };
    }, jpeg.toString('base64'));
    expect(flattened.size).toEqual([457, 240]);
    // JPEG keeps the demo's green within a few levels.
    for (const [channel, expected] of [32, 192, 64].entries()) expect(Math.abs(flattened.demo[channel] - expected)).toBeLessThan(12);
    // The sent reply shows its two images, and the earlier frame's chip.
    const reply = page.locator('.comm-messages li').filter({ hasText: 'Rep 1 against rep 8' });
    await expect(reply.locator('.comm-images-2')).toBeVisible();
    await expect(page.getByRole('note').filter({ hasText: 'Unsent mark-up' })).toHaveCount(0);
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
  }
});
