import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { APIRequestContext, CDPSession, Locator, Page, Request } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

// Issue #294: Coach marks up a client's video on his iPhone, over Tailscale.
// Everything here is done with fingers (Chromium's touch emulation) at the
// iPhone 13's Safari viewport: frame stepping and grabbing with the on-screen
// buttons, every drawing tool, a label, pinch-zoom, a compare still, the reply
// and Send, and a voice-over. Each control has to be on screen without
// scrolling. The client's video is a portrait phone clip, seeded as in
// frame-markup.smoke.spec.ts. Coach checks it on a real iPhone.

test.use({
  viewport: { width: 390, height: 664 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const shots = 'test-results/frame-markup-phone';

async function seedClientVideo(request: APIRequestContext, email: string, bytes: Buffer, question: string, occurrenceId: string) {
  const messageId = randomUUID();
  const asClient = `impersonate=${encodeURIComponent(email)}`;
  const headers = { Origin: app };
  const start = await request.post(`${app}/api/communication/videos?${asClient}`, { headers, data: { messageId, body: question, workoutDate: '2026-09-09', occurrenceId, sizeBytes: bytes.byteLength, durationSeconds: 2 } });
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

async function answerArchive(page: Page, messageId: string, bytes: Buffer) {
  await page.route(url => new URL(url).pathname === `/api/client-communication/videos/${encodeURIComponent(messageId)}/archive`, route => route.request().method() === 'POST'
    ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'archived', sizeBytes: bytes.byteLength }) })
    : route.fallback());
}

const videoState = (dialog: Locator) => dialog.locator('video[aria-label="Client video"]').evaluate(element => {
  const video = element as HTMLVideoElement;
  return { time: video.currentTime, paused: video.paused, seeking: video.seeking, ready: video.readyState };
});
const canvasPicture = (canvas: Locator) => canvas.evaluate(async element => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return (element as HTMLCanvasElement).toDataURL();
});
const pixelAt = (canvas: Locator, x: number, y: number) => canvas.evaluate(async (element, [x, y]) => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return Array.from((element as HTMLCanvasElement).getContext('2d')!.getImageData(x, y, 1, 1).data.slice(0, 3));
}, [x, y]);
const isRed = ([r, g, b]: number[]) => r > 200 && g < 110 && b < 110;

