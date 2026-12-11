import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { devices, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

// Issue #290: a still Coach grabbed from a client's video (#289) carries a
// "0:34 ▶" chip in the thread. Tapping it scrolls to that video and opens the
// Stream player at that second; a still from a video that has expired shows
// the time alone; an image Coach picked from his files shows no chip. The
// Stream player host is faked, so the spec checks the player is opened at
// `startTime`, which is what Stream reads; a real phone's playback is Coach's
// check. Coach OS shows the same chips, and there an expired video's chip
// seeks the archive copy instead.

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const email = 'e2e-timestamp-chip@example.com';
const occurrenceId = 'occurrence:chip-squat';
const exercise = 'Chip Squat';
const workoutDate = '2026-09-09';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const shots = 'test-results/still-timestamp-chip';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAARElEQVR42u3PQQkAAAgEsGthPQPY/20Fv8JgBZaafi0CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAlcLYJGkl3Pxl+UAAAAASUVORK5CYII=', 'base64');

/** A client form check, sent and processed the way the dashboard does it, without the client UI. */
async function seedClientVideo(request: APIRequestContext, bytes: Buffer, body: string, conversationId?: string) {
  const messageId = randomUUID();
  const asClient = `impersonate=${encodeURIComponent(email)}`;
  const headers = { Origin: app };
  const start = await request.post(`${app}/api/communication/videos?${asClient}`, { headers, data: { messageId, body, ...(conversationId ? { conversationId } : { workoutDate, occurrenceId }), sizeBytes: bytes.byteLength, durationSeconds: 40 } });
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

/** Coach's reply with three images, sent through Coach OS's own routes: two stills grabbed from the videos and one picked file. */
async function sendStills(request: APIRequestContext, conversationId: string, stills: { videoMessageId: string; timeMs: number }[]) {
  const messageId = randomUUID();
  const query = `email=${encodeURIComponent(email)}`;
  const image = { contentType: 'image/png', sizeBytes: PNG.byteLength, width: 64, height: 48 };
  const start = await request.post(`${coachOs}/api/client-communication/images?${query}`, { headers: { Origin: coachOs }, data: {
    messageId, body: 'Watch the knee from here.', conversationId,
    images: [...stills.map(still => ({ ...image, sourceVideoMessageId: still.videoMessageId, sourceTimeMs: still.timeMs })), image],
  } });
  expect(start.status(), await start.text()).toBe(200);
  const { uploads } = await start.json() as { uploads: { url: string }[] };
  expect(uploads).toHaveLength(stills.length + 1);
  for (const upload of uploads) {
    const sent = await request.post(upload.url, { multipart: { file: { name: 'still.png', mimeType: 'image/png', buffer: PNG } } });
    expect(sent.ok(), await sent.text()).toBe(true);
  }
  const uploaded = await request.post(`${coachOs}/api/client-communication/images/${messageId}/uploaded?${query}`, { headers: { Origin: coachOs }, data: {} });
  expect(uploaded.status(), await uploaded.text()).toBe(200);
  return messageId;
}

/** Signed image and player hosts never leave the machine. */
async function fakeHosts(page: Page) {
  const png = (route: { fulfill: (response: { contentType: string; body: Buffer }) => Promise<void> }) => route.fulfill({ contentType: 'image/png', body: PNG });
  await page.route('https://imagedelivery.net/**', png);
  await page.route('**/cdn-cgi/image/**', png);
  await page.route('https://customer-e2e.cloudflarestream.com/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fake Stream player</title>' }));
}

/**
 * Stream deletes a video 90 days after upload; this thread's second video is
 * read as if that day has passed, the way the Worker reports it then.
 */
async function expire(page: Page, pathname: string, messageId: string, archived: boolean) {
  await page.route(url => new URL(url).pathname === pathname && new URL(url).searchParams.has('conversationId'), async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const data = await response.json() as { messages: { id: string; video?: { status: string; archived_at?: number | null } }[] };
    for (const message of data.messages) {
      if (message.id === messageId && message.video) message.video = { ...message.video, status: 'expired', ...(archived ? { archived_at: Date.now() } : {}) };
    }
    await route.fulfill({ response, json: data });
  });
}

/** The jump scrolls smoothly; wait until the page stops moving before a screenshot. */
const scrollSettled = (page: Page) => expect.poll(() => page.evaluate(() => new Promise<boolean>(resolve => {
  const before = window.scrollY;
  setTimeout(() => resolve(window.scrollY === before), 250);
}))).toBe(true);

const playerFor = (page: Page, body: string) => page.locator('.comm-messages li').filter({ hasText: body }).locator('iframe');
const startTimeOf = async (page: Page, body: string) => new URL((await playerFor(page, body).getAttribute('src'))!).searchParams.get('startTime');

