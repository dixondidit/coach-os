import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { devices, type Page, type Request } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

// Issue #287: Coach answers a client in Coach OS with images or a video. Image
// bytes go straight to the fake Cloudflare Images at 4321, video bytes over tus
// to the fake Stream there; the Worker only reserves and confirms. The client
// sees the images as a grid, opens one full screen, and plays the video.

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const email = `e2e-coach-reply-${randomUUID().slice(0, 8)}@example.com`;
const other = 'e2e-coach-reply-other@example.com';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const shots = 'test-results/coach-reply-attachments';
const fixture = (name: string) => path.join('e2e', 'fixtures', name);
// A real 64×48 PNG (one flat colour), so the composer reads its size the way it would a markup export and the viewer has an image to show.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAARElEQVR42u3PQQkAAAgEsGthPQPY/20Fv8JgBZaafi0CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAlcLYJGkl3Pxl+UAAAAASUVORK5CYII=', 'base64');
// A 320×20 panoramic PNG (16:1) so a single wide attachment still proves its >=44px client tap target (#480).
const WIDE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAUAAAAAUCAIAAABzmnOoAAAAKUlEQVR4nO3BMQEAAADCoPVPbQwfoAAAAAAAAAAAAAAAAAAAAAAAAOBrSxQAAe6K6XwAAAAASUVORK5CYII=', 'base64');
const png = (name: string, buffer = PNG) => ({ name, mimeType: 'image/png', buffer });
const oversizePng = () => { const bytes = Buffer.alloc(10 * 1024 ** 2 + 1); PNG.copy(bytes); return bytes; };

/** The signed image hosts never leave the machine; every image request gets the same PNG. */
async function fakeImageHosts(page: Page) {
  const serve = (route: { fulfill: (response: { contentType: string; body: Buffer }) => Promise<void> }) => route.fulfill({ contentType: 'image/png', body: PNG });
  await page.route('https://imagedelivery.net/**', serve);
  await page.route('**/cdn-cgi/image/**', serve);
}

