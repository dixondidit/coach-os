import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { localD1File } from './support/d1-migrations.mjs';
import { DOT, dotAt, movingDotFootage } from './support/moving-dot-footage';
import { registerClientFixture } from './support/plan-fixture';

// Issue #87: in Mark up, Coach clicks one point through a rep and sends a
// picture of its path. The footage is a dot whose place in every frame is
// known. The test finds it in the picture, as Coach does by eye, and the path
// that is saved has to be the dot's own.

test.use({ actionTimeout: 15_000 });

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const shots = 'test-results/frame-markup-path';
const question = 'Is my bar path straight?';

/** A client whose processed video is archived on disk. */
async function seed(request: APIRequestContext, fps?: number) {
  const email = `e2e-path-${randomUUID().slice(0, 8)}@example.com`;
  await registerClientFixture(request, email);
  const sent = await request.post(`${app}/api/communication?impersonate=${encodeURIComponent(email)}`, { headers: { Origin: app }, data: { action: 'send', messageId: randomUUID(), body: question } });
  expect(sent.status(), await sent.text()).toBe(200);
  const { id: messageId, conversation_id: conversationId } = (await sent.json()).message as { id: string; conversation_id: string };
  const db = new DatabaseSync(localD1File('.e2e-state/d1'));
  db.exec('PRAGMA busy_timeout = 5000');
  const now = Date.now();
  db.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, width, height, upload_expires_at, created_at, ready_at, scheduled_deletion_at, archived_at)
    VALUES (?, ?, ?, 'ready', 100, 1, ?, ?, 1, ?, ?, ?, ?)`).run(messageId, randomUUID().replaceAll('-', ''), email, DOT.width, DOT.height, now, now, now + 86_400_000, now);
  db.close();
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  await movingDotFootage(path.join(archiveDir, `${messageId}.mp4`), fps);
  return { email, messageId, conversationId, archiveDir };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

async function openMarkup(page: Page, { email, messageId, conversationId }: Seeded) {
  await page.route(url => url.pathname === `/api/client-communication/videos/${messageId}/archive`, route => route.request().method() === 'POST' ? route.fulfill({ json: { status: 'archived', sizeBytes: 1 } }) : route.fallback());
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages&conversation=${encodeURIComponent(conversationId)}`);
  await page.locator('.comm-messages li').filter({ hasText: question }).getByRole('button', { name: /^(Mark up|Resume mark-up)$/ }).click();
  const dialog = page.getByRole('dialog', { name: /^Mark up / });
  await expect.poll(() => dialog.locator('video[aria-label="Client video"]').evaluate(element => (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
  return dialog;
}

type Saved = { image: string | null; compare: unknown; traced?: { image: string | null; overlay?: { top?: { flip: boolean } }[] }; shapes: { tool: string; colour: string; panel?: 0 | 1; drift?: boolean; points: { x: number; y: number; timeMs: number }[] }[] };
async function savedStill(page: Page, { email, messageId }: Seeded, index = 0) {
  const response = await page.request.get(`${coachOs}/api/client-communication/drafts?${new URLSearchParams({ email, key: `video:${messageId}` })}`);
  return ((await response.json()).draft?.content.frames as Saved[] | undefined)?.[index];
}

/** The frame the video shows, once it has arrived there. */
const frameShown = (dialog: Locator, rate: number = DOT.fps) => dialog.locator('video[aria-label="Client video"]').evaluate((element, fps) => {
  const video = element as HTMLVideoElement;
  return video.seeking || !video.paused ? null : Math.floor(video.currentTime * fps + 1e-6);
}, rate);
/** Where the dot's middle is in the frame shown, by looking at the picture. */
const findDot = (dialog: Locator) => dialog.locator('video[aria-label="Client video"]').evaluate(async element => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const { videoWidth: width, videoHeight: height } = element as HTMLVideoElement;
  const context = Object.assign(document.createElement('canvas'), { width, height }).getContext('2d')!;
  context.drawImage(element as HTMLVideoElement, 0, 0);
  const { data } = context.getImageData(0, 0, width, height);
  let x = 0, y = 0, count = 0;
  for (let at = 0; at < width * height; at++) if (data[at * 4] > 140) { x += at % width + 0.5; y += Math.floor(at / width) + 0.5; count += 1; }
  return { x: x / count, y: y / count };
});
/** Where a point of a picture is on screen. The phone layout letterboxes it. */
async function onScreen(canvas: Locator) {
  const box = (await canvas.boundingBox())!;
  const [width, height] = await canvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height]);
  const scale = Math.min(box.width / width, box.height / height);
  return ({ x, y }: { x: number; y: number }) => ({ x: box.x + (box.width - width * scale) / 2 + x * scale, y: box.y + (box.height - height * scale) / 2 + y * scale });
}
async function canvasPicture(canvas: Locator) {
  return canvas.evaluate(async element => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return (element as HTMLCanvasElement).toDataURL();
  });
}
function uploadsOf(page: Page) {
  const uploads: Buffer[] = [];
  page.on('request', item => { if (item.method() === 'POST' && new URL(item.url()).pathname.startsWith('/test/cloudflare/upload/')) uploads.push(item.postDataBuffer()!); });
  return uploads;
}
/** The mean difference of a channel between the image that went and the preview, out of 255. */
async function sentAgainst(page: Page, upload: Buffer, preview: string) {
  const jpeg = upload.subarray(upload.indexOf(Buffer.from([0xff, 0xd8, 0xff])), upload.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2);
  return page.evaluate(async urls => {
    const [sent, seen] = await Promise.all(urls.map(async url => {
      const bitmap = await createImageBitmap(await (await fetch(url)).blob());
      const context = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height }).getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    }));
    return sent.length === seen.length ? sent.reduce((sum, value, index) => sum + Math.abs(value - seen[index]), 0) / sent.length : Infinity;
  }, [`data:image/jpeg;base64,${jpeg.toString('base64')}`, preview]);
}
/** The path is the dot's: each point in its place, at its frame's time. */
function expectDotPath(points: { x: number; y: number; timeMs: number }[], frames: number[]) {
  expect(points.map(point => Math.floor(point.timeMs * DOT.fps / 1000))).toEqual(frames);
  for (const [index, { x, y }] of points.entries()) {
    const real = dotAt(frames[index]);
    expect(Math.hypot(x - real.x, y - real.y), `frame ${frames[index]}`).toBeLessThan(1.5);
  }
}

