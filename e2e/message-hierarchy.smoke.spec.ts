import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { APIRequestContext, Page } from '@playwright/test';
import { localD1File } from './support/d1-migrations.mjs';
import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from './support/react-browser-test';
import { serviceIdentity } from './support/service-identity';

/**
 * Video messages in Coach OS (issue #83): the video leads, one main action,
 * the rest in More, and the states of a conversation. The client's own view of
 * the same messages keeps its plain Video button. Synthetic footage only.
 */

test.use({ viewport: { width: 1280, height: 900 }, actionTimeout: 15_000 });

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const shots = 'test-results/message-hierarchy';
const headers = { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret };
const DAY = 86_400_000;
const workoutDate = '2026-12-22';
const still = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 90 160"><rect width="90" height="160" fill="#56708f"/><circle cx="45" cy="60" r="16" fill="#d6695a"/></svg>';

type Video = { status?: string; expired?: boolean; archived?: boolean; abandoned?: boolean; tagged?: boolean; portrait?: boolean };

function insertVideo(email: string, messageId: string, video: Video) {
  const db = new DatabaseSync(localD1File('.e2e-state/d1'));
  db.exec('PRAGMA busy_timeout = 5000');
  const now = Date.now();
  const uid = randomUUID().replaceAll('-', '');
  db.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, width, height, preview_url, upload_expires_at, created_at, ready_at, scheduled_deletion_at, archived_at, exercise_name, workout_date, occurrence_id, set_round)
    VALUES (?, ?, ?, ?, 100, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(messageId, uid, email, video.status ?? 'ready', video.portrait === false ? 320 : 180, video.portrait === false ? 180 : 320,
    `https://customer-e2e.cloudflarestream.com/${uid}/watch`, video.abandoned ? 1 : now + DAY, now, now, video.expired ? now - 1 : now + 80 * DAY, video.archived ? now : null,
    ...(video.tagged ? ['Back squat', workoutDate, 'squat', 1] : [null, null, null, null]));
  db.close();
}

async function setup(request: APIRequestContext, name: string) {
  const email = `hierarchy-${randomUUID()}@example.com`;
  const day = { date: workoutDate, title: 'Lower B', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId: 'squat', name: 'Back squat', uniform: true, perRound: [{ reps: '5', load: '20 kg', rpe: '' }], notes: '' },
  ] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers, data: { email, data: JSON.stringify({ name, email, joined: '2026-01-01', trainingPlan: [day] }) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const archive = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archive, { recursive: true });
  return {
    email,
    async write(body: string, { conversationId, video }: { conversationId?: string; video?: Video } = {}) {
      const response = await request.post(`${app}/api/communication?impersonate=${encodeURIComponent(email)}`, { headers: { Origin: app }, data: { action: 'send', messageId: randomUUID(), body, conversationId } });
      expect(response.status(), await response.text()).toBe(200);
      const { message } = await response.json() as { message: { id: string; conversation_id: string } };
      if (video) {
        insertVideo(email, message.id, video);
        if (video.archived) await copyFile(path.join('e2e', 'fixtures', 'markup-portrait-2s-30fps.webm'), path.join(archive, `${message.id}.mp4`));
      }
      return message;
    },
    async coach(data: Record<string, unknown>) {
      const response = await request.post(`${coachOs}/api/client-communication?email=${encodeURIComponent(email)}`, { headers: { Origin: coachOs }, data });
      expect(response.status(), await response.text()).toBe(200);
      return (await response.json()).message as { id: string };
    },
    cleanUp: () => rm(archive, { recursive: true, force: true }),
  };
}