test('Coach replies with images and a video from Coach OS; the client sees the grid, opens an image full screen, and plays the video', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  const plan = { name: 'Reply Client', email, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId: 'occurrence:reply-squat', name: 'Reply Squat', uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const savedOther = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: other, data: JSON.stringify({ ...plan, name: 'Other Client', email: other }) } });
  expect(savedOther.status(), await savedOther.text()).toBe(200);

  await fakeImageHosts(page);
  await page.route('https://127.0.0.1:4324/**', route => route.fulfill({ contentType: 'image/png', body: PNG }));
  await page.route('https://customer-e2e.cloudflarestream.com/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fake Stream player</title>' }));
  const starts: Request[] = [];
  const imageUploads: Request[] = [];
  const multipartToApps: Request[] = [];
  page.on('request', item => {
    const url = new URL(item.url());
    if (item.method() === 'POST' && url.pathname === '/api/client-communication/images') starts.push(item);
    if (item.method() === 'POST' && url.origin === 'http://127.0.0.1:4321' && url.pathname.startsWith('/test/cloudflare/upload/')) imageUploads.push(item);
    // The bytes never pass through Coach OS or the Worker.
    if (item.method() === 'POST' && url.origin !== 'http://127.0.0.1:4321' && (item.headers()['content-type'] || '').startsWith('multipart/')) multipartToApps.push(item);
  });

  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
  const composer = page.getByLabel('Message Reply Client', { exact: true });
  await expect(composer).toBeVisible();
  const picker = page.getByLabel('Attach images or a video');
  const alert = page.getByRole('alert');

  // Refused before anything is stored or uploaded.
  await picker.setInputFiles([1, 2, 3, 4, 5].map(n => png(`still-${n}.png`)));
  await expect(alert).toContainText('Attach up to 4 images to one reply.');
  await picker.setInputFiles([png('huge.png', oversizePng())]);
  await expect(alert).toContainText('Images can be up to 10 MB each');
  await picker.setInputFiles([png('still.png'), { name: 'client-video-3s.webm', mimeType: 'video/webm', buffer: readFileSync(fixture('client-video-3s.webm')) }]);
  await expect(alert).toContainText('Attach up to 4 images or one video to a reply, not both.');
  await picker.setInputFiles(fixture('coach-video-301s.webm'));
  await expect(alert).toContainText('Videos can be up to 5 minutes.');
  await expect(page.getByRole('list', { name: 'Attachments to send' })).toHaveCount(0);
  expect(starts).toHaveLength(0);
  expect(imageUploads).toHaveLength(0);

  // Two stills with a note. Staging shows them; Send stores the reply, then the bytes go to Images.
  await picker.setInputFiles([png('knee-bottom.png'), png('knee-top.png'), png('extra.png')]);
  const staged = page.getByRole('list', { name: 'Attachments to send' });
  await expect(staged.getByRole('listitem')).toHaveCount(3);
  await staged.getByRole('button', { name: 'Remove extra.png' }).click();
  await expect(staged.getByRole('listitem')).toHaveCount(2);
  await page.screenshot({ path: `${shots}/coach-os-composer-staged.png`, fullPage: true });
  await composer.fill('Your knee at the bottom and the top. Compare the shin angle.');
  const started = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication/images');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const startResponse = await started;
  expect(startResponse.status(), await startResponse.text()).toBe(200);
  const startBody = await startResponse.json() as { message: { id: string; sender: string; body: string; images: { status: string; position: number }[] }; uploads: { position: number; url: string }[] };
  expect(startBody.message).toMatchObject({ sender: 'coach', body: 'Your knee at the bottom and the top. Compare the shin angle.' });
  expect(startBody.message.images.map(image => image.status)).toEqual(['uploading', 'uploading']);
  expect(startBody.uploads.map(upload => upload.url)).toEqual([expect.stringContaining('/test/cloudflare/upload/'), expect.stringContaining('/test/cloudflare/upload/')]);
  const firstMessageId = startBody.message.id;
  await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
  expect(imageUploads).toHaveLength(2);
  expect(multipartToApps).toHaveLength(0);
  const firstMessage = page.locator('.comm-messages li').filter({ hasText: 'Compare the shin angle' });
  await expect(firstMessage.locator('.comm-images-2')).toBeVisible();
  await expect(firstMessage.getByRole('button', { name: 'Open image 1 of 2' })).toBeVisible();
  await expect(firstMessage.getByRole('button', { name: 'Open image 2 of 2' })).toBeVisible();
  await page.screenshot({ path: `${shots}/coach-os-thread-images.png`, fullPage: true });

  // A reply that is only an image: no text needed, and the inbox says what it carries.
  await picker.setInputFiles([png('side-view.png', WIDE_PNG)]);
  await expect(staged.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
  expect(starts).toHaveLength(2);
  expect(imageUploads).toHaveLength(3);
  await expect(page.locator('.comm-messages .comm-images-1')).toHaveCount(1);
  await expect(page.locator('.comm-thread-excerpt').filter({ hasText: /^Images$/ })).toBeVisible();

  // The client, on a phone: the grid, then one image full screen.
  const clientContext = await browser.newContext({ ...devices['iPhone 12 Pro'] });
  const client = await clientContext.newPage();
  await fakeImageHosts(client);
  await client.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(email)}`);
  await client.getByRole('button', { name: /Compare the shin angle/ }).click();
  const clientMessage = client.locator('.comm-messages li').filter({ hasText: 'Compare the shin angle' });
  await expect(clientMessage.locator('.comm-images-2')).toBeVisible();
  const tiles = clientMessage.locator('.comm-images img');
  await expect(tiles).toHaveCount(2);
  for (const src of await tiles.evaluateAll(images => images.map(image => (image as HTMLImageElement).src))) {
    // The grid shows the bounded still: the zone transformation over the signed upload (ADR 0040).
    expect(src).toMatch(/\/cdn-cgi\/image\/.*imagedelivery.*exp=\d+.*sig=/);
  }
  expect(await client.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const wideThumb = client.locator('.comm-images-1 button.comm-image');
  await expect(wideThumb).toBeVisible();
  expect(await wideThumb.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await client.screenshot({ path: `${shots}/client-thread-grid.png`, fullPage: true });
  await clientMessage.getByRole('button', { name: 'Open image 1 of 2' }).click();
  const viewer = client.getByRole('dialog', { name: 'Image 1 of 2' });
  await expect(viewer).toBeVisible();
  const full = viewer.locator('img');
  await expect(full).toBeVisible();
  await expect.poll(() => full.evaluate(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0)).toBe(true);
  // Full screen shows the upload itself, signed, with nothing on the image that would swallow a long press.
  expect(await full.getAttribute('src')).toMatch(/^https:\/\/imagedelivery\.net\/.*exp=\d+.*sig=/);
  expect(await full.evaluate(image => [image.onclick, image.onpointerdown, image.oncontextmenu, getComputedStyle(image).getPropertyValue('-webkit-touch-callout')])).toEqual([null, null, null, expect.not.stringMatching(/none/)]);
  await client.screenshot({ path: `${shots}/client-image-viewer.png` });
  await viewer.getByRole('button', { name: 'Next image' }).click();
  await expect(client.getByRole('dialog', { name: 'Image 2 of 2' })).toBeVisible();
  await client.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
  await expect(client.getByRole('dialog')).toHaveCount(0);

  // Only the client whose Conversation it is may sign the images.
  const delivery = (who: string) => clientContext.request.get(`${app}/api/communication/images/${encodeURIComponent(firstMessageId)}/delivery?impersonate=${encodeURIComponent(who)}`);
  const owner = await delivery(email);
  expect(owner.status()).toBe(200);
  expect(owner.headers()['cache-control']).toContain('no-store');
  const ownerBody = await owner.json() as { images: { position: number; full: { url: string }; still: { url: string } }[] };
  expect(ownerBody.images.map(image => image.position)).toEqual([0, 1]);
  const foreign = await delivery(other);
  expect(foreign.status()).toBe(403);
  expect(await foreign.text()).not.toContain('imagedelivery');

  // A reply video: the tus upload drops its first chunk and carries on; the client plays it once Stream is ready.
  const tus: { method: string; status: number | 'aborted' }[] = [];
  let dropped = false;
  await page.route('http://127.0.0.1:4321/test/cloudflare/stream-upload/**', async route => {
    const method = route.request().method();
    if (method === 'PATCH' && !dropped) { dropped = true; tus.push({ method, status: 'aborted' }); return route.abort('connectionreset'); }
    const response = await route.fetch();
    if (method !== 'OPTIONS') tus.push({ method, status: response.status() });
    return route.fulfill({ response });
  });
  await picker.setInputFiles(fixture('client-video-3s.webm'));
  await expect(staged.getByRole('listitem')).toHaveCount(1);
  await expect(staged).toContainText('client-video-3s.webm · 0:03');
  await page.getByLabel('Reply', { exact: true }).fill('Watch the hips here.');
  const videoStarted = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication/videos');
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  const videoStart = await videoStarted;
  expect(videoStart.status(), await videoStart.text()).toBe(200);
  const videoBody = await videoStart.json() as { message: { id: string; sender: string; video: { status: string } }; upload: { url: string } };
  expect(videoBody.message).toMatchObject({ sender: 'coach', video: { status: 'uploading' } });
  const streamUid = decodeURIComponent(new URL(videoBody.upload.url).pathname.split('/').at(-1)!);
  await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 30_000 });
  expect(tus).toEqual([
    { method: 'HEAD', status: 200 },
    { method: 'PATCH', status: 'aborted' },
    { method: 'HEAD', status: 200 },
    { method: 'PATCH', status: 204 },
  ]);
  const videoMessage = page.locator('.comm-messages li').filter({ hasText: 'Watch the hips here.' });
  await expect(videoMessage.getByText(/Processing video…/)).toBeVisible();

  // Stream finishes; the webhook routes the coach reply on the video table, never into the Media Catalogue.
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(streamUid)}`)).status()).toBe(200);
  const webhookBody = JSON.stringify({ uid: streamUid, modified: new Date().toISOString(), readyToStream: true, status: { state: 'ready' }, meta: { kind: 'coach_reply', messageId: videoBody.message.id } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'e2e-stream-webhook-secret').update(`${timestamp}.${webhookBody}`).digest('hex');
  const webhook = await request.post('http://127.0.0.1:4321/api/media/stream/webhook', { data: webhookBody, headers: { 'Content-Type': 'application/json', 'Webhook-Signature': `time=${timestamp},sig1=${signature}` } });
  expect(webhook.status(), await webhook.text()).toBe(200);
  await expect(webhook.json()).resolves.toMatchObject({ kind: 'coach_reply', messageId: videoBody.message.id, status: 'ready', notifyCoach: false });

  // The client refreshes (the push would have brought them here) and plays the reply inline.
  await client.getByRole('button', { name: 'Refresh conversations', exact: true }).click();
  const clientVideo = client.locator('.comm-messages li').filter({ hasText: 'Watch the hips here.' });
  const play = clientVideo.getByRole('button', { name: /Play video/ });
  await expect(play).toBeVisible({ timeout: 20_000 });
  await client.route('https://customer-e2e.cloudflarestream.com/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fake Stream player</title>' }));
  await play.click();
  const player = clientVideo.locator('iframe[title="Video message"]');
  await expect(player).toBeVisible();
  expect(new URL(await player.getAttribute('src') ?? '').pathname).toBe(`/${encodeURIComponent(`e2e-signed-token-${streamUid}`)}/iframe`);
  await client.screenshot({ path: `${shots}/client-thread-video.png`, fullPage: true });
  await clientContext.close();
});