test('Coach traces a dot to the end of the video, corrects it, and finishes and sends the path from another browser', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const video = await seed(request);
  const elsewhere = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const dialog = await openMarkup(page, video);
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const picture = dialog.getByLabel('Client video. Click the point to follow.');
    const canvas = dialog.getByLabel(/Draw on it\.$/);
    const click = async (off = 0) => {
      const { x, y } = await findDot(dialog);
      const at = (await onScreen(picture))({ x: x + off, y });
      await page.mouse.click(at.x, at.y);
    };
    const shows = (frame: number) => expect.poll(() => frameShown(dialog)).toBe(frame);

    await page.keyboard.press('t');
    await expect(dialog.getByRole('status').filter({ hasText: 'A path is only right if the camera stays still.' })).toBeVisible();
    await button('5 frames').click();
    await expect(button('Put it on this frame')).toBeDisabled();
    for (const frame of [0, 5]) { await shows(frame); await click(); }
    // A miss is taken back, on the frame it was made on.
    await shows(10);
    await click(40);
    await shows(15);
    await page.keyboard.press('ControlOrMeta+z');
    await shows(10);
    for (const frame of [10, 15, 20, 25]) { await shows(frame); await click(); }
    // Four frames are left, so it stops on the last. A second click there moves its point, and Undo brings the first back.
    await shows(29);
    await click();
    await expect(dialog.getByText('That was the last frame.')).toBeVisible();
    await click(30);
    await button('Undo').click();
    await shows(29);
    await expect(dialog.getByText('That was the last frame.')).toBeVisible();
    await page.screenshot({ path: `${shots}/tracing.png` });

    // It is not lost to Esc, Close, or a look at a still.
    page.once('dialog', prompt => void prompt.dismiss());
    await page.keyboard.press('Escape');
    page.once('dialog', prompt => void prompt.dismiss());
    await button('Close').click();
    // Back to the frame it should be drawn on.
    for (const frame of [28, 27]) { await page.keyboard.press('ArrowLeft'); await shows(frame); }
    await button('Put it on this frame').click();
    await expect(canvas).toBeVisible();
    await expect.poll(async () => (await savedStill(page, video))?.shapes.length).toBe(1);
    expectDotPath((await savedStill(page, video))!.shapes[0].points, [0, 5, 10, 15, 20, 25, 29]);
    // A tab from before paths finds no picture where it looks, so it cannot open this wrongly.
    expect(await savedStill(page, video)).toMatchObject({ image: null, compare: null, traced: { image: expect.any(String) } });

    // Recoloured, with its vertical line, and one point moved. Each can be undone.
    await button('Yellow').click();
    const at = await onScreen(canvas);
    const [from, to] = [at(dotAt(15)), at({ x: dotAt(15).x + 20, y: dotAt(15).y })];
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 4 });
    // The point in hand is kept.
    await button('Vertical line').dispatchEvent('click');
    await page.mouse.up();
    await expect(button('Vertical line')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => { const [path] = (await savedStill(page, video))!.shapes; return [path.colour, path.drift, Math.round(path.points[3].x - dotAt(15).x), path.points[3].timeMs]; }).toEqual(['#ffd60a', true, 20, 517]);
    await button('Undo').click();
    await button('Undo').click();
    await expect.poll(async () => Math.round((await savedStill(page, video))!.shapes[0].points[3].x)).toBe(dotAt(15).x);
    await page.mouse.click(from.x, from.y);
    await button('Vertical line').click();
    await page.mouse.click(from.x + 60, from.y + 60);
    const finished = await canvasPicture(canvas);
    await page.screenshot({ path: `${shots}/still.png` });

    // The same after a reload, and in another browser, where the path can still be removed and brought back.
    await page.reload();
    await openMarkup(page, video);
    await expect.poll(() => canvasPicture(canvas)).toBe(finished);
    await button('Close').click();
    const other = await elsewhere.newPage();
    const uploads = uploadsOf(other);
    const there = await openMarkup(other, video);
    const press = (name: string) => there.getByRole('button', { name, exact: true }).click();
    const still = there.getByLabel(/Draw on it\.$/);
    await expect.poll(() => canvasPicture(still)).toBe(finished);
    await press('Select');
    const on = (await onScreen(still))({ x: (dotAt(20).x + dotAt(25).x) / 2, y: (dotAt(20).y + dotAt(25).y) / 2 });
    await other.mouse.click(on.x, on.y);
    await other.keyboard.press('Delete');
    await expect.poll(async () => (await savedStill(other, video))?.shapes.length).toBe(0);
    expect((await savedStill(other, video))!.image).toEqual(expect.any(String));
    await press('Undo');
    await expect.poll(async () => (await savedStill(other, video))?.shapes.length).toBe(1);

    // Laid over the first frame and flipped, that still can take a path of its own, mirrored with it.
    await press('Video');
    await other.keyboard.press('Shift+ArrowLeft');
    await other.keyboard.press('Shift+ArrowLeft');
    await expect.poll(() => frameShown(there)).toBe(0);
    await press('Grab frame');
    await press('Compare with…');
    await there.getByRole('group', { name: 'Compare with' }).getByRole('button', { name: /^Still at/ }).click();
    await press('Overlay');
    await press('Flip');
    await press('Video');
    await press('Trace path');
    await press('10 frames');
    for (const frame of [0, 10, 20]) {
      await expect.poll(() => frameShown(there)).toBe(frame);
      const place = (await onScreen(there.getByLabel('Client video. Click the point to follow.')))(await findDot(there));
      await other.mouse.click(place.x, place.y);
    }
    // A path not on a still yet is neither sent nor lost.
    await press('Send still');
    await expect(there.getByRole('alert')).toContainText('not on a still yet');
    await expect.poll(() => frameShown(there)).toBe(29);
    await there.getByRole('button', { name: 'Put it on Compare still, 0:00.91' }).click();
    await expect.poll(async () => (await savedStill(other, video))?.shapes.length).toBe(2);
    const pair = (await savedStill(other, video))!;
    expect(pair.traced!.overlay![1].top!.flip).toBe(true);
    for (const [index, frames] of [[0, [0, 5, 10, 15, 20, 25, 29]], [1, [0, 10, 20]]] as const) {
      expect(pair.shapes[index].panel).toBe(1);
      expectDotPath(pair.shapes[index].points.map(point => ({ ...point, x: DOT.width - point.x })), [...frames]);
    }
    await other.screenshot({ path: `${shots}/overlay.png` });
    // Sent with a point still in hand, it goes as it is seen, and no draft of it stays behind.
    const place = await onScreen(still);
    const [held, target] = [place(pair.shapes[1].points[1]), place({ x: pair.shapes[1].points[1].x + 30, y: pair.shapes[1].points[1].y })];
    await other.mouse.move(held.x, held.y);
    await other.mouse.down();
    await other.mouse.move(target.x, target.y, { steps: 3 });
    const preview = await canvasPicture(still);
    const saves: { action: string; content?: { frames: Saved[] } }[] = [];
    other.on('request', item => { if (item.method() === 'POST' && new URL(item.url()).pathname === '/api/client-communication/drafts' && !item.headers()['content-type']?.startsWith('multipart')) saves.push(item.postDataJSON()); });
    await there.getByRole('button', { name: 'Send still', exact: true }).dispatchEvent('click');
    await expect(other.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
    const [save] = saves.filter(item => item.action === 'save');
    expect(save.content!.frames[0].shapes[1].points[1].x - pair.shapes[1].points[1].x).toBeCloseTo(30, 0);
    // Longer than an autosave waits.
    await other.waitForTimeout(1_000);
    expect(saves.filter(item => item.action === 'save')).toHaveLength(1);
    expect(await savedStill(other, video)).toBeUndefined();
    expect(await sentAgainst(other, uploads[0], preview)).toBeLessThan(6);
  } finally {
    await elsewhere.close();
    await rm(video.archiveDir, { recursive: true, force: true });
  }
});