/** The whole control is on the phone's screen: nothing to scroll to, nothing off the side. */
async function onScreen(page: Page, locator: Locator) {
  await expect(locator).toBeVisible();
  const box = (await locator.boundingBox())!;
  const screen = page.viewportSize()!;
  expect(box.x, `${locator} starts on screen`).toBeGreaterThanOrEqual(0);
  expect(box.y, `${locator} starts on screen`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${locator} ends on screen`).toBeLessThanOrEqual(screen.width + 0.5);
  expect(box.y + box.height, `${locator} ends on screen`).toBeLessThanOrEqual(screen.height + 0.5);
  return box;
}
/** Nothing in the mark-up scrolls sideways, and the drawing area has nothing hidden below it. */
async function fitsTheScreen(dialog: Locator) {
  const sizes = await dialog.evaluate(element => [element, ...element.querySelectorAll('.comm-markup-body, .comm-markup-stage')].map(item => ({ name: item.className, scrollWidth: item.scrollWidth, clientWidth: item.clientWidth, scrollHeight: item.scrollHeight, clientHeight: item.clientHeight })));
  for (const size of sizes) {
    expect(size.scrollWidth, `${size.name} scrolls sideways`).toBeLessThanOrEqual(size.clientWidth);
    expect(size.scrollHeight, `${size.name} hides something below`).toBeLessThanOrEqual(size.clientHeight);
  }
}

type Finger = { x: number; y: number };
/**
 * A drag that ends moving makes Chrome start a fling, and it swallows the next
 * tap as the tap that stops the fling. A finger held still for a moment before
 * it lifts ends with no speed, as a finger drawing a mark does.
 */
const holdStill = () => new Promise(resolve => setTimeout(resolve, 150));
/** Where the still shows inside its canvas box: the phone layout letterboxes it. */
async function stillOnScreen(canvas: Locator) {
  const box = (await canvas.boundingBox())!;
  const [width, height] = await canvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height]);
  const scale = Math.min(box.width / width, box.height / height);
  const left = box.x + (box.width - width * scale) / 2, top = box.y + (box.height - height * scale) / 2;
  return { box, scale, at: (x: number, y: number) => ({ x: left + x * scale, y: top + y * scale }), from: (point: Finger) => ({ x: (point.x - left) / scale, y: (point.y - top) / scale }) };
}

/** One finger: down at the first point, through the rest, and up. */
async function fingerDrag(cdp: CDPSession, points: Finger[]) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [points[0]] });
  for (const point of points.slice(1)) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
  if (points.length > 1) { await holdStill(); await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [points.at(-1)!] }); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
const between = (from: Finger, to: Finger, steps = 6) => Array.from({ length: steps + 1 }, (_, step) => ({ x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps }));
/** Two fingers land around a point and spread apart. */
async function pinchOut(cdp: CDPSession, centre: Finger, from: number, to: number) {
  const fingers = (gap: number) => [{ id: 1, x: centre.x - gap / 2, y: centre.y }, { id: 2, x: centre.x + gap / 2, y: centre.y }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: fingers(from) });
  for (let step = 1; step <= 6; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(from + (to - from) * step / 6) });
  await holdStill();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: fingers(to) });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function openMarkup(page: Page, request: APIRequestContext, client: { name: string; email: string; occurrenceId: string; exercise: string; question: string }) {
  const plan = { name: client.name, email: client.email, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId: client.occurrenceId, name: client.exercise, uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: client.email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const source = await readFile(path.join('e2e', 'fixtures', 'markup-portrait-2s-30fps.webm'));
  const videoMessageId = await seedClientVideo(request, client.email, source, client.question, client.occurrenceId);
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', client.email);
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, `${videoMessageId}.mp4`), source);
  await answerArchive(page, videoMessageId, source);
  await page.goto(`${coachOs}/builder/${encodeURIComponent(client.email)}?view=messages`);
  await page.getByRole('button', { name: new RegExp(client.exercise) }).first().tap();
  await page.locator('.comm-messages li').filter({ hasText: client.question }).getByRole('button', { name: 'Mark up', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: `Mark up ${client.name}'s video` });
  await expect.poll(async () => (await videoState(dialog)).ready, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  return { dialog, videoMessageId, archiveDir };
}

test('On an iPhone, Coach steps a client video with on-screen buttons, grabs frames, draws with every tool by finger, pinch-zooms, compares, and sends', async ({ page, request }) => {
  test.setTimeout(150_000);
  const client = { name: 'Phone Client', email: `e2e-frame-phone-${randomUUID().slice(0, 8)}@example.com`, occurrenceId: 'occurrence:phone-squat', exercise: 'Phone Squat', question: 'Is my knee caving?' };
  const { dialog, videoMessageId, archiveDir } = await openMarkup(page, request, client);
  try {
    const imageUploads: Request[] = [];
    page.on('request', item => { const url = new URL(item.url()); if (item.method() === 'POST' && url.origin === 'http://127.0.0.1:4321' && url.pathname.startsWith('/test/cloudflare/upload/')) imageUploads.push(item); });
    const cdp = await page.context().newCDPSession(page);

    // The player: the video across the screen, its controls under it, Send at the bottom, all without scrolling.
    const video = dialog.locator('video[aria-label="Client video"]');
    const videoBox = await onScreen(page, video);
    expect(videoBox.width).toBeGreaterThan(360);
    expect(videoBox.height).toBeGreaterThan(220);
    for (const name of ['Play', 'Previous frame', 'Next frame', '0.25×', 'Back 2 seconds', 'Back half a second', 'Forward half a second', 'Forward 2 seconds', '0.1×', '2×', 'Set loop start', 'Set loop end', 'Loop', 'Go to loop start', 'Go to loop end', 'Grab frame', 'Record voice-over', 'Send still', 'Discard mark-up', 'Close']) {
      const box = await onScreen(page, dialog.getByRole('button', { name, exact: true }));
      // Big enough for a thumb.
      expect(box.height, name).toBeGreaterThanOrEqual(40);
    }
    await onScreen(page, dialog.getByRole('slider', { name: 'Scrub' }));
    await onScreen(page, dialog.getByRole('button', { name: 'Keyboard shortcuts' }));
    expect((await dialog.getByRole('button', { name: 'Grab frame' }).boundingBox())!.y).toBeGreaterThan(videoBox.y + videoBox.height);
    await fitsTheScreen(dialog);
    await page.screenshot({ path: `${shots}/player.png` });

    // Step with the on-screen buttons. The clip is 30 fps.
    await dialog.getByRole('button', { name: '0.25×' }).tap();
    const time = dialog.getByLabel('Current time');
    for (let tap = 0; tap < 3; tap++) {
      await dialog.getByRole('button', { name: 'Next frame' }).tap();
      await expect.poll(async () => (await videoState(dialog)).seeking).toBe(false);
    }
    await expect(time).toHaveText('0:00.11 / 0:02.00');
    await dialog.getByRole('button', { name: 'Previous frame' }).tap();
    await expect(time).toHaveText('0:00.08 / 0:02.00');
    expect((await videoState(dialog)).paused).toBe(true);

    // Grab: the portrait still fills the space left, letterboxed, with the tools under it.
    await dialog.getByRole('button', { name: 'Grab frame' }).tap();
    const canvas = dialog.locator('canvas');
    await expect(canvas).toHaveAttribute('aria-label', 'Still at 0:00.08. Draw on it.');
    expect(await canvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height])).toEqual([270, 480]);
    const canvasBox = await onScreen(page, canvas);
    expect(canvasBox.width).toBeGreaterThan(360);
    for (const name of ['Freehand', 'Line', 'Arrow', 'Circle', 'Text', 'Select', 'Angle', 'Spotlight', 'Red', 'Yellow', 'White', 'Undo', 'Redo', 'Delete', 'Clear', 'Compare with…', 'Remove this still', 'Send still', 'Add reply']) {
      const box = await onScreen(page, dialog.getByRole('button', { name, exact: true }));
      expect(box.y, `${name} sits under the still`).toBeGreaterThan(canvasBox.y + canvasBox.height);
    }
    await fitsTheScreen(dialog);
    const bare = await canvasPicture(canvas);

    // A finger's line lands where it was drawn on the letterboxed still.
    const still = await stillOnScreen(canvas);
    await dialog.getByRole('button', { name: 'Line', exact: true }).tap();
    await fingerDrag(cdp, between(still.at(20, 240), still.at(250, 240)));
    await expect.poll(() => pixelAt(canvas, 135, 240).then(isRed)).toBe(true);
    expect(isRed(await pixelAt(canvas, 135, 120))).toBe(false);
    // Freehand, arrow and circle, in yellow and white.
    for (const [tool, colour, from, to] of [['Freehand', 'Yellow', [30, 40], [120, 100]], ['Arrow', 'White', [40, 420], [200, 320]], ['Circle', 'Red', [150, 60], [250, 180]]] as const) {
      await dialog.getByRole('button', { name: colour, exact: true }).tap();
      await expect(dialog.getByRole('button', { name: colour, exact: true })).toHaveAttribute('aria-pressed', 'true');
      await dialog.getByRole('button', { name: tool, exact: true }).tap();
      await expect(dialog.getByRole('button', { name: tool, exact: true })).toHaveAttribute('aria-pressed', 'true');
      const before = await canvasPicture(canvas);
      await fingerDrag(cdp, between(still.at(from[0], from[1]), still.at(to[0], to[1])));
      await expect.poll(() => canvasPicture(canvas), { message: tool }).not.toBe(before);
    }
    const drawn = await canvasPicture(canvas);
    await dialog.getByRole('button', { name: 'Undo', exact: true }).tap();
    await expect(dialog.getByRole('button', { name: 'Redo', exact: true })).toBeEnabled();
    await expect.poll(() => canvasPicture(canvas)).not.toBe(drawn);
    await dialog.getByRole('button', { name: 'Redo', exact: true }).tap();
    await expect.poll(() => canvasPicture(canvas)).toBe(drawn);

    // Text: a tap places the label as the finger lifts, focused for the keyboard, at 16px so iOS does not zoom in.
    await dialog.getByRole('button', { name: 'White', exact: true }).tap();
    await dialog.getByRole('button', { name: 'Text', exact: true }).tap();
    await fingerDrag(cdp, [still.at(60, 200)]);
    const label = dialog.getByLabel('Label text');
    await expect(label).toBeFocused();
    expect(parseFloat(await label.evaluate(element => getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    const labelBox = (await label.boundingBox())!;
    expect(Math.abs(labelBox.x - still.at(60, 200).x)).toBeLessThan(2);
    await label.pressSequentially('Knee');
    await page.keyboard.press('Enter');
    await expect(label).toHaveCount(0);
    await expect.poll(() => canvasPicture(canvas)).not.toBe(drawn);
    const marked = await canvasPicture(canvas);
    await page.screenshot({ path: `${shots}/still-marked.png` });

    // Pinch-zoom: two fingers zoom the still and draw nothing; one finger then draws where it touches the zoomed still.
    await pinchOut(cdp, { x: canvasBox.x + canvasBox.width / 2, y: canvasBox.y + canvasBox.height / 2 }, 60, 180);
    await expect(dialog.getByRole('button', { name: 'Fit', exact: true })).toBeVisible();
    expect(await canvasPicture(canvas)).toBe(marked);
    const zoomed = await stillOnScreen(canvas);
    expect(zoomed.scale / still.scale).toBeGreaterThan(2);
    await page.screenshot({ path: `${shots}/still-zoomed.png` });
    await dialog.getByRole('button', { name: 'Red', exact: true }).tap();
    await dialog.getByRole('button', { name: 'Line', exact: true }).tap();
    // A short line across the middle of what is on screen lands on the still's own pixels there.
    const middle = { x: canvasBox.x + canvasBox.width / 2, y: canvasBox.y + canvasBox.height / 2 };
    const target = zoomed.from(middle);
    await fingerDrag(cdp, between({ x: middle.x - 20, y: middle.y }, { x: middle.x + 20, y: middle.y }));
    await expect.poll(() => pixelAt(canvas, Math.round(target.x), Math.round(target.y)).then(isRed)).toBe(true);
    expect(isRed(await pixelAt(canvas, Math.round(target.x), Math.round(target.y) - 20))).toBe(false);
    await dialog.getByRole('button', { name: 'Fit', exact: true }).tap();
    await expect(dialog.getByRole('button', { name: 'Fit', exact: true })).toHaveCount(0);
    expect((await canvas.boundingBox())!.width).toBeCloseTo(canvasBox.width, 0);
    const firstStill = await canvasPicture(canvas);

    // A second frame, compared with the first: the picker and the layout switch fit on the phone.
    await dialog.getByRole('button', { name: 'Video', exact: true }).tap();
    for (let tap = 0; tap < 20; tap++) await dialog.getByRole('button', { name: 'Next frame' }).tap();
    await expect.poll(async () => (await videoState(dialog)).seeking).toBe(false);
    await dialog.getByRole('button', { name: 'Grab frame' }).tap();
    await expect(canvas).toHaveAttribute('aria-label', /^Still at 0:00\.[0-9]{2}\. Draw on it\.$/);
    await dialog.getByRole('button', { name: 'Compare with…' }).tap();
    const picker = dialog.getByRole('group', { name: 'Compare with' });
    await onScreen(page, picker.getByRole('button', { name: 'Still at 0:00.08' }));
    await fitsTheScreen(dialog);
    await page.screenshot({ path: `${shots}/compare-picker.png` });
    await picker.getByRole('button', { name: 'Still at 0:00.08' }).tap();
    await expect(dialog.getByRole('list', { name: 'Stills' }).getByRole('button', { name: /^Compare: Still at 0:00\.08 and Still at/ })).toHaveAttribute('aria-pressed', 'true');
    // Portrait frames go side by side; stacked is a tap away.
    await onScreen(page, dialog.getByRole('button', { name: 'Stacked' }));
    await dialog.getByRole('button', { name: 'Stacked' }).tap();
    await expect.poll(() => canvas.evaluate(element => (element as HTMLCanvasElement).height)).toBeGreaterThan(900);
    await onScreen(page, canvas);
    await fitsTheScreen(dialog);
    await dialog.getByRole('button', { name: 'Side by side' }).tap();
    await expect.poll(() => canvas.evaluate(element => (element as HTMLCanvasElement).height)).toBe(480);
    await page.screenshot({ path: `${shots}/compare-still.png` });

    // An angle in each picture by finger: the values, the difference and the tools still fit, and the picture says what they are.
    await dialog.getByRole('button', { name: 'Angle', exact: true }).tap();
    const pair = await stillOnScreen(canvas);
    for (const left of [0, 274]) for (const [x, y] of [[60, 200], [160, 200], [160, 320]]) await fingerDrag(cdp, [pair.at(left + x, y)]);
    await expect(dialog.locator('.comm-markup-angles')).toContainText('Difference: 0°.');
    await fitsTheScreen(dialog);
    await page.screenshot({ path: `${shots}/compare-angles.png` });

    // A smaller iPhone still fits the player and the still without scrolling.
    await page.setViewportSize({ width: 375, height: 553 });
    await fitsTheScreen(dialog);
    for (const name of ['Freehand', 'Text', 'Undo', 'Send still', 'Add reply']) await onScreen(page, dialog.getByRole('button', { name, exact: true }));
    await dialog.getByRole('button', { name: 'Video', exact: true }).tap();
    for (const name of ['Play', 'Previous frame', 'Next frame', 'Forward 2 seconds', '2×', 'Loop', 'Grab frame', 'Record voice-over']) await onScreen(page, dialog.getByRole('button', { name, exact: true }));
    await fitsTheScreen(dialog);
    await page.screenshot({ path: `${shots}/player-small-iphone.png` });
    await page.setViewportSize({ width: 390, height: 664 });

    // The reply: folded away until wanted, at 16px.
    await dialog.getByRole('button', { name: 'Add reply' }).tap();
    const reply = dialog.getByLabel('Reply (optional)');
    await onScreen(page, reply);
    expect(parseFloat(await reply.evaluate(element => getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    await reply.fill('Knee drifts in at the bottom.');
    await expect(dialog.getByRole('button', { name: 'Edit reply' })).toHaveAttribute('aria-expanded', 'true');
    await onScreen(page, dialog.getByText('Draft saved'));
    await page.screenshot({ path: `${shots}/reply-open.png` });

    // Send: the compare still holds both frames, so the reply carries one image, linked to the earlier frame.
    const started = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication/images');
    await onScreen(page, dialog.getByRole('button', { name: 'Send still' }));
    await dialog.getByRole('button', { name: 'Send still' }).tap();
    const startResponse = await started;
    expect(startResponse.status(), await startResponse.text()).toBe(200);
    const sent = startResponse.request().postDataJSON() as { body: string; images: { width: number; height: number; sourceVideoMessageId: string; sourceTimeMs: number }[] };
    expect(sent.body).toBe('Knee drifts in at the bottom.');
    expect(sent.images).toHaveLength(1);
    expect(sent.images[0]).toMatchObject({ sourceVideoMessageId: videoMessageId, sourceTimeMs: 83, height: 480 });
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
    expect(imageUploads).toHaveLength(1);
    expect(firstStill).not.toBe(bare);
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
  }
});

test('On an iPhone, Coach records a voice-over, drawing by finger, and sends it', async ({ page, request }) => {
  test.setTimeout(150_000);
  const client = { name: 'Phone Voice Client', email: `e2e-voice-phone-${randomUUID().slice(0, 8)}@example.com`, occurrenceId: 'occurrence:phone-voice-squat', exercise: 'Phone Voice Squat', question: 'Too deep?' };
  const { dialog, archiveDir } = await openMarkup(page, request, client);
  try {
    const cdp = await page.context().newCDPSession(page);
    await dialog.getByRole('button', { name: 'Record voice-over' }).tap();
    const canvas = dialog.getByLabel('Client video with your drawings. Draw on it.');
    const canvasBox = await onScreen(page, canvas);
    expect(canvasBox.width).toBeGreaterThan(360);
    for (const name of ['Freehand', 'Arrow', 'Red', 'Undo', 'Start recording', 'Leave voice-over', 'Play', 'Previous frame', 'Next frame', 'Forward 2 seconds', '2×', 'Loop', 'Send voice-over', 'Add reply']) {
      const box = await onScreen(page, dialog.getByRole('button', { name, exact: true }));
      expect(box.y, `${name} sits under the picture`).toBeGreaterThan(canvasBox.y + canvasBox.height);
    }
    await onScreen(page, dialog.getByRole('slider', { name: 'Scrub' }));
    await onScreen(page, dialog.getByLabel('Clear drawings when the video plays'));
    // The stills strip has nothing to offer while recording.
    await expect(dialog.getByRole('list', { name: 'Stills' })).toBeHidden();
    await expect(dialog.getByRole('button', { name: 'Send voice-over' })).toBeDisabled();
    await fitsTheScreen(dialog);
    await page.screenshot({ path: `${shots}/voice-over-setup.png` });

    await dialog.getByRole('button', { name: 'Start recording' }).tap();
    await expect(dialog.getByRole('status').filter({ hasText: /Recording 0:0\d of 5:00/ })).toBeVisible();
    await onScreen(page, dialog.getByRole('button', { name: 'Stop recording' }));
    await dialog.getByRole('button', { name: 'Play', exact: true }).tap();
    await expect.poll(async () => (await videoState(dialog)).time).toBeGreaterThan(0.3);
    await dialog.getByRole('button', { name: 'Pause', exact: true }).tap();
    await dialog.getByRole('button', { name: 'Arrow', exact: true }).tap();
    const still = await stillOnScreen(canvas);
    await fingerDrag(cdp, between(still.at(40, 400), still.at(200, 250)));
    await expect(dialog.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
    await expect.poll(() => pixelAt(canvas, 120, 325).then(isRed)).toBe(true);
    await page.screenshot({ path: `${shots}/voice-over-recording.png` });
    await page.waitForTimeout(1200);
    await dialog.getByRole('button', { name: 'Stop recording' }).tap();

    const preview = dialog.getByLabel('Voice-over preview');
    const previewBox = await onScreen(page, preview);
    expect(previewBox.width).toBeGreaterThan(360);
    for (const name of ['Record again', 'Leave voice-over', 'Send voice-over', 'Add reply']) await onScreen(page, dialog.getByRole('button', { name, exact: true }));
    await fitsTheScreen(dialog);
    await page.screenshot({ path: `${shots}/voice-over-preview.png` });
    await dialog.getByRole('button', { name: 'Add reply' }).tap();
    await dialog.getByLabel('Reply (optional)').fill('Listen from the bottom.');
    const started = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication/videos');
    await dialog.getByRole('button', { name: 'Send voice-over' }).tap();
    const startResponse = await started;
    expect(startResponse.status(), await startResponse.text()).toBe(200);
    expect(startResponse.request().postDataJSON()).toMatchObject({ body: 'Listen from the bottom.' });
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
  }
});
