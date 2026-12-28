import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { localD1File } from './support/d1-migrations.mjs';
import { savedDraftShapes } from './support/markup-draft';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

test.use({ actionTimeout: 15_000 });

// Issue #79: what the coach writes and draws is saved in Coach OS, so two
// browsers (two contexts here, sharing nothing) show the same draft.

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const shots = 'test-results/reply-drafts';
const question = 'Is my knee caving at the bottom?';
const hideToolbar = { style: 'astro-dev-toolbar { display: none; }' };

/** A client with a processed video, archived on disk, and a second conversation. */
async function seed(request: APIRequestContext, email: string) {
  const plan = { name: 'Draft Client', email, joined: '2026-01-01', trainingPlan: [] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret }, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const write = async (body: string) => {
    const response = await request.post(`${app}/api/communication?impersonate=${encodeURIComponent(email)}`, { headers: { Origin: app }, data: { action: 'send', messageId: randomUUID(), body } });
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()).message as { id: string; conversation_id: string };
  };
  const { id: messageId, conversation_id: conversationId } = await write(question);
  await write('Can we move Friday?');
  const db = new DatabaseSync(localD1File('.e2e-state/d1'));
  db.exec('PRAGMA busy_timeout = 5000');
  const now = Date.now();
  db.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, width, height, upload_expires_at, created_at, ready_at, scheduled_deletion_at, archived_at)
    VALUES (?, ?, ?, 'ready', 100, 2, 320, 240, 1, ?, ?, ?, ?)`).run(messageId, randomUUID().replaceAll('-', ''), email, now, now, now + 86_400_000, now);
  db.close();
  // Today reads the local mirror.
  const mirror = new DatabaseSync('.e2e-state/coach.db');
  mirror.exec('PRAGMA busy_timeout = 5000');
  mirror.prepare("INSERT INTO clients (email, name, status) VALUES (?, 'Draft Client', 'active')").run(email);
  mirror.close();
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  await copyFile(path.join('e2e', 'fixtures', 'markup-source-2s-30fps.webm'), path.join(archiveDir, `${messageId}.mp4`));
  return { messageId, conversationId, archiveDir };
}

/** Stream's download host is unreachable here; the archive copy is already on disk. Any question put to the coach fails the test unless it is expected. */
async function prepare(page: Page, questions: string[]) {
  page.on('dialog', dialog => { questions.push(dialog.message()); void dialog.accept(); });
  await page.route(url => url.pathname.endsWith('/archive'), route => route.request().method() === 'POST' ? route.fulfill({ json: { status: 'archived', sizeBytes: 100 } }) : route.fallback());
}
const messages = (email: string) => `${coachOs}/builder/${encodeURIComponent(email)}?view=messages`;
const row = (page: Page, name: string) => page.locator('.comm-inbox li').filter({ hasText: name });
const reply = (page: Page) => page.getByRole('textbox', { name: 'Reply', exact: true });

test('a reply and a mark-up started in one browser are finished in another, conflicts and failed saves are shown, and an agent draft says so', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  const email = `e2e-reply-drafts-${randomUUID().slice(0, 8)}@example.com`;
  const { messageId, conversationId, archiveDir } = await seed(request, email);
  const elsewhere = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  elsewhere.setDefaultTimeout(15_000);
  const second = await elsewhere.newPage();
  const questions: string[] = [];
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await prepare(page, questions);
    await prepare(second, questions);

    // A mark-up an older version kept in this browser alone is imported once, then removed here.
    await page.goto(`${coachOs}/api/client-communication/drafts?email=${encodeURIComponent(email)}`);
    const oldDrafts = (add: Record<string, unknown> | null) => page.evaluate(async add => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 240 });
      canvas.getContext('2d')!.fillRect(0, 0, 320, 240);
      const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      return new Promise<number>((resolve, reject) => {
        const opened = indexedDB.open('coach-os-frame-markup', 1);
        opened.onupgradeneeded = () => { opened.result.createObjectStore('drafts', { keyPath: 'sourceMessageId' }).createIndex('scope', 'scope'); };
        opened.onerror = () => reject(opened.error);
        opened.onsuccess = () => {
          const change = opened.result.transaction('drafts', 'readwrite');
          const store = change.objectStore('drafts');
          if (add) store.put({ ...add, frames: [{ timeMs: 500, width: 320, height: 240, image, shapes: [{ tool: 'line', colour: '#ff3b30', from: { x: 20, y: 20 }, to: { x: 200, y: 180 } }] }] });
          const count = store.count();
          change.oncomplete = () => { opened.result.close(); resolve(count.result); };
        };
      });
    }, add);
    expect(await oldDrafts({ sourceMessageId: messageId, scope: `/api/client-communication?email=${encodeURIComponent(email)}`, conversationId, title: 'Knee check', messageId: randomUUID(), body: 'Knee out.', notify: false, updatedAt: 1 })).toBe(1);
    await page.goto(messages(email));
    await expect(page.getByRole('note').filter({ hasText: 'Unsent mark-up on Knee check: 1 still.' })).toBeVisible();
    await expect.poll(() => oldDrafts(null)).toBe(0);
    expect((await savedDraftShapes(page, messageId)).flat().map(shape => shape.tool)).toEqual(['line']);

    // Text saves by itself, and switching conversations asks nothing.
    await row(page, 'Can we move Friday?').getByRole('button').click();
    await reply(page).fill('Friday at nine works.');
    await expect(page.getByText('Draft saved')).toBeVisible();
    await row(page, 'Is my knee').getByRole('button').click();
    await expect(page.locator('.comm-messages').getByText(question)).toBeVisible();
    await expect(row(page, 'Can we move Friday?').getByText('Draft', { exact: true })).toBeVisible();
    await expect(page.locator('.comm-messages li').filter({ hasText: question }).getByText('Draft · 1 still', { exact: true })).toBeVisible();
    await expect(reply(page)).toHaveValue('');
    await page.screenshot({ path: `${shots}/drafts-in-list-and-on-video.png`, ...hideToolbar });

    // The other browser has both. Its edit makes this one stale.
    await second.goto(messages(email));
    await row(second, 'Can we move Friday?').getByRole('button').click();
    await expect(reply(second)).toHaveValue('Friday at nine works.');
    await reply(second).fill('Friday at ten works.');
    await expect(second.getByText('Draft saved')).toBeVisible();
    await row(page, 'Can we move Friday?').getByRole('button').click();
    await expect(reply(page)).toHaveValue('Friday at nine works.');
    await reply(page).fill('Friday at noon works.');
    const conflict = page.getByRole('alert').filter({ hasText: 'This draft changed in another tab or browser' });
    await expect(conflict).toContainText('Friday at ten works.');
    await expect(reply(page)).toHaveValue('Friday at noon works.');
    await page.screenshot({ path: `${shots}/conflict.png`, ...hideToolbar });
    await conflict.getByRole('button', { name: 'Keep mine' }).click();
    await expect(page.getByText('Draft saved')).toBeVisible();

    // A lost connection says so and keeps the text.
    await page.route('**/api/client-communication/drafts**', route => route.abort());
    await reply(page).fill('Friday at noon works. Same place.');
    const failed = page.getByRole('alert').filter({ hasText: 'Draft not saved.' });
    await expect(failed).toBeVisible();
    await page.screenshot({ path: `${shots}/save-failed.png`, ...hideToolbar });
    await page.unroute('**/api/client-communication/drafts**');
    await failed.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('Draft saved')).toBeVisible();

    // Both wait on Today.
    const today = await elsewhere.newPage();
    await today.goto(coachOs);
    await today.getByRole('region', { name: 'Waiting on you' }).getByRole('button', { name: /unsent reply/ }).click();
    await expect(today.locator('.today-queue li').filter({ hasText: 'Draft Client' }).filter({ hasText: 'Unsent reply' })).toHaveCount(2);
    await today.screenshot({ path: `${shots}/today.png`, ...hideToolbar });
    await today.close();

    // The mark-up is finished and sent from the other browser.
    await second.getByRole('button', { name: 'Resume mark-up' }).first().click();
    const dialog = second.getByRole('dialog', { name: "Mark up Draft Client's video" });
    await expect(dialog.getByLabel('Reply (optional)')).toHaveValue('Knee out.');
    await expect(dialog.locator('canvas')).toHaveAttribute('aria-label', 'Still at 0:00.50. Draw on it.');
    const box = (await dialog.locator('canvas').boundingBox())!;
    await second.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.7);
    await second.mouse.down();
    await second.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.3, { steps: 5 });
    await second.mouse.up();
    await expect.poll(async () => (await savedDraftShapes(second, messageId)).flat().map(shape => shape.tool)).toEqual(['line', 'arrow']);
    await second.screenshot({ path: `${shots}/markup-resumed.png`, ...hideToolbar });
    await dialog.getByRole('button', { name: 'Send still', exact: true }).click();
    await expect(dialog).toHaveCount(0, { timeout: 20_000 });
    await expect(second.locator('.comm-messages li').filter({ hasText: 'Knee out.' })).toHaveCount(1);
    expect(await savedDraftShapes(second, messageId)).toEqual([]);

    // Sending the text here empties the other browser's composer once it looks again.
    await page.getByRole('button', { name: 'Send reply', exact: true }).click();
    await expect(page.locator('.comm-messages li').filter({ hasText: 'Friday at noon works. Same place.' })).toHaveCount(1);
    await expect(reply(page)).toHaveValue('');
    await second.reload();
    await expect(row(second, 'Can we move Friday?')).toBeVisible();
    await expect(second.locator('.comm-state[data-state="draft"], .comm-video-draft, .comm-markup-draft')).toHaveCount(0);

    // An agent writes a draft with the command. It says so until the coach edits it.
    const { stdout } = await promisify(execFile)('npm', ['--silent', '--prefix', 'tools/coach-os', 'run', 'client:drafts', '--', 'write', '--email', email, '--conversation', conversationId, '--text', 'Push the knees out.', '--url', coachOs], { env: { ...process.env, COACH_OS_PUBLIC_ORIGIN: coachOs, COACH_OS_DEFAULTS_ENV: 'none' } });
    expect(JSON.parse(stdout).draft.writtenBy).toBe('agent');
    await second.reload();
    await expect(row(second, 'Is my knee').getByText('Draft by an agent')).toBeVisible();
    await row(second, 'Is my knee').getByRole('button').click();
    await expect(reply(second)).toHaveValue('Push the knees out.');
    await expect(second.getByText('Written by an agent.')).toBeVisible();
    await second.screenshot({ path: `${shots}/agent-draft.png`, ...hideToolbar });
    await expect(reply(second)).toBeEnabled();
    await reply(second).press('End');
    await reply(second).pressSequentially(' Slowly.');
    await expect(second.getByText('Draft saved')).toBeVisible();
    await expect(second.getByText('Written by an agent.')).toHaveCount(0);

    // Discard is the one thing that asks.
    expect(questions).toEqual([]);
    await second.getByRole('button', { name: 'Discard draft' }).click();
    await expect(reply(second)).toHaveValue('');
    expect(questions).toEqual(['Discard this draft?']);
    await second.reload();
    await row(second, 'Is my knee').getByRole('button').click();
    await expect(reply(second)).toBeEnabled();
    await expect(reply(second)).toHaveValue('');
    await expect(second.locator('.comm-state[data-state="draft"], .comm-state-chip[data-state="draft"]')).toHaveCount(0);
  } finally {
    await elsewhere.close();
    await rm(archiveDir, { recursive: true, force: true });
  }
});