test('One frame at a time is one frame of 60 fps footage that has not been played', async ({ page, request }) => {
  const video = await seed(request, 60);
  try {
    const dialog = await openMarkup(page, video);
    const press = (name: string) => dialog.getByRole('button', { name, exact: true }).click();
    // Started where nothing is left to play, it still knows the frame before the last.
    await press('Forward 2 seconds');
    await press('Trace path');
    await press('1 frame');
    await press('Previous frame');
    await expect.poll(() => frameShown(dialog, 60)).toBe(28);
    await press('Back 2 seconds');
    for (const frame of [0, 1, 2]) {
      await expect.poll(() => frameShown(dialog, 60)).toBe(frame);
      const at = (await onScreen(dialog.getByLabel('Client video. Click the point to follow.')))(await findDot(dialog));
      await page.mouse.click(at.x, at.y);
    }
    await expect.poll(() => frameShown(dialog, 60)).toBe(3);
  } finally {
    await rm(video.archiveDir, { recursive: true, force: true });
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 664 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });

  test('Coach traces a dot by finger, with every control on the screen, and sends the path', async ({ page, request }) => {
    test.setTimeout(120_000);
    const video = await seed(request);
    try {
      const uploads = uploadsOf(page);
      const dialog = await openMarkup(page, video);
      const tap = (name: string) => dialog.getByRole('button', { name, exact: true }).tap();
      const picture = dialog.getByLabel('Client video. Click the point to follow.');
      await tap('Trace path');
      await tap('10 frames');
      const box = (await picture.boundingBox())!;
      // The bar beside the video is no part of it.
      await expect.poll(() => frameShown(dialog)).toBe(0);
      await page.touchscreen.tap(box.x + 6, box.y + box.height / 2);
      await expect(dialog.getByText('Click one point')).toBeVisible();
      for (const frame of [0, 10, 20, 29]) {
        await expect.poll(() => frameShown(dialog)).toBe(frame);
        const at = (await onScreen(picture))(await findDot(dialog));
        await page.touchscreen.tap(at.x, at.y);
        // The picture stays where it is, ready for the next tap.
        expect(await picture.boundingBox()).toEqual(box);
      }
      await expect(dialog.getByText('That was the last frame.')).toBeVisible();
      const screen = page.viewportSize()!;
      for (const name of ['1 frame', '10 frames', 'Undo', 'Stop tracing', 'Put it on this frame', 'Previous frame', 'Next frame', 'Send still']) {
        const control = (await dialog.getByRole('button', { name, exact: true }).boundingBox())!;
        expect(control.x + control.width, name).toBeLessThanOrEqual(screen.width);
        expect(control.y + control.height, name).toBeLessThanOrEqual(screen.height);
        expect(control.height, name).toBeGreaterThanOrEqual(40);
      }
      expect(await dialog.locator('.comm-markup-stage').evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: `${shots}/phone-tracing.png` });
      // A small iPhone too.
      await page.setViewportSize({ width: 375, height: 553 });
      expect(await dialog.locator('.comm-markup-stage').evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(0);
      expect((await picture.boundingBox())!.height).toBeGreaterThanOrEqual(120);
      await page.setViewportSize(screen);
      await tap('Put it on this frame');
      await expect.poll(async () => (await savedStill(page, video))?.shapes.length).toBe(1);
      expectDotPath((await savedStill(page, video))!.shapes[0].points, [0, 10, 20, 29]);
      await expect(dialog.getByLabel('Still at 0:00.98. Draw on it.')).toBeVisible();
      await tap('Vertical line');
      await tap('Arrow');
      await page.screenshot({ path: `${shots}/phone-still.png` });
      const preview = await canvasPicture(dialog.getByLabel(/Draw on it\.$/));
      await tap('Send still');
      await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
      expect(await sentAgainst(page, uploads[0], preview)).toBeLessThan(6);
    } finally {
      await rm(video.archiveDir, { recursive: true, force: true });
    }
  });
});