async function seedThread(request: APIRequestContext) {
  const plan = { name: 'Chip Client', email, joined: '2026-01-01', trainingPlan: [{ date: workoutDate, title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId, name: exercise, uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const bytes = await readFile(path.join('e2e', 'fixtures', 'client-video-3s.webm'));
  const live = await seedClientVideo(request, bytes, 'First set, is my knee caving?');
  // A message with no conversation starts its own, named after the message; the rest of the thread joins it.
  const conversationId = `message:${live}`;
  const gone = await seedClientVideo(request, bytes, 'Second set from the side.', conversationId);
  // Long enough that the reply sits well below the first video, so the jump has to scroll.
  for (let n = 1; n <= 6; n++) {
    const filler = await request.post(`${app}/api/communication?impersonate=${encodeURIComponent(email)}`, { headers: { Origin: app }, data: { action: 'send', messageId: randomUUID(), body: `Note ${n}: felt it in the hips more than the knees today, and the bar path drifted forward on the last two reps.`, conversationId } });
    expect(filler.status(), await filler.text()).toBe(200);
  }
  const reply = await sendStills(request, conversationId, [{ videoMessageId: live, timeMs: 34_000 }, { videoMessageId: gone, timeMs: 1_500 }]);
  return { live, gone, reply, bytes };
}

async function clientChecks(browser: Browser, device: string, ids: { gone: string }) {
  const context = await browser.newContext({ ...devices[device] });
  const client = await context.newPage();
  const alerts: string[] = [];
  client.on('pageerror', error => alerts.push(error.message));
  await fakeHosts(client);
  await expire(client, '/api/communication', ids.gone, false);
  await client.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(email)}`);
  await client.getByRole('button', { name: new RegExp(exercise) }).first().click();
  const reply = client.locator('.comm-messages li').filter({ hasText: 'Watch the knee from here.' });
  await expect(reply.locator('.comm-images img')).toHaveCount(3);

  // The still from 0:34 of the first video plays it from there; the still from the expired video shows its time alone; the picked image has no chip.
  const chip = reply.getByRole('button', { name: 'Play the video from 0:34' });
  await expect(chip).toHaveText('0:34 ▶');
  await expect(reply.locator('.comm-image-chip')).toHaveCount(2);
  await expect(reply.locator('span.comm-image-chip')).toHaveText('0:01');
  await expect(reply.locator('.comm-images > button.comm-image')).toHaveCount(1);
  await expect(reply.locator('.comm-image-cell').nth(1).getByRole('button', { name: /^Play the video/ })).toHaveCount(0);
  const slug = device.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  await chip.scrollIntoViewIfNeeded();
  await client.screenshot({ path: `${shots}/client-${slug}-chips.png` });

  // The first video is off screen and not yet playing.
  const first = 'First set, is my knee caving?';
  await expect(playerFor(client, first)).toHaveCount(0);
  await expect(client.locator('.comm-messages li').filter({ hasText: first }).getByRole('button', { name: /Play video/ })).not.toBeInViewport();
  await chip.tap();
  await expect(playerFor(client, first)).toBeVisible();
  await expect(playerFor(client, first)).toBeInViewport({ ratio: 0.5 });
  expect(await startTimeOf(client, first)).toBe('34');
  expect(new URL((await playerFor(client, first).getAttribute('src'))!).searchParams.get('autoplay')).toBe('true');
  await scrollSettled(client);
  await client.screenshot({ path: `${shots}/client-${slug}-after-jump.png` });

  // A second tap, with the player already open, opens it at 0:34 again; a plain Play later still starts from the top.
  await playerFor(client, first).evaluate(frame => { frame.setAttribute('data-first', 'yes'); });
  await client.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await chip.tap();
  await expect(client.locator('.comm-messages li').filter({ hasText: first }).locator('iframe:not([data-first])')).toBeVisible();
  expect(await startTimeOf(client, first)).toBe('34');
  await expect(playerFor(client, first)).toBeInViewport({ ratio: 0.5 });

  // The expired still's time is not a control: tapping it does nothing and says nothing.
  await reply.locator('span.comm-image-chip').tap();
  await expect(client.locator('.comm-messages li').filter({ hasText: 'Second set from the side.' })).toContainText('This video can no longer be played here.');
  await expect(client.getByRole('alert')).toHaveCount(0);
  await expect(client.getByRole('dialog')).toHaveCount(0);
  expect(alerts).toEqual([]);
  await context.close();
}

test('a still grabbed from a client video jumps that video to its frame time; an expired source shows the time alone; a picked image has no chip', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  const ids = await seedThread(request);
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, `${ids.gone}.mp4`), ids.bytes);

  try {
    // The client on an iPhone and on an Android phone.
    await clientChecks(browser, 'iPhone 12 Pro', ids);
    await clientChecks(browser, 'Pixel 7', ids);

    // Coach OS shows Coach the same chips. There the expired video still plays from its archive copy, so its chip seeks that copy.
    await fakeHosts(page);
    await expire(page, '/api/client-communication', ids.gone, true);
    await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
    await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
    const reply = page.locator('.comm-messages li').filter({ hasText: 'Watch the knee from here.' });
    await expect(reply.locator('.comm-images img')).toHaveCount(3);
    await expect(reply.getByRole('button', { name: 'Play the video from 0:34' })).toHaveText('0:34 ▶');
    await expect(reply.getByRole('button', { name: 'Play the video from 0:01' })).toHaveText('0:01 ▶');
    await expect(reply.locator('.comm-images > button.comm-image')).toHaveCount(1);
    await page.screenshot({ path: `${shots}/coach-os-chips.png`, fullPage: true });

    await reply.getByRole('button', { name: 'Play the video from 0:34' }).click();
    await expect(playerFor(page, 'First set, is my knee caving?')).toBeInViewport({ ratio: 0.5 });
    expect(await startTimeOf(page, 'First set, is my knee caving?')).toBe('34');

    const archive = page.locator('.comm-messages li').filter({ hasText: 'Second set from the side.' }).locator('video');
    await expect(archive).toBeAttached();
    await reply.getByRole('button', { name: 'Play the video from 0:01' }).click();
    await expect(archive).toBeInViewport({ ratio: 0.5 });
    await expect.poll(() => archive.evaluate(video => (video as HTMLVideoElement).currentTime)).toBeGreaterThanOrEqual(1.5);
    await scrollSettled(page);
    await page.screenshot({ path: `${shots}/coach-os-after-archive-jump.png` });
  } finally {
    await rm(path.join(archiveDir, `${ids.gone}.mp4`), { force: true });
  }
});
