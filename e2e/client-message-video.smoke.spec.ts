import { createHmac } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { devices, type Request } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { registerClientFixture, savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

// Issue #278: a client films a set from a workout and sends it to Coach as a
// message video. Bytes go over tus to the fake Stream at 4321; the signed
// webhook (forwarded to 4324) marks it ready; the client and Coach OS play it.

test.use({ ...devices['iPhone 12 Pro'], defaultBrowserType: 'chromium' });

const app = 'http://127.0.0.1:4323';
const email = 'e2e-message-video@example.com';
const exercise = 'Video Split Squat';
const occurrenceId = 'occurrence:video-split-squat';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const shots = 'test-results/client-message-video';
// The runner starts from the repository root.
const fixture = (name: string) => path.join('e2e', 'fixtures', name);

test('a client sends a form-check video from a workout; it resumes after a dropped connection and plays once Stream is ready', async ({ page, browser, request }) => {
  test.setTimeout(120_000);
  // The dashboard's local-time key for today, so the workout opens without navigating.
  const now = new Date();
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const plan = { name: 'Video Client', email, joined: '2026-01-01', trainingPlan: [{ date: today, title: 'Leg day', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId, name: exercise, uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: 'Film from the side so the knee and hip are in view.' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);

  // The signed Stream player is a real Cloudflare host; never leave the machine.
  await page.context().route('https://customer-e2e.cloudflarestream.com/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fake Stream player</title>' }));

  const videoPosts: Request[] = [];
  page.on('request', item => { if (item.method() === 'POST' && new URL(item.url()).pathname === '/api/communication/videos') videoPosts.push(item); });

  // Workout → direct "Form check" link on the Exercise row (without opening details).
  await page.goto(`${app}/dashboard?impersonate=${encodeURIComponent(email)}`);
  const row = page.locator(`[data-exercise-occurrence="${occurrenceId}"]`);
  await expect(row.getByRole('heading', { name: exercise })).toBeVisible();
  const formLink = row.getByRole('link', { name: `Form check for ${exercise}`, exact: true });
  const destination = new URL((await formLink.getAttribute('href'))!, app);
  expect(Object.fromEntries(destination.searchParams)).toMatchObject({ workoutDate: today, occurrenceId, formCheck: '1', impersonate: email });
  const originalUrl = page.url();
  await formLink.click();
  await expect(page).toHaveURL(originalUrl);
  const sheet = page.getByRole('dialog', { name: 'Form check' });
  await expect(sheet).toContainText(exercise);
  await expect(sheet.getByRole('textbox')).toBeVisible();
  await page.screenshot({ path: `${shots}/form-check-sheet.png`, scale: 'css', style: 'astro-dev-toolbar { display: none !important; }' });
  await expect(sheet.getByRole('note')).toContainText('Video up to 2 min (1080p). Add a note if you like.');
  const picker = page.getByLabel('Record or choose a video');

  // Over two minutes: refused at staging time, nothing staged, stored, or uploaded.
  await picker.setInputFiles(fixture('client-video-125s.webm'));
  await expect(page.getByText('Videos can be up to 2 minutes. Try trimming it in Photos, then send it again.')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Attachments to send' })).toHaveCount(0);
  expect(videoPosts).toHaveLength(0);
  await expect(sheet.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await page.screenshot({ path: `${shots}/composer-form-check-callout.png`, fullPage: true });

  // A dropped connection on the first chunk: the upload asks Stream where it got to and carries on.
  const tus: { method: string; status: number | 'aborted' }[] = [];
  let dropped = false;
  await page.route('http://127.0.0.1:4321/test/cloudflare/stream-upload/**', async route => {
    const method = route.request().method();
    if (method === 'PATCH' && !dropped) {
      dropped = true;
      tus.push({ method, status: 'aborted' });
      return route.abort('connectionreset');
    }
    const response = await route.fetch();
    if (method !== 'OPTIONS') tus.push({ method, status: response.status() });
    return route.fulfill({ response });
  });

  // Issue #490: picking a video stages it without uploading; client can review, write a note afterwards, and tap Send.
  await picker.setInputFiles(fixture('client-video-3s.webm'));
  const staged = page.getByRole('list', { name: 'Attachments to send' });
  await expect(staged).toBeVisible();
  await expect(staged).toContainText('client-video-3s.webm · 0:03');
  const removeStaged = staged.getByRole('button', { name: 'Remove client-video-3s.webm' });
  await expect(removeStaged).toBeVisible();
  expect(await removeStaged.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await expect(page.getByLabel('Change video')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  expect(videoPosts).toHaveLength(0);
  await page.screenshot({ path: `${shots}/composer-staged-video.png`, fullPage: true });

  await page.getByLabel('Message Coach', { exact: true }).fill('Left knee caves on the last rep, is this OK?');
  const started = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/communication/videos');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const startResponse = await started;
  expect(startResponse.status(), await startResponse.text()).toBe(200);
  const startBody = await startResponse.json() as { message: { id: string; body: string; video: { status: string } }; upload: { url: string } };
  expect(startBody.message).toMatchObject({ body: 'Left knee caves on the last rep, is this OK?', video: { status: 'uploading' } });
  expect(startBody.upload.url).toContain('/test/cloudflare/stream-upload/');
  const messageId = startBody.message.id;
  const streamUid = decodeURIComponent(new URL(startBody.upload.url).pathname.split('/').at(-1)!);
  // Staged chip clears once stored, and the message shows at once in that exercise's conversation.
  await expect(staged).toHaveCount(0);
  await expect(page.getByRole('heading', { name: exercise, exact: true })).toBeVisible();
  await expect(page.locator('.comm-messages').getByText('Left knee caves on the last rep, is this OK?', { exact: true })).toBeVisible();
  await page.screenshot({ path: `${shots}/composer-uploading.png`, fullPage: true });

  await expect(page.getByText('Video sent. It will play here once it has processed.', { exact: true })).toBeVisible({ timeout: 30_000 });
  // HEAD, the dropped PATCH, then a HEAD that finds Stream still at 0 and a PATCH that lands.
  expect(tus).toEqual([
    { method: 'HEAD', status: 200 },
    { method: 'PATCH', status: 'aborted' },
    { method: 'HEAD', status: 200 },
    { method: 'PATCH', status: 204 },
  ]);
  expect(videoPosts).toHaveLength(1);
  const message = page.locator('.comm-messages li').filter({ hasText: 'Left knee caves on the last rep' });
  await expect(message.getByText(/Processing video…/)).toBeVisible();
  await expect(page.getByRole('note').filter({ hasText: 'Form check:' })).toBeHidden();
  await page.screenshot({ path: `${shots}/thread-processing.png`, fullPage: true });

  // Stream finishes; its signed webhook marks the client video ready (not a Media Asset).
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(streamUid)}`)).status()).toBe(200);
  const webhookBody = JSON.stringify({ uid: streamUid, modified: new Date().toISOString(), readyToStream: true, status: { state: 'ready' }, meta: { kind: 'client_submission', messageId } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'e2e-stream-webhook-secret').update(`${timestamp}.${webhookBody}`).digest('hex');
  const webhook = await request.post('http://127.0.0.1:4321/api/media/stream/webhook', {
    data: webhookBody,
    headers: { 'Content-Type': 'application/json', 'Webhook-Signature': `time=${timestamp},sig1=${signature}` },
  });
  expect(webhook.status(), await webhook.text()).toBe(200);
  await expect(webhook.json()).resolves.toMatchObject({ kind: 'client_submission', messageId, status: 'ready' });

  // The open thread re-polls every 8 s while a video is processing.
  const play = message.getByRole('button', { name: /Play video/ });
  await expect(play).toBeVisible({ timeout: 20_000 });
  await play.click();
  const player = message.locator('iframe[title="Video message"]');
  await expect(player).toBeVisible();
  const iframeSrc = new URL(await player.getAttribute('src') ?? '');
  expect(iframeSrc.origin).toBe('https://customer-e2e.cloudflarestream.com');
  expect(iframeSrc.pathname).toBe(`/${encodeURIComponent(`e2e-signed-token-${streamUid}`)}/iframe`);
  expect(iframeSrc.searchParams.get('autoplay')).toBe('true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${shots}/thread-ready-playing.png`, fullPage: true });

  // Only the client who sent it may sign playback.
  const playback = (who: string) => page.context().request.get(`${app}/api/communication/videos/${encodeURIComponent(messageId)}/playback?impersonate=${encodeURIComponent(who)}`);
  const owner = await playback(email);
  expect(owner.status()).toBe(200);
  expect(owner.headers()['cache-control']).toContain('no-store');
  await expect(owner.json()).resolves.toMatchObject({ delivery: { iframeUrl: expect.stringContaining('e2e-signed-token-') } });
  await registerClientFixture(request, 'e2e-message-video-other@example.com');
  const other = await playback('e2e-message-video-other@example.com');
  expect(other.status()).toBe(403);
  expect(await other.text()).not.toContain(streamUid);

  // Coach OS Communication shows the same message and plays it through its proxy.
  const coachContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const coach = await coachContext.newPage();
  await coach.route('https://customer-e2e.cloudflarestream.com/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fake Stream player</title>' }));
  let setRequests = 0;
  coach.on('request', req => { if (new URL(req.url()).searchParams.get('view') === 'video-workouts') setRequests++; });
  await coach.goto(`http://127.0.0.1:4322/builder/${encodeURIComponent(email)}?view=messages`);
  const conversation = coach.getByRole('button', { name: new RegExp(exercise) }).first();
  await expect(conversation).toBeVisible();
  expect(setRequests).toBe(0);
  await conversation.click();
  const coachMessage = coach.locator('.comm-messages li').filter({ hasText: 'Left knee caves on the last rep' });
  await expect(coachMessage).toBeVisible();
  await coachMessage.getByRole('button', { name: 'Edit exercise and set' }).click();
  await expect(coachMessage.getByLabel('Exercise', { exact: true })).toHaveValue(occurrenceId);
  await expect(coachMessage.getByLabel('Set (optional)').locator('option')).toHaveCount(4);
  expect(setRequests).toBe(1);
  await coachMessage.getByRole('button', { name: 'Cancel' }).click();
  const coachPlayback = coach.waitForResponse(response => new URL(response.url()).pathname === `/api/client-communication/videos/${encodeURIComponent(messageId)}/playback`);
  await coachMessage.getByRole('button', { name: /^Play video/ }).click();
  expect((await coachPlayback).status()).toBe(200);
  const coachPlayer = coachMessage.locator('iframe[title="Video message"]');
  await expect(coachPlayer).toBeVisible();
  expect(await coachPlayer.getAttribute('src')).toContain(`https://customer-e2e.cloudflarestream.com/${encodeURIComponent(`e2e-signed-token-${streamUid}`)}/iframe`);
  await coach.screenshot({ path: `${shots}/coach-os-communication.png`, fullPage: true });

  // Issue #288: Download saves the original MP4. The hourly archive job has not
  // run, so the click archives it first. Stream's download host is unreachable
  // from the Coach OS server here, so the on-demand POST is answered in the
  // browser (pending once, then archived; the server step has its own test in
  // client-video-archive.test.ts) with the archive copy seeded on disk, and the
  // GET that saves the file is the real route.
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  const archiveCopy = Buffer.from(`e2e archive copy of ${messageId}`);
  await mkdir(archiveDir, { recursive: true });
  await writeFile(path.join(archiveDir, `${messageId}.mp4`), archiveCopy);
  try {
    let archivePosts = 0;
    await coach.route(url => new URL(url).pathname === `/api/client-communication/videos/${encodeURIComponent(messageId)}/archive`, async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      archivePosts++;
      const pending = archivePosts === 1;
      return route.fulfill({ status: pending ? 202 : 200, contentType: 'application/json', body: JSON.stringify(pending ? { status: 'pending', percentComplete: 40 } : { status: 'archived', sizeBytes: archiveCopy.byteLength }) });
    });
    const downloading = coach.waitForEvent('download');
    await coachMessage.locator('.comm-video-more > summary').click();
    await coachMessage.getByRole('button', { name: 'Download video' }).click();
    await expect(coachMessage.getByRole('status').filter({ hasText: 'Preparing download… 40%' })).toBeVisible();
    const downloaded = await downloading;
    expect(archivePosts).toBe(2);
    expect(downloaded.suggestedFilename()).toBe(`video-client-${today}-video-split-squat.mp4`);
    expect(await readFile((await downloaded.path())!)).toEqual(archiveCopy);
    await expect(coachMessage.getByText('Archived in Coach OS')).toBeVisible();
    await coachMessage.locator('.comm-video-more > summary').click();
    await expect(coachMessage.getByRole('button', { name: 'Download video' })).toBeEnabled();
    await coach.screenshot({ path: `${shots}/coach-os-downloaded.png`, fullPage: true });
  } finally {
    await rm(archiveDir, { recursive: true, force: true });
  }
  await coachContext.close();
});

