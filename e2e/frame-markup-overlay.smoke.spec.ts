import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, test } from './support/react-browser-test';
import { localD1File } from './support/d1-migrations.mjs';
import { savePlanFixture } from './support/plan-fixture';
import { serviceIdentity } from './support/service-identity';

test.use({ actionTimeout: 15_000 });

// Issue #86: in Mark up, the second still of a compare still laid over the
// first. Coach moves, resizes and flips it by mouse and by finger, names and
// tints both, draws over them, and sends what the preview shows.

const coachOs = 'http://127.0.0.1:4322';
const app = 'http://127.0.0.1:4323';
const shots = 'test-results/frame-markup-overlay';
const exercise = 'Overlay Squat';
const question = 'Rep 1 or rep 8?';

/** A client whose processed video, on their squat, is archived on disk. */
async function seed(request: APIRequestContext, email: string, clip: string) {
  const plan = { name: 'Overlay Client', email, joined: '2026-01-01', trainingPlan: [{ date: '2026-09-09', title: 'Lower body', nodes: [{ kind: 'group', title: 'Strength', rounds: 3, children: [
    { kind: 'prescription', occurrenceId: 'occurrence:overlay-squat', name: exercise, uniform: true, perRound: [{ reps: '8', load: '20 kg', rpe: '' }], notes: '' },
  ] }] }] };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', { headers: { 'CF-Access-Client-Id': serviceIdentity.id, 'CF-Access-Client-Secret': serviceIdentity.secret }, data: { email, data: JSON.stringify(plan) } });
  expect(saved.status(), await saved.text()).toBe(200);
  const response = await request.post(`${app}/api/communication?impersonate=${encodeURIComponent(email)}`, { headers: { Origin: app }, data: { action: 'send', messageId: randomUUID(), body: question, workoutDate: '2026-09-09', occurrenceId: 'occurrence:overlay-squat' } });
  expect(response.status(), await response.text()).toBe(200);
  const messageId = (await response.json()).message.id as string;
  const db = new DatabaseSync(localD1File('.e2e-state/d1'));
  db.exec('PRAGMA busy_timeout = 5000');
  const now = Date.now();
  db.prepare(`INSERT INTO client_message_videos (message_id, stream_uid, client_email, status, size_bytes, duration_seconds, width, height, upload_expires_at, created_at, ready_at, scheduled_deletion_at, archived_at)
    VALUES (?, ?, ?, 'ready', 100, 2, 320, 240, 1, ?, ?, ?, ?)`).run(messageId, randomUUID().replaceAll('-', ''), email, now, now, now + 86_400_000, now);
  db.close();
  const archiveDir = path.join('tools', 'coach-os', '.session-data', 'client-videos', email);
  await mkdir(archiveDir, { recursive: true });
  await copyFile(path.join('e2e', 'fixtures', clip), path.join(archiveDir, `${messageId}.mp4`));
  return { messageId, archiveDir };
}

/** Opens the client's mark-up, new or resumed. Stream and Cloudflare Images are unreachable here: the archive copy is on disk, and the demo is a portrait picture, green above blue. */
async function openMarkup(page: Page, email: string) {
  await page.route(url => url.pathname.endsWith('/archive'), route => route.request().method() === 'POST' ? route.fulfill({ json: { status: 'archived', sizeBytes: 100 } }) : route.fallback());
  await page.goto(`${coachOs}/builder/${encodeURIComponent(email)}?view=messages`);
  const demo = Buffer.from((await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 180, height: 320 });
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#20c040'; context.fillRect(0, 0, 180, 160);
    context.fillStyle = '#2040c0'; context.fillRect(0, 160, 180, 160);
    return canvas.toDataURL('image/png');
  })).split(',')[1], 'base64');
  await page.route(url => url.pathname === '/api/client-communication/demo-still', route => route.fulfill({ contentType: 'image/png', body: demo }));
  await page.locator('.comm-inbox li').filter({ hasText: exercise }).getByRole('button').first().click();
  await page.locator('.comm-messages li').filter({ hasText: question }).getByRole('button', { name: /^(Mark up|Resume mark-up)$/ }).first().click();
  const dialog = page.getByRole('dialog', { name: "Mark up Overlay Client's video" });
  await expect(dialog).toBeVisible();
  return dialog;
}