async function open(page: Page, email: string, conversationId?: string) {
  await page.route('https://customer-e2e.cloudflarestream.com/**', route => route.fulfill(route.request().url().includes('/thumbnails/')
    ? { contentType: 'image/svg+xml', body: still } : { contentType: 'text/html', body: '<!doctype html><title>Fake Stream player</title>' }));
  // The copy is already on disk; Stream's download host is unreachable here.
  await page.route(url => url.pathname.endsWith('/archive'), route => route.request().method() === 'POST' ? route.fulfill({ json: { status: 'archived', sizeBytes: 1 } }) : route.fallback());
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages${conversationId ? `&conversation=${conversationId}` : ''}`);
  return (text: string) => page.locator('.comm-messages li').filter({ hasText: text });
}

const shot = async (page: Page, name: string) => {
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true, style: 'astro-dev-toolbar { display: none; }' });
};

test('the video leads with one main action, and the list and thread show what is new, drafted and done', async ({ page, request }) => {
  test.setTimeout(120_000);
  const client = await setup(request, 'Hierarchy Client');
  try {
    const first = await client.write('Hip was tight, so I kept it light.');
    const conversationId = first.conversation_id;
    await client.write('Second set, felt fine.', { conversationId, video: { tagged: true, portrait: false } });
    const reply = await client.coach({ action: 'send', messageId: randomUUID(), body: 'Good depth.', conversationId, notify: false });
    insertVideo(client.email, reply.id, {});
    await client.coach({ action: 'read', conversationId, through: Date.now() });
    await client.write('Is my knee caving?', { conversationId, video: { tagged: true, archived: true } });
    const newest = await client.write('And this one?', { conversationId, video: { archived: true } });
    const done = await client.write('Got all three sets.');
    await client.coach({ action: 'addressed', conversationId: done.conversation_id, through: Date.now() });
    const marked = await request.post(`${coachOs}/api/client-communication/videos/${newest.id}/marks?email=${encodeURIComponent(client.email)}`, { headers: { Origin: coachOs }, data: { action: 'set', setBy: 'coach', startMs: 1500 } });
    expect(marked.status(), await marked.text()).toBe(200);

    const message = await open(page, client.email);
    const row = page.locator('.comm-coach-row').filter({ hasText: 'And this one?' });
    await expect(row).toHaveAttribute('data-state', 'unread');
    await expect(row).toContainText('New');
    await expect(page.locator('.comm-coach-row').filter({ hasText: 'Got all three' })).toContainText('Done');
    const poster = page.waitForRequest(sent => sent.url().includes(`/videos/${newest.id}/poster`));
    await row.click();
    // Frames are signed as they near the screen.
    await message('And this one?').scrollIntoViewIfNeeded();
    // The frame is the start the coach set.
    expect(new URL((await poster).url()).searchParams.get('timeSeconds')).toBe('1.5');
    await expect(message('And this one?').locator('.comm-video-poster img')).toHaveAttribute('src', /time=1\.5s/);
    await expect(page.locator('.comm-conversation').getByText('To review', { exact: true })).toBeVisible();
    await expect(page.locator('.comm-new + li')).toContainText('Is my knee caving?');

    // One Mark up stands out: the newest video waiting. Nothing offers a second Open workout button.
    await expect(page.locator('.comm-messages .comm-primary')).toHaveCount(1);
    await expect(message('And this one?').locator('.comm-primary')).toHaveText('Mark up');
    await expect(page.getByRole('button', { name: 'Open workout', exact: true })).toHaveCount(0);
    await expect(message('Is my knee caving?').locator('.comm-video-context')).toHaveText(/^Back squat · Lower B, Dec 22(, 2026)? · Set 1$/);

    // Pointing at a video keeps its frame in view.
    await message('And this one?').locator('.comm-video-cover').hover();
    await expect(message('And this one?').locator('.comm-video-cover')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

    // The coach's own video has only More, with only Download in it.
    const own = message('Good depth.');
    await expect(own.locator('.comm-video-actions').locator('> *')).toHaveCount(1);
    await own.locator('.comm-video-more > summary').click();
    await expect(own.locator('.comm-menu-list button')).toHaveText(['Download video']);
    await page.keyboard.press('Escape');
    await shot(page, 'desktop');

    // An unsent mark-up shows on the video, its button, the thread and the list.
    await message('And this one?').getByRole('button', { name: 'Mark up', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: /^Mark up / });
    await dialog.getByRole('button', { name: 'Grab frame' }).click();
    await expect(dialog.locator('canvas')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(message('And this one?').getByText('Draft · 1 still', { exact: true })).toBeVisible();
    await expect(message('And this one?').locator('.comm-primary')).toHaveText('Resume mark-up');
    await expect(row).toHaveAttribute('data-state', 'draft');
    await expect(page.locator('.comm-markup-draft')).toHaveCount(0);

    // Playing gives the video the full width.
    await message('And this one?').getByRole('button', { name: 'Play video · 0:02' }).click();
    await expect(message('And this one?').locator('iframe[title="Video message"]')).toBeVisible();
    await expect(message('And this one?').locator('.comm-video-lead')).toHaveAttribute('data-open', 'true');
    await shot(page, 'desktop-draft-playing');

    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await message('And this one?').locator('.comm-video-more > summary').click();
    const menu = (await message('And this one?').locator('.comm-video-more .comm-menu-list').boundingBox())!;
    expect(menu.x).toBeGreaterThanOrEqual(0);
    expect(menu.x + menu.width).toBeLessThanOrEqual(390);
    await page.keyboard.press('Escape');
    await shot(page, 'narrow');
    await page.setViewportSize({ width: 1280, height: 900 });

    await message('Is my knee caving?').getByRole('button', { name: /^Open workout: Back squat/ }).click();
    await expect(page.getByRole('button', { name: 'Build', exact: true })).toHaveAttribute('aria-pressed', 'true');
  } finally { await client.cleanUp(); }
});

test('every video state says where it is, and offers Mark up and More only when there is something to open; the client view is untouched', async ({ page, request, browser }) => {
  test.setTimeout(120_000);
  const client = await setup(request, 'States Client');
  try {
    const states: [string, Video, string | null, string][] = [
      ['Uploading clip', { status: 'uploading' }, 'Uploading video…', 'Uploading video…'],
      ['Abandoned clip', { status: 'uploading', abandoned: true }, 'This video did not finish uploading.', 'This video did not finish uploading. Send it again.'],
      ['Processing clip', { status: 'processing' }, 'Processing video… It will play here when it is ready.', 'Processing video… It will play here when it is ready.'],
      ['Failed clip', { status: 'error' }, 'This video could not be processed.', 'This video could not be processed. Try sending it again.'],
      ['Expired clip', { expired: true }, 'This video expired before it was archived.', 'This video can no longer be played here. Ask Coach if you need it.'],
      ['Archived clip', { expired: true, archived: true }, null, 'This video can no longer be played here. Ask Coach if you need it.'],
      ['Ready clip', {}, null, '▶Video · 0:02'],
    ];
    let conversationId: string | undefined;
    for (const [body, video] of states) conversationId = (await client.write(body, { conversationId, video })).conversation_id;
    // A frame that cannot be signed still leaves a way to play.
    await page.route(url => url.pathname.endsWith('/poster'), route => route.fulfill({ status: 404, json: { error: 'Not found' } }));
    const message = await open(page, client.email, conversationId);
    for (const [body, , text] of states) {
      const item = message(body);
      if (text) await expect(item.locator('.comm-video-box')).toHaveText(text);
      else await expect(item.getByRole('button', { name: 'Play video · 0:02' })).toBeVisible();
      await expect(item.getByRole('button', { name: 'Mark up', exact: true })).toHaveCount(text ? 0 : 1);
      await expect(item.locator('.comm-video-more')).toHaveCount(text ? 0 : 1);
      await expect(item.locator('.comm-later > .comm-menu')).toHaveCount(1);
    }
    await shot(page, 'states');
    const archived = message('Archived clip');
    await archived.getByRole('button', { name: 'Play video · 0:02' }).click();
    await expect(archived.locator('video')).toHaveAttribute('controls', '');
    await expect(archived.getByText(/^Played from the Coach OS archive/)).toBeVisible();

    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const phone = await context.newPage();
    await phone.goto(`${app}/dashboard/messages?impersonate=${encodeURIComponent(client.email)}&conversationId=${conversationId}`);
    for (const [body, , , text] of states) {
      await expect(phone.locator('.comm-messages li').filter({ hasText: body }).locator('.comm-bubble > :nth-child(2)')).toHaveText(text);
    }
    await expect(phone.locator('.comm-video-lead, .comm-menu, .comm-video-context, .comm-new, .comm-quiet')).toHaveCount(0);
    await shot(phone, 'client');
    await context.close();
  } finally { await client.cleanUp(); }
});

test('something overdue shows on its conversation, a discussed video no longer stands out, and a corrected start drops the old frame', async ({ page, request }) => {
  const client = await setup(request, 'Overdue Client');
  try {
    const { id, conversation_id: conversationId } = await client.write('Discussed clip', { video: { archived: true } });
    const text = await client.write('One more question.', { conversationId });
    const laters = {
      [id]: { kind: 'discuss', state: 'done', date: '2026-12-01' },
      [text.id]: { kind: 'reply', state: 'missed', date: '2026-12-02' },
    };
    await page.route(url => url.pathname === '/api/client-communication', async route => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const data = await response.json();
      for (const thread of [data.conversation, ...(data.conversations ?? [])]) if (thread?.id === conversationId) thread.laters = laters;
      return route.fulfill({ response, json: data });
    });
    const message = (await open(page, client.email, conversationId))('Discussed clip');
    await expect(page.locator('.comm-coach-row .comm-state[data-state="missed"]')).toHaveText(/^Reply was due/);
    await expect(page.locator('.comm-state-chip')).toHaveText(/^Reply was due/);
    await expect(message.getByRole('button', { name: 'Mark up', exact: true })).toBeVisible();
    await expect(page.locator('.comm-messages .comm-primary')).toHaveCount(0);

    await expect(message.locator('.comm-video-poster img')).toHaveAttribute('src', /time=0s/);
    await page.route(url => url.pathname.endsWith('/poster'), () => {});
    await message.locator('.comm-video-more > summary').click();
    await message.getByRole('button', { name: 'Set movement start' }).click();
    const marks = message.getByRole('group', { name: 'Movement marks' });
    await marks.locator('video').evaluate((video: HTMLVideoElement) => { video.currentTime = 1.5; });
    await marks.getByRole('button', { name: /^Set start/ }).click();
    await marks.getByRole('button', { name: 'Done' }).click();
    await expect(message.locator('.comm-video-cover')).toBeVisible();
    await expect(message.locator('.comm-video-poster img')).toHaveCount(0);
  } finally { await client.cleanUp(); }
});

test('the More menu works from the keyboard', async ({ page, request }) => {
  const client = await setup(request, 'Keyboard Client');
  try {
    const { conversation_id } = await client.write('Keyboard clip', { video: { archived: true } });
    const message = (await open(page, client.email, conversation_id))('Keyboard clip');
    const more = message.locator('.comm-video-more > summary');
    const download = message.getByRole('button', { name: 'Download video' });
    const start = message.getByRole('button', { name: 'Set movement start' });
    await message.getByRole('button', { name: 'Mark up', exact: true }).focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(more).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(download).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(download).toBeHidden();
    await expect(more).toBeFocused();
    // Tabbing past the last choice closes it.
    await page.keyboard.press('Space');
    for (let step = 0; step < 3; step++) await page.keyboard.press('Tab');
    await expect(download).toBeHidden();

    await more.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    const saved = page.waitForEvent('download');
    await page.keyboard.press('Enter');
    await saved;
    await expect(more).toBeFocused();

    // The editor takes focus and gives it back.
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(start).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(message.locator('.comm-video-media')).toBeFocused();
    await message.getByRole('group', { name: 'Movement marks' }).getByRole('button', { name: 'Done' }).press('Enter');
    await expect(more).toBeFocused();
  } finally { await client.cleanUp(); }
});