// Issue #518: after an interrupted send, picking the same clip again resumes
// that message only from where it was sent with no new note. From another
// conversation with a new note it is a fresh message carrying that note.
test('picking the same clip after an interrupted send resumes only its own message', async ({ page, request }) => {
  test.setTimeout(90_000);
  const who = 'e2e-video-retry@example.com';
  await registerClientFixture(request, who);
  const messages = `${app}/dashboard/messages?impersonate=${encodeURIComponent(who)}`;
  const clip = fixture('client-video-3s.webm');
  // Every chunk drops, so a sent video stays uploading until the page goes away.
  await page.route('http://127.0.0.1:4321/test/cloudflare/stream-upload/**', route => route.request().method() === 'PATCH' ? route.abort('connectionreset') : route.fallback());
  const videoStart = () => page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/communication/videos');
  type Started = { message: { id: string; body: string; conversation_id: string } };

  // Another conversation to pick the clip from later.
  await page.goto(`${messages}&compose=1`);
  await page.getByLabel('Message Coach', { exact: true }).fill('Question about sleep');
  const textSent = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/communication');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const otherThread = (await (await textSent).json() as Started).message.conversation_id;

  // The first send stores its message, then its upload is interrupted.
  await page.goto(`${messages}&compose=1`);
  await page.getByLabel('Record or choose a video').setInputFiles(clip);
  await expect(page.getByRole('list', { name: 'Attachments to send' })).toContainText('client-video-3s.webm');
  await page.getByLabel('Message Coach', { exact: true }).fill('Knee caving?');
  const firstStart = videoStart();
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const first = await (await firstStart).json() as Started;
  await expect(page.getByText('Waiting for a connection… The upload carries on where it stopped.')).toBeVisible({ timeout: 15_000 });

  // The same clip from the other conversation with a new note: a fresh message with that note.
  await page.goto(`${messages}&conversationId=${encodeURIComponent(otherThread)}`);
  await page.getByLabel('Record or choose a video').setInputFiles(clip);
  await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('Hip shift on this one?');
  const freshStart = videoStart();
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  const fresh = await freshStart;
  const freshRequest = fresh.request().postDataJSON() as Record<string, unknown>;
  expect(freshRequest).toMatchObject({ conversationId: otherThread, body: 'Hip shift on this one?' });
  expect(freshRequest.messageId).not.toBe(first.message.id);
  expect((await fresh.json() as Started).message).toMatchObject({ body: 'Hip shift on this one?', conversation_id: otherThread });
  const thread = page.locator('.comm-messages');
  await expect(thread.getByText('Hip shift on this one?', { exact: true })).toBeVisible();
  await expect(thread.getByText('Knee caving?', { exact: true })).toHaveCount(0);

  // The same clip from the conversation the first send opened, with no note: that message resumes.
  await page.goto(`${messages}&conversationId=${encodeURIComponent(first.message.conversation_id)}`);
  await page.getByLabel('Record or choose a video').setInputFiles(clip);
  await expect(page.getByRole('list', { name: 'Attachments to send' })).toContainText('client-video-3s.webm');
  const resumeStart = videoStart();
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  const resumed = await resumeStart;
  expect(resumed.status()).toBe(200);
  expect(resumed.request().postDataJSON()).toMatchObject({ messageId: first.message.id, body: 'Knee caving?' });
  await expect(page.locator('.comm-messages li').filter({ hasText: 'Knee caving?' })).toHaveCount(1);
});