type Top = { x: number; y: number; scale: number; flip: boolean; opacity: number };
type Mark = { tool: string; panel?: 0 | 1; text?: string; from?: { x: number; y: number }; to?: { x: number; y: number } };
type SavedFrame = { width: number; height: number; shapes: Mark[]; compare: { layout: string } | null; overlay?: { tag?: string; tint?: boolean; top?: Top }[] };
/** The still Coach OS holds for the video, as its draft was last saved. */
async function saved(page: Page, email: string, messageId: string, index = 0) {
  const response = await page.request.get(`${coachOs}/api/client-communication/drafts?${new URLSearchParams({ email, key: `video:${messageId}` })}`);
  return ((await response.json()).draft?.content.frames as SavedFrame[] | undefined)?.[index];
}
/** The marks to a hundredth of a pixel, without which still each belongs to. */
const round = (marks: Mark[] | undefined) => JSON.parse(JSON.stringify(marks ?? null), (key, value) => key === 'panel' ? undefined : typeof value === 'number' ? Math.round(value * 100) / 100 : value);

const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
async function canvasPicture(canvas: Locator) {
  await canvas.evaluate(settle);
  return canvas.evaluate(element => (element as HTMLCanvasElement).toDataURL());
}
async function pixel(canvas: Locator, x: number, y: number) {
  await canvas.evaluate(settle);
  return canvas.evaluate((element, [x, y]) => Array.from((element as HTMLCanvasElement).getContext('2d')!.getImageData(x, y, 1, 1).data.slice(0, 3)), [x, y]);
}
const apart = (a: number[], b: number[]) => Math.max(...a.map((value, index) => Math.abs(value - b[index])));
/** Where a point of the still is on screen. The phone layout letterboxes the still in its canvas. */
async function onScreen(canvas: Locator) {
  const box = (await canvas.boundingBox())!;
  const [width, height] = await canvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height]);
  const scale = Math.min(box.width / width, box.height / height);
  return (x: number, y: number) => ({ x: box.x + (box.width - width * scale) / 2 + x * scale, y: box.y + (box.height - height * scale) / 2 + y * scale });
}
/** The image that went, against the preview: the mean difference of a channel, out of 255, and the image's size. */
async function sentAgainst(page: Page, upload: Buffer, preview: string) {
  const jpeg = upload.subarray(upload.indexOf(Buffer.from([0xff, 0xd8, 0xff])), upload.lastIndexOf(Buffer.from([0xff, 0xd9])) + 2);
  return page.evaluate(async (urls) => {
    const [sent, seen] = await Promise.all(urls.map(async (url) => {
      const bitmap = await createImageBitmap(await (await fetch(url)).blob());
      const context = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height }).getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      return { size: [bitmap.width, bitmap.height], data: context.getImageData(0, 0, bitmap.width, bitmap.height).data };
    }));
    return { size: sent.size, gap: sent.data.reduce((sum, value, index) => sum + Math.abs(value - seen.data[index]), 0) / sent.data.length };
  }, [`data:image/jpeg;base64,${jpeg.toString('base64')}`, preview]);
}
function uploadsOf(page: Page) {
  const uploads: Buffer[] = [];
  page.on('request', item => { if (item.method() === 'POST' && new URL(item.url()).pathname.startsWith('/test/cloudflare/upload/')) uploads.push(item.postDataBuffer()!); });
  return uploads;
}