test('a reply whose images a reload cut off comes back in Messages with Retry, which finishes the same message (#604)', async ({ page, request }) => {
  test.setTimeout(90_000);
  const restoreEmail = `e2e-coach-reply-restore-${randomUUID().slice(0, 8)}@example.com`;
  const plan = { name: 'Restore Client', email: restoreEmail, joined: '2026-01-01', trainingPlan: [] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: restoreEmail, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  await fakeImageHosts(page);
  // The second image's first upload never answers, as if the page went while it was on its way.
  let hold = true;
  const uploads: string[] = [];
  const log: string[] = [];
  await page.route('http://127.0.0.1:4321/test/cloudflare/upload/**', route => {
    if (route.request().method() !== 'POST') return route.continue();
    const url = route.request().url();
    uploads.push(url);
    if (hold && new Set(uploads).size === 2) return;
    return route.continue();
  });
  page.on('request', item => {
    const url = new URL(item.url());
    if (item.method() === 'POST' && url.pathname.startsWith('/api/client-communication/images')) log.push(url.pathname);
  });
  page.on('dialog', dialog => void dialog.accept());
  const stored = () => page.evaluate(() => new Promise<number[][]>(resolve => {
    const opened = indexedDB.open('coach-os-still-uploads');
    opened.onupgradeneeded = () => opened.transaction!.abort();
    opened.onerror = () => resolve([]);
    opened.onsuccess = () => {
      const db = opened.result;
      if (!db.objectStoreNames.contains('uploads')) { db.close(); resolve([]); return; }
      const read = db.transaction('uploads').objectStore('uploads').getAll();
      read.onsuccess = () => { db.close(); resolve(read.result.map((item: { landed: number[] }) => item.landed)); };
    };
  }));

  await page.goto(`${coachOs}/builder/${encodeURIComponent(restoreEmail)}?view=messages`);
  await expect(page.getByLabel('Message Restore Client', { exact: true })).toBeVisible();
  await page.getByLabel('Attach images or a video').setInputFiles([png('front.png'), png('side.png')]);
  await page.getByLabel('Message Restore Client', { exact: true }).fill('Front and side.');
  const started = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/client-communication/images');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const { message } = await (await started).json() as { message: { id: string } };
  await expect.poll(stored).toEqual([[0]]);
  await expect.poll(() => uploads.length).toBe(2);
  hold = false;
  await page.reload();

  const restored = page.locator('.comm-upload').filter({ hasText: 'These images did not finish uploading before the page reloaded.' });
  await expect(restored).toBeVisible();
  await page.screenshot({ path: `${shots}/restored-after-reload.png`, fullPage: true });
  // A reply typed in another conversation (here a new message) stays where it is while the retry finishes.
  // By role: once filled, a label's text includes the controlled textarea's value, so an exact getByLabel misses it.
  const composer = page.getByRole('textbox', { name: 'Message Restore Client', exact: true });
  await composer.fill('Typed elsewhere.');
  const [uploadsBefore, logBefore] = [uploads.length, log.length];
  await restored.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(composer).toHaveValue('Typed elsewhere.');
  await expect(page.getByRole('heading', { name: 'New message' })).toBeVisible();
  // Only the image that had not landed, to its same URL, then the stored message is confirmed: no second reply.
  expect(uploads.slice(uploadsBefore)).toEqual([uploads[1]]);
  expect(log.slice(logBefore)).toEqual([`/api/client-communication/images/${message.id}/uploaded`]);
  expect(log.filter(path => path === '/api/client-communication/images')).toHaveLength(1);
  await page.getByRole('button', { name: /Front and side\./ }).first().click();
  await expect(page.locator('.comm-messages li').filter({ hasText: 'Front and side.' })).toHaveCount(1);
  await expect(page.locator('.comm-messages li').filter({ hasText: 'Front and side.' }).locator('.comm-images-2')).toBeVisible();
  await expect.poll(stored).toEqual([]);
});

test('a reply that never reached Coach OS is tried again with what the draft says now', async ({ page, request }) => {
  test.setTimeout(90_000);
  const retryEmail = `e2e-coach-reply-retry-${randomUUID().slice(0, 8)}@example.com`;
  const day = (date: string, title: string) => ({ date, title, nodes: [] });
  const plan = { name: 'Retry Client', email: retryEmail, joined: '2026-01-01', trainingPlan: [day('2026-09-09', 'Lower body'), day('2026-09-10', 'Upper body')] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email: retryEmail, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  await fakeImageHosts(page);
  let offline = true;
  const starts: Record<string, unknown>[] = [];
  for (const kind of ['images', 'videos']) await page.route(url => url.pathname === `/api/client-communication/${kind}`, route => {
    if (offline) return route.abort('connectionreset');
    starts.push(route.request().postDataJSON());
    return route.continue();
  });
  await page.goto(`${coachOs}/builder/${encodeURIComponent(retryEmail)}?view=messages`);
  const picker = page.getByLabel('Attach images or a video');

  // Images about one workout, changed to another.
  const message = page.getByRole('textbox', { name: 'Message Retry Client', exact: true });
  await message.fill('About your squat.');
  await page.getByLabel('About', { exact: true }).selectOption('2026-09-09');
  await picker.setInputFiles([png('front.png')]);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  await page.getByLabel('About', { exact: true }).selectOption('2026-09-10');
  await message.fill('About your press.');
  offline = false;
  await retry.click();
  await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
  expect(starts).toMatchObject([{ body: 'About your press.', workoutDate: '2026-09-10' }]);

  // A video whose note changed before Resume.
  offline = true;
  const reply = page.getByRole('textbox', { name: 'Reply', exact: true });
  await reply.fill('First note.');
  await picker.setInputFiles(fixture('client-video-3s.webm'));
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  const resume = page.getByRole('button', { name: 'Resume upload' });
  await expect(resume).toBeVisible();
  await reply.fill('Better note.');
  offline = false;
  await resume.click();
  await expect(page.locator('.comm-messages li').filter({ hasText: 'Better note.' })).toHaveCount(1);
  await expect(reply).toHaveValue('');
  expect(starts.slice(1)).toMatchObject([{ body: 'Better note.' }]);
  await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 30_000 });

  // The same in a new message, which opens the conversation it starts.
  offline = true;
  await page.getByRole('button', { name: 'New message' }).click();
  await message.fill('A first try.');
  await picker.setInputFiles(fixture('client-video-3s.webm'));
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(resume).toBeVisible();
  await message.fill('A second try.');
  offline = false;
  await resume.click();
  await expect(page.locator('.comm-messages li').filter({ hasText: 'A second try.' })).toHaveCount(1);
  await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(reply).toBeVisible();

  // Another tab changes the note, and this one starts reading drafts again just as Resume is pressed. What it had on screen is what it tries, so nothing goes unseen.
  offline = true;
  await reply.fill('Seen here.');
  await picker.setInputFiles(fixture('client-video-3s.webm'));
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(resume).toBeVisible();
  const other = await page.context().newPage();
  await other.goto(`${coachOs}/builder/${encodeURIComponent(retryEmail)}?view=messages`);
  await other.locator('.comm-inbox li').filter({ hasText: 'A second try.' }).getByRole('button').click();
  const theirs = other.getByRole('textbox', { name: 'Reply', exact: true });
  await expect(theirs).toHaveValue('Seen here.');
  await theirs.fill('Written elsewhere.');
  await expect(other.getByText('Draft saved')).toBeVisible();
  await other.close();
  await page.route(url => url.pathname === '/api/client-communication/drafts', async route => { const response = await route.fetch(); await new Promise(resolve => setTimeout(resolve, 100)); await route.fulfill({ response }); });
  offline = false;
  await expect(reply).toHaveValue('Seen here.');
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    [...document.querySelectorAll('button')].find(button => button.textContent === 'Resume upload')!.click();
  });
  await expect(page.getByRole('alert').filter({ hasText: 'This draft changed in another tab or browser, so nothing was sent.' })).toBeVisible();
  expect(starts.at(-1)).toMatchObject({ body: 'Seen here.' });
  await expect(reply).toHaveValue('Written elsewhere.');
  await expect(page.locator('.comm-messages li')).toHaveCount(1);
});