// Issue #519: a client can pause a sent video's upload, whether a chunk is on
// its way or the upload is waiting to retry. Pausing frees the panel, keeps the
// stored message, and Resume upload finishes that same message.
test('a client pauses a video upload mid-chunk and while it waits to retry, then resumes it', async ({ page, request }) => {
  test.setTimeout(90_000);
  const who = 'e2e-video-pause@example.com';
  await registerClientFixture(request, who);
  // `hang` holds a PATCH open like a dead connection, `drop` fails it, `pass` lets it through.
  let mode: 'hang' | 'drop' | 'pass' = 'hang';
  let hung!: () => void;
  const patchHung = new Promise<void>(resolve => { hung = resolve; });
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  await page.route('http://127.0.0.1:4321/test/cloudflare/stream-upload/**', async route => {
    if (route.request().method() !== 'PATCH' || mode === 'pass') return route.fallback();
    if (mode === 'drop') return route.abort('connectionreset');
    hung();
    // Never answered: the page aborts it. Playwright may refuse a late abort of a cancelled request.
    await released;
    await route.abort('connectionreset').catch(() => undefined);
  });
  const videoStart = () => page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/communication/videos');

  await page.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(who)}&compose=1`);
  await page.getByLabel('Record or choose a video').setInputFiles(fixture('client-video-3s.webm'));
  await expect(page.getByRole('list', { name: 'Attachments to send' })).toContainText('client-video-3s.webm');
  await page.getByLabel('Message Coach', { exact: true }).fill('Bar path drifting?');
  const firstStart = videoStart();
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  const first = await (await firstStart).json() as { message: { id: string; conversation_id: string } };
  const thread = page.locator('.comm-messages');
  const pause = page.getByRole('button', { name: 'Pause upload', exact: true });
  const back = page.getByRole('button', { name: 'Back to messages', exact: true });
  const paused = page.getByText('Your message stays saved in its conversation. Resume to finish sending the video.', { exact: true });

  // Mid-chunk: the upload is locked until Pause.
  await patchHung;
  await expect(page.getByText(/^Uploading video… \d+%$/)).toBeVisible();
  await expect(back).toBeDisabled();
  await pause.click();
  // Paused while the PATCH is still held open: only the page's own abort can have ended it.
  await expect(page.getByText(/^Upload paused at \d+%\.$/)).toBeVisible();
  release();
  await expect(paused).toBeVisible();
  await expect(thread.getByText('Bar path drifting?', { exact: true })).toBeVisible();
  await page.screenshot({ path: `${shots}/composer-paused.png`, fullPage: true });
  // The composer is free, and a reply goes to the conversation the video opened.
  const replySent = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/communication');
  await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('Filmed from the side this time');
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  expect((await replySent).request().postDataJSON()).toMatchObject({ conversationId: first.message.conversation_id });
  await expect(thread.getByText('Filmed from the side this time', { exact: true })).toBeVisible();
  // The send has settled (the button reads Working… until then), so the back tap below is not ignored.
  await expect(page.getByRole('button', { name: 'Send reply', exact: true })).toBeVisible();
  await expect(paused).toBeVisible();

  // The conversation switch is free, and the paused upload is still there after coming back.
  await back.click();
  await page.getByRole('button', { name: /Bar path drifting\?/ }).click();
  await expect(paused).toBeVisible();

  // Waiting to retry: Resume replays the same message, every chunk drops, and Pause stops the wait.
  mode = 'drop';
  const resumedStart = videoStart();
  await page.getByRole('button', { name: 'Resume upload', exact: true }).click();
  expect((await resumedStart).request().postDataJSON()).toMatchObject({ messageId: first.message.id, body: 'Bar path drifting?' });
  await expect(page.getByText('Waiting for a connection… The upload carries on where it stopped.')).toBeVisible({ timeout: 15_000 });
  await pause.click();
  await expect(paused).toBeVisible();
  await expect(back).toBeEnabled();

  // Resume while still offline: the saved message stays paused, and the panel stays free.
  const startPath = (url: URL) => url.pathname === '/api/communication/videos';
  await page.route(startPath, route => route.abort('internetdisconnected'));
  await page.getByRole('button', { name: 'Resume upload', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Failed to fetch' })).toBeVisible();
  await expect(paused).toBeVisible();
  await expect(back).toBeEnabled();
  await expect(page.getByRole('textbox', { name: 'Reply', exact: true })).toBeEnabled();

  // After a reload, the same clip from that conversation recovers the saved message; still offline, it pauses and leaves the composer.
  await page.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(who)}&conversationId=${encodeURIComponent(first.message.conversation_id)}`);
  await page.getByLabel('Record or choose a video').setInputFiles(fixture('client-video-3s.webm'));
  await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('Bar path drifting?');
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(paused).toBeVisible();
  await expect(page.getByRole('list', { name: 'Attachments to send' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Reply', exact: true })).toHaveValue('');
  await expect(back).toBeEnabled();
  await page.unroute(startPath);

  // The connection is back: Resume finishes the one stored message.
  mode = 'pass';
  const finalStart = videoStart();
  await page.getByRole('button', { name: 'Resume upload', exact: true }).click();
  expect((await finalStart).request().postDataJSON()).toMatchObject({ messageId: first.message.id });
  await expect(page.getByText('Video sent. It will play here once it has processed.', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(thread.locator('li').filter({ hasText: 'Bar path drifting?' })).toHaveCount(1);
  await expect(pause).toHaveCount(0);
});

test.describe('status polling (#524 L6)', () => {
  // sw.js would hide the stubbed /api/communication reads from page.route.
  test.use({ serviceWorkers: 'block' });

  test('a processing poll keeps the earlier page and keeps polling after a dropped request', async ({ page, request }) => {
    const who = 'e2e-video-polling@example.com';
    await registerClientFixture(request, who);
    const thread = { id: 'thread-polling', title: exercise, workout_date: null, exercise_name: exercise, updated_at: Date.UTC(2026, 10, 2) };
    const older = { id: 'message-older', sender: 'coach', body: 'Earlier reply from Coach about knee tracking.', created_at: Date.UTC(2026, 10, 1) };
    const video = (status: 'processing' | 'ready') => ({ id: 'message-video', sender: 'client', body: 'Second set, better?', created_at: Date.UTC(2026, 10, 2), video: { status, duration_seconds: 3, aspect: 1, expires_at: Date.UTC(2027, 0, 1), abandoned: false } });
    // The thread opens on its newest page; Earlier messages reads the one older page.
    let opened = false;
    const polls: string[] = [];
    let poll: 'processing' | 'drop' | 'ready' = 'processing';
    await page.route(url => url.pathname === '/api/communication', async route => {
      const url = new URL(route.request().url());
      if (route.request().method() === 'POST') return route.fulfill({ json: {} });
      const conversationId = url.searchParams.get('conversationId');
      if (!conversationId) return route.fulfill({ json: { conversations: [thread], hasMore: false, nextCursor: null, workouts: [] } });
      if (url.searchParams.get('cursor') === 'older') return route.fulfill({ json: { conversation: thread, messages: [older], hasMore: false, nextCursor: null } });
      if (opened) {
        polls.push(poll);
        if (poll === 'drop') return route.abort('internetdisconnected');
      }
      opened = true;
      return route.fulfill({ json: { conversation: thread, messages: [video(poll === 'ready' ? 'ready' : 'processing')], hasMore: true, nextCursor: 'older' } });
    });
    // Advance the page's fake clock a second at a time until a poll of this kind is answered.
    // The clock also runs in real time, so an extra poll of the previous kind may slip in.
    const polled = (kind: typeof poll) => expect.poll(async () => { await page.clock.runFor(1_000); return polls.includes(kind); }, { timeout: 15_000, intervals: [50] }).toBe(true);

    await page.clock.install();
    await page.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(who)}&conversationId=${thread.id}`);
    const messages = page.locator('.comm-messages');
    const processing = messages.getByText(/Processing video…/);
    await expect(processing).toBeVisible();
    await page.getByRole('button', { name: 'Earlier messages', exact: true }).click();
    await expect(messages.getByText(older.body, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Earlier messages', exact: true })).toHaveCount(0);

    // A poll that finds the video still processing merges into the loaded thread.
    await polled('processing');
    await expect(processing).toBeVisible();
    await expect(messages.locator('li[data-message-id]')).toHaveCount(2);
    await expect(messages.getByText(older.body, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Earlier messages', exact: true })).toHaveCount(0);

    // A dropped poll still schedules the next one.
    poll = 'drop';
    await polled('drop');
    poll = 'ready';
    await polled('ready');
    await expect(processing).toHaveCount(0);
    await expect(messages.getByRole('button', { name: /Play video/ })).toBeVisible();
    await expect(messages.getByText(older.body, { exact: true })).toBeVisible();
    await expect(messages.locator('li[data-message-id]')).toHaveCount(2);
    // The poll's own cursor does not bring back an exhausted Earlier messages.
    await expect(page.getByRole('button', { name: 'Earlier messages', exact: true })).toHaveCount(0);
  });
});