test('Coach lays one rep over another, moves and flips it, keeps every mark on its own still, and finishes in another browser', async ({ page, browser, request }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const email = `e2e-overlay-${randomUUID().slice(0, 8)}@example.com`;
  const { messageId, archiveDir } = await seed(request, email, 'markup-source-2s-30fps.webm');
  const elsewhere = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const dialog = await openMarkup(page, email);
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const canvas = dialog.locator('canvas');
    const drag = async (from: [number, number], to: [number, number]) => {
      const at = await onScreen(canvas);
      const [start, end] = [at(...from), at(...to)];
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 5 });
      await page.mouse.up();
    };
    const grab = async (jumps: number) => {
      await button('Video').click();
      for (let jump = 0; jump < jumps; jump++) await page.keyboard.press('Shift+ArrowRight');
      await expect(button('Grab frame')).toBeEnabled({ timeout: 20_000 });
      await button('Grab frame').click();
      await expect(canvas).toBeVisible();
    };
    const still = (index = 0) => saved(page, email, messageId, index);

    // Two reps, each with a circle of its own.
    await grab(0);
    const plain = [await pixel(canvas, 40, 60), await pixel(canvas, 250, 200)];
    await button('Circle').click();
    await drag([20, 100], [80, 160]);
    await grab(2);
    const second = await pixel(canvas, 280, 60);
    await drag([200, 100], [260, 160]);
    await button('Compare with…').click();
    await dialog.getByRole('group', { name: 'Compare with' }).getByRole('button', { name: /^Still at/ }).click();
    await expect.poll(async () => (await still())?.compare?.layout).toBe('stacked');
    const stacked = round((await still())!.shapes);
    expect((await still())!.shapes.map(mark => mark.panel)).toEqual([0, 1]);

    // Laid over each other, both circles are where they were drawn, and the coach is told where new marks go.
    await button('Overlay').click();
    await expect.poll(() => canvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height])).toEqual([320, 240]);
    await expect(dialog.getByRole('status').filter({ hasText: 'Each mark stays on its own still.' })).toBeVisible();
    await expect.poll(async () => (await still())?.shapes.map(mark => [mark.panel, mark.from])).toEqual([[0, { x: 20, y: 100 }], [1, { x: 200, y: 100 }]]);
    await dialog.getByLabel('Name of the bottom still').fill('Rep 1');
    await dialog.getByLabel('Name of the top still').fill('Rep 8');
    await page.screenshot({ path: `${shots}/overlay.png` });

    // M moves it, a corner resizes it, F flips it. Its circle goes along and the other stays.
    await page.keyboard.press('Tab');
    await page.keyboard.press('m');
    await expect(button('Adjust')).toHaveAttribute('aria-pressed', 'true');
    await drag([160, 120], [190, 110]);
    await expect.poll(async () => { const top = (await still())?.overlay?.[1].top; return top && [Math.round(top.x), Math.round(top.y), top.scale]; }).toEqual([30, -10, 1]);
    await drag([32, 8], [64, 32]);
    await expect.poll(async () => (await still())?.overlay?.[1].top?.scale).toBeCloseTo(0.8, 1);
    await page.keyboard.press('f');
    await expect.poll(async () => (await still())?.overlay?.[1].top?.flip).toBe(true);
    const { x, y, scale } = (await still())!.overlay![1].top!;
    const [first, moved] = (await still())!.shapes;
    expect(first.from).toEqual({ x: 20, y: 100 });
    expect(moved.from!.x).toBeCloseTo(160 + x - (200 - 160) * scale, 3);
    expect(moved.from!.y).toBeCloseTo(120 + y - (120 - 100) * scale, 3);
    await page.keyboard.press('Escape');
    await expect(button('Adjust')).toHaveAttribute('aria-pressed', 'false');
    await expect(dialog).toBeVisible();
    // An arrow over the result, and a flipped still that has moved its mark away is said to have.
    await button('Arrow').click();
    await drag([150, 220], [100, 170]);
    await expect.poll(async () => (await still())?.shapes.length).toBe(3);
    await page.screenshot({ path: `${shots}/adjusted.png` });
    const adjusted = await canvasPicture(canvas);
    await expect.poll(async () => (await still())?.overlay?.map(panel => panel.tag)).toEqual(['Rep 1', 'Rep 8']);

    // Another browser opens the same picture.
    const other = await elsewhere.newPage();
    const uploads = uploadsOf(other);
    await page.reload();
    const there = await openMarkup(other, email);
    const otherCanvas = there.locator('canvas');
    const press = (name: string) => there.getByRole('button', { name, exact: true }).click();
    await expect(there.getByLabel('Name of the top still')).toHaveValue('Rep 8');
    await expect.poll(() => canvasPicture(otherCanvas)).toBe(adjusted);

    // Side by side, each circle is back on its own still, the arrow is on the first, and laid over again nothing has moved.
    const overlaid = (await still())!;
    await press('Stacked');
    await expect(there.getByRole('status').filter({ hasText: 'Marks drawn on the overlay are on the first one.' })).toBeVisible();
    await expect.poll(async () => round((await still())?.shapes.slice(0, 2))).toEqual(stacked);
    expect(round((await still())!.shapes)[2]).toEqual(round(overlaid.shapes)[2]);
    await press('Overlay');
    await expect.poll(async () => round((await still())?.shapes)).toEqual(round(overlaid.shapes));
    expect((await still())!.overlay).toEqual(overlaid.overlay);

    // A layout change still being made when the other browser's edit comes in gives way to that edit.
    await openMarkup(page, email);
    await expect(button('Overlay')).toHaveAttribute('aria-pressed', 'true');
    await page.evaluate(() => {
      const real = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (done, type, quality) {
        if (type !== 'image/png') { real.call(this, done, type, quality); return; }
        HTMLCanvasElement.prototype.toBlob = real;
        Object.assign(window, { finishLayout: () => real.call(this, blob => { done(blob); setTimeout(() => Object.assign(window, { layoutFinished: true }), 200); }, type, quality) });
      };
    });
    await button('Side by side').click();
    await page.waitForFunction(() => 'finishLayout' in window);
    await press('Flip');
    await expect.poll(async () => (await still())?.overlay?.[1].top?.flip).toBe(false);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(button('Flip')).toHaveAttribute('aria-pressed', 'false');
    await page.evaluate(() => (window as unknown as { finishLayout: () => void }).finishLayout());
    await page.waitForFunction(() => 'layoutFinished' in window);
    await expect(button('Overlay')).toHaveAttribute('aria-pressed', 'true');
    await button('Close').click();
    await press('Flip');
    await expect.poll(async () => (await still())?.overlay).toEqual(overlaid.overlay);

    // Moved far enough, its circle leaves the picture: the coach is told, and Reset brings it back.
    const at = await onScreen(otherCanvas);
    await press('Adjust');
    await other.mouse.move(at(200, 120).x, at(200, 120).y);
    await other.mouse.down();
    await other.mouse.move(at(20, 120).x, at(20, 120).y, { steps: 4 });
    // The opacity changed with the still in hand stays changed.
    await there.getByRole('slider', { name: 'Opacity of the top still' }).fill('70');
    await other.mouse.up();
    await expect(there.getByRole('slider', { name: 'Opacity of the top still' })).toHaveValue('70');
    const gone = there.getByRole('status').filter({ hasText: '1 mark is outside the picture and will not be seen.' });
    await expect(gone).toBeVisible();
    await other.screenshot({ path: `${shots}/mark-outside.png` });
    await press('Reset');
    await expect(gone).toHaveCount(0);

    // Untinted, only one still shows at each end of the slider, and a flip mirrors the second.
    const opacity = there.getByRole('slider', { name: 'Opacity of the top still' });
    await press('Tint the bottom still');
    await press('Tint the top still');
    await opacity.fill('0');
    expect(apart(await pixel(otherCanvas, 40, 60), plain[0])).toBeLessThan(3);
    expect(apart(await pixel(otherCanvas, 250, 200), plain[1])).toBeLessThan(3);
    await opacity.fill('100');
    expect(apart(await pixel(otherCanvas, 280, 60), second)).toBeLessThan(3);
    await press('Flip');
    expect(apart(await pixel(otherCanvas, 39, 60), second)).toBeLessThan(3);

    // A portrait demo over a landscape frame is fitted inside it.
    await press('Video');
    await expect(there.getByRole('button', { name: 'Grab frame' })).toBeEnabled({ timeout: 20_000 });
    for (let jump = 0; jump < 3; jump++) await other.keyboard.press('Shift+ArrowRight');
    await expect(there.getByRole('button', { name: 'Grab frame' })).toBeEnabled();
    await press('Grab frame');
    await press('Compare with…');
    await there.getByRole('group', { name: 'Compare with' }).getByRole('button', { name: `${exercise} demo` }).click();
    await expect(there.getByRole('button', { name: 'Side by side' })).toHaveAttribute('aria-pressed', 'true');
    await press('Overlay');
    await expect(there.getByLabel('Name of the top still')).toHaveValue('Demo');
    await press('Tint the top still');
    await opacity.fill('100');
    expect(await otherCanvas.evaluate(element => [(element as HTMLCanvasElement).width, (element as HTMLCanvasElement).height])).toEqual([320, 240]);
    expect(await pixel(otherCanvas, 160, 60)).toEqual([32, 192, 64]);
    expect(await pixel(otherCanvas, 160, 200)).toEqual([32, 64, 192]);
    expect(await pixel(otherCanvas, 60, 200)).not.toEqual([32, 64, 192]);
    await opacity.fill('60');
    await other.screenshot({ path: `${shots}/demo-overlay.png` });

    // Both go as the previews show them.
    const demoPreview = await canvasPicture(otherCanvas);
    await there.getByRole('list', { name: 'Stills' }).getByRole('button', { name: /^Compare: Still at .* and Still at/ }).click();
    const preview = await canvasPicture(otherCanvas);
    await press('Send 2 stills');
    await expect(other.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
    expect(uploads).toHaveLength(2);
    for (const [index, seen] of [preview, demoPreview].entries()) {
      const { size, gap } = await sentAgainst(other, uploads[index], seen);
      expect(size).toEqual([320, 240]);
      expect(gap).toBeLessThan(6);
    }
  } finally {
    await elsewhere.close();
    await rm(archiveDir, { recursive: true, force: true });
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 664 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });

  test('Coach moves, resizes and flips the top still by finger, and sends what the preview shows', async ({ page, request }) => {
    test.setTimeout(150_000);
    const email = `e2e-overlay-phone-${randomUUID().slice(0, 8)}@example.com`;
    const { messageId, archiveDir } = await seed(request, email, 'markup-portrait-2s-30fps.webm');
    try {
      const uploads = uploadsOf(page);
      const dialog = await openMarkup(page, email);
      const cdp = await page.context().newCDPSession(page);
      const tap = (name: string) => dialog.getByRole('button', { name, exact: true }).tap();
      const canvas = dialog.locator('canvas');
      const finger = async (from: [number, number], to: [number, number]) => {
        const at = await onScreen(canvas);
        const [start, end] = [at(...from), at(...to)];
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
        for (let step = 1; step <= 5; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + (end.x - start.x) * step / 5, y: start.y + (end.y - start.y) * step / 5 }] });
        // Held still before it lifts, so Chrome starts no fling that would swallow the next tap.
        await page.waitForTimeout(150);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [end] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      const top = async () => (await saved(page, email, messageId))?.overlay?.[1].top;
      for (const jumps of [0, 1]) {
        await tap('Video');
        for (let jump = 0; jump < jumps; jump++) await tap('Forward half a second');
        await expect(dialog.getByRole('button', { name: 'Grab frame' })).toBeEnabled({ timeout: 20_000 });
        await tap('Grab frame');
        await expect(canvas).toBeVisible();
      }
      await tap('Line');
      await finger([60, 200], [200, 260]);
      await tap('Compare with…');
      await dialog.getByRole('group', { name: 'Compare with' }).getByRole('button', { name: /^Still at/ }).tap();
      await tap('Overlay');
      await expect(canvas).toHaveJSProperty('width', 270);

      // Everything is on the screen, big enough for a thumb, and nothing scrolls. Adjusting swaps the drawing tools for the names and tints, which leaves the picture more room.
      const named = (names: string[]) => names.map(name => dialog.getByRole('button', { name, exact: true }));
      const shows = async (controls: Locator[]) => {
        const screen = page.viewportSize()!;
        for (const control of [...controls, ...named(['Adjust', 'Flip', 'Reset', 'Send still']), dialog.getByRole('slider', { name: 'Opacity of the top still' }), canvas]) {
          const box = (await control.boundingBox())!;
          expect(box.x, `${control}`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width, `${control}`).toBeLessThanOrEqual(screen.width + 0.5);
          expect(box.y + box.height, `${control}`).toBeLessThanOrEqual(screen.height + 0.5);
          expect(box.height, `${control}`).toBeGreaterThanOrEqual(36);
        }
        for (const part of ['.comm-markup-body', '.comm-markup-stage']) expect(await dialog.locator(part).evaluate(element => element.scrollHeight - element.clientHeight), part).toBeLessThanOrEqual(0);
        return (await canvas.boundingBox())!.height;
      };
      const tools = named(['Arrow', 'Select', 'Undo', 'Side by side', 'Overlay']);
      const names = [...named(['Tint the bottom still', 'Tint the top still']), dialog.getByLabel('Name of the bottom still'), dialog.getByLabel('Name of the top still')];
      const drawing = await shows(tools);
      await tap('Adjust');
      expect(await shows(names)).toBeGreaterThan(drawing);
      // The note about marks goes only as the finger lifts, so the picture does not grow under it.
      const note = dialog.getByRole('status').filter({ hasText: 'Each mark stays on its own still.' });
      await expect(note).toBeVisible();
      await finger([135, 240], [155, 220]);
      await expect(note).toHaveCount(0);
      await expect.poll(async () => { const now = await top(); return now && [Math.round(now.x), Math.round(now.y)]; }).toEqual([20, -20]);
      await finger([24, 10], [56, 66]);
      await expect.poll(async () => (await top())?.scale).toBeLessThan(0.9);
      await tap('Flip');
      await expect.poll(async () => (await top())?.flip).toBe(true);
      await page.screenshot({ path: `${shots}/phone-adjusting.png` });
      await page.setViewportSize({ width: 375, height: 553 });
      await shows(names);
      await tap('Adjust');
      await shows(tools);
      await page.setViewportSize({ width: 390, height: 664 });
      await tap('Arrow');
      await finger([60, 400], [200, 300]);
      await expect.poll(async () => (await saved(page, email, messageId))?.shapes.map(mark => mark.tool)).toEqual(['line', 'arrow']);
      await page.screenshot({ path: `${shots}/phone.png` });
      const preview = await canvasPicture(canvas);
      await tap('Send still');
      await expect(page.getByText('Reply sent.', { exact: true })).toBeVisible({ timeout: 20_000 });
      const { size, gap } = await sentAgainst(page, uploads[0], preview);
      expect(size).toEqual([270, 480]);
      expect(gap).toBeLessThan(6);
    } finally {
      await rm(archiveDir, { recursive: true, force: true });
    }
  });
});
