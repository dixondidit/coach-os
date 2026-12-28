import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { devices, type APIRequestContext, type Locator, type Page, type Route } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

// Issue #291: Coach records a voice-over of a client's video in Coach OS's
// markup player: he talks, plays it slowed down, pauses, scrubs and draws,
// stops, watches the take back and sends it as a reply video through #287's
// video path. Chromium's fake microphone plays a tone, so the take's audio can
// be checked. The client's video is seeded as in frame-markup.smoke.spec.ts.

test.use({
  viewport: { width: 1280, height: 900 },
  permissions: ['microphone'],
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
});

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const email = `e2e-voice-over-${randomUUID().slice(0, 8)}@example.com`;
const occurrenceId = 'occurrence:voice-over-squat';
const exercise = 'Voice-over Squat';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const shots = 'test-results/voice-over-recording';
const fixture = (name: string) => path.join('e2e', 'fixtures', name);

async function streamReady(request: APIRequestContext, streamUid: string, kind: 'client_submission' | 'coach_reply', messageId: string) {
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(streamUid)}`)).status()).toBe(200);
  const webhookBody = JSON.stringify({ uid: streamUid, modified: new Date().toISOString(), readyToStream: true, status: { state: 'ready' }, meta: { kind, messageId } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'e2e-stream-webhook-secret').update(`${timestamp}.${webhookBody}`).digest('hex');
  const webhook = await request.post('http://127.0.0.1:4321/api/media/stream/webhook', { data: webhookBody, headers: { 'Content-Type': 'application/json', 'Webhook-Signature': `time=${timestamp},sig1=${signature}` } });
  expect(webhook.status(), await webhook.text()).toBe(200);
}

/** A client form check, sent and processed the way the dashboard does it, without the client UI. */
async function seedClientVideo(request: APIRequestContext, bytes: Buffer) {
  const messageId = randomUUID();
  const asClient = `impersonate=${encodeURIComponent(email)}`;
  const headers = { Origin: app };
  const start = await request.post(`${app}/api/communication/videos?${asClient}`, { headers, data: { messageId, body: 'How does my squat look?', workoutDate: '2026-09-09', occurrenceId, sizeBytes: bytes.byteLength, durationSeconds: 2 } });
  expect(start.status(), await start.text()).toBe(200);
  const { upload } = await start.json() as { upload: { url: string } };
  const patch = await request.patch(upload.url, { headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' }, data: bytes });
  expect(patch.status()).toBe(204);
  const uploaded = await request.post(`${app}/api/communication/videos/${messageId}/uploaded?${asClient}`, { headers, data: {} });
  expect(uploaded.status(), await uploaded.text()).toBe(200);
  await streamReady(request, decodeURIComponent(new URL(upload.url).pathname.split('/').at(-1)!), 'client_submission', messageId);
  return messageId;
}

/** Stream's download host is unreachable here, so the on-demand archive POST answers "archived"; the copy is already on disk. */
async function answerArchive(page: Page, messageId: string, bytes: Buffer) {
  await page.route(url => new URL(url).pathname === `/api/client-communication/videos/${encodeURIComponent(messageId)}/archive`, route => route.request().method() === 'POST'
    ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'archived', sizeBytes: bytes.byteLength }) })
    : route.fallback());
}

const videoState = (dialog: Locator) => dialog.locator('video[aria-label="Client video"]').evaluate(element => {
  const video = element as HTMLVideoElement;
  return { time: video.currentTime, rate: video.playbackRate, paused: video.paused, seeking: video.seeking, ready: video.readyState };
});

async function drag(page: Page, canvas: Locator, from: [number, number], to: [number, number]) {
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await page.mouse.down();
  for (let step = 1; step <= 6; step++) await page.mouse.move(box.x + box.width * (from[0] + (to[0] - from[0]) * step / 6), box.y + box.height * (from[1] + (to[1] - from[1]) * step / 6));
  await page.mouse.up();
}

test('Coach records a voice-over of a client video, slowed, paused, scrubbed and drawn on, previews it, and sends it as a reply video the client plays', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  const plan = { name: 'Voice-over Client', email, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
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
    const patches: Buffer[] = [];
    page.on('request', item => { if (item.method() === 'PATCH' && new URL(item.url()).origin === 'http://127.0.0.1:4321') patches.push(item.postDataBuffer() ?? Buffer.alloc(0)); });

    await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
    await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
    await page.locator('.comm-messages li').filter({ hasText: 'How does my squat look?' }).getByRole('button', { name: 'Mark up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: "Mark up Voice-over Client's video" });
    await expect.poll(async () => (await videoState(dialog)).ready, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);

    // Voice-over mode: the picture is a canvas at the video's own size, with drawing tools but no Text, and stills wait.
    await dialog.getByRole('button', { name: 'Record voice-over' }).click();
    const canvas = dialog.getByLabel('Client video with your drawings. Draw on it.');
    await expect(canvas).toBeVisible();
    expect(await canvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height])).toEqual([320, 240]);
    await expect(dialog.getByRole('button', { name: 'Text', exact: true })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Grab frame' })).toHaveCount(0);
    await expect(dialog.getByLabel('Clear drawings when the video plays')).toBeChecked();
    await expect(dialog.getByRole('button', { name: 'Send voice-over' })).toBeDisabled();

    // Record: play at 0.5×, scrub back, draw on the paused frame, then stop.
    await dialog.getByRole('button', { name: 'Start recording' }).click();
    await expect(dialog.getByRole('status').filter({ hasText: /Recording 0:0\d of 5:00/ })).toBeVisible();
    await dialog.getByRole('button', { name: '0.5×' }).click();
    // A mark made before playing goes when the video plays.
    await dialog.getByRole('button', { name: 'Freehand', exact: true }).click();
    await drag(page, canvas, [0.1, 0.1], [0.3, 0.2]);
    await expect(dialog.getByRole('button', { name: 'Clear', exact: true })).toBeEnabled();
    // Undo waits while the shortcut list is open.
    await page.keyboard.press('?');
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('?');
    await expect(page.getByRole('dialog', { name: 'Mark up shortcuts' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Clear', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Play', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Clear', exact: true })).toBeDisabled();
    // Playback keys drive the recording; grabbing waits.
    await page.keyboard.press('k');
    await expect.poll(async () => (await videoState(dialog)).paused).toBe(true);
    await page.keyboard.press('g');
    await page.keyboard.press('k');
    await expect.poll(async () => (await videoState(dialog)).paused).toBe(false);
    await expect(dialog.getByRole('list', { name: 'Stills' }).getByRole('listitem')).toHaveCount(1);
    // A drag of the scrub bar plays on by itself, so it keeps what was drawn while the video played.
    await drag(page, canvas, [0.1, 0.1], [0.3, 0.2]);
    await expect(dialog.getByRole('button', { name: 'Clear', exact: true })).toBeEnabled();
    await drag(page, dialog.getByRole('slider', { name: 'Scrub' }), [0.3, 0.5], [0.1, 0.5]);
    await expect.poll(async () => { const state = await videoState(dialog); return !state.paused && !state.seeking; }).toBe(true);
    await expect(dialog.getByRole('button', { name: 'Clear', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
    // Pressing K during a drag is the coach's own Play, so it clears them even when the bar is let go at once.
    await dialog.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Clear', exact: true })).toBeEnabled();
    const bar = (await dialog.getByRole('slider', { name: 'Scrub' }).boundingBox())!;
    await page.mouse.move(bar.x + bar.width * 0.1, bar.y + bar.height / 2);
    await page.mouse.down();
    await expect.poll(async () => { const state = await videoState(dialog); return state.paused && !state.seeking; }).toBe(true);
    await page.evaluate(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true }));
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    });
    await page.mouse.up();
    await expect(dialog.getByRole('button', { name: 'Clear', exact: true })).toBeDisabled();
    await expect.poll(async () => (await videoState(dialog)).time).toBeGreaterThan(0.4);
    await dialog.getByRole('button', { name: 'Pause', exact: true }).click();
    await dialog.getByRole('slider', { name: 'Scrub' }).fill('1.2');
    await expect.poll(async () => { const state = await videoState(dialog); return !state.seeking && state.paused && Math.round(state.time * 10) / 10; }).toBe(1.2);
    await dialog.getByRole('button', { name: 'Arrow', exact: true }).click();
    await drag(page, canvas, [0.15, 0.85], [0.6, 0.5]);
    await expect(dialog.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled();
    // The paused frame as the player shows it, to find in the recording.
    const pausedFrame = await dialog.locator('video[aria-label="Client video"]').evaluate(element => {
      const video = element as HTMLVideoElement;
      const copy = Object.assign(document.createElement('canvas'), { width: video.videoWidth, height: video.videoHeight });
      copy.getContext('2d')!.drawImage(video, 0, 0);
      return copy.toDataURL();
    });
    await page.screenshot({ path: `${shots}/recording.png` });
    await page.waitForTimeout(1200);
    await dialog.getByRole('button', { name: 'Stop recording' }).click();

    // The preview: the take plays back with a known length, and holds the voice, the drawing and the paused frame.
    const preview = dialog.getByLabel('Voice-over preview');
    await expect(preview).toBeVisible();
    // Shown at size, not hidden with the client's video.
    expect((await preview.boundingBox())!.width).toBeGreaterThan(300);
    await expect(dialog.getByRole('slider', { name: 'Scrub' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Send voice-over' })).toBeEnabled();
    await expect.poll(() => preview.evaluate(element => (element as HTMLVideoElement).duration), { timeout: 15_000 }).toBeLessThan(30);
    const take = await preview.evaluate(async (element, pausedFrame) => {
      const video = element as HTMLVideoElement;
      const bytes = await (await fetch(video.src)).arrayBuffer();
      const audio = await new AudioContext().decodeAudioData(bytes.slice(0));
      const samples = audio.getChannelData(0);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      // The last frame: the paused video with the arrow on it.
      await new Promise<void>(resolve => { video.addEventListener('seeked', () => resolve(), { once: true }); video.currentTime = Math.max(0, video.duration - 0.3); });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const grab = (from: CanvasImageSource, width: number, height: number) => {
        const canvas = Object.assign(document.createElement('canvas'), { width, height });
        const context = canvas.getContext('2d')!;
        context.drawImage(from, 0, 0, width, height);
        return context.getImageData(0, 0, width, height).data;
      };
      const last = grab(video, 320, 240);
      const paused = new Image();
      paused.src = pausedFrame;
      await paused.decode();
      const expected = grab(paused, 320, 240);
      let red = 0, matched = 0, compared = 0;
      for (let index = 0; index < last.length; index += 4) {
        const [r, g, b] = [last[index], last[index + 1], last[index + 2]];
        if (r > 200 && g < 90 && b < 90) red++;
        // Away from the arrow's corner of the picture, the recording is the frame Coach paused on.
        const x = (index / 4) % 320, y = Math.floor(index / 4 / 320);
        if (x > 220 || y < 80) { compared++; if (Math.abs(r - expected[index]) + Math.abs(g - expected[index + 1]) + Math.abs(b - expected[index + 2]) < 60) matched++; }
      }
      return { size: bytes.byteLength, type: (await (await fetch(video.src)).blob()).type, duration: video.duration, seconds: audio.duration, rms: Math.sqrt(energy / samples.length), red, matched: matched / compared };
    }, pausedFrame);
    expect(take.duration).toBeGreaterThan(2);
    expect(take.seconds).toBeGreaterThan(2);
    expect(take.rms).toBeGreaterThan(0.01);
    expect(take.red).toBeGreaterThan(150);
    expect(take.matched).toBeGreaterThan(0.9);
    expect(['video/webm', 'video/mp4']).toContain(take.type);
    test.info().annotations.push({ type: 'recording', description: `${take.type}, ${take.size} bytes, ${take.duration.toFixed(2)} s` });
    await page.screenshot({ path: `${shots}/preview.png` });

    // Send it with the reply text: one coach reply video in the client's conversation, its length measured by the recorder.
    // Two tries never arrive. The second goes without the note that was deleted after the first.
    const lost: string[] = [];
    const lose = (route: Route) => { lost.push(route.request().postDataJSON().body); return route.abort('connectionreset'); };
    await page.route(url => url.pathname === '/api/client-communication/videos', lose);
    for (const [index, note] of ['Not this.', ''].entries()) {
      await dialog.getByLabel('Reply (optional)').fill(note);
      await dialog.getByRole('button', { name: 'Send voice-over' }).click();
      await expect.poll(() => lost.length).toBe(index + 1);
      await expect(dialog.getByRole('button', { name: 'Send voice-over' })).toBeEnabled();
    }
    expect(lost).toEqual(['Not this.', '']);
    await page.unrouteAll({ behavior: 'wait' });
    await answerArchive(page, videoMessageId, source);
    await dialog.getByLabel('Reply (optional)').fill('Listen from the bottom position.');
    // The first confirmation fails, so the upload stops at Resume.
    let confirmations = 0;
    await page.route(url => /^\/api\/client-communication\/videos\/[^/]+\/uploaded$/.test(new URL(url).pathname), route => confirmations++ === 0
      ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Stream is busy. Try again.' }) })
      : route.fallback());
    const started = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication/videos');
    await dialog.getByRole('button', { name: 'Send voice-over' }).click();
    const startResponse = await started;
    expect(startResponse.status(), await startResponse.text()).toBe(200);
    const sent = startResponse.request().postDataJSON() as { body: string; conversationId: string; notify: boolean; sizeBytes: number; durationSeconds: number };
    expect(sent).toMatchObject({ body: 'Listen from the bottom position.', notify: false, sizeBytes: take.size });
    expect(sent.durationSeconds).toBeGreaterThan(2);
    expect(sent.durationSeconds).toBeLessThan(30);
    const stored = await startResponse.json() as { message: { id: string; sender: string; video: { status: string } }; upload: { url: string } };
    expect(stored.message).toMatchObject({ sender: 'coach', video: { status: 'uploading' } });
    await expect(dialog).toHaveCount(0);
    // Resume finishes the same reply and leaves a draft in the composer alone.
    await expect(page.getByRole('alert').filter({ hasText: 'Stream is busy. Try again.' })).toBeVisible({ timeout: 20_000 });
    const composer = page.getByRole('textbox', { name: 'Reply', exact: true });
    await composer.fill('Unsent composer draft');
    await page.getByRole('button', { name: 'Resume upload' }).click();
    await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(composer).toHaveValue('Unsent composer draft');
    await expect(page.locator('.comm-messages li').filter({ hasText: 'Listen from the bottom position.' })).toHaveCount(1);
    expect(confirmations).toBe(2);
    expect(Buffer.concat(patches).byteLength).toBe(take.size);
    // Nothing was waiting in the markup draft, so none is left.
    await expect(page.getByRole('note').filter({ hasText: 'Unsent mark-up' })).toHaveCount(0);

    // The client plays it like any reply video once Stream has it.
    await streamReady(request, decodeURIComponent(new URL(stored.upload.url).pathname.split('/').at(-1)!), 'coach_reply', stored.message.id);
    const clientContext = await browser.newContext({ ...devices['iPhone 12 Pro'] });
    const client = await clientContext.newPage();
    await client.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(email)}`);
    await client.getByRole('button', { name: new RegExp(exercise) }).first().click();
    const reply = client.locator('.comm-messages li').filter({ hasText: 'Listen from the bottom position.' });
    await reply.getByRole('button', { name: /Play video/ }).click();
    await expect(reply.locator('iframe[title="Video message"]')).toBeVisible();
    await client.screenshot({ path: `${shots}/client-thread.png`, fullPage: true });
    await clientContext.close();
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
  }
});
