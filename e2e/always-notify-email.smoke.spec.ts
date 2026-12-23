import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { APIRequestContext, Page, Route } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';
import { openClientEditor } from './support/today-client-editor';

// Issue #337: a client's Always notify by email setting, saved from their
// Coach OS client page, decides where every reply composer's Also notify by
// email starts: the text composer, attachments (the same box) and Frame
// Markup. The send is stubbed: each reply is stored for real with notify off,
// and the response reports the email as sent only when the composer asked
// for it, so no email provider is ever called.

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const email = 'e2e-always-email@example.com';
const name = 'Always Email Client';
const occurrenceId = 'occurrence:always-email-row';
const exercise = 'Always Email Row';
const serviceHeaders = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };

test.use({ viewport: { width: 1280, height: 900 } });

// The dev toolbar is a tooling overlay pinned to the bottom, over the composer's tick box.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
    const style = document.createElement('style');
    style.textContent = 'astro-dev-toolbar { display: none !important; }';
    document.head.appendChild(style);
  }));
});

/** The client is in production's registry (where the setting lives) and in Coach OS's mirror (which lists them). */
function registerClient() {
  const root = process.cwd();
  execFileSync(path.join(root, 'node_modules/.bin/wrangler'), [
    'd1', 'execute', 'coach-os-db', '--local', '--config', 'wrangler.example.toml', '--persist-to', path.join(root, '.e2e-state/d1'),
    '--command', `INSERT OR IGNORE INTO clients (email, name, status) VALUES ('${email}', '${name}', 'active')`,
  ], { cwd: root, env: { ...process.env, WRANGLER_LOG: 'error' }, stdio: 'ignore' });
  const mirror = new DatabaseSync(path.join(root, '.e2e-state/coach.db'));
  try { mirror.prepare("INSERT OR IGNORE INTO clients (email, name, status, display_order) VALUES (?, ?, 'active', 0)").run(email, name); }
  finally { mirror.close(); }
}

/** A client form check with a ready video, so its message offers Mark up. */
async function seedClientVideo(request: APIRequestContext) {
  const messageId = randomUUID();
  const asClient = `impersonate=${encodeURIComponent(email)}`;
  const headers = { Origin: app };
  const bytes = Buffer.alloc(2048, 1);
  const start = await request.post(`${app}/api/communication/videos?${asClient}`, { headers, data: { messageId, body: 'Is my back rounding here?', workoutDate: '2026-09-09', occurrenceId, sizeBytes: bytes.byteLength, durationSeconds: 2 } });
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

/** Stub the email: store each send with notify off, and answer "sent" only when the composer asked for an email. */
async function stubEmail(page: Page) {
  const asked: boolean[] = [];
  await page.route(url => new URL(url).pathname === '/api/client-communication', async (route: Route) => {
    const request = route.request();
    const input = request.method() === 'POST' ? request.postDataJSON() as { action?: string; notify?: boolean } : null;
    if (input?.action !== 'send') return route.fallback();
    asked.push(input.notify === true);
    const response = await route.fetch({ postData: JSON.stringify({ ...input, notify: false }) });
    const result = await response.json();
    if (input.notify && result.message) result.message.notification_status = 'sent';
    return route.fulfill({ response, json: result });
  });
  return asked;
}

async function openEditor(page: Page) {
  await openClientEditor(page, coachOs, name);
  const setting = page.getByRole('checkbox', { name: /Always notify by email/ });
  await expect(setting).toBeEnabled();
  return setting;
}

async function setting(request: APIRequestContext) {
  const response = await request.get(`${coachOs}/api/client-communication?email=${encodeURIComponent(email)}&view=settings`);
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()).emailRepliesByDefault;
}

test('Always notify by email starts every reply composer ticked for that client, and only that reply can opt out', async ({ page, request }) => {
  test.setTimeout(120_000);
  const plan = { name, email, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Pull day', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId, name: exercise, uniform: true, perRound: [{ reps: '10', load: '', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: serviceHeaders, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  registerClient();
  const videoMessageId = await seedClientVideo(request);
  // Stream's download host is unreachable here; the dialog's tick box does not need the video itself.
  await page.route(url => new URL(url).pathname === `/api/client-communication/videos/${encodeURIComponent(videoMessageId)}/archive`, route => route.request().method() === 'POST'
    ? route.fulfill({ json: { status: 'archived', sizeBytes: 2048 } })
    : route.fallback());

  // Off by default, saved from the client page, still on after a reload.
  let box = await openEditor(page);
  await expect(box).not.toBeChecked();
  await box.check();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await page.screenshot({ path: 'test-results/always-notify-email/setting.png' });
  box = await openEditor(page);
  await expect(box).toBeChecked();
  expect(await setting(request)).toBe(true);

  // On: the composer opens ticked, and the reply is emailed.
  const asked = await stubEmail(page);
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
  const notify = page.getByLabel('Also notify by email');
  await expect(notify).toBeChecked();
  await page.getByLabel(`Message ${name}`, { exact: true }).fill('Keep the elbows tucked this week.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Message sent. Email notification sent.', { exact: true })).toBeVisible();
  expect(asked).toEqual([true]);

  // The next reply starts ticked again; unticking it sends that one reply without email and leaves the setting on.
  await expect(notify).toBeChecked();
  await notify.uncheck();
  await page.getByLabel('Reply', { exact: true }).fill('No email for this one.');
  await page.getByRole('button', { name: 'Send reply', exact: true }).click();
  await expect(page.getByText('Message sent to the dashboard.', { exact: true })).toBeVisible();
  expect(asked).toEqual([true, false]);
  await expect(notify).toBeChecked();
  expect(await setting(request)).toBe(true);

  // Frame Markup opens ticked too.
  await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
  const videoMessage = page.locator('.comm-messages li').filter({ hasText: 'Is my back rounding here?' });
  await videoMessage.getByRole('button', { name: 'Mark up', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Mark up ${name}'s video` });
  await expect(dialog.getByLabel('Also notify by email')).toBeChecked();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // Off: every composer opens unticked as before, and the reply is not emailed.
  box = await openEditor(page);
  await box.uncheck();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  expect(await setting(request)).toBe(false);
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
  await expect(notify).not.toBeChecked();
  await page.getByLabel(`Message ${name}`, { exact: true }).fill('Dashboard only.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByText('Message sent to the dashboard.', { exact: true })).toBeVisible();
  expect(asked).toEqual([true, false, false]);
  await page.getByRole('button', { name: new RegExp(exercise) }).first().click();
  await videoMessage.getByRole('button', { name: 'Mark up', exact: true }).click();
  await expect(dialog.getByLabel('Also notify by email')).not.toBeChecked();
});
