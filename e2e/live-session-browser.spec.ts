import { expect, test, type Page } from '@playwright/test';
import { anatomyMotion, figureBounds } from './support/anatomy-motion';
import { coachDay } from '../tools/coach-os/src/lib/dateKeys';

/**
 * The rep count and timer (#600), the demo or image shown in the client's
 * picture (#601), marks drawn on a shown image (#602), and the agenda line
 * (#611), on both ends of a
 * live session, against the harness's
 * stand-in RealtimeKit (`session-publication-browser/fakeRealtimeKit.tsx`).
 */

type Harness = {
  meeting: { self: { videoTrack: MediaStreamTrack } };
  initOptions: unknown;
  broadcasts: { type: string; payload: Record<string, unknown> }[];
  failNext: number;
  throwNext: number;
  failCamera: boolean;
  unplugCamera: (id: string) => void;
  addClient: (size?: { width?: number; height?: number }) => void;
  resizeClientVideo: (width: number, height: number) => void;
  startClientAudio: (coach?: boolean) => string;
  connectClips: () => void;
  removeClient: () => void;
  receive: (type: string, payload: Record<string, unknown>, peerId?: string) => void;
};
const harness = (page: Page) => ({
  receive: (payload: Record<string, unknown>) => page.evaluate((payload) => (window as unknown as { liveHarness: Harness }).liveHarness.receive('signal-board', { sentAt: 'now', ...payload }), payload),
  playback: (sentAt: unknown, status: string) => page.evaluate((payload) => (window as unknown as { liveHarness: Harness }).liveHarness.receive('anatomy-playback', payload), { sentAt, status }),
  boards: () => page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts.filter((item) => item.type === 'signal-board').map((item) => item.payload)),
  shows: () => page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts.filter((item) => item.type === 'shown-media').map((item) => item.payload)),
  agendas: () => page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts.filter((item) => item.type === 'agenda-line').map((item) => item.payload)),
  agenda: (payload: unknown) => page.evaluate((payload) => (window as unknown as { liveHarness: Harness }).liveHarness.receive('agenda-line', payload as Record<string, unknown>), payload),
  show: (payload: Record<string, unknown>) => page.evaluate((payload) => (window as unknown as { liveHarness: Harness }).liveHarness.receive('shown-media', { sentAt: 'now', name: '', ...payload }), payload),
  run: (script: 'addClient' | 'removeClient') => page.evaluate((script) => (window as unknown as { liveHarness: Harness }).liveHarness[script](), script),
  addClientWithSize: (width: number, height: number) => page.evaluate((size) => (window as unknown as { liveHarness: Harness }).liveHarness.addClient(size), { width, height }),
  resizeClientVideo: (width: number, height: number) => page.evaluate((size) => (window as unknown as { liveHarness: Harness }).liveHarness.resizeClientVideo(size.width, size.height), { width, height }),
  failNext: (count: number) => page.evaluate((count) => { (window as unknown as { liveHarness: Harness }).liveHarness.failNext = count; }, count),
  throwNext: (count: number) => page.evaluate((count) => { (window as unknown as { liveHarness: Harness }).liveHarness.throwNext = count; }, count),
});

async function joinAsClient(page: Page) {
  await page.route('**/api/communication/live-sessions/active', (route) => route.fulfill({ json: { session: { id: 'live-1', startedAt: 1 }, configured: true } }));
  await page.route('**/api/communication/live-sessions/live-1/join', (route) => route.fulfill({ json: { token: 'fixture' } }));
  await page.goto('/?view=live-client');
  await page.getByRole('button', { name: 'Join session' }).click();
  await expect(page.getByRole('button', { name: 'Leave' })).toBeVisible();
}

const SIGNED_DEMO = 'https://imagedelivery.net/hash/goblet/public?exp=1&sig=demo';
const SIGNED_UPLOAD = 'https://imagedelivery.net/hash/img-1/public?exp=1&sig=upload';
/** A wide test card, so a contained image letterboxes top and bottom. */
const CARD = '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#16a34a"/><circle cx="800" cy="450" r="300" fill="#fff"/></svg>';

async function startAsCoach(page: Page, requests: string[] = [], path = '/?view=live-coach') {
  await openCoach(page, requests, path);
  await startCall(page);
}

async function openCoach(page: Page, requests: string[], path: string) {
  // The browser's upload of an image goes straight to Cloudflare Images.
  await page.route('https://upload.imagedelivery.net/**', (route) => {
    requests.push(`${route.request().method()} upload`);
    return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, json: { success: true } });
  });
  let agenda = { agendaId: 'queue', clientEmail: 'browser.fixture@example.com', scheduledDate: '2026-12-07', revision: 1, status: 'active', items: [], liveNote: '', exercises: [] };
  let draft: Record<string, unknown> | null = null;
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    requests.push(`${route.request().method()} ${url.pathname}`);
    if (url.pathname === '/api/client-communication/drafts') {
      if (route.request().method() === 'GET') return route.fulfill({ json: { drafts: draft ? [draft] : [] } });
      const text = route.request().postData()!;
      const { action, ...save } = JSON.parse(text.startsWith('{') ? text : /name="draft"\r\n\r\n(.*)\r\n/.exec(text)![1]);
      draft = action === 'save' ? { ...save, revision: save.revision + 1, writtenBy: 'coach', updatedAt: 1 } : null;
      return route.fulfill({ json: { draft } });
    }
    if (url.pathname === '/api/session-agenda') {
      if (route.request().method() === 'GET') return route.fulfill({ json: { agendas: [agenda] } });
      agenda = { ...agenda, ...route.request().postDataJSON(), revision: agenda.revision + 1 };
      return route.fulfill({ json: { agenda } });
    }
    if (url.pathname === '/api/day-ledger') {
      // The Run screen reads today's published workout here (`?run`): one exercise with a library demo.
      const today = coachDay();
      return route.fulfill({ json: { email: 'browser.fixture@example.com', date: today, today, days: { [today]: {
        date: today, heading: 'Lower A', state: 'prescribed', upcoming: false, removed: [], ticks: '', logged: '', planChanged: false, orphans: null,
        nodes: [{ kind: 'exercise', key: 'squat', name: 'Goblet squat', prescribed: '2 sets · 35 × 8', cue: '', markers: [], rest: '', sets: [], did: '', recorded: 'none', direction: {}, demo: { id: 'media-asset:goblet', kind: 'image' } }],
      } } } });
    }
    if (url.pathname === '/api/library-exercise-index') {
      const entry = (canonicalName: string, demo: unknown, aliases: string[] = []) => ({ stableId: canonicalName, canonicalName, isActive: true, tags: [], aliases, media: [], demo });
      return route.fulfill({ json: { version: 'v1', exercises: [
        entry('Goblet squat', { id: 'media-asset:goblet', kind: 'image' }),
        entry('Split squat', { id: 'media-asset:split', kind: 'video' }, ['Bulgarian']),
        entry('Squat to box', null),
      ] } });
    }
    if (url.pathname === '/api/media-assets/media-asset%3Agoblet/preview') return route.fulfill({ json: { preview: { url: SIGNED_DEMO, expiresAt: 1 } } });
    if (url.pathname === '/api/live-sessions/live-1/images') return route.fulfill({ status: 201, json: { imageId: 'img-1', uploadUrl: 'https://upload.imagedelivery.net/hash/img-1' } });
    if (url.pathname === '/api/live-sessions/live-1/images/img-1') return route.fulfill({ json: { url: SIGNED_UPLOAD, expiresAt: 1 } });
    if (url.pathname === '/api/live-sessions') {
      return route.fulfill({ json: { session: { id: 'live-1', clientEmail: 'browser.fixture@example.com', status: 'active', transcribeOnEnd: false, startedAt: 1, endedAt: null }, token: 'fixture', recording: { enabled: false, revision: 1, engine: 'workers-ai' } } });
    }
    if (url.pathname === '/api/session-recording-settings') return route.fulfill({ json: { recording: { enabled: false, revision: 1 } } });
    return route.fulfill({ json: {} });
  });
  await page.goto(path);
}

/** Starts the call from the idle pane and brings the client in. */
async function startCall(page: Page) {
  await page.getByRole('button', { name: /Start live session/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Client not here yet' })).toBeVisible();
  await harness(page).run('addClient');
  await expect(page.getByRole('region', { name: "On the client's screen" })).toBeVisible();
}

test('coach camera picker switches the live source, preserves audio and reflects the next call’s device', async ({ page }) => {
  const requests: string[] = [];
  await startAsCoach(page, requests, '/?view=live-coach&cockpit&dark');
  const picker = page.getByRole('combobox', { name: 'Camera source' });
  const preview = page.locator('video.live-self');
  await expect(picker).toHaveValue('right');
  await expect(picker.locator('option:checked')).toHaveText('2 · USB Camera');
  await picker.press('c');
  await expect(page.getByRole('button', { name: 'Camera on' })).toBeVisible();
  await picker.selectOption({ label: 'OBS Virtual Camera' });
  await expect(preview).toHaveJSProperty('videoWidth', 1280);
  await expect(picker).toHaveValue('virtual');
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  if (process.env.LIVE_LAYOUT_SHOTS) await page.locator('.live-controls').screenshot({ path: `${process.env.LIVE_LAYOUT_SHOTS}/coach-camera.png` });
  expect(requests.filter(request => request === 'POST /api/live-sessions')).toHaveLength(1);
  await page.getByRole('button', { name: 'End session' }).click();
  await startCall(page);
  await expect(picker).toHaveValue('virtual');
  await page.getByRole('button', { name: 'Camera on' }).click();
  await picker.selectOption('left');
  await expect(page.getByRole('button', { name: 'Camera off' })).toBeVisible();
  await page.getByRole('button', { name: 'Camera off' }).click();
  await expect(picker).toHaveValue('left');
});

test('coach camera picker handles a failed switch and changing device list without leaving the call', async ({ page }) => {
  await startAsCoach(page);
  const picker = page.getByRole('combobox', { name: 'Camera source' });
  await page.evaluate(() => { (window as unknown as { liveHarness: Harness }).liveHarness.failCamera = true; });
  await picker.selectOption('virtual');
  await expect(page.getByRole('alert')).toContainText('Could not switch');
  await expect(page.getByRole('button', { name: 'Camera off' })).toBeVisible();
  await expect(picker).toHaveValue('right');
  await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.unplugCamera('virtual'));
  await expect(picker.locator('option')).toHaveCount(2);
  await picker.selectOption('left');
  await expect(picker).toHaveValue('left');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('region', { name: "On the client's screen" })).toBeVisible();
});

test('quiet client affects only local playback and resets after the call', async ({ page }) => {
  await page.clock.install();
  await startAsCoach(page);
  // Let the scheduled join broadcasts finish before checking for extra messages.
  await page.clock.fastForward(2100);
  const trackId = await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.startClientAudio());
  const audio = page.locator('.live-pane audio');
  await expect(audio).toHaveJSProperty('paused', false);
  const sent = () => page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts.length);
  const before = await sent();
  await page.getByRole('button', { name: /Client sound on/ }).click();
  await expect(audio).toHaveJSProperty('muted', true);
  await expect(page.locator('.live-status')).toContainText('Client quiet here');
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  expect(await audio.evaluate((el: HTMLAudioElement) => {
    const [track] = (el.srcObject as MediaStream).getAudioTracks();
    return [track.id, track.readyState, track.enabled, el.paused];
  })).toEqual([trackId, 'live', true, false]);

  await page.getByLabel('Custom time').press('q');
  await expect(audio).toHaveJSProperty('muted', true);
  await page.getByLabel('Custom time').blur();
  await page.keyboard.press('q');
  await expect(audio).toHaveJSProperty('muted', false);
  await expect(page.locator('.live-status')).not.toContainText('Client quiet here');
  expect(await sent()).toBe(before);

  await page.keyboard.press('q');
  await expect(audio).toHaveJSProperty('muted', true);
  await harness(page).run('removeClient');
  await expect(page.getByRole('button', { name: 'Client sound off', exact: true })).toBeEnabled();
  await harness(page).run('addClient');
  await expect(audio).toHaveJSProperty('muted', true);
  await page.getByRole('button', { name: 'End session' }).click();
  await startCall(page);
  await expect(audio).toHaveJSProperty('muted', false);
  await expect(page.locator('.live-status')).not.toContainText('Client quiet here');
});

const box = async (page: Page, name: string) => (await page.getByRole(name === 'Reps and timer' ? 'region' : 'group', { name, exact: true }).boundingBox())!;

const boardViewports = [
  { width: 1180, height: 820, stacked: false },
  { width: 820, height: 1180, stacked: false },
  { width: 600, height: 960, stacked: false },
  { width: 1440, height: 900, stacked: false },
  { width: 390, height: 844, stacked: true },
  { width: 844, height: 390, stacked: true },
];

test('fullscreen keeps the call, demo, board and controls together and follows browser exits', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.route('https://imagedelivery.net/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: CARD }));
  await joinAsClient(page);
  const enter = page.getByRole('button', { name: 'Fullscreen', exact: true });
  const exit = page.getByRole('button', { name: 'Exit fullscreen' });
  await expect(enter).toBeVisible();
  await enter.click();
  const stage = page.locator(':fullscreen');
  await expect(stage.locator('video')).toHaveCount(2);
  await harness(page).receive({ count: 7, timer: 'off', remainingMs: 0, timerId: 0 });
  await harness(page).show({ kind: 'image', url: SIGNED_DEMO, name: 'Goblet squat' });
  await expect(stage.getByRole('group', { name: 'Rep count' })).toContainText('7');
  await expect(stage.getByRole('img', { name: 'Goblet squat demo' })).toBeVisible();
  await expect(exit).toBeVisible();
  await page.evaluate(() => document.exitFullscreen());
  await expect(enter).toBeVisible();
  await enter.click();
  await exit.click();
  await expect(stage).toHaveCount(0);
  await enter.click();
  await stage.getByRole('button', { name: 'Leave' }).click();
  await expect(page.getByText('Session ended')).toBeVisible();
  await expect(stage).toHaveCount(0);
});

test.describe('on a tablet', () => {
  test.use({ hasTouch: true });

  // Chromium refuses to resize a fullscreen window, so each shape joins on its own.
  for (const [width, height] of [[1180, 820], [820, 1180]]) test(`the first tap on the picture opens the call fullscreen, once, with demo names clear of the corner (${width} × ${height})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.route('https://imagedelivery.net/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: CARD }));
    const filled = () => page.evaluate(() => !!document.fullscreenElement);
    const overscroll = () => page.evaluate(() => getComputedStyle(document.documentElement).overscrollBehaviorY);
    const enter = page.getByRole('button', { name: 'Fullscreen', exact: true });
    const picture = page.locator('video').first();
    // Join and the call's own buttons leave the browser alone: iPad Safari hides its camera prompt behind a fullscreen page.
    await joinAsClient(page);
    await page.getByRole('button', { name: 'Mic on' }).tap();
    await expect(page.getByRole('button', { name: 'Mic off' })).toBeVisible();
    await page.waitForTimeout(300); // Long enough for a wrong request to take effect.
    expect(await filled()).toBe(false);
    await picture.tap();
    await expect.poll(filled).toBe(true);

    // iPadOS draws its close button over the page's top left corner, to 80px across and 47px down.
    const clear = async (name: string) => {
      const label = (await page.getByText(name, { exact: true }).boundingBox())!;
      expect(label.x >= 80 || label.y >= 47).toBe(true);
    };
    await harness(page).show({ kind: 'image', url: SIGNED_DEMO, name: 'Goblet squat' });
    await clear('Goblet squat');
    await harness(page).show({ kind: 'anatomy', motionId: 'curl', name: 'Biceps curl' });
    await clear('Biceps curl');
    await harness(page).show({ kind: 'off', url: '' });

    // Someone who leaves fullscreen stays out until they ask for it.
    await page.evaluate(() => document.exitFullscreen());
    await expect(enter).toBeVisible();
    // Another swipe down must not pull to refresh, which would end the call.
    expect(await overscroll()).toBe('none');
    await picture.tap();
    await page.getByRole('button', { name: 'Mic off' }).tap();
    await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
    await page.waitForTimeout(300); // Long enough for a wrong request to take effect.
    expect(await filled()).toBe(false);
    await enter.tap();
    await expect.poll(filled).toBe(true);
    await page.getByRole('button', { name: 'Leave' }).tap();
    await expect(page.getByText('Session ended')).toBeVisible();
    await expect.poll(filled).toBe(false);
    expect(await overscroll()).toBe('auto');
  });
});

test('a rejected fullscreen request leaves the call usable', async ({ page }) => {
  await page.addInitScript(() => {
    Element.prototype.requestFullscreen = async () => { throw new TypeError('Denied'); };
  });
  await joinAsClient(page);
  const enter = page.getByRole('button', { name: 'Fullscreen', exact: true });
  await expect(enter).toBeVisible();
  await enter.click();
  await expect(page.getByRole('alert')).toContainText(/fullscreen/i);
  await expect(enter).toBeVisible();
  await page.getByRole('button', { name: 'Mic on' }).click();
  await expect(page.getByRole('button', { name: 'Mic off' })).toBeVisible();
});

test('the board shows the count and timer under the picture, or on the right of a phone on its side, and only while something is up', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await joinAsClient(page);
  const live = harness(page);
  const board = page.getByRole('region', { name: 'Reps and timer' });
  await expect(board).toHaveCount(0);

  await live.receive({ count: 7, timer: 'off', remainingMs: 0, timerId: 0 });
  await expect(page.getByRole('group', { name: 'Rep count' })).toContainText('7');
  await expect(page.getByRole('group', { name: 'Rep count' })).toContainText('REPS');
  const under = await box(page, 'Reps and timer');
  expect(under.y).toBeGreaterThanOrEqual(820 * 0.8);
  // The controls bar stays in the picture, above the board.
  const controls = (await page.getByRole('button', { name: 'Leave' }).boundingBox())!;
  expect(controls.y + controls.height).toBeLessThanOrEqual(under.y);

  // The widest numbers fit at every screen size the board must serve.
  for (const { width, height, stacked } of boardViewports) {
    await page.setViewportSize({ width, height });
    // Both phone orientations stack the numbers. Wait for the board itself
    // to move before comparing button positions across the rotation.
    if (stacked && width > height) {
      await expect.poll(async () => (await box(page, 'Reps and timer')).x).toBeCloseTo(width * 0.6, 0);
      expect((await box(page, 'Reps and timer')).height).toBeCloseTo(height, 0);
    }
    for (const payload of [{ count: 999, timer: 'paused', remainingMs: 3_599_000, timerId: 1 }, { count: 0, timer: 'paused', remainingMs: 3_599_000, timerId: 1 }, { count: 999, timer: 'off', remainingMs: 0, timerId: 0 }]) {
      await live.receive(payload);
      const names = [payload.count ? 'Rep count' : null, payload.timer === 'off' ? null : 'Timer'].filter((item): item is string => !!item);
      await expect(page.getByRole('group')).toHaveCount(names.length);
      for (const name of names) {
        await expect.poll(async () => {
          const [area, shown] = [await box(page, 'Reps and timer'), await box(page, name)];
          return shown.x >= area.x - 1 && shown.y >= area.y - 1 && shown.x + shown.width <= area.x + area.width + 1 && shown.y + shown.height <= area.y + area.height + 1;
        }, { message: `${name} inside the board at ${width}x${height}`, timeout: 2000 }).toBe(true);
      }
      // Two numbers stack on a tall board (portrait, or on the right) and sit side by side on a wide one.
      if (names.length === 2) {
        // Polled: the layout settles a frame after the viewport changes.
        await expect.poll(async () => {
          const [reps, timer] = [await box(page, 'Rep count'), await box(page, 'Timer')];
          return timer.y >= reps.y + reps.height;
        }, { message: `stacked at ${width}x${height}`, timeout: 2000 }).toBe(stacked);
        if (!stacked) {
          expect((await box(page, 'Reps and timer')).height).toBeLessThanOrEqual(height * 0.2);
        }
        const mic = await page.getByRole('button', { name: 'Mic on' }).boundingBox();
        const leave = await page.getByRole('button', { name: 'Leave' }).boundingBox();
        expect(leave!.y, `one row of controls at ${width}x${height}`).toBe(mic!.y);
      }
      // LIVE_BOARD_SHOTS=<folder> keeps a picture of each layout for review.
      if (process.env.LIVE_BOARD_SHOTS) await page.screenshot({ path: `${process.env.LIVE_BOARD_SHOTS}/board-${width}x${height}-${payload.count ? 'count' : ''}${payload.timer === 'off' ? '' : 'timer'}.png` });
    }
  }

  await live.receive({ count: 0, timer: 'off', remainingMs: 0, timerId: 0 });
  await expect(board).toHaveCount(0);
});

test('a timer counts down on the client, chimes at zero, shows an inverted 0:00, then leaves', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-07T10:00:00Z') });
  // Each chime is three beeps, one oscillator each.
  await page.addInitScript(() => {
    const create = AudioContext.prototype.createOscillator;
    AudioContext.prototype.createOscillator = function () {
      const counter = window as unknown as { beeps?: number };
      counter.beeps = (counter.beeps ?? 0) + 1;
      return create.call(this);
    };
  });
  await joinAsClient(page);
  const live = harness(page);
  const timer = page.getByRole('group', { name: 'Timer' });
  const beeps = () => page.evaluate(() => (window as unknown as { beeps?: number }).beeps ?? 0);

  await live.receive({ count: 0, timer: 'paused', remainingMs: 12_000, timerId: 1 });
  await expect(timer).toHaveText('0:12');
  await expect(timer).toHaveAttribute('data-state', 'paused');
  await page.clock.runFor(5000);
  await expect(timer).toHaveText('0:12');

  await live.receive({ count: 0, timer: 'running', remainingMs: 3000, timerId: 2 });
  await expect(timer).toHaveText('0:03');
  await page.clock.runFor(1000);
  await expect(timer).toHaveText('0:02');
  await page.clock.runFor(2100);
  await expect(timer).toHaveAttribute('data-state', 'ended');
  expect(await beeps()).toBe(3);

  // The coach's timer ends before the client's copy, which started later by the time the start took to arrive. His next
  // count says the same timer ended, which is not a Stop: this one runs on, ends on the dot between display ticks, and chimes.
  await live.receive({ count: 0, timer: 'running', remainingMs: 2100, timerId: 3 });
  await page.clock.runFor(600);
  await live.receive({ count: 4, timer: 'ended', remainingMs: 0, timerId: 3 });
  await expect(timer).toHaveText('0:02');
  await page.clock.runFor(1500);
  await expect(timer).toHaveText('0:00');
  await expect(timer).toHaveAttribute('data-state', 'ended');
  expect(await beeps()).toBe(6);
  // A board with no timer means he pressed Stop, however little is left.
  await live.receive({ count: 4, timer: 'running', remainingMs: 500, timerId: 4 });
  await live.receive({ count: 4, timer: 'off', remainingMs: 0, timerId: 0 });
  await expect(timer).toHaveCount(0);
  await page.clock.runFor(600);
  expect(await beeps()).toBe(6);
  // An end for a different timer means this screen missed his replacement, so the older one goes without a chime.
  await live.receive({ count: 4, timer: 'running', remainingMs: 2000, timerId: 5 });
  await live.receive({ count: 4, timer: 'ended', remainingMs: 0, timerId: 6 });
  await expect(timer).toHaveCount(0);
  await page.clock.runFor(2100);
  expect(await beeps()).toBe(6);
  await live.receive({ count: 4, timer: 'running', remainingMs: 100, timerId: 7 });
  await page.clock.runFor(100);
  await page.clock.runFor(3100);
  await expect(timer).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Rep count' })).toContainText('4');
});

test('hiding self-view keeps the camera on and still shows marks when the board resizes the video', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await joinAsClient(page);
  const self = page.getByLabel('Self-view', { exact: true });
  await expect(self).toBeVisible();
  await page.getByRole('button', { name: 'Hide self-view' }).click();
  await expect(self).toBeAttached();
  await expect(self).toBeHidden();
  await expect(page.getByRole('button', { name: 'Camera on' })).toBeVisible();
  await expect(page.locator('video').first()).toBeVisible();
  await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.receive('telestration', { shapes: JSON.stringify([['a', 0, 1000, 1000, 9000, 9000]]), sentAt: 'now' }));
  const video = page.getByLabel('Your video, marked up by Coach');
  const canvas = page.locator('canvas.telestration-canvas');
  await expect(canvas).toHaveAttribute('data-marks', '1');
  await harness(page).receive({ count: 3, timer: 'off', remainingMs: 0, timerId: 0 });
  await expect(page.getByRole('group', { name: 'Rep count' })).toBeVisible();
  await expect.poll(async () => {
    const [v, c] = [await video.boundingBox(), await canvas.boundingBox()];
    const board = await box(page, 'Reps and timer');
    return v && c && [c.x - v.x, c.y - v.y, c.width - v.width, c.height - v.height, v.height - board.y].every((delta) => Math.abs(delta) < 1);
  }).toBe(true);
  await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.receive('telestration', { shapes: '[]', sentAt: 'now' }));
  await expect(canvas).toHaveCount(0);
  await expect(self).toBeHidden();
  await page.getByRole('button', { name: 'Show self-view' }).click();
  await expect(self).toBeVisible();
});

test('the coach counts by button and key, starts and pauses timers, and every change reaches the client whole', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-07T10:00:00Z') });
  await startAsCoach(page);
  const live = harness(page);
  const count = page.getByLabel("Count on the client's screen");
  const lastBoard = async () => (await live.boards()).at(-1);

  // The client joining gets the board as it stands, which clears anything a reloaded pane left on their screen.
  // It goes again two seconds later, in case the first landed before the client's screen was listening.
  await expect.poll(lastBoard).toMatchObject({ count: 0, timer: 'off' });
  await page.clock.runFor(2000);
  await expect.poll(async () => (await live.boards()).length).toBe(2);

  await page.getByRole('button', { name: 'One more rep' }).click();
  await expect(count).toHaveText('1');
  // Space after a click adds one, and does not click the focused + again.
  await page.keyboard.press(' ');
  await expect(count).toHaveText('2');
  await page.getByRole('button', { name: 'Mic on' }).click();
  await expect(page.getByRole('button', { name: 'Mic off' })).toBeVisible();
  await page.keyboard.press(' ');
  await expect(count).toHaveText('3');
  await expect(page.getByRole('button', { name: 'Mic off' })).toBeVisible();
  expect(await lastBoard()).toMatchObject({ count: 3, timer: 'off' });

  // Typing in the custom time box is typing, not counting.
  await page.getByLabel('Custom time').fill('');
  await page.getByLabel('Custom time').pressSequentially('1 0');
  await expect(count).toHaveText('3');
  await page.getByLabel('Custom time').fill('');
  await page.getByRole('heading', { name: "On the client's screen" }).click();

  await page.keyboard.press('Backspace');
  await expect(count).toHaveText('2');
  await page.keyboard.press('2');
  expect(await lastBoard()).toMatchObject({ count: 2, timer: 'running', remainingMs: expect.any(Number) });
  const timer = page.getByLabel("Timer on the client's screen");
  await expect(timer).toHaveText('1:00');
  await page.clock.runFor(10_000);
  await expect(timer).toHaveText('0:50');
  if (process.env.LIVE_BOARD_SHOTS) {
    await page.locator('.live-pane').screenshot({ path: `${process.env.LIVE_BOARD_SHOTS}/coach-docked.png` });
    await page.getByRole('button', { name: 'Expand' }).click();
    await page.screenshot({ path: `${process.env.LIVE_BOARD_SHOTS}/coach-expanded.png` });
    await page.getByRole('button', { name: 'Collapse' }).click();
  }
  await page.keyboard.press('t');
  expect((await lastBoard())?.remainingMs).toBeGreaterThan(49_000);
  expect(await lastBoard()).toMatchObject({ timer: 'paused' });
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  await page.keyboard.press('0');
  expect(await lastBoard()).toMatchObject({ count: 0, timer: 'paused' });

  // With the Cockpit hidden under another mode the pane stays mounted, and its hotkeys stand down.
  const sent = (await live.boards()).length;
  await page.getByRole('button', { name: 'Open Build' }).click();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.press(' ');
  await page.keyboard.press('1');
  await page.getByRole('button', { name: 'Open Cockpit' }).click();
  await expect(count).toHaveText('0');
  expect((await live.boards()).length).toBe(sent);

  // A client who rejoins gets the board again.
  await live.run('removeClient');
  await live.run('addClient');
  await expect.poll(async () => (await live.boards()).length).toBe(sent + 1);
  await page.clock.runFor(2000);
  await expect.poll(async () => (await live.boards()).length).toBe(sent + 2);

  // A preset replaces the paused timer and ends on the coach's clock too.
  await page.getByRole('button', { name: '0:30' }).click();
  await expect(timer).toHaveText('0:30');
  await page.clock.runFor(30_100);
  await expect(timer).toHaveText('0:00');
  await expect(timer).toHaveAttribute('data-state', 'ended');
  await page.clock.runFor(3100);
  await expect(timer).toHaveCount(0);
  // The end itself sends nothing: the client ends on its own clock.
  const ran = await lastBoard();
  expect(ran).toMatchObject({ timer: 'running', timerId: expect.any(Number) });
  // The next count says that same timer ended, so a client whose copy is still running lets it finish; a new timer and Stop say otherwise.
  await page.keyboard.press(' ');
  expect(await lastBoard()).toMatchObject({ count: 1, timer: 'ended', timerId: ran?.timerId });
  await page.keyboard.press('1');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  expect(await lastBoard()).toMatchObject({ count: 1, timer: 'off' });
});

test('a failed send retries once, then says the count did not reach the client; G grabs a frame', async ({ page }) => {
  await startAsCoach(page);
  const live = harness(page);
  await live.failNext(1);
  await page.getByRole('button', { name: 'One more rep' }).click();
  await expect.poll(async () => (await live.boards()).at(-1)).toMatchObject({ count: 1 });
  await expect(page.getByText('The count did not reach the client')).toHaveCount(0);

  await live.failNext(2);
  await page.getByRole('button', { name: 'One more rep' }).click();
  await expect(page.getByText('The count did not reach the client')).toBeVisible();
  await page.getByRole('button', { name: 'One more rep' }).click();
  await expect(page.getByText('The count did not reach the client')).toHaveCount(0);
  expect((await live.boards()).at(-1)).toMatchObject({ count: 3 });

  // G grabs a frame, as the Grab frame button does.
  await page.keyboard.press('g');
  await expect(page.getByText('Grabbed 640×480')).toBeVisible();
});

const inside = (inner: { x: number; y: number; width: number; height: number }, outer: { x: number; y: number; width: number; height: number }) =>
  inner.x >= outer.x - 1 && inner.y >= outer.y - 1 && inner.x + inner.width <= outer.x + outer.width + 1 && inner.y + inner.height <= outer.y + outer.height + 1;

test('a shown image takes the picture in place of the coach, beside the board and under the self tile, until Hide', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.route('https://imagedelivery.net/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: CARD }));
  await joinAsClient(page);
  const live = harness(page);
  const shots = process.env.LIVE_SHOW_SHOTS;
  const [coach, self] = [page.locator('video').first(), page.locator('video').nth(1)];
  await expect(coach).toBeVisible();

  await live.show({ kind: 'image', url: SIGNED_DEMO, name: 'Goblet squat' });
  const media = page.getByRole('region', { name: 'Goblet squat demo' });
  await expect(media.getByRole('img')).toBeVisible();
  await expect(media.getByText('Goblet squat', { exact: true })).toBeVisible();
  // His video is hidden, not removed, so the element carrying his audio stays.
  await expect(coach).toBeHidden();
  await expect(page.locator('audio')).toHaveCount(1);
  // The self tile stays on top in the corner, and the controls stay in the picture.
  await expect(self).toBeVisible();
  const tile = (await self.boundingBox())!;
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, { x: tile.x + tile.width / 2, y: tile.y + tile.height / 2 })).toBe('VIDEO');
  await expect(page.getByRole('button', { name: 'Leave' })).toBeVisible();
  // Nothing to close on the client's side: Coach hides it.
  await expect(media.getByRole('button')).toHaveCount(0);
  if (shots) await page.screenshot({ path: `${shots}/client-image-1180x820.png` });

  // With a count up, the media stays in the picture and the board keeps its own part of the screen.
  for (const [width, height] of [[1180, 820], [844, 390]]) {
    await page.setViewportSize({ width, height });
    await live.receive({ count: 8, timer: 'off', remainingMs: 0, timerId: 0 });
    const board = page.getByRole('region', { name: 'Reps and timer' });
    await expect(board).toBeVisible();
    await expect.poll(async () => {
      const [area, shown] = [(await board.boundingBox())!, (await media.boundingBox())!];
      const picture = side(width, height) ? { x: 0, y: 0, width: area.x, height } : { x: 0, y: 0, width, height: area.y };
      return inside(shown, picture) && inside((await media.getByRole('img').boundingBox())!, picture);
    }, { message: `media inside the picture at ${width}x${height}` }).toBe(true);
    if (shots) await page.screenshot({ path: `${shots}/client-image-count-${width}x${height}.png` });
  }

  await live.show({ kind: 'off', url: '' });
  await expect(media).toHaveCount(0);
  await expect(coach).toBeVisible();
});

const side = (width: number, height: number) => width > height && height <= 500;

test('a shown video plays the Stream player looped and muted; a bad link or an old demo message is ignored; an image that will not load says so', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.route('https://customer-x.cloudflarestream.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<body style="background:#000"></body>' }));
  let misses = 0;
  await page.route('https://imagedelivery.net/**', (route) => {
    misses += 1;
    return route.fulfill({ status: 404, body: '' });
  });
  await joinAsClient(page);
  const live = harness(page);

  await live.show({ kind: 'video', url: 'https://customer-x.cloudflarestream.com/token/iframe?autoplay=false&loop=false&controls=true', name: 'Split squat' });
  const player = page.locator('iframe[title="Split squat demo"]');
  await expect(player).toBeVisible();
  const src = new URL((await player.getAttribute('src'))!);
  expect([src.searchParams.get('loop'), src.searchParams.get('muted'), src.searchParams.get('autoplay'), src.searchParams.get('controls')]).toEqual(['true', 'true', 'true', 'false']);
  await expect(player).toHaveAttribute('tabindex', '-1');
  expect(inside((await player.boundingBox())!, { x: 0, y: 0, width: 844, height: 390 })).toBe(true);

  // A link off Cloudflare, and #582's message, change nothing.
  await live.show({ kind: 'image', url: 'https://evil.example/a.png', name: 'Nope' });
  await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.receive('exercise-demo', { name: 'Row', notes: '', mediaId: 'media-asset:1', mediaKind: 'image', sentAt: 'now' }));
  await expect(player).toBeVisible();

  // An image is tried again once after a moment, then says it could not load.
  await live.show({ kind: 'image', url: SIGNED_UPLOAD });
  await expect(page.getByRole('region', { name: 'Image from Coach' }).getByText('Could not load')).toBeVisible({ timeout: 5000 });
  expect(misses).toBe(2);
});

test('the coach shows any library demo from search or the Day Ledger, hides it with X, and resends it when the client rejoins', async ({ page }) => {
  const requests: string[] = [];
  await startAsCoach(page, requests);
  const live = harness(page);
  const shown = page.getByLabel("Shown on the client's screen");
  const search = page.getByRole('combobox', { name: 'Search exercises' });
  const count = page.getByLabel("Count on the client's screen");
  const lastShow = async () => (await live.shows()).at(-1);

  // The client joining gets what is shown, nothing included, now and again two seconds later.
  await expect.poll(lastShow).toMatchObject({ kind: 'off', url: '' });
  await expect.poll(async () => (await live.shows()).length, { timeout: 4000 }).toBe(2);
  expect(requests).not.toContain('GET /api/library-exercise-index');

  // S focuses the search, which reads the library once; typing filters it, demos only.
  await page.getByRole('heading', { name: "On the client's screen" }).click();
  await page.keyboard.press('s');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await search.pressSequentially('squat');
  const options = page.getByRole('listbox', { name: 'Exercises to show' }).getByRole('option');
  await expect(options).toHaveText(['Goblet squatImage', 'Split squatVideo']);
  await search.fill('bulg');
  await expect(options).toHaveText(['Split squatVideo']);
  await search.fill('gob');
  await page.keyboard.press('Enter');
  await expect.poll(lastShow).toEqual({ kind: 'image', url: SIGNED_DEMO, name: 'Goblet squat', sentAt: expect.any(String) });
  await expect(shown).toHaveText('Goblet squat');
  expect(requests.filter((item) => item === 'GET /api/library-exercise-index')).toHaveLength(1);
  if (process.env.LIVE_SHOW_SHOTS) {
    await page.locator('.live-pane').screenshot({ path: `${process.env.LIVE_SHOW_SHOTS}/coach-show-shown.png` });
    await search.fill('squat');
    await page.locator('.live-pane').screenshot({ path: `${process.env.LIVE_SHOW_SHOTS}/coach-show-results.png` });
  }

  // A demo production cannot sign, such as one only staged in Coach OS, is not sent.
  const beforeStaged = (await live.shows()).length;
  await search.fill('split');
  await page.getByRole('option', { name: /Split squat/ }).click();
  await expect(page.getByText('That demo could not load. It may not be published yet.')).toBeVisible();
  await expect(shown).toHaveText('Goblet squat');
  expect((await live.shows()).length).toBe(beforeStaged);

  // Typing in the search box is typing: no hide, no count, no timer.
  const sentBoards = (await live.boards()).length;
  const sentShows = (await live.shows()).length;
  await search.fill('');
  await search.pressSequentially('x s 1 2 t');
  await page.keyboard.press('Backspace');
  await expect(shown).toHaveText('Goblet squat');
  await expect(count).toHaveText('0');
  await expect(page.getByLabel("Timer on the client's screen")).toHaveCount(0);
  expect((await live.boards()).length).toBe(sentBoards);
  expect((await live.shows()).length).toBe(sentShows);
  // Esc leaves the box, and the hotkeys work again: X hides.
  await page.keyboard.press('Escape');
  await expect(search).not.toBeFocused();
  await page.keyboard.press('x');
  await expect.poll(lastShow).toMatchObject({ kind: 'off' });
  await expect(shown).toHaveText('Nothing');

  // The Day Ledger's Show on call goes the same way, and the row echoes it.
  await page.getByRole('button', { name: 'Show Goblet squat on call' }).click();
  await expect(page.getByRole('button', { name: 'Show Goblet squat on call' })).toHaveText('Shown');
  await expect.poll(lastShow).toMatchObject({ kind: 'image', url: SIGNED_DEMO, name: 'Goblet squat' });
  await expect(shown).toHaveText('Goblet squat');

  // A client who rejoins gets it again, twice.
  const before = (await live.shows()).length;
  await live.run('removeClient');
  await live.run('addClient');
  await expect.poll(async () => (await live.shows()).length, { timeout: 4000 }).toBe(before + 2);
  expect(await lastShow()).toMatchObject({ kind: 'image', url: SIGNED_DEMO, name: 'Goblet squat' });

  // Hide sends nothing shown.
  await page.getByRole('button', { name: 'Hide' }).click();
  await expect.poll(lastShow).toMatchObject({ kind: 'off' });
});

test("the Run screen puts the current exercise's demo on the client's screen through the call, and only offers it while a call is joined", async ({ page }) => {
  await openCoach(page, [], '/?view=live-coach&run');
  const run = page.locator('.srun');
  await run.getByRole('button', { name: 'Start session' }).click();
  await expect(run.getByRole('heading', { level: 2 })).toHaveText('Goblet squat');
  // No call yet: nothing can reach the client's screen, and this exercise has no 3D to play here.
  const show = run.getByRole('button', { name: "Show demo on Browser's screen" });
  await expect(show).toHaveCount(0);

  await startCall(page);
  const live = harness(page);
  await expect.poll(async () => (await live.shows()).length, { timeout: 4000 }).toBe(2);
  await show.click();
  await expect.poll(async () => (await live.shows()).at(-1)).toEqual({ kind: 'image', url: SIGNED_DEMO, name: 'Goblet squat', sentAt: expect.any(String) });
  await expect(run.getByRole('status').filter({ hasText: "Goblet squat is on Browser's screen." })).toBeVisible();
  await expect(page.getByLabel("Shown on the client's screen")).toHaveText('Goblet squat');
});

// Chromium renders the real viewer in software on CI. The first frame can take
// longer than a normal UI assertion, including on a second motion or retry.
const RIG_STARTUP = { timeout: 20_000 };

test('Show searches the configured Anatomy Rig on demand and can send a motion outside the Exercise Library', async ({ page }) => {
  await routeSquat(page, undefined, 'lower-trunk-rotations');
  let attempts = 0;
  await page.route('https://rig.example/motions/manifest.json', (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503 });
    const muscles = { primary: ['core'], secondary: [] };
    return route.fulfill({ json: {
      schema_version: '2.0.0', base_figure: 'base.glb',
      muscle_zones: [{ id: 'core', label: 'Core', bone: 'pelvis', material: 'core' }],
      motions: [{
        id: 'lower-trunk-rotations', name: 'Lower Trunk Rotations', description: 'Rotate both knees.',
        glb: 'motions/lower-trunk-rotations.glb', fps: 24, duration_s: 8, loop: true,
        recommended_views: ['top'], muscles,
        phases: [{ t: 0, label: 'Start', cue: 'Knees bent', active_muscles: muscles }],
      }],
    } });
  });
  const requests: string[] = [];
  await startAsCoach(page, requests);
  await page.evaluate(() => { document.documentElement.dataset.anatomyRigAssetBaseUrl = 'https://rig.example/'; });
  const search = page.getByRole('combobox', { name: 'Search exercises' });
  expect(attempts).toBe(0);
  await search.fill('goblet');
  await expect(page.getByRole('option', { name: /Goblet squat/ })).toBeVisible();
  await expect(page.getByText(/3D catalog could not load/)).toBeVisible();
  await search.press('Escape');
  await search.fill('lower trunk');
  await expect(page.getByRole('option', { name: /Lower Trunk Rotations.*3D/ })).toBeVisible();
  await search.press('Enter');
  await expect.poll(async () => (await harness(page).shows()).at(-1), RIG_STARTUP).toMatchObject({
    kind: 'presentation', motionId: 'lower-trunk-rotations', cameraPreset: 'top', name: 'Lower Trunk Rotations', url: '',
  });
  expect(requests.filter((request) => request.includes('/api/library-exercise-index'))).toHaveLength(1);
  expect(requests.some((request) => request.includes('/api/media-assets/'))).toBe(false);
  const preview = page.locator('[data-anatomy-motion="lower-trunk-rotations"]');
  await expect(preview).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  await expect(page.getByLabel('Selected 3D movement')).toHaveText('Lower Trunk Rotations');
  const live = harness(page);
  const sent = (await live.shows()).at(-1)!;
  await expect(page.getByText('Waiting for client video')).toBeVisible();
  await live.playback(sent.sentAt, 'started');
  await expect(page.getByText('Client video confirmed')).toBeVisible();

  await live.run('removeClient');
  await expect(page.getByText('Client video confirmed')).toHaveCount(0);
  await live.run('addClient');
  await expect(page.getByText('Waiting for client video')).toBeVisible();
  const rejoin = (await live.shows()).at(-1)!;
  expect(rejoin.sentAt).not.toBe(sent.sentAt);
  await live.playback(sent.sentAt, 'started');
  await expect(page.getByText('Waiting for client video')).toBeVisible();
  await live.playback(rejoin.sentAt, 'failed');
  await expect(page.getByText('No video confirmation from the client')).toBeVisible();
  await page.keyboard.press('x');
  await expect.poll(async () => (await harness(page).shows()).at(-1)).toMatchObject({ kind: 'off' });
});

// Exercise the real viewer and its resize observer with a tiny local glTF.
async function routeSquat(page: Page, geometry?: string, id = 'squat') {
  test.slow(); // Allow for WebGL initialization and redraws across viewport changes.
  const muscles = { primary: [], secondary: [] };
  const headers = { 'access-control-allow-origin': '*' };
  const motion = anatomyMotion();
  if (geometry) {
    const animation = Buffer.from(motion.buffers[0].uri.split(',')[1], 'base64');
    motion.buffers[0].uri = geometry;
    await page.route(`https://rig.example/motions/${geometry}`, route => route.fulfill({ headers, body: animation }));
  }
  await page.route('https://rig.example/motions/manifest.json', route => route.fulfill({ headers, json: {
    schema_version: '2.0.0', base_figure: 'base.glb', muscle_zones: [],
    ...(geometry && { shared_geometry: `motions/${geometry}`, muscle_mask: 'muscle-mask.png' }),
    motions: [{
      id, name: 'Squat', description: 'Squat', glb: `motions/${id}.glb`, fps: 24, duration_s: 4, loop: true, muscles,
      recommended_views: ['front', 'side_right'],
      phases: [
        { t: 0, label: 'Stand', cue: 'Keep your feet shoulder-width apart.', active_muscles: muscles },
        { t: 2, label: 'Bottom', cue: 'Keep your heels down.', active_muscles: muscles },
      ],
    }],
  } }));
  await page.route(`https://rig.example/motions/${id}.glb`, route => route.fulfill({ headers, json: motion }));
}

async function openSquat(page: Page) {
  await routeSquat(page);
  await startAsCoach(page, [], '/?view=live-coach&cockpit&dark');
  await page.evaluate(() => { document.documentElement.dataset.anatomyRigAssetBaseUrl = 'https://rig.example'; });
  const show = async () => {
    await page.getByRole('combobox', { name: 'Search exercises' }).fill('squat');
    await page.getByRole('option', { name: /Squat.*3D/ }).click();
  };
  return show;
}

// Sample what the SDK was given, independently of the visible drawing layer.
async function outgoingInk(page: Page, colour: 'yellow' | 'laser') {
  return page.evaluate(async colour => {
    const { videoTrack } = (window as unknown as { liveHarness: Harness }).liveHarness.meeting.self;
    // Chromium's grabFrame is missing from the pinned DOM declarations.
    const capture = new ImageCapture(videoTrack) as ImageCapture & { grabFrame(): Promise<ImageBitmap> };
    const frame = await capture.grabFrame();
    const sample = document.createElement('canvas');
    sample.width = frame.width;
    sample.height = frame.height;
    const context = sample.getContext('2d')!;
    context.drawImage(frame, 0, 0);
    frame.close();
    const { width, height } = sample;
    const { data } = context.getImageData(0, 0, width, height);
    let x = 0, y = 0, count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 220 && (colour === 'yellow' ? data[i + 1] > 170 && data[i + 2] < 100 : data[i + 1] < 90 && data[i + 2] < 125)) {
        x += i / 4 % width;
        y += Math.floor(i / 4 / width);
        count++;
      }
    }
    // Compare the centre of the actual transmitted mark to the pointer in
    // frame coordinates, independent of pixel density and stroke width.
    return count ? { aspect: width / height, x: x / count / width, y: y / count / height } : null;
  }, colour);
}

test('a coach presents a moving demo, points, marks a paused pose and restores the selected camera', async ({ page }) => {
  // Expanded without room for the run sheet, so the rail and its Show search stay.
  await page.setViewportSize({ width: 1000, height: 720 });
  const show = await openSquat(page);
  const picker = page.getByRole('combobox', { name: 'Camera source' });
  await picker.selectOption('virtual');
  await page.getByRole('button', { name: 'Expand', exact: true }).click();
  await show();
  await expect(page.getByText('Waiting for client video')).toBeVisible(RIG_STARTUP);
  await expect(page.locator('.live-remote')).toBeVisible();
  await expect(picker).toHaveCount(0);
  const player = page.getByRole('region', { name: 'Present 3D demo' });
  const play = player.getByRole('button', { name: 'Play', exact: true });
  const pause = player.getByRole('button', { name: 'Pause', exact: true });
  await player.getByRole('button', { name: 'Point', exact: true }).click();
  const pointer = page.getByLabel('Point at the demo');
  const stage = (await pointer.boundingBox())!;
  expect(stage.width / stage.height).toBeCloseTo(4 / 3, 2);
  await pointer.hover({ position: { x: stage.width * .2, y: stage.height * .35 } });
  await expect.poll(() => outgoingInk(page, 'laser')).toEqual({
    aspect: expect.closeTo(4 / 3, 2), x: expect.closeTo(.2, 2), y: expect.closeTo(.35, 2),
  });
  await expect(pause).toBeVisible();
  await page.keyboard.press('d');
  await expect(play).toBeVisible();
  await player.getByRole('button', { name: 'Circle' }).click();
  await player.getByRole('button', { name: 'Yellow' }).click();
  const ink = page.getByLabel('Draw on the demo');
  const rect = (await ink.boundingBox())!;
  const circle = () => drag(page, { x: rect.x + rect.width * .3, y: rect.y + rect.height * .4 },
    { x: rect.x + rect.width * .6, y: rect.y + rect.height * .7 });
  await circle();
  await expect.poll(() => outgoingInk(page, 'yellow')).toEqual({
    aspect: expect.closeTo(4 / 3, 2), x: expect.closeTo(.45, 2), y: expect.closeTo(.55, 2),
  });
  await player.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => outgoingInk(page, 'yellow')).toBeNull();
  await circle();
  await page.keyboard.press('k');
  await expect(pause).toBeVisible();
  await expect.poll(() => outgoingInk(page, 'yellow')).toBeNull();
  await player.getByLabel('Movement phase').selectOption({ label: 'Bottom' });
  await expect(play).toBeVisible();
  const scrub = player.getByLabel('Scrub 3D animation');
  await expect(scrub).toHaveValue('2');
  await player.getByRole('button', { name: 'Next frame' }).click();
  expect(Number(await scrub.inputValue())).toBeGreaterThan(2);
  await player.getByRole('button', { name: 'Draw', exact: true }).click();
  await circle();
  await expect(ink).toHaveAttribute('data-marks', '1');
  await player.getByRole('button', { name: 'Side R' }).click();
  await expect.poll(() => outgoingInk(page, 'yellow')).toBeNull();
  expect((await markSets(page)).flat()).toEqual([]);
  await page.keyboard.press('x');
  await expect(picker).toHaveValue('virtual');
  await expect(page.locator('video.live-self')).toHaveJSProperty('videoWidth', 1280);
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
});

test('failed presentation never announces a demo or unmutes a camera that started off', async ({ page }) => {
  const show = await openSquat(page);
  const picker = page.getByRole('combobox', { name: 'Camera source' });
  await picker.selectOption('virtual');
  await page.getByRole('button', { name: 'Camera on' }).click();
  await page.evaluate(() => { (window as unknown as { liveHarness: Harness }).liveHarness.failCamera = true; });
  await show();
  await expect(page.getByText(/Could not present/)).toBeVisible(RIG_STARTUP);
  expect((await harness(page).shows()).some(media => media.kind === 'presentation')).toBe(false);
  await expect(page.getByRole('button', { name: 'Camera off' })).toBeVisible();
  await show();
  await expect(page.getByText('Waiting for client video')).toBeVisible(RIG_STARTUP);
  await page.getByRole('button', { name: 'Hide', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Camera off' })).toBeVisible();
  await expect(picker).toHaveValue('virtual');
});

test('client presentations use the whole incoming video without a second player, even with a board', async ({ page }) => {
  await joinAsClient(page);
  const live = harness(page);
  const sentAt = '2026-01-01T00:00:03.000Z';
  await live.show({ kind: 'presentation', name: 'Squat', motionId: 'squat', sentAt });
  const video = page.getByLabel('Live 3D demo');
  await expect(video).toBeVisible();
  await expect(video).toHaveCSS('object-fit', 'contain');
  await expect(page.locator('[data-anatomy-viewer], [data-anatomy-fallback]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts)).toContainEqual({
    type: 'anatomy-playback', payload: { sentAt, status: 'started' },
  });
  const element = await video.elementHandle();
  const pictureHeight = () => element.evaluate(el => {
    const v = el as HTMLVideoElement;
    return Math.min(v.clientHeight, v.clientWidth * v.videoHeight / v.videoWidth);
  });
  for (const [width, height] of [[390, 844], [844, 390], [1180, 820], [1366, 768]]) {
    await live.receive({ count: 0, timer: 'off', remainingMs: 0, timerId: 0 });
    await page.setViewportSize({ width, height });
    if (width > height) await expect.poll(pictureHeight).toBeGreaterThan(height - 74);
    await live.receive({ count: 7, timer: 'off', remainingMs: 0, timerId: 0 });
    await expect(page.getByRole('group', { name: 'Rep count' })).toContainText('7');
    if (width > height) await expect.poll(pictureHeight).toBeGreaterThan(height - 74);
    expect(await element.evaluate(el => el.isConnected)).toBe(true);
    await expect.poll(async () => {
      const view = (await video.boundingBox())!;
      const board = await box(page, 'Reps and timer');
      return view.height > height * .48 && (view.x + view.width <= board.x + 1 || view.y + view.height <= board.y + 1);
    }).toBe(true);
    await expect(page.getByRole('button', { name: 'Leave' })).toBeInViewport();
  }
  await live.show({ kind: 'off', url: '', sentAt: '2026-01-01T00:00:04.000Z' });
  await expect(video).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Rep count' })).toContainText('7');
});

test('3D starts the clip and shared body before the texture finishes and retries a failed catalog', async ({ page }) => {
  const body = `geometry-${'a'.repeat(64)}.bin`;
  await routeSquat(page, body);
  const requests: string[] = [];
  page.on('request', request => {
    if (request.url().startsWith('https://rig.example/')) requests.push(new URL(request.url()).pathname);
  });
  await page.route('**/motions/manifest.json', route => route.fulfill({ status: 503 }), { times: 1 });
  let release!: () => void;
  const mask = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/muscle-mask.png', async route => {
    await mask;
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' }, contentType: 'image/png',
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
    });
  });
  await joinAsClient(page);
  await page.evaluate(() => { document.documentElement.dataset.anatomyRigAssetBaseUrl = 'https://rig.example'; });
  expect(requests).toEqual([]);
  await harness(page).show({ kind: 'anatomy', motionId: 'squat', name: 'Squat' });
  await page.getByRole('button', { name: 'Retry 3D view' }).click();
  const expected = ['/motions/manifest.json', '/motions/manifest.json', '/motions/squat.glb', `/motions/${body}`, '/muscle-mask.png'].sort();
  try {
    await expect.poll(() => [...requests].sort(), RIG_STARTUP).toEqual(expected);
  } finally {
    release();
  }
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible(RIG_STARTUP);
  expect([...requests].sort()).toEqual(expected);
});

test('workout fullscreen keeps the canvas and paused position through rotation and Escape', async ({ page }) => {
  await routeSquat(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?view=workout-demo');
  await page.getByRole('button', { name: 'Pause' }).click();
  const canvas = await page.locator('canvas').elementHandle();
  const inline = (await canvas.boundingBox())!;
  const expand = page.getByRole('button', { name: 'View fullscreen' });
  await expand.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await expect.poll(async () => (await canvas.boundingBox())!.height).toBeGreaterThan(inline.height);
  await dialog.getByRole('button', { name: 'Next position' }).click();
  const position = await dialog.getByRole('heading', { level: 4 }).innerText();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(dialog.getByRole('button', { name: 'Exit fullscreen' })).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(expand).toBeFocused();
  await expect(page.getByRole('heading', { level: 4 })).toHaveText(position);
  expect(await canvas.evaluate(el => el === document.querySelector('canvas'))).toBe(true);
  await expand.click();
  await dialog.getByRole('button', { name: 'Exit fullscreen' }).click();
  await expect(dialog).toBeHidden();
});

async function showLiveSquat(page: Page) {
  await routeSquat(page);
  await joinAsClient(page);
  await page.evaluate(() => { document.documentElement.dataset.anatomyRigAssetBaseUrl = 'https://rig.example'; });
  await harness(page).show({ kind: 'anatomy', motionId: 'squat', name: 'Squat' });
  const canvas = page.locator('[data-anatomy-viewer] canvas');
  await expect(canvas).toBeVisible(RIG_STARTUP);
  return canvas;
}

test('live 3D uses the call picture and keeps cues and controls clear of the movement and board', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const canvas = await showLiveSquat(page);
  const live = harness(page);
  expect((await canvas.boundingBox())!.height).toBeGreaterThan(422);
  await live.receive({ count: 7, timer: 'off', remainingMs: 0, timerId: 0 });
  for (const [width, height] of [[390, 844], [320, 568], [844, 390], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => {
      const stage = (await canvas.boundingBox())!;
      const areas = await Promise.all([
        page.getByText(/Keep your (feet|heels)/), page.getByLabel('Self-view', { exact: true }),
        page.getByRole('button', { name: 'Leave' }), page.getByRole('region', { name: 'Reps and timer' }),
      ].map(locator => locator.boundingBox()));
      // The WebGL canvas rounds the fractional grid dimensions to whole pixels.
      return areas.every(area => area && (area.y >= stage.y + stage.height - 1 || area.y + area.height <= stage.y + 1
        || area.x >= stage.x + stage.width - 1 || area.x + area.width <= stage.x + 1));
    }).toBe(true);
    await expect(page.getByRole('button', { name: 'Side R' })).toBeInViewport({ ratio: 0.95 });
  }
});

test('landscape 3D keeps the full movement height when reps, timer and agenda appear', async ({ page }) => {
  const canvas = await showLiveSquat(page);
  const live = harness(page);
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByLabel('Scrub 3D animation').press('Home');
  for (const [width, height] of [[1366, 768], [1180, 820], [1024, 768], [844, 390], [667, 375]]) {
    await page.setViewportSize({ width, height });
    // On a shrink, the previous canvas can already pass the height check.
    // Wait for the viewer's ResizeObserver before recording the baseline.
    await expect.poll(() => canvas.evaluate(el =>
      el.clientWidth === el.parentElement!.clientWidth && el.clientHeight === el.parentElement!.clientHeight,
    )).toBe(true);
    const before = (await canvas.boundingBox())!;
    expect(before.height).toBeGreaterThan(height - 84);
    await live.receive({ count: 7, timer: 'off', remainingMs: 0, timerId: 0 });
    await expect(page.getByRole('group', { name: 'Rep count' })).toContainText('7');
    await live.agenda({ on: true, now: 'Bodyweight Squat', next: 'Push-Up', sentAt: 'now' });
    await live.receive({ count: 999, timer: 'paused', remainingMs: 3_599_000, timerId: 1 });
    await expect(page.getByRole('group', { name: 'Timer' })).toHaveText('59:59');
    // Measured together: each separate read waits for a 3D frame, which takes over a second on a slow CI runner.
    const [board, cue, after, ...parts] = await Promise.all([
      box(page, 'Reps and timer'), page.getByText(/Keep your (feet|heels)/).boundingBox(), canvas.boundingBox(),
      ...['Rep count', 'Timer', 'Agenda'].map(name => box(page, name)),
    ]);
    expect(board.x).toBeGreaterThanOrEqual(before.x + before.width - 1);
    expect(board.y + board.height).toBeLessThanOrEqual(cue!.y);
    for (const part of parts) expect(inside(part, board)).toBe(true);
    expect(after).toEqual(before);
    const figure = await figureBounds(canvas);
    expect(figure.height).toBeGreaterThan(height * .65);
    expect(figure.top).toBeGreaterThan(2);
    expect(figure.top + figure.height).toBeLessThan(before.height - 2);
    await live.receive({ count: 0, timer: 'off', remainingMs: 0, timerId: 0 });
    await live.agenda({ on: false, now: '', next: '', sentAt: 'now' });
  }
});

test.describe('tablet with a keyboard', () => {
  test.use({ hasTouch: true });

  test('idle 3D call controls return on pointer movement, tap and keyboard focus without shifting the rig', async ({ page }) => {
    await page.clock.install();
    await page.setViewportSize({ width: 1180, height: 820 });
    const canvas = await showLiveSquat(page);
    await page.getByRole('button', { name: 'Pause' }).click();
    const area = await canvas.boundingBox();
    const controls = page.getByRole('group', { name: 'Call controls' });
    await page.clock.fastForward(4500);
    await expect(controls).toHaveCSS('opacity', '0');
    await expect(controls).toHaveCSS('pointer-events', 'none');
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    await page.mouse.move(30, 250);
    await expect(controls).toHaveCSS('opacity', '1');
    await page.clock.fastForward(4500);
    await expect(controls).toHaveCSS('opacity', '0');
    await canvas.tap();
    await expect(controls).toHaveCSS('opacity', '1');
    expect(await canvas.boundingBox()).toEqual(area);
    await page.clock.fastForward(4500);
    await page.getByRole('button', { name: 'Mic on' }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Camera on' })).toBeFocused();
    await page.clock.fastForward(4500);
    await expect(controls).toHaveCSS('opacity', '1');
  });
});

test('client reports an unavailable movement and a late selection cannot undo Hide', async ({ page }) => {
  await joinAsClient(page);
  const live = harness(page);
  const sentAt = '2026-01-01T00:00:00.000Z';
  const movement = { kind: 'anatomy', motionId: 'curl', sentAt };
  await live.show(movement);
  await expect.poll(() => page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts)).toContainEqual({
    type: 'anatomy-playback', payload: { sentAt, status: 'failed' },
  });
  await live.show({ kind: 'off', url: '', sentAt: '2026-01-01T00:00:01.000Z' });
  await live.show(movement);
  await expect(page.locator('[data-anatomy-motion]')).toHaveCount(0);

  await live.show({ ...movement, sentAt: '2026-01-01T00:00:02.000Z' });
  await expect(page.locator('[data-anatomy-motion]')).toBeVisible();
  await live.run('removeClient');
  await expect(page.locator('[data-anatomy-motion]')).toHaveCount(0);
  await live.run('addClient');
  // The returning coach's clock may be behind the previous connection.
  await live.show(movement);
  await expect(page.locator('[data-anatomy-motion]')).toBeVisible();
});

test('a pasted image is reserved, uploaded and shown with no name, never posted to Messages; a failed send says so', async ({ page }) => {
  const requests: string[] = [];
  await startAsCoach(page, requests);
  const live = harness(page);
  const shown = page.getByLabel("Shown on the client's screen");
  await expect.poll(async () => (await live.shows()).length).toBeGreaterThan(0);

  const search = page.getByRole('combobox', { name: 'Search exercises' });
  // Pasting text into the search box types it, and uploads nothing.
  await search.focus();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'goblet');
    const pasted = document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    // A synthetic paste never inserts text, so do what the browser does when the paste is not cancelled.
    if (pasted) document.execCommand('insertText', false, data.getData('text/plain'));
  });
  await expect(search).toHaveValue('goblet');
  await search.fill('');
  await search.blur();
  expect(requests.filter((item) => /images|upload/.test(item))).toEqual([]);

  // An image pasted with nothing focused, after a click on the call picture, goes on the client's screen.
  await page.locator('.live-videos').click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'whiteboard.png', { type: 'image/png' }));
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(async () => (await live.shows()).at(-1)).toEqual({ kind: 'image', url: SIGNED_UPLOAD, name: '', sentAt: expect.any(String) });
  await expect(shown).toHaveText('An image');
  const calls = requests.filter((item) => /images|upload|communication/.test(item) && item !== 'GET /api/client-communication/drafts');
  expect(calls).toEqual(['POST /api/live-sessions/live-1/images', 'POST upload', 'GET /api/live-sessions/live-1/images/img-1']);

  // A file the call cannot take is refused before anything is reserved.
  await page.locator('input[type=file][aria-label="Image to show"]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') });
  await expect(page.getByText('That file is not an image this app can send', { exact: false })).toBeVisible();
  expect(requests.filter((item) => item === 'POST /api/live-sessions/live-1/images')).toHaveLength(1);

  // A Hide whose sends both fail says so and keeps Hide offered; the next one clears it.
  await live.failNext(2);
  await page.getByRole('button', { name: 'Hide' }).click();
  await expect(page.getByText('The hide did not reach the client')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Hide' })).toBeVisible();
  await page.getByRole('button', { name: 'Hide' }).click();
  await expect(page.getByText('The hide did not reach the client')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Hide' })).toHaveCount(0);
  await expect.poll(async () => (await live.shows()).at(-1)).toMatchObject({ kind: 'off' });
});

test('Hide is offered while a demo is still loading and cancels it; a Show on call it cancels goes back to idle', async ({ page }) => {
  await startAsCoach(page);
  const live = harness(page);
  // Both join sends (at once, and 2 s later) are in before the baseline below is read.
  await expect.poll(async () => (await live.shows()).length).toBeGreaterThanOrEqual(2);
  // Hold the signing request until the test lets it go.
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/media-assets/**/preview', async (route) => {
    await held;
    await route.fulfill({ json: { preview: { url: SIGNED_DEMO, expiresAt: 1 } } });
  });
  const ledger = page.getByRole('button', { name: 'Show Goblet squat on call' });
  await ledger.click();
  await expect(page.getByLabel("Shown on the client's screen")).toHaveText('Loading the demo');
  const sent = (await live.shows()).length;
  await page.getByRole('button', { name: 'Hide' }).click();
  release();
  // Idle, not "Shown" (which would last 2.5 s): the show was cancelled.
  await expect(ledger).toBeEnabled({ timeout: 1000 });
  await page.waitForTimeout(300);
  await expect(ledger).toHaveText('Show on call', { timeout: 100 });
  expect((await live.shows()).slice(sent)).toEqual([expect.objectContaining({ kind: 'off' })]);
  await expect(page.getByLabel("Shown on the client's screen")).toHaveText('Nothing');
});

/** The coach's sent mark sets, each decoded to its shapes as `[tool code, colour, ...coordinates out of 10000]`. */
const markSets = (page: Page) => page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts
  .filter((item) => item.type === 'telestration')
  .map((item) => JSON.parse(String(item.payload.shapes)) as (string | number)[][]));
/** The order of the coach's sends after the first `from`, by type. */
/** Sends other than the board and agenda line, which go with every join and change of their own. */
const notBoard = (type: string) => type !== 'signal-board' && type !== 'agenda-line';
const sentTypes = (page: Page, from = 0) => page.evaluate((from) => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts.slice(from).map((item) => item.type), from);
const sentCount = (page: Page) => page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts.length);

/** A mouse drag between two page points, as a coach drawing an arrow. */
async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();
}

/** Where an `<img>` actually draws its picture inside its box with object-fit contain, in page pixels. */
const containedRect = (image: ReturnType<Page['locator']>) => image.evaluate((element: HTMLImageElement) => {
  const box = element.getBoundingClientRect();
  const scale = Math.min(box.width / element.naturalWidth, box.height / element.naturalHeight);
  const [width, height] = [element.naturalWidth * scale, element.naturalHeight * scale];
  return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
});

/**
 * Waits until a drag on the coach's stage would draw: drawing is on (the last
 * show or Hide reached the client), the media has its intrinsic size, and the
 * canvas named for the surface sits exactly over it. Scrolls the stage into
 * view first: a click lower in the pane (a tray button) can scroll it partly
 * off screen, where a mouse drag would miss. Returns where the picture is
 * drawn inside the element (contain), in viewport pixels.
 */
async function readyToDraw(page: Page, surface: 'image' | 'video') {
  await expect(page.getByRole('toolbar', { name: 'Draw on the call' })).not.toHaveAttribute('aria-disabled', 'true');
  const label = surface === 'image' ? 'Draw on the shown image' : "Draw on the client's video";
  const selector = surface === 'image' ? 'img.live-stage-image' : 'video.live-remote';
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator(selector).scrollIntoViewIfNeeded();
  let picture: { x: number; y: number; width: number; height: number } | null = null;
  await expect.poll(async () => {
    picture = await page.evaluate(({ label, selector }) => {
      const canvas = document.querySelector(`canvas[aria-label="${label}"]`);
      const media = document.querySelector<HTMLImageElement | HTMLVideoElement>(selector);
      if (!canvas || !media) return null;
      const [width, height] = media instanceof HTMLImageElement ? [media.naturalWidth, media.naturalHeight] : [media.videoWidth, media.videoHeight];
      const [over, box] = [canvas.getBoundingClientRect(), media.getBoundingClientRect()];
      // The whole stage is on screen, so every point of a drag lands on it.
      if (box.top < 0 || box.bottom > window.innerHeight) return null;
      if (!width || !height || !box.width || [over.x - box.x, over.y - box.y, over.width - box.width, over.height - box.height].some((delta) => Math.abs(delta) > 1)) return null;
      const scale = Math.min(box.width / width, box.height / height);
      return { x: box.x + (box.width - width * scale) / 2, y: box.y + (box.height - height * scale) / 2, width: width * scale, height: height * scale };
    }, { label, selector });
    return picture !== null;
  }, { message: `ready to draw on the ${surface}` }).toBe(true);
  return picture!;
}

/** A point at fractions of a rectangle. */
const at = (rect: { x: number; y: number; width: number; height: number }, fx: number, fy: number) => ({ x: rect.x + rect.width * fx, y: rect.y + rect.height * fy });

test('a grabbed frame is shown on call through the image upload, drawn on in place of the live video, resent before its marks, and Hide returns both ends to video', async ({ page }) => {
  const requests: string[] = [];
  await startAsCoach(page, requests);
  await page.route('https://imagedelivery.net/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: CARD }));
  const live = harness(page);
  const shots = process.env.LIVE_SHOW_SHOTS;
  await page.keyboard.press('g');
  await expect(page.getByText('Grabbed 640×480')).toBeVisible();

  const showFrame = page.getByRole('button', { name: /^Show the frame at .* on call$/ });
  if (shots) await page.locator('.live-tray').screenshot({ path: `${shots}/coach-tray-show-on-call.png` });
  await showFrame.click();
  await expect(showFrame).toHaveText('Shown');
  await expect.poll(async () => (await live.shows()).at(-1)).toEqual({ kind: 'image', url: SIGNED_UPLOAD, name: '', sentAt: expect.any(String) });
  expect(requests.filter((item) => /images|upload/.test(item))).toEqual(['POST /api/live-sessions/live-1/images', 'POST upload', 'GET /api/live-sessions/live-1/images/img-1']);

  // The image takes the stage; the client's video is hidden, and its audio element stays.
  const image = page.getByRole('img', { name: "The image on the client's screen" });
  await expect(image).toBeVisible();
  await expect(page.locator('.live-remote')).toBeHidden();
  await expect(page.locator('.live-pane audio')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Back to live' })).toBeVisible();

  // A drag from a quarter to three quarters of the picture lands there in the image's own 0..1, not the stage's.
  const picture = await readyToDraw(page, 'image');
  await drag(page, at(picture, 0.25, 0.25), at(picture, 0.75, 0.75));
  await expect.poll(async () => (await markSets(page)).at(-1)?.length).toBe(1);
  const [arrow] = (await markSets(page)).at(-1)!;
  expect(arrow[0]).toBe('a');
  const wanted = [2500, 2500, 7500, 7500];
  arrow.slice(2).forEach((value, index) => expect(Math.abs(Number(value) - wanted[index])).toBeLessThan(150));
  if (shots) await page.locator('.live-pane').screenshot({ path: `${shots}/coach-frame-on-stage-marked.png` });

  // A client who rejoins gets the picture, then its marks, and the marks only once the picture has arrived:
  // here the first resend of the picture fails, so no marks follow it, and the one two seconds later carries both.
  const before = await sentCount(page);
  await live.run('removeClient');
  await live.failNext(1);
  await live.run('addClient');
  await page.waitForTimeout(500);
  expect((await sentTypes(page, before)).filter(notBoard)).toEqual([]);
  await expect.poll(async () => (await sentTypes(page, before)).filter(notBoard), { timeout: 4000 }).toEqual(['shown-media', 'telestration']);
  expect((await markSets(page)).at(-1)).toHaveLength(1);

  // A Hide that does not reach the client leaves drawing off: the client may still see the still.
  const stage = (await page.locator('.live-videos').boundingBox())!;
  await live.failNext(3);
  await page.getByRole('button', { name: 'Hide' }).click();
  await expect(page.getByText('The hide did not reach the client')).toBeVisible();
  await expect(page.getByText("Drawing waits until the client's screen has changed.")).toBeVisible();
  const offSent = (await markSets(page)).length;
  await drag(page, at(stage, 0.3, 0.3), at(stage, 0.6, 0.6));
  await page.waitForTimeout(200);
  expect((await markSets(page)).length).toBe(offSent);

  // A Hide that arrives clears the marks and the picture, and the stage is live again.
  const beforeHide = await sentCount(page);
  await page.getByRole('button', { name: 'Hide' }).click();
  await expect.poll(async () => (await sentTypes(page, beforeHide)).filter(notBoard)).toEqual(['telestration', 'shown-media']);
  expect((await markSets(page)).at(-1)).toEqual([]);
  expect((await live.shows()).at(-1)).toMatchObject({ kind: 'off' });
  await expect(image).toHaveCount(0);
  await expect(page.locator('.live-remote')).toBeVisible();
  await expect(page.getByLabel("Draw on the client's video")).toBeVisible();

  // A rejoin resends the empty set too, so a client that missed a Clear loses its stale marks.
  const beforeRejoin = await sentCount(page);
  await live.run('removeClient');
  await live.run('addClient');
  await expect.poll(async () => (await sentTypes(page, beforeRejoin)).filter(notBoard)).toEqual(['shown-media', 'telestration']);
  expect((await markSets(page)).at(-1)).toEqual([]);

  // Drawing on the live video works again.
  const video = await readyToDraw(page, 'video');
  await drag(page, at(video, 0.3, 0.3), at(video, 0.6, 0.6));
  await expect.poll(async () => (await markSets(page)).at(-1)?.length).toBe(1);
});

test('marks on the live video clear when an image is shown; drawing waits for Draw on it, Back to live clears and keeps the image up, and a demo video turns drawing off', async ({ page }) => {
  await startAsCoach(page);
  await page.route('https://imagedelivery.net/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: CARD }));
  await page.route('**/api/media-assets/media-asset%3Asplit/playback', (route) => route.fulfill({ json: { playback: { iframeUrl: 'https://customer-x.cloudflarestream.com/token/iframe' } } }));
  const live = harness(page);
  // Let both join resends (immediate and 2s later) finish before taking broadcast count baselines.
  await expect.poll(async () => (await markSets(page)).length, { timeout: 4000 }).toBeGreaterThanOrEqual(2);
  const stage = (await page.locator('.live-videos').boundingBox())!;
  const toolbar = page.getByRole('toolbar', { name: 'Draw on the call' });
  const marksSent = async () => (await markSets(page)).length;

  // A mark on the live video.
  const video = await readyToDraw(page, 'video');
  await drag(page, at(video, 0.3, 0.3), at(video, 0.6, 0.6));
  await expect.poll(async () => (await markSets(page)).at(-1)?.length).toBe(1);

  // Pasting an image clears it, before the image goes.
  const beforePaste = await sentCount(page);
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'whiteboard.png', { type: 'image/png' }));
    document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(async () => (await live.shows()).at(-1)).toMatchObject({ kind: 'image', url: SIGNED_UPLOAD });
  expect((await markSets(page)).at(-1)).toEqual([]);
  expect((await sentTypes(page, beforePaste)).filter(notBoard)).toEqual(['telestration', 'shown-media']);

  // The client sees the image, so drawing on the live video is off until Draw on it.
  await expect(toolbar).toHaveAttribute('aria-disabled', 'true');
  await expect(toolbar.getByRole('button', { name: 'Arrow' })).toBeDisabled();
  await expect(toolbar.getByText('Drawing is off while the client sees the image.', { exact: false })).toBeVisible();
  await expect(page.getByRole('img', { name: "The image on the client's screen" })).toHaveCount(0);
  const offSent = await marksSent();
  await drag(page, at(stage, 0.3, 0.3), at(stage, 0.6, 0.6));
  await page.waitForTimeout(200);
  expect(await marksSent()).toBe(offSent);
  if (process.env.LIVE_SHOW_SHOTS) await page.locator('.live-pane').screenshot({ path: `${process.env.LIVE_SHOW_SHOTS}/coach-show-row-draw-on-it.png` });

  await page.getByRole('button', { name: 'Draw on it' }).click();
  await expect(page.getByRole('img', { name: "The image on the client's screen" })).toBeVisible();
  await expect(toolbar).not.toHaveAttribute('aria-disabled', 'true');
  const picture = await readyToDraw(page, 'image');
  await drag(page, at(picture, 0.2, 0.5), at(picture, 0.8, 0.5));
  await expect.poll(async () => (await markSets(page)).at(-1)?.length).toBe(1);

  // Back to live clears the marks and returns the stage, and the image stays on the client's screen.
  const shows = (await live.shows()).length;
  await page.getByRole('button', { name: 'Back to live' }).click();
  await expect.poll(async () => (await markSets(page)).at(-1)).toEqual([]);
  await expect(page.getByRole('img', { name: "The image on the client's screen" })).toHaveCount(0);
  await expect(page.locator('.live-remote')).toBeVisible();
  await expect(page.getByLabel("Shown on the client's screen")).toHaveText('An image');
  await expect(page.getByRole('button', { name: 'Draw on it' })).toBeVisible();
  expect((await live.shows()).length).toBe(shows);

  // A demo video: drawing is off, and there is nothing to draw on.
  const search = page.getByRole('combobox', { name: 'Search exercises' });
  await search.fill('split');
  await page.getByRole('option', { name: /Split squat/ }).click();
  await expect.poll(async () => (await live.shows()).at(-1)).toMatchObject({ kind: 'video', name: 'Split squat' });
  await expect(page.getByRole('button', { name: 'Draw on it' })).toHaveCount(0);
  await expect(toolbar).toHaveAttribute('aria-disabled', 'true');
  await expect(toolbar.getByText('Drawing is off while the client sees the demo.')).toBeVisible();
  const videoSent = await marksSent();
  await drag(page, at(stage, 0.3, 0.3), at(stage, 0.6, 0.6));
  await page.waitForTimeout(200);
  expect(await marksSent()).toBe(videoSent);
});

test('marks on a shown still sit inside the letterboxed picture on the client, never on their own camera; off removes both, and a video draws none', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.route('https://imagedelivery.net/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: CARD }));
  await page.route('https://customer-x.cloudflarestream.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<body style="background:#000"></body>' }));
  await joinAsClient(page);
  const live = harness(page);
  const marks = (shapes: unknown[]) => page.evaluate((shapes) => (window as unknown as { liveHarness: Harness }).liveHarness.receive('telestration', { shapes: JSON.stringify(shapes), sentAt: 'now' }), shapes);
  const media = page.getByRole('region', { name: 'Image from Coach' });
  const canvas = page.locator('canvas.telestration-canvas');

  await live.show({ kind: 'image', url: SIGNED_UPLOAD });
  await expect(media.getByRole('img')).toBeVisible();
  // A white line from 10% to 90% of the picture, both ways.
  await marks([['l', 1, 1000, 1000, 9000, 9000]]);
  await expect(canvas).toHaveAttribute('data-marks', '1');
  await expect(page.getByLabel('Your video, marked up by Coach')).toHaveCount(0);

  for (const [width, height] of [[1180, 820], [844, 390]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => {
      const picture = await containedRect(media.getByRole('img'));
      // The painted pixels' bounds, in page pixels.
      const drawn = await canvas.evaluate((element: HTMLCanvasElement) => {
        const context = element.getContext('2d')!;
        const { data, width: w, height: h } = context.getImageData(0, 0, element.width, element.height);
        let [left, top, right, bottom] = [w, h, -1, -1];
        for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
          if (data[(y * w + x) * 4 + 3] === 0) continue;
          left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
        }
        const box = element.getBoundingClientRect();
        const scale = element.width / box.width;
        return right < 0 ? null : { x: box.x + left / scale, y: box.y + top / scale, width: (right - left + 1) / scale, height: (bottom - top + 1) / scale };
      });
      if (!drawn) return 'nothing drawn';
      // Inside the picture, and spanning about 10% to 90% of it (a stroke's width either side).
      const near = (a: number, b: number) => Math.abs(a - b) < 12;
      return inside(drawn, picture) && near(drawn.x, picture.x + picture.width * 0.1) && near(drawn.x + drawn.width, picture.x + picture.width * 0.9)
        && near(drawn.y, picture.y + picture.height * 0.1) && near(drawn.y + drawn.height, picture.y + picture.height * 0.9);
    }, { message: `marks on the still at ${width}x${height}`, timeout: 3000 }).toBe(true);
    if (process.env.LIVE_SHOW_SHOTS) await page.screenshot({ path: `${process.env.LIVE_SHOW_SHOTS}/client-still-marked-${width}x${height}.png` });
  }

  // The same image sent again, as a rejoin resend does, keeps the marks.
  await live.show({ kind: 'image', url: SIGNED_UPLOAD });
  await expect(canvas).toHaveAttribute('data-marks', '1');
  // Off removes the picture and its marks, and the client's own camera does not take over.
  await live.show({ kind: 'off', url: '' });
  await expect(media).toHaveCount(0);
  await expect(canvas).toHaveCount(0);
  await expect(page.getByLabel('Your video, marked up by Coach')).toHaveCount(0);

  // A demo video draws no marks.
  await live.show({ kind: 'video', url: 'https://customer-x.cloudflarestream.com/token/iframe', name: 'Split squat' });
  await marks([['l', 1, 1000, 1000, 9000, 9000]]);
  await expect(page.locator('iframe[title="Split squat demo"]')).toBeVisible();
  await page.waitForTimeout(200);
  await expect(canvas).toHaveCount(0);
  await expect(page.getByLabel('Your video, marked up by Coach')).toHaveCount(0);
});

/** The part two rectangles share. */
const overlap = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) => {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x, height: Math.min(a.y + a.height, b.y + b.height) - y };
};

test('the self tile lets a stroke pass under it to the picture, and fades while the pointer is on the stage, normal and expanded, on the video and a shown still', async ({ page }) => {
  // Tall enough that the expanded stage is near the picture's 4:3, so the tile sits over the picture, not a pillarbox.
  await page.setViewportSize({ width: 700, height: 900 });
  await startAsCoach(page);
  // A 4:3 still, like the grabbed frame it stands for, so it fills the stage as the video does.
  await page.route('https://imagedelivery.net/**', (route) => route.fulfill({ contentType: 'image/svg+xml', body: CARD.replace(/1600/g, '1200') }));
  const shots = process.env.LIVE_SHOW_SHOTS;
  const tile = page.locator('video.live-self');
  const opacity = () => tile.evaluate((element) => Number(getComputedStyle(element).opacity));
  // The top left corner is outside the stage, docked or expanded.
  const away = () => page.mouse.move(2, 2);

  /** A drag that starts and ends inside the tile draws one arrow in that corner of the picture. */
  const drawUnderTile = async (surface: 'video' | 'image', shot: string) => {
    const picture = await readyToDraw(page, surface);
    await away();
    await expect.poll(opacity, { message: 'the tile as before with the pointer off the stage' }).toBe(1);
    if (shots) await page.locator('.live-pane').screenshot({ path: `${shots}/self-tile-${shot}-pointer-away.png` });
    const under = overlap((await tile.boundingBox())!, picture);
    expect(under.width).toBeGreaterThan(40);
    expect(under.height).toBeGreaterThan(30);
    const [from, to] = [at(under, 0.2, 0.2), at(under, 0.8, 0.8)];
    await drag(page, from, to);
    await expect.poll(async () => (await markSets(page)).at(-1)?.length).toBe(1);
    const marks = (await markSets(page)).at(-1)!;
    const wanted = [from, to].flatMap((point) => [(point.x - picture.x) / picture.width * 10000, (point.y - picture.y) / picture.height * 10000]);
    marks[0].slice(2).forEach((value, index) => expect(Math.abs(Number(value) - wanted[index])).toBeLessThan(150));
    // The corner the tile covers: the right and bottom of the picture.
    wanted.forEach((value) => expect(value).toBeGreaterThan(6000));
    // The pointer is still on the stage, so the tile stays faded.
    await expect.poll(opacity, { message: 'the tile fades with the pointer on the stage' }).toBeLessThan(0.2);
    if (shots) await page.locator('.live-pane').screenshot({ path: `${shots}/self-tile-${shot}-pointer-over.png` });
    await away();
    await expect.poll(opacity, { message: 'the tile comes back when the pointer leaves' }).toBe(1);
    await page.getByRole('button', { name: 'Clear' }).click();
    await expect.poll(async () => (await markSets(page)).at(-1)).toEqual([]);
  };

  await drawUnderTile('video', 'video');
  await page.getByRole('button', { name: 'Expand' }).click();
  await drawUnderTile('video', 'expanded-video');
  await page.getByRole('button', { name: 'Collapse' }).click();

  await page.keyboard.press('g');
  await page.getByRole('button', { name: /^Show the frame at .* on call$/ }).click();
  await expect(page.getByRole('img', { name: "The image on the client's screen" })).toBeVisible();
  await drawUnderTile('image', 'still');
  await page.getByRole('button', { name: 'Expand' }).click();
  await drawUnderTile('image', 'expanded-still');
});

/** The live tray's unfinished still uploads as IndexedDB holds them (#604). */
const storedUploads = (page: Page) => page.evaluate(() => new Promise<{ messageId: string; landed: number[] }[]>((resolve) => {
  const opened = indexedDB.open('coach-os-still-uploads');
  // Never create the database here: the app's first open must make its store.
  opened.onupgradeneeded = () => opened.transaction!.abort();
  opened.onerror = () => resolve([]);
  opened.onsuccess = () => {
    const db = opened.result;
    if (!db.objectStoreNames.contains('uploads')) { db.close(); resolve([]); return; }
    const read = db.transaction('uploads').objectStore('uploads').getAll();
    read.onsuccess = () => { db.close(); resolve(read.result.map((item: { messageId: string; landed: number[] }) => ({ messageId: item.messageId, landed: item.landed }))); };
  };
}));

/**
 * Stubs the reply the live tray stores and the image uploads it makes, over
 * `startAsCoach`'s catch-alls (the later route wins): the
 * start answers with one upload URL per still, `upload(url)` decides each
 * image upload, and every request is logged in order.
 */
async function stubStillReply(page: Page, upload: (url: string) => 'ok' | 'fail' | 'hold') {
  const log: string[] = [];
  const starts: { messageId: string; images: unknown[] }[] = [];
  await page.route('https://upload.imagedelivery.net/hash/still-*', (route) => {
    const url = route.request().url();
    const decision = upload(url);
    log.push(`${decision} ${url.split('/').at(-1)}`);
    if (decision === 'hold') return;
    return route.fulfill({ status: decision === 'ok' ? 200 : 500, headers: { 'access-control-allow-origin': '*' }, json: { success: decision === 'ok' } });
  });
  await page.route('**/api/client-communication/images**', (route) => {
    const url = new URL(route.request().url());
    log.push(`${route.request().method()} ${url.pathname}`);
    if (url.pathname === '/api/client-communication/images') {
      const sent = route.request().postDataJSON() as { messageId: string; images: unknown[] };
      starts.push(sent);
      return route.fulfill({ json: { message: { id: sent.messageId }, uploads: sent.images.map((_image, position) => ({ position, url: `https://upload.imagedelivery.net/hash/still-${position}` })) } });
    }
    return route.fulfill({ json: { message: { id: url.pathname.split('/').at(-2) }, landed: true } });
  });
  return { log, starts };
}

/** Grabs `count` frames, opens the first in frame markup, adds the rest, and sends them. */
async function sendGrabbedStills(page: Page, count: number) {
  for (let index = 0; index < count; index += 1) {
    await page.keyboard.press('g');
    await expect(page.getByRole('list', { name: 'Grabbed frames' }).getByRole('listitem')).toHaveCount(index + 1);
  }
  await page.getByRole('button', { name: /^Mark up the frame at / }).first().click();
  const dialog = page.getByRole('dialog');
  const grabbed = dialog.getByRole('group', { name: 'Grabbed frames' }).getByRole('button');
  for (let index = 1; index < count; index += 1) {
    await dialog.getByRole('button', { name: 'Grabbed', exact: true }).click();
    await grabbed.nth(index).click();
  }
  await expect(dialog.getByRole('list', { name: 'Stills' }).getByRole('listitem')).toHaveCount(count + 1);
  await dialog.getByRole('button', { name: count === 1 ? 'Send still' : `Send ${count} stills` }).click();
  await expect(dialog).toHaveCount(0);
}

test("the mark-up's still shortcuts work on grabbed frames, and neither its playback keys nor the call's do anything", async ({ page }) => {
  await startAsCoach(page);
  await page.keyboard.press('g');
  await page.getByRole('button', { name: /^Mark up the frame at / }).click();
  const dialog = page.getByRole('dialog');
  const still = dialog.getByRole('list', { name: 'Stills' }).getByRole('button', { name: /^Still at/ });
  await expect(still).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('v');
  await expect(dialog.getByRole('button', { name: 'Grabbed', exact: true })).toHaveAttribute('aria-pressed', 'true');
  for (const key of ['g', 'l', 'k', 'i', 'p']) await page.keyboard.press(key);
  await expect(dialog.getByRole('group', { name: 'Grabbed frames' }).getByRole('button')).toHaveCount(1);
  await page.keyboard.press('ArrowDown');
  await expect(still).toHaveAttribute('aria-pressed', 'true');
});

test('a still upload cut off by a reload comes back in the tray with Retry, which finishes the same message, sending only what had not landed', async ({ page }) => {
  let holdSecond = true;
  await startAsCoach(page);
  const { log, starts } = await stubStillReply(page, (url) => (url.endsWith('still-1') && holdSecond ? 'hold' : 'ok'));
  await sendGrabbedStills(page, 2);
  await expect(page.getByRole('status').filter({ hasText: 'Sending 2 stills…' })).toBeVisible();
  // The first image is in and recorded; the second is on its way when the page goes.
  await expect.poll(() => storedUploads(page)).toEqual([{ messageId: starts[0].messageId, landed: [0] }]);
  await expect.poll(() => log.includes('hold still-1')).toBe(true);
  holdSecond = false;
  await page.reload();

  const restored = page.getByRole('alert').filter({ hasText: '2 stills did not finish sending before the page reloaded.' });
  await expect(restored).toBeVisible();
  if (process.env.LIVE_SHOW_SHOTS) await page.locator('.live-pane').screenshot({ path: `${process.env.LIVE_SHOW_SHOTS}/restored-still-upload.png` });
  const afterReload = log.length;
  await restored.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('status').filter({ hasText: "Sent 2 stills to Browser Fixture's messages." })).toBeVisible();
  // The same message: no second start, the unlanded image once, then the confirmation for the stored message id.
  expect(log.slice(afterReload)).toEqual(['ok still-1', `POST /api/client-communication/images/${starts[0].messageId}/uploaded`]);
  expect(starts).toHaveLength(1);
  expect(log.filter((item) => item === 'ok still-0')).toHaveLength(1);
  await expect.poll(() => storedUploads(page)).toEqual([]);

  // Finished, it does not come back.
  await page.reload();
  await expect(page.getByRole('button', { name: /Start live session/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
});

test('Dismiss on a failed still upload lets it go: nothing more is sent, the stored reply is left as it is, and it does not come back after a reload', async ({ page }) => {
  await startAsCoach(page);
  const { log, starts } = await stubStillReply(page, () => 'fail');
  await sendGrabbedStills(page, 1);
  const failed = page.getByRole('alert').filter({ hasText: 'An image did not upload (500)' });
  await expect(failed).toBeVisible();
  await expect.poll(() => storedUploads(page)).toEqual([{ messageId: starts[0].messageId, landed: [] }]);

  await failed.getByRole('button', { name: 'Dismiss' }).click();
  await expect(failed).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await expect.poll(() => storedUploads(page)).toEqual([]);
  // No retry, no confirmation and no delete: the reply stays stored as it was, and its window closing shows it as not finished.
  await page.waitForTimeout(300);
  expect(log).toEqual(['POST /api/client-communication/images', 'fail still-0']);

  await page.reload();
  await expect(page.getByRole('button', { name: /Start live session/ })).toBeVisible();
  await page.waitForTimeout(300);
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  expect(log).toHaveLength(2);
});

test('with still upload storage blocked by another tab, a send still uploads and finishes in memory', async ({ page }) => {
  // Another tab holding an old version keeps the open blocked: it never succeeds.
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (this: IDBFactory, name: string, version?: number) {
      if (name !== 'coach-os-still-uploads') return open.call(this, name, version);
      const request = {} as IDBOpenDBRequest;
      setTimeout(() => request.onblocked?.(new Event('blocked') as IDBVersionChangeEvent));
      return request;
    } as IDBFactory['open'];
  });
  await startAsCoach(page);
  const { log, starts } = await stubStillReply(page, () => 'ok');
  await sendGrabbedStills(page, 2);
  await expect(page.getByRole('status').filter({ hasText: "Sent 2 stills to Browser Fixture's messages." })).toBeVisible();
  expect(log).toEqual(['POST /api/client-communication/images', 'ok still-0', 'ok still-1', `POST /api/client-communication/images/${starts[0].messageId}/uploaded`]);
});

const AGENDA_SHOTS = process.env.LIVE_AGENDA_SHOTS;

test('the agenda line sits at the left end of the board, now large and next dim, beside a count or timer or alone, and leaves the numbers as they were when off', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await joinAsClient(page);
  const live = harness(page);
  const board = page.getByRole('region', { name: 'Reps and timer' });
  const agenda = page.getByRole('group', { name: 'Agenda', exact: true });
  const count = page.getByRole('group', { name: 'Rep count' });

  // On with a list: the board comes up for it alone, the current line large and the next dim under it.
  await live.agenda({ on: true, now: 'Goblet squat', next: 'Wall march', sentAt: 'now' });
  await expect(board).toBeVisible();
  await expect(agenda.locator('[data-agenda=now]')).toHaveText('Goblet squat');
  await expect(agenda.locator('[data-agenda=next]')).toHaveText('NEXTWall march');
  const [nowSize, nextSize] = await agenda.locator('p').evaluateAll((items) => items.map((item) => parseFloat(getComputedStyle(item).fontSize)));
  expect(nextSize).toBeLessThan(nowSize * 0.6);
  expect(nowSize).toBeGreaterThan(40);
  const alone = await box(page, 'Agenda');
  expect(alone.x).toBeLessThan(1180 * 0.1);
  expect(inside(alone, await box(page, 'Reps and timer'))).toBe(true);
  if (AGENDA_SHOTS) await page.screenshot({ path: `${AGENDA_SHOTS}/client-tablet-agenda-only.png` });

  // A count measured with the agenda off, then on, then off again: on, it moves right of the agenda; off, it is back where it was.
  await live.agenda({ on: false, now: 'Goblet squat', next: 'Wall march', sentAt: 'now' });
  await live.receive({ count: 7, timer: 'off', remainingMs: 0, timerId: 0 });
  await expect(agenda).toHaveCount(0);
  const before = await box(page, 'Rep count');
  const beforeFont = await count.evaluate((item) => getComputedStyle(item).fontSize);
  await live.agenda({ on: true, now: 'Goblet squat', next: 'Wall march', sentAt: 'now' });
  await expect(agenda).toBeVisible();
  await expect.poll(async () => (await box(page, 'Agenda')).x + (await box(page, 'Agenda')).width <= (await box(page, 'Rep count')).x).toBe(true);
  expect(inside(await box(page, 'Rep count'), await box(page, 'Reps and timer'))).toBe(true);
  if (AGENDA_SHOTS) await page.screenshot({ path: `${AGENDA_SHOTS}/client-tablet-agenda-count.png` });
  await live.receive({ count: 0, timer: 'paused', remainingMs: 45_000, timerId: 1 });
  await expect(page.getByRole('group', { name: 'Timer' })).toHaveText('0:45');
  await expect.poll(async () => (await box(page, 'Agenda')).x + (await box(page, 'Agenda')).width <= (await box(page, 'Timer')).x).toBe(true);
  if (AGENDA_SHOTS) await page.screenshot({ path: `${AGENDA_SHOTS}/client-tablet-agenda-timer.png` });
  await live.receive({ count: 7, timer: 'off', remainingMs: 0, timerId: 0 });
  await live.agenda({ on: false, now: '', next: '', sentAt: 'now' });
  await expect(agenda).toHaveCount(0);
  await expect.poll(async () => JSON.stringify(await box(page, 'Rep count'))).toBe(JSON.stringify(before));
  expect(await count.evaluate((item) => getComputedStyle(item).fontSize)).toBe(beforeFont);

  // A long name truncates on one line inside its end of the board; the last line has no next.
  await live.agenda({ on: true, now: `Single leg Romanian deadlift to overhead press with a pause ${'and more '.repeat(4)}`, next: '', sentAt: 'now' });
  const now = agenda.locator('[data-agenda=now]');
  await expect(agenda.locator('[data-agenda=next]')).toHaveCount(0);
  expect(await now.evaluate((item) => item.scrollWidth > item.clientWidth && getComputedStyle(item).textOverflow === 'ellipsis')).toBe(true);
  expect((await now.textContent())!.length).toBeLessThanOrEqual(80);
  expect((await box(page, 'Agenda')).x + (await box(page, 'Agenda')).width).toBeLessThanOrEqual((await box(page, 'Rep count')).x + 1);

  // Phones: the agenda goes on top of a tall board, the numbers under it, all inside.
  await live.agenda({ on: true, now: 'Goblet squat', next: 'Wall march', sentAt: 'now' });
  for (const [width, height] of [[390, 844], [844, 390]]) {
    await page.setViewportSize({ width, height });
    for (const payload of [{ count: 7, timer: 'off', remainingMs: 0, timerId: 0 }, { count: 0, timer: 'off', remainingMs: 0, timerId: 0 }]) {
      await live.receive(payload);
      await expect.poll(async () => inside(await box(page, 'Agenda'), await box(page, 'Reps and timer')), { message: `agenda inside at ${width}x${height}` }).toBe(true);
      if (payload.count) {
        await expect.poll(async () => {
          const [line, reps, area] = [await box(page, 'Agenda'), await box(page, 'Rep count'), await box(page, 'Reps and timer')];
          return line.y + line.height <= reps.y + 1 && inside(reps, area);
        }, { message: `stacked at ${width}x${height}` }).toBe(true);
      }
      if (AGENDA_SHOTS && width < height) await page.screenshot({ path: `${AGENDA_SHOTS}/client-phone-portrait-agenda${payload.count ? '-count' : ''}.png` });
      if (AGENDA_SHOTS && width > height) await page.screenshot({ path: `${AGENDA_SHOTS}/client-phone-landscape-agenda${payload.count ? '-count' : ''}.png` });
    }
  }

  // All three up, on a wide board and a tall one: each inside the board, none over another.
  await live.receive({ count: 12, timer: 'paused', remainingMs: 3_599_000, timerId: 1 });
  for (const { width, height } of boardViewports) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => {
      const [area, line, reps, time] = await Promise.all(['Reps and timer', 'Agenda', 'Rep count', 'Timer'].map((name) => box(page, name)));
      const apart = (a: typeof area, b: typeof area) => { const shared = overlap(a, b); return shared.width <= 0 || shared.height <= 0; };
      return [line, reps, time].every((item) => inside(item, area)) && apart(line, reps) && apart(line, time) && apart(reps, time);
    }, { message: `agenda, count and timer apart inside the board at ${width}x${height}` }).toBe(true);
    if (AGENDA_SHOTS) await page.screenshot({ path: `${AGENDA_SHOTS}/client-${width}x${height}-agenda-count-timer.png` });
  }
  await live.receive({ count: 0, timer: 'off', remainingMs: 0, timerId: 0 });

  // Anything malformed reads as off, and off with nothing else up takes the board away.
  await live.agenda({ on: 'yes', now: 'Goblet squat', next: '', sentAt: 'now' });
  await expect(agenda).toHaveCount(0);
  await expect(board).toHaveCount(0);
  await live.agenda({ on: true, now: 'Goblet squat', next: '', sentAt: 'now' });
  await expect(agenda).toBeVisible();
  await live.agenda({ on: true, now: 7, next: '', sentAt: 'now' });
  await expect(board).toHaveCount(0);
});

test('the coach turns the agenda on with O, steps it by arrow and click, adds and drops lines, and the client gets now and next on every change and on rejoin; the button turns it off', async ({ page }) => {
  await startAsCoach(page);
  const live = harness(page);
  const row = page.getByRole('group', { name: 'Agenda', exact: true });
  const toggle = row.getByRole('button', { name: "Agenda on the client's screen" });
  const current = row.locator('li[aria-current=step]');
  const echo = row.getByLabel("Agenda line on the client's screen");
  const lastAgenda = async () => (await live.agendas()).at(-1);
  const lines = () => row.getByRole('list', { name: 'Agenda lines' }).locator('.live-agenda-item').allTextContents();

  // Today's workout in plan order, off, on the first line; the client joining gets that, off.
  expect(await lines()).toEqual(['Goblet squat', 'Wall march', 'Box step', 'Band pull']);
  await expect(current).toHaveText(/Goblet squat/);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(echo).toHaveText('Not shown');
  await expect.poll(lastAgenda).toEqual({ on: false, now: 'Goblet squat', next: 'Wall march', sentAt: expect.any(String) });
  // Both join sends are in (the second two seconds after the first), so none lands inside a count below.
  await expect.poll(async () => (await live.agendas()).length, { timeout: 4000 }).toBe(2);

  // O puts it on; the message carries only the flag and the two lines.
  await page.getByRole('heading', { name: "On the client's screen" }).click();
  await page.keyboard.press('o');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(echo).toHaveText('Goblet squat then Wall march');
  expect(await lastAgenda()).toEqual({ on: true, now: 'Goblet squat', next: 'Wall march', sentAt: expect.any(String) });
  expect(Object.keys((await lastAgenda())!).sort()).toEqual(['next', 'now', 'on', 'sentAt']);

  // The arrows step, and stop at the first line without sending.
  await page.keyboard.press('ArrowRight');
  await expect(current).toHaveText(/Wall march/);
  expect(await lastAgenda()).toMatchObject({ now: 'Wall march', next: 'Box step' });
  await page.keyboard.press('ArrowLeft');
  await expect(current).toHaveText(/Goblet squat/);
  const sent = (await live.agendas()).length;
  await page.keyboard.press('ArrowLeft');
  await expect(current).toHaveText(/Goblet squat/);
  expect((await live.agendas()).length).toBe(sent);
  // A key is taken from the page only when it is used: an arrow steps the agenda, and other arrows are left alone.
  const prevented = (key: string) => page.evaluate((key) => !window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true })), key);
  expect(await prevented('ArrowRight')).toBe(true);
  await expect(current).toHaveText(/Wall march/);
  expect(await prevented('ArrowUp')).toBe(false);

  // A click makes a line current; at the last, next is empty.
  await row.getByRole('button', { name: 'Band pull', exact: true }).click();
  await expect(current).toHaveText(/Band pull/);
  expect(await lastAgenda()).toMatchObject({ on: true, now: 'Band pull', next: '' });
  await page.keyboard.press('ArrowRight');
  await expect(current).toHaveText(/Band pull/);

  // A typed line goes in after the current one. Typing is typing: arrows and O in the box do nothing to the agenda.
  const input = row.getByLabel('Add an agenda line');
  const typed = (await live.agendas()).length;
  await input.fill('Water brea');
  await input.press('k');
  await input.press('ArrowLeft');
  await input.press('o');
  await expect(input).toHaveValue('Water breaok');
  await expect(current).toHaveText(/Band pull/);
  expect((await live.agendas()).length).toBe(typed);
  await input.fill('Water break');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(await lines()).toEqual(['Goblet squat', 'Wall march', 'Box step', 'Band pull', 'Water break']);
  await expect(current).toHaveText(/Band pull/);
  expect(await lastAgenda()).toMatchObject({ on: true, now: 'Band pull', next: 'Water break' });

  // Dropping the current line makes the one that takes its place current; at the end, the one before.
  await row.getByRole('button', { name: 'Drop Band pull' }).click();
  await expect(current).toHaveText(/Water break/);
  expect(await lastAgenda()).toMatchObject({ now: 'Water break', next: '' });
  await row.getByRole('button', { name: 'Drop Water break' }).click();
  await expect(current).toHaveText(/Box step/);
  expect(await lastAgenda()).toMatchObject({ now: 'Box step', next: '' });
  await row.getByRole('button', { name: 'Box step', exact: true }).focus();
  await row.getByRole('button', { name: 'Wall march', exact: true }).click();
  await expect(echo).toHaveText('Wall march then Box step');
  if (AGENDA_SHOTS) {
    await page.locator('.live-pane').screenshot({ path: `${AGENDA_SHOTS}/coach-agenda-row.png` });
    await page.getByRole('button', { name: 'Expand' }).click();
    await page.screenshot({ path: `${AGENDA_SHOTS}/coach-agenda-row-expanded.png` });
    await page.getByRole('button', { name: 'Collapse' }).click();
  }

  // A client who rejoins gets the agenda as it stands.
  const before = (await live.agendas()).length;
  await live.run('removeClient');
  await live.run('addClient');
  // Twice, two seconds apart; both are in before the failures below are queued, so neither takes one.
  await expect.poll(async () => (await live.agendas()).length, { timeout: 4000 }).toBe(before + 2);
  expect(await lastAgenda()).toEqual({ on: true, now: 'Wall march', next: 'Box step', sentAt: expect.any(String) });

  // A failed send retries once, then says so; the next change that arrives clears the note.
  await live.failNext(2);
  await page.keyboard.press('ArrowRight');
  await expect(row.getByRole('alert')).toHaveText('The agenda did not reach the client');
  await page.keyboard.press('ArrowLeft');
  await expect(row.getByRole('alert')).toHaveCount(0);

  // Off by the row's button: the client is told off.
  await toggle.click();
  await expect(echo).toHaveText('Not shown');
  expect(await lastAgenda()).toMatchObject({ on: false });
});

test('with no workout today the agenda starts empty, leaves the arrows to the page, and a typed line becomes current', async ({ page }) => {
  await startAsCoach(page, [], '/?view=live-coach&agenda=none');
  const live = harness(page);
  const row = page.getByRole('group', { name: 'Agenda', exact: true });
  await expect(row.getByRole('list', { name: 'Agenda lines' })).toHaveCount(0);
  await expect.poll(async () => (await live.agendas()).at(-1)).toMatchObject({ on: false, now: '', next: '' });
  const prevented = (key: string) => page.evaluate((key) => !window.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true })), key);
  expect(await prevented('ArrowRight')).toBe(false);

  await row.getByLabel('Add an agenda line').fill('Talk through the week');
  await row.getByRole('button', { name: 'Add' }).click();
  await expect(row.locator('li[aria-current=step]')).toHaveText(/Talk through the week/);
  // Today's workout loading now leaves a list Coach has started alone.
  await page.evaluate(() => (window as unknown as { setAgendaSeed: (names: string[]) => void }).setAgendaSeed(['Goblet squat', 'Wall march']));
  await expect(row.locator('.live-agenda-item')).toHaveText(['Talk through the week']);
  await page.getByRole('heading', { name: "On the client's screen" }).click();
  await page.keyboard.press('O');
  expect((await live.agendas()).at(-1)).toMatchObject({ on: true, now: 'Talk through the week', next: '' });
  expect(await prevented('ArrowRight')).toBe(true);
});

test('today\'s workout loading after the call joined fills the untouched empty agenda, keeping On', async ({ page }) => {
  await startAsCoach(page, [], '/?view=live-coach&agenda=none');
  const live = harness(page);
  const row = page.getByRole('group', { name: 'Agenda', exact: true });
  await page.getByRole('heading', { name: "On the client's screen" }).click();
  await page.keyboard.press('o');
  await expect(row.getByRole('button', { name: "Agenda on the client's screen" })).toHaveAttribute('aria-pressed', 'true');
  // Another day's workout (a Cockpit left open overnight) fills nothing.
  await page.evaluate(() => (window as unknown as { setAgendaSeed: (names: string[], day?: string) => void }).setAgendaSeed(['Dead bug'], '2000-01-01'));
  await expect(row.getByRole('list', { name: 'Agenda lines' })).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { setAgendaSeed: (names: string[]) => void }).setAgendaSeed(['Goblet squat', 'Wall march']));
  await expect(row.locator('.live-agenda-item')).toHaveText(['Goblet squat', 'Wall march']);
  await expect(row.locator('li[aria-current=step]')).toHaveText(/Goblet squat/);
  await expect.poll(async () => (await live.agendas()).at(-1)).toMatchObject({ on: true, now: 'Goblet squat', next: 'Wall march' });
});

test('a call started after a Cockpit reload begins its agenda fresh and off, and the join resend clears the client\'s line', async ({ page }) => {
  await startAsCoach(page);
  const live = harness(page);
  const row = page.getByRole('group', { name: 'Agenda', exact: true });
  await page.getByRole('heading', { name: "On the client's screen" }).click();
  await page.keyboard.press('o');
  await page.keyboard.press('ArrowRight');
  await row.getByLabel('Add an agenda line').fill('Water break');
  await row.getByLabel('Add an agenda line').press('Enter');
  await expect.poll(async () => (await live.agendas()).at(-1)).toMatchObject({ on: true, now: 'Wall march', next: 'Water break' });

  await page.reload();
  await startCall(page);
  await expect(row.locator('.live-agenda-item')).toHaveText(['Goblet squat', 'Wall march', 'Box step', 'Band pull']);
  await expect(row.locator('li[aria-current=step]')).toHaveText(/Goblet squat/);
  await expect(row.getByRole('button', { name: "Agenda on the client's screen" })).toHaveAttribute('aria-pressed', 'false');
  // The client still shows the old line until this arrives: off.
  await expect.poll(async () => (await live.agendas()).at(-1)).toEqual({ on: false, now: 'Goblet squat', next: 'Wall march', sentAt: expect.any(String) });
});

test('an agenda send the SDK throws on at once (its rate limit) is retried past the rate window and arrives, and a second throw says so', async ({ page }) => {
  await startAsCoach(page);
  const live = harness(page);
  const row = page.getByRole('group', { name: 'Agenda', exact: true });
  await expect.poll(async () => (await live.agendas()).length, { timeout: 4000 }).toBe(2);
  await page.getByRole('heading', { name: "On the client's screen" }).click();

  await live.throwNext(1);
  const pressedAt = await page.evaluate(() => Date.now());
  await page.keyboard.press('ArrowRight');
  await expect(row.locator('li[aria-current=step]')).toHaveText(/Wall march/);
  await expect.poll(async () => (await live.agendas()).at(-1), { timeout: 3000 }).toMatchObject({ now: 'Wall march', next: 'Box step' });
  // Built at the retry, which waits out the SDK's one-second window.
  expect(Date.parse(String((await live.agendas()).at(-1)!.sentAt)) - pressedAt).toBeGreaterThanOrEqual(1000);
  await expect(row.getByRole('alert')).toHaveCount(0);

  await live.throwNext(2);
  await page.keyboard.press('ArrowRight');
  await expect(row.getByRole('alert')).toHaveText('The agenda did not reach the client', { timeout: 3000 });
  // The board's senders go through the same helper: a throw there reads as a failed send too.
  await live.throwNext(2);
  await page.getByRole('button', { name: 'One more rep' }).click();
  await expect(page.getByText('The count did not reach the client')).toBeVisible();
});

test('a failed agenda send whose state a rejoin resend delivered does not retry or say it did not arrive', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-08T10:00:00Z') });
  await startAsCoach(page);
  const live = harness(page);
  const row = page.getByRole('group', { name: 'Agenda', exact: true });
  await page.clock.runFor(2000);
  await expect.poll(async () => (await live.agendas()).length).toBe(2);
  await page.getByRole('heading', { name: "On the client's screen" }).click();

  // The step's own send fails; the client rejoins and its resend delivers that same state.
  await live.failNext(1);
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await page.evaluate(() => (window as unknown as { liveHarness: { failed: string[] } }).liveHarness.failed)).at(-1)).toBe('agenda-line');
  await live.run('removeClient');
  await live.run('addClient');
  await expect.poll(async () => (await live.agendas()).at(-1)).toMatchObject({ now: 'Wall march', next: 'Box step' });
  // A failure waiting for the step's retry: it never comes, as the client has the state.
  await live.failNext(1);
  const sent = (await live.agendas()).length;
  await page.clock.runFor(1200);
  await expect(row.getByRole('alert')).toHaveCount(0);
  expect((await live.agendas()).length).toBe(sent);
  expect(await page.evaluate(() => (window as unknown as { liveHarness: { failNext: number } }).liveHarness.failNext)).toBe(1);
});

test('after a rejoin only this connection\'s sends count as delivered: a failed resend of a state the old screen had retries, then says so', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-08T10:00:00Z') });
  await startAsCoach(page);
  const live = harness(page);
  const row = page.getByRole('group', { name: 'Agenda', exact: true });
  await page.clock.runFor(2000);
  await expect.poll(async () => (await live.agendas()).length).toBe(2);
  await page.getByRole('heading', { name: "On the client's screen" }).click();
  await page.keyboard.press('o');
  await expect.poll(async () => (await live.agendas()).at(-1)).toMatchObject({ on: true, now: 'Goblet squat' });

  // The client rejoins and the rejoin's first sends (shown media, board, then agenda) all fail.
  await live.run('removeClient');
  await live.failNext(3);
  await live.run('addClient');
  await expect.poll(async () => (await page.evaluate(() => (window as unknown as { liveHarness: { failed: string[] } }).liveHarness.failed)).slice(-3)).toEqual(['shown-media', 'signal-board', 'agenda-line']);
  // The same state again (a click on the current line), failing twice: the new screen never had it, so it retries, then says so.
  await live.failNext(2);
  await row.getByRole('button', { name: 'Goblet squat', exact: true }).click();
  await page.clock.runFor(1200);
  await expect(row.getByRole('alert')).toHaveText('The agenda did not reach the client');
  expect(await page.evaluate(() => (window as unknown as { liveHarness: { failNext: number } }).liveHarness.failNext)).toBe(0);
});


test('exercise agenda prepares program, recent and manual demos, then shows and edits them live', async ({ page }) => {
  await routeSquat(page, undefined, 'curl');
  await openCoach(page, [], '/?view=live-coach&exercises');
  const tray = page.getByRole('group', { name: 'Exercise agenda' });
  const live = harness(page);
  const last = async () => (await live.shows()).at(-1);
  await tray.getByText('+ Add exercises').click();
  await tray.getByText(/\+ Goblet squat/).click();
  await tray.getByText('Recent workouts this week').click();
  await tray.getByText(/\+ Curl/).click();
  const find = tray.getByLabel('Find a demo to queue');
  await find.fill('bulgarian');
  await tray.getByText(/\+ Split squat/).click();
  await tray.getByLabel('Move Split squat up').click();
  if (process.env.LIVE_SHOW_SHOTS) await tray.screenshot({ path: process.env.LIVE_SHOW_SHOTS + '/exercise-prep.png' });
  await expect(page.locator('.agenda-save')).toHaveText(/^Saved/);
  await page.reload();
  await page.evaluate(() => { document.documentElement.dataset.anatomyRigAssetBaseUrl = 'https://rig.example'; });
  await expect(tray.locator('li')).toHaveText([/Goblet squat/, /Split squat/, /Curl/]);
  await startCall(page);
  const video = tray.getByRole('button', { name: 'Show Split squat (Video)' });
  await video.click();
  await expect(page.getByText(/That demo could not load/)).toBeVisible();
  await expect(video).not.toContainText('Shown');
  const current = tray.locator('[aria-current=step]');
  await expect(current).toHaveCount(0);
  await page.route('**/api/media-assets/**/playback', route => route.fulfill({ json: { playback: { iframeUrl: 'https://customer-x.cloudflarestream.com/token/iframe' } } }));
  await video.click();
  await expect.poll(last).toMatchObject({ kind: 'video', name: 'Split squat', url: 'https://customer-x.cloudflarestream.com/token/iframe' });
  await expect(video).toContainText('Shown');
  await expect(current).toContainText('Split squat');
  await tray.getByLabel('Split squat done').check();
  await page.keyboard.press(']');
  await expect.poll(last, RIG_STARTUP).toMatchObject({ kind: 'presentation', motionId: 'curl', cameraPreset: 'front' });
  await page.keyboard.press('[');
  await expect.poll(last).toMatchObject({ kind: 'video', name: 'Split squat' });
  await expect(current).toContainText('Split squat');
  if (process.env.LIVE_SHOW_SHOTS) await page.locator('.live-pane').screenshot({ path: process.env.LIVE_SHOW_SHOTS + '/exercise-tray.png' });
  await page.keyboard.press('x');
  await expect(current).toHaveCount(0);
  await page.keyboard.press(']');
  await expect(current).toContainText('Curl', RIG_STARTUP);
  await tray.getByText('Edit exercises').click();
  await tray.getByLabel('Remove Goblet squat').click();
  await find.fill('gob');
  await find.press('[');
  expect(await last()).toMatchObject({ kind: 'presentation' });
  await find.press('Escape');
  await expect(find).not.toBeFocused();
  await expect(find).toHaveValue('gob[');
  const search = page.getByRole('combobox', { name: 'Search exercises' });
  await search.fill('gob');
  await search.press('Enter');
  await expect.poll(last).toMatchObject({ kind: 'image', name: 'Goblet squat' });
  await expect(current).toHaveCount(0);
  await expect(page.locator('.agenda-save')).toHaveText(/^Saved/);
  await page.reload();
  await expect(tray.getByLabel('Split squat done')).toBeChecked();
  await expect(tray.locator('li')).toHaveText([/Split squat.*Shown/, /Curl.*Shown/]);
});

test('cheat sheet, call/stage shortcuts, live note focus, typing guards, and end confirmation work end to end', async ({ page }) => {
  await openCoach(page, [], '/?view=live-coach&exercises');
  const live = harness(page);
  const pane = page.locator('.live-pane');
  const hint = page.getByRole('button', { name: /\?\s*Shortcuts/ });
  const sheet = page.getByRole('dialog', { name: 'Live session shortcuts' });
  const confirmDialog = page.getByRole('dialog', { name: 'End live session?' });
  const liveNote = page.getByLabel('Live note');

  // Discoverability hint is visible while idle; ? and button toggle the cheat sheet.
  await expect(hint).toBeVisible();
  await page.keyboard.press('?');
  await expect(sheet).toBeVisible();
  for (const heading of ['Call & stage', 'Reps & timer', 'Demos & frame grab', 'Client agenda line']) {
    await expect(sheet.getByRole('heading', { name: heading })).toBeVisible();
  }
  for (const key of ['M', 'C', 'Q', 'E', 'F', 'N', 'H', '[', ']', '?']) {
    await expect(sheet.locator('kbd', { hasText: key }).first()).toBeVisible();
  }
  await page.keyboard.press('?');
  await expect(sheet).toHaveCount(0);
  await hint.click();
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(hint).toBeFocused();

  // Start call before the client joins (waiting room): call/stage shortcuts work, Q stays off.
  await page.getByRole('button', { name: /Start live session/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Client not here yet' })).toBeVisible();
  await expect(hint).toBeVisible();
  await page.keyboard.press('m');
  await expect(page.getByRole('button', { name: 'Mic off' })).toBeVisible();
  await page.keyboard.press('M');
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  await page.keyboard.press('c');
  await expect(page.getByRole('button', { name: 'Camera off' })).toBeVisible();
  await page.keyboard.press('C');
  await expect(page.getByRole('button', { name: 'Camera on' })).toBeVisible();
  await page.keyboard.press('e');
  await expect(pane).toHaveClass(/live-expanded/);
  await page.keyboard.press('E');
  await expect(pane).not.toHaveClass(/live-expanded/);
  await page.keyboard.press('f');
  await expect(page.getByRole('button', { name: 'Fit frame' })).toBeVisible();
  await page.keyboard.press('F');
  await expect(page.getByRole('button', { name: 'Fill frame' })).toBeVisible();
  await page.keyboard.press('q');
  await expect(page.getByRole('button', { name: 'Client sound on', exact: true })).toBeDisabled();

  // Bring the client in and test live controls.
  await live.run('addClient');
  await expect(page.getByRole('region', { name: "On the client's screen" })).toBeVisible();
  const remote = page.locator('video.live-remote');
  await expect(remote).toHaveAttribute('data-fit', 'contain');
  await page.keyboard.press('f');
  await expect(remote).toHaveAttribute('data-fit', 'cover');
  await page.keyboard.press('f');
  await expect(remote).toHaveAttribute('data-fit', 'contain');
  await page.keyboard.press('m');
  await expect(page.getByRole('button', { name: 'Mic off' })).toBeVisible();
  await page.keyboard.press('m');
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  await page.keyboard.press('c');
  await expect(page.getByRole('button', { name: 'Camera off' })).toBeVisible();
  await page.keyboard.press('c');
  await expect(page.getByRole('button', { name: 'Camera on' })).toBeVisible();

  // Space after closing the cheat sheet counts a rep rather than reopening the sheet (focus returned to ? Shortcuts).
  const count = page.getByLabel("Count on the client's screen");
  await hint.click();
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(hint).toBeFocused();
  await page.keyboard.press(' ');
  await expect(sheet).toHaveCount(0);
  await expect(count).toHaveText('1');
  await page.keyboard.press('0');
  await expect(count).toHaveText('0');

  // Opening/closing ? while expanded preserves the expanded stage; repeated or modified Escape does not collapse it, fresh Escape does.
  await page.keyboard.press('e');
  await expect(pane).toHaveClass(/live-expanded/);
  await page.keyboard.press('?');
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(pane).toHaveClass(/live-expanded/);
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true })));
  await expect(pane).toHaveClass(/live-expanded/);
  for (const combo of ['Control+Escape', 'Alt+Escape', 'Meta+Escape']) {
    await page.keyboard.press(combo);
    await expect(pane).toHaveClass(/live-expanded/);
  }
  await page.keyboard.press('?');
  await expect(sheet).toBeVisible();
  await page.keyboard.press('?');
  await expect(sheet).toHaveCount(0);
  await expect(pane).toHaveClass(/live-expanded/);
  await page.keyboard.press('Escape');
  await expect(pane).not.toHaveClass(/live-expanded/);

  // Seed Live note, expand stage in a small window, then press N: collapses stage and focuses note at end with no stray 'n'.
  await liveNote.fill('Existing note');
  await liveNote.blur();
  await page.setViewportSize({ width: 1000, height: 720 });
  await page.keyboard.press('e');
  await expect(pane).toHaveClass(/live-expanded/);
  await page.keyboard.press('n');
  await expect(pane).not.toHaveClass(/live-expanded/);
  await expect(liveNote).toBeFocused();
  await expect(liveNote).toHaveValue('Existing note');
  expect(await liveNote.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([13, 13]);
  await page.setViewportSize({ width: 1280, height: 720 });

  // Typing shortcuts inside Live note inserts text and triggers no shortcuts.
  await liveNote.pressSequentially('?mcefhhq ');
  await expect(liveNote).toHaveValue('Existing note?mcefhhq ');
  await expect(sheet).toHaveCount(0);
  await expect(confirmDialog).toHaveCount(0);
  await expect(pane).not.toHaveClass(/live-expanded/);
  await expect(remote).toHaveAttribute('data-fit', 'contain');
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Camera on' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Client sound on/ })).toBeVisible();
  await expect(count).toHaveText('0');
  // Composing, repeated, or modified Escape leaves focus in Live note; fresh unmodified Escape leaves the field.
  await liveNote.evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })));
  await expect(liveNote).toBeFocused();
  await liveNote.evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true })));
  await expect(liveNote).toBeFocused();
  for (const combo of ['Alt+Escape', 'Control+Escape', 'Meta+Escape']) {
    await liveNote.press(combo);
    await expect(liveNote).toBeFocused();
  }
  await liveNote.press('Escape');
  await expect(liveNote).not.toBeFocused();

  // Typing in Custom time input triggers no shortcuts; composing, repeated, or modified Escape stays focused, fresh Escape leaves it.
  const customTime = page.getByLabel('Custom time');
  await customTime.focus();
  await customTime.pressSequentially('?mcefhq ');
  await expect(sheet).toHaveCount(0);
  await expect(confirmDialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  await expect(count).toHaveText('0');
  await customTime.evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })));
  await expect(customTime).toBeFocused();
  await customTime.evaluate((el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true })));
  await expect(customTime).toBeFocused();
  for (const combo of ['Alt+Escape', 'Control+Escape', 'Meta+Escape']) {
    await customTime.press(combo);
    await expect(customTime).toBeFocused();
  }
  await customTime.press('Escape');
  await expect(customTime).not.toBeFocused();

  // Typing in a contenteditable element triggers no shortcuts.
  await page.evaluate(() => {
    const editable = document.createElement('div');
    editable.id = 'test-editable';
    editable.contentEditable = 'true';
    editable.tabIndex = 0;
    document.body.appendChild(editable);
    editable.focus();
  });
  await page.keyboard.type('?mcefhqn ');
  await expect(sheet).toHaveCount(0);
  await expect(confirmDialog).toHaveCount(0);
  await expect(pane).not.toHaveClass(/live-expanded/);
  await expect(liveNote).not.toBeFocused();
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  await expect(count).toHaveText('0');
  await page.evaluate(() => document.getElementById('test-editable')?.remove());

  // Modifiers (Cmd/Ctrl/Alt) always leave keys to the browser.
  for (const combo of ['Meta+m', 'Control+m', 'Alt+m', 'Meta+?', 'Control+h', 'Alt+e']) {
    await page.keyboard.press(combo);
  }
  await expect(sheet).toHaveCount(0);
  await expect(confirmDialog).toHaveCount(0);
  await expect(pane).not.toHaveClass(/live-expanded/);
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();

  // When Cockpit is hidden (active=false), shortcuts stand down.
  await page.getByRole('button', { name: 'Open Build' }).click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const key of ['?', 'm', 'c', 'e', 'f', 'n', 'h']) {
    await page.keyboard.press(key);
  }
  await page.getByRole('button', { name: 'Open Cockpit' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(confirmDialog).toHaveCount(0);
  await expect(pane).not.toHaveClass(/live-expanded/);
  await expect(remote).toHaveAttribute('data-fit', 'contain');
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Camera on' })).toBeVisible();

  // H opens the end-session confirmation dialog with Cancel focused and accessible description.
  await page.keyboard.press('h');
  await expect(confirmDialog).toBeVisible();
  await expect(confirmDialog).toHaveAttribute('aria-describedby', 'live-end-description');
  await expect(confirmDialog.locator('#live-end-description')).toContainText('This ends the live call for you and the client.');
  await expect(confirmDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  // While the dialog is open, other shortcuts stand down.
  await page.keyboard.press('m');
  await page.keyboard.press('t');
  await page.keyboard.press('?');
  await expect(confirmDialog).toBeVisible();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Mic on' })).toBeVisible();
  await expect(page.getByLabel("Timer on the client's screen")).toHaveCount(0);
  // Escape cancels without ending the call.
  await page.keyboard.press('Escape');
  await expect(confirmDialog).toHaveCount(0);
  await expect(page.getByRole('region', { name: "On the client's screen" })).toBeVisible();
  // Pressing Space while Cancel has focus safely cancels instead of counting a rep or ending the call.
  await page.keyboard.press('h');
  await expect(confirmDialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await page.keyboard.press(' ');
  await expect(confirmDialog).toHaveCount(0);
  await expect(count).toHaveText('0');
  await expect(page.getByRole('region', { name: "On the client's screen" })).toBeVisible();
  // H again and confirming ends the call cleanly.
  await page.keyboard.press('h');
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: 'End session' }).click();
  await expect(page.getByText('Session ended.')).toBeVisible();
});

test('coach and client join with simulcast disabled for 1:1 live sessions', async ({ page }) => {
  const expectedOptions = {
    authToken: 'fixture',
    defaults: { audio: true, video: true },
    overrides: { simulcastConfig: { disable: true } },
  };

  await startAsCoach(page);
  expect(await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.initOptions)).toEqual(expectedOptions);

  await joinAsClient(page);
  expect(await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.initOptions)).toEqual(expectedOptions);
});

test('coach live view sizes the stage to the client aspect ratio, uses a side rail in landscape expanded mode, and toggles contain/cover', async ({ page }) => {
  const shots = process.env.LIVE_LAYOUT_SHOTS;
  const viewports = [
    { label: 'compact-940x768', width: 940, height: 768, minExpandedWidthRatio: 0.60, capture: false },
    { label: 'laptop-1200x768', width: 1200, height: 768, minExpandedWidthRatio: 0.62, capture: false },
    { label: 'laptop-1280x800', width: 1280, height: 800, minExpandedWidthRatio: 0.65, capture: false },
    { label: 'laptop-1440x900', width: 1440, height: 900, minExpandedWidthRatio: 0.65, capture: true },
    { label: 'monitor-1920x1080', width: 1920, height: 1080, minExpandedWidthRatio: 0.74, capture: false },
    { label: 'monitor-2560x1440', width: 2560, height: 1440, minExpandedWidthRatio: 0.74, capture: true },
  ];
  const expectAspect = async (expected: number, message: string) => {
    await expect.poll(async () => {
      const box = await page.locator('.live-videos').boundingBox();
      if (!box || box.height === 0) return Number.POSITIVE_INFINITY;
      return Math.abs(box.width / box.height - expected);
    }, { message, timeout: 4000 }).toBeLessThan(0.04);
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await openCoach(page, [], '/?view=live-coach&cockpit&dark');
  await page.getByRole('button', { name: /Start live session/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Client not here yet' })).toBeVisible();
  await harness(page).addClientWithSize(1280, 720);
  await expect(page.getByRole('region', { name: "On the client's screen" })).toBeVisible();

  const videoEl = page.locator('video.live-remote');
  const stageBoxEl = page.locator('.live-videos');
  const mediaEl = page.locator('.live-stage-media');
  const railEl = page.locator('.live-rail');
  const sideEl = page.locator('.live-side');

  await expect(videoEl).toHaveAttribute('data-fit', 'contain');
  await expect(page.getByRole('button', { name: 'Fill frame' })).toBeVisible();

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });

    // Docked landscape (16:9): fills its media slot and keeps controls, agenda and Show row in a side rail.
    await harness(page).resizeClientVideo(1280, 720);
    await expectAspect(16 / 9, `docked landscape ratio at ${vp.label}`);
    const dockedLandBox = (await stageBoxEl.boundingBox())!;
    const dockedLandMedia = (await mediaEl.boundingBox())!;
    const dockedLandRail = (await railEl.boundingBox())!;
    expect(dockedLandBox.width, `docked landscape fills media slot at ${vp.label}`).toBeGreaterThanOrEqual(dockedLandMedia.width - 2);
    expect(dockedLandRail.x, `docked side rail sits right of landscape video at ${vp.label}`).toBeGreaterThanOrEqual(dockedLandBox.x + dockedLandBox.width - 1);
    for (const control of [
      page.locator('.live-controls'),
      page.locator('.live-show-row'),
      page.getByRole('group', { name: 'Agenda', exact: true }),
    ]) {
      const box = (await control.boundingBox())!;
      expect(box.x, `docked rail item right of landscape video at ${vp.label}`).toBeGreaterThanOrEqual(dockedLandBox.x + dockedLandBox.width - 1);
    }
    if (shots && vp.capture) await page.screenshot({ path: `${shots}/docked-${vp.label}-landscape.png` });

    // Docked portrait (9:16).
    await harness(page).resizeClientVideo(720, 1280);
    await expectAspect(9 / 16, `docked portrait ratio at ${vp.label}`);
    const dockedPortBox = (await stageBoxEl.boundingBox())!;
    expect(dockedPortBox.height, `docked portrait fits viewport height at ${vp.label}`).toBeLessThanOrEqual(vp.height * 0.55);
    if (shots && vp.capture) await page.screenshot({ path: `${shots}/docked-${vp.label}-portrait.png` });

    // Expanded landscape (16:9): the run sheet, or without room for it the controls, agenda and Show row, sit to the right.
    const wide = vp.width >= 1100;
    const besideEl = wide ? sideEl : railEl;
    await harness(page).resizeClientVideo(1280, 720);
    await page.getByRole('button', { name: 'Expand' }).click();
    await expectAspect(16 / 9, `expanded landscape ratio at ${vp.label}`);
    const expLandVideo = (await stageBoxEl.boundingBox())!;
    const expLandRail = (await besideEl.boundingBox())!;
    expect(expLandRail.x, `side rail sits right of video at ${vp.label}`).toBeGreaterThanOrEqual(expLandVideo.x + expLandVideo.width - 1);
    expect(expLandVideo.width, `expanded landscape fills width at ${vp.label}`).toBeGreaterThanOrEqual(vp.width * vp.minExpandedWidthRatio);
    for (const control of wide ? [
      page.getByRole('region', { name: 'Run sheet' }),
      page.getByRole('region', { name: 'Note', exact: true }),
      page.getByRole('region', { name: "On the client's screen" }),
    ] : [
      page.locator('.live-controls'),
      page.getByRole('region', { name: "On the client's screen" }),
      page.locator('.live-show-row'),
      page.getByRole('group', { name: 'Agenda', exact: true }),
      page.getByRole('toolbar', { name: 'Draw on the call' }),
    ]) {
      const box = (await control.boundingBox())!;
      expect(box.x, `rail item right of video at ${vp.label}`).toBeGreaterThanOrEqual(expLandVideo.x + expLandVideo.width - 1);
    }
    if (shots && vp.capture) await page.screenshot({ path: `${shots}/expanded-${vp.label}-landscape.png` });

    // The wide layout shows every part without scrolling the page, its picture tools just under the video.
    if (wide) {
      const [video, tools, bar, side] = await Promise.all([stageBoxEl, page.getByRole('toolbar', { name: 'Draw on the call' }), page.locator('.live-bar'), sideEl].map(async (part) => (await part.boundingBox())!));
      expect(tools.y - (video.y + video.height), `picture tools sit against the video at ${vp.label}`).toBeLessThanOrEqual(24);
      expect(tools.y + tools.height, `picture tools are on screen at ${vp.label}`).toBeLessThanOrEqual(vp.height);
      expect(side.y + side.height, `the sidebar ends on screen at ${vp.label}`).toBeLessThanOrEqual(vp.height);
      const spill = await page.locator('.live-bar, .live-side, .run-sheet').evaluateAll((parts) => parts.filter((part) => part.scrollWidth > part.clientWidth + 1).map((part) => part.className));
      expect(spill, `nothing is cut off at ${vp.label}`).toEqual([]);
      const end = (await page.getByRole('button', { name: /^End session/ }).boundingBox())!;
      expect(end.x + end.width, `the bar fits at ${vp.label}`).toBeLessThanOrEqual(bar.x + bar.width + 1);
    }

    // Confirm the Show search dropdown opens visibly inside the expanded side rail without clipping.
    if (!wide) {
      const search = page.getByRole('combobox', { name: 'Search exercises' });
      await search.fill('squat');
      const results = page.locator('ul.live-show-results');
      await expect(results).toBeVisible();
      const [resultsBox, railBox] = [await results.boundingBox(), await railEl.boundingBox()];
      expect(resultsBox && railBox && resultsBox.x >= railBox.x - 1 && resultsBox.x + resultsBox.width <= vp.width).toBe(true);
      await search.fill('');
      await search.press('Escape');
    }

    // Fit toggle: Fill frame expands to cover the full stage media box; Fit frame restores contain + aspect ratio.
    await page.keyboard.press('f');
    await expect(videoEl).toHaveAttribute('data-fit', 'cover');
    await expect.poll(async () => {
      const [v, m] = [await stageBoxEl.boundingBox(), await mediaEl.boundingBox()];
      return Boolean(v && m && Math.abs(v.width - m.width) <= 2 && Math.abs(v.height - m.height) <= 2);
    }, { message: `cover fills stage media box at ${vp.label}` }).toBe(true);
    await page.keyboard.press('f');
    await expect(videoEl).toHaveAttribute('data-fit', 'contain');
    await expectAspect(16 / 9, `fit restores landscape ratio at ${vp.label}`);

    // Expanded portrait (9:16): fills height cleanly with side rail on the right.
    await harness(page).resizeClientVideo(720, 1280);
    await expectAspect(9 / 16, `expanded portrait ratio at ${vp.label}`);
    const expPortVideo = (await stageBoxEl.boundingBox())!;
    const expPortMedia = (await mediaEl.boundingBox())!;
    const expPortRail = (await besideEl.boundingBox())!;
    expect(expPortRail.x, `side rail sits right of portrait video at ${vp.label}`).toBeGreaterThanOrEqual(expPortVideo.x + expPortVideo.width - 1);
    expect(expPortVideo.height, `expanded portrait fills height at ${vp.label}`).toBeGreaterThanOrEqual(expPortMedia.height * 0.8);
    if (shots && vp.capture) await page.screenshot({ path: `${shots}/expanded-${vp.label}-portrait.png` });

    await page.getByRole('button', { name: 'Collapse' }).click();
  }

  // Tall portrait feeds (1:2) keep their exact measured ratio instead of adding side bars.
  await page.setViewportSize({ width: 1440, height: 900 });
  await harness(page).resizeClientVideo(720, 1440);
  await expectAspect(0.5, 'docked tall portrait uses exact 720x1440 ratio');
});

/** Expands a joined call onto the run sheet of `?sheet`: Goblet squat, then Wall march and Box step in rounds, then Band pull. */
async function openRunSheet(page: Page) {
  await page.setViewportSize({ width: 1920, height: 960 });
  await openCoach(page, [], '/?view=live-coach&exercises&sheet');
  await startCall(page);
  await page.keyboard.press('e');
  const sheet = page.getByRole('region', { name: 'Run sheet' });
  await expect(sheet).toBeVisible();
  return { sheet, current: sheet.locator('[aria-current=step]'), note: page.getByRole('textbox', { name: 'Note', exact: true }), count: page.getByLabel("Count on the client's screen"), timer: page.getByLabel("Timer on the client's screen") };
}

test('on the expanded run sheet Enter finishes a set: the count goes in the note, the rest starts, rounds alternate, and Undo takes it all back', async ({ page }) => {
  const { sheet, current, note, count, timer } = await openRunSheet(page);
  const live = harness(page);
  const heading = current.getByRole('heading');
  await expect(heading).toHaveText('Goblet squat');
  await expect(current).toContainText('Set 1 of 2');
  await page.keyboard.press('o');

  for (let rep = 0; rep < 7; rep++) await page.keyboard.press(' ');
  await expect(count).toHaveText('7');
  await page.keyboard.press('Enter');
  await expect(note).toHaveValue('Goblet squat, set 1: 7 reps (plan 35 × 8)');
  await expect(current).toContainText('Set 2 of 2');
  await expect(count).toHaveText('0');
  await expect(timer).toHaveText(/1:(30|29)/);
  // One board carries both, so the client never sees the old count beside the rest.
  await expect.poll(async () => (await live.boards()).at(-1)).toMatchObject({ count: 0, timer: 'running' });

  await sheet.getByRole('button', { name: 'Undo' }).click();
  await expect(note).toHaveValue('');
  await expect(current).toContainText('Set 1 of 2');
  await expect(count).toHaveText('7');
  await expect(timer).toHaveCount(0);

  // The last set moves on, and the client's now and next follow.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(heading).toHaveText('Wall march');
  await expect.poll(async () => (await live.agendas()).at(-1)).toMatchObject({ on: true, now: 'Wall march', next: 'Box step' });
  await expect(sheet).toContainText('1 of 4 done');
  await expect(current).toContainText('In rounds with Box step');
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.keyboard.press('Enter');
  await expect(heading).toHaveText('Box step');
  await expect(timer).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(heading).toHaveText('Wall march');
  await expect(timer).toHaveText(/1:00|0:59/);

  // Any line is one click away, and Enter is the set's key again after a click. A tabbed-to button keeps its own Enter.
  await sheet.getByRole('button', { name: /^Band pull/ }).click();
  await expect(heading).toHaveText('Band pull');
  await page.getByRole('button', { name: /^Mic on/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /^Mic off/ })).toBeVisible();
  await expect(heading).toHaveText('Band pull');
  await page.getByRole('button', { name: /^Mic off/ }).click();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /^Mic on/ })).toBeVisible();
  await expect(heading, 'the unfinished rounds come back once nothing is left after them').toHaveText('Wall march');
  await expect(note).toHaveValue(/Band pull, set 1: done \(plan 12 reps\)$/);
});

test('the run sheet swaps an exercise by search, puts it back, adds one, and shows a demo, without leaving the expanded call', async ({ page }) => {
  await routeSquat(page);
  const { sheet, current, note } = await openRunSheet(page);
  await page.evaluate(() => { document.documentElement.dataset.anatomyRigAssetBaseUrl = 'https://rig.example'; });
  const live = harness(page);
  const pane = page.locator('.live-pane');
  const heading = current.getByRole('heading');
  const find = page.getByRole('searchbox', { name: 'Find an exercise' });

  // S opens the search on the current exercise. An exercise with no demo can be swapped in; the sets and progress stay.
  await page.keyboard.press('Enter');
  await page.keyboard.press('s');
  await expect(find).toBeFocused();
  await find.fill('to box');
  await expect(page.getByRole('button', { name: 'Swap in Squat to box' })).toBeVisible();
  await find.press('Enter');
  await expect(heading).toHaveText('Squat to box');
  await expect(current).toContainText('Set 2 of 2');
  await expect(current).toContainText('In for Goblet squat.');
  await expect(current).not.toContainText('Own the bottom');
  await page.keyboard.press('Enter');
  await expect(note).toHaveValue(/\nSquat to box, set 2: done \(plan 35 × 8\)$/);
  await sheet.getByRole('button', { name: /^Squat to box/ }).click();
  await sheet.getByRole('button', { name: 'Swap back' }).click();
  await expect(heading).toHaveText('Goblet squat');
  await expect(current).toContainText('Own the bottom');

  // Any line can be swapped without going to it, by name as typed when the library has none.
  await sheet.getByRole('button', { name: 'Swap Band pull' }).click();
  await find.fill('Face pull');
  await page.getByRole('button', { name: 'Swap in Face pull' }).click();
  await expect(heading).toHaveText('Goblet squat');
  await expect(sheet.getByRole('button', { name: /^Face pull/ })).toBeVisible();

  // Esc closes the search first, wherever focus is, and then the stage.
  await sheet.getByRole('button', { name: 'Add an exercise' }).click();
  await find.fill('split');
  await page.getByRole('button', { name: 'Add Split squat next' }).click();
  await expect(sheet.getByRole('button', { name: /^Split squat/ })).toBeVisible();
  await page.keyboard.press('s');
  await find.blur();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeVisible();
  await expect(pane).toHaveClass(/live-wide/);

  // The demo shows from the card, and X hides it.
  await current.getByRole('button', { name: 'Show demo' }).click();
  await expect.poll(async () => (await live.shows()).at(-1)).toMatchObject({ kind: 'image', name: 'Goblet squat' });
  await expect(page.getByRole('region', { name: "On the client's screen" })).toContainText('Goblet squat');
  await page.keyboard.press('x');
  await expect(current.getByRole('button', { name: 'Show demo' })).toBeVisible();

  // N types in the note without leaving the video, and Esc returns to the keys.
  await page.keyboard.press('n');
  await expect(note).toBeFocused();
  await page.keyboard.type(' felt strong');
  await page.keyboard.press('Escape');
  await expect(note).toHaveValue(/ felt strong$/);
  await expect(pane).toHaveClass(/live-wide/);
  await expect(page.getByRole('region', { name: 'Note', exact: true })).toContainText('Saved');

  // A 3D demo's controls take the top of the sidebar.
  await page.keyboard.press('s');
  await find.fill('squat');
  await page.getByRole('button', { name: 'Show Squat', exact: true }).click();
  await expect(page.locator('.live-side').getByRole('region', { name: 'Present 3D demo' })).toBeVisible(RIG_STARTUP);

  // The bar's End session asks first.
  await page.getByRole('button', { name: /^End session/ }).click();
  await expect(page.getByRole('dialog', { name: 'End live session?' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Collapsing keeps the list: the docked agenda has the same lines.
  await page.keyboard.press('e');
  expect(await page.getByRole('list', { name: 'Agenda lines' }).locator('.live-agenda-item').allTextContents()).toEqual(['Goblet squat', 'Split squat', 'Wall march', 'Box step', 'Face pull']);
});

test('expanded controls stay clickable with a grabbed frame in short windows and the Show dropdown stays inside the rail', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openCoach(page, [], '/?view=live-coach&cockpit&dark');
  await page.route('**/api/library-exercise-index', (route) => {
    const exercises = Array.from({ length: 8 }, (_, index) => ({
      stableId: `squat-${index + 1}`,
      canonicalName: `Squat variant ${index + 1}`,
      isActive: true,
      tags: [],
      aliases: [],
      media: [],
      demo: { id: `media-asset:squat-${index + 1}`, kind: 'image' },
    }));
    return route.fulfill({ json: { version: 'v1', exercises } });
  });
  await page.route('**/api/media-assets/**/preview', (route) => route.fulfill({ json: { preview: { url: SIGNED_DEMO, expiresAt: 1 } } }));
  await page.getByRole('button', { name: /Start live session/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Client not here yet' })).toBeVisible();
  await harness(page).addClientWithSize(1280, 720);
  await expect(page.getByRole('region', { name: "On the client's screen" })).toBeVisible();

  const expectRailFits = async (label: string) => {
    const rail = page.locator('.live-rail');
    const metrics = await rail.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        visibleRight: rect.left + el.clientLeft + el.clientWidth,
      };
    });
    expect(metrics.scrollWidth, `${label}: rail does not overflow horizontally`).toBeLessThanOrEqual(metrics.clientWidth + 1);
    const controls = [
      { name: 'Camera source', locator: rail.getByRole('combobox', { name: 'Camera source' }) },
      { name: 'Image', locator: rail.getByRole('button', { name: 'Image', exact: true }) },
      { name: 'Add', locator: rail.getByRole('button', { name: 'Add', exact: true }) },
      { name: 'Drop agenda line', locator: rail.locator('.live-agenda-drop').first() },
      { name: 'Freehand', locator: rail.getByRole('button', { name: 'Freehand', exact: true }) },
    ];
    for (const control of controls) {
      const box = await control.locator.boundingBox();
      expect(box, `${label}: ${control.name} is visible`).toBeTruthy();
      expect(box!.x + box!.width, `${label}: ${control.name} stays inside rail`).toBeLessThanOrEqual(metrics.visibleRight + 1);
    }
  };

  // Docked 1200x768 rail keeps Image, Add, agenda Drop, and Freehand inside its width.
  await page.setViewportSize({ width: 1200, height: 768 });
  await expectRailFits('docked 1200x768');

  // Grab a frame so the tray is present, then verify Collapse remains clickable in short windows
  // and the video + self tile stay usable at 560x340.
  await page.keyboard.press('g');
  await expect(page.getByRole('list', { name: 'Grabbed frames' }).getByRole('listitem')).toHaveCount(1);
  for (const vp of [
    { width: 844, height: 390 },
    { width: 844, height: 300 },
    { width: 560, height: 340 },
  ]) {
    await page.setViewportSize(vp);
    await page.getByRole('button', { name: 'Expand' }).click();
    await expect(page.locator('.live-pane.live-expanded')).toBeVisible();
    if (vp.width === 844 && vp.height === 390) {
      await expectRailFits('expanded 844x390');
    }
    if (vp.width === 560 && vp.height === 340) {
      const videoBox = (await page.locator('.live-videos').boundingBox())!;
      const selfBox = (await page.locator('.live-self').boundingBox())!;
      expect(videoBox.width, 'video stays readable at 560x340 expanded with grabbed frame').toBeGreaterThanOrEqual(160);
      expect(videoBox.height, 'video height stays readable at 560x340 expanded with grabbed frame').toBeGreaterThanOrEqual(90);
      expect(selfBox.width, 'self tile stays proportional at 560x340').toBeLessThanOrEqual(videoBox.width * 0.25);

      const search = page.getByRole('combobox', { name: 'Search exercises' });
      await search.scrollIntoViewIfNeeded();
      await search.fill('squat');
      const results = page.locator('ul.live-show-results');
      await expect(results).toBeVisible();
      const resultsBox = (await results.boundingBox())!;
      expect(resultsBox.y).toBeGreaterThanOrEqual(0);
      expect(resultsBox.y + resultsBox.height).toBeLessThanOrEqual(340 + 1);
      expect(resultsBox.height).toBeGreaterThanOrEqual(120);
      await page.getByRole('option', { name: /Squat variant 8/ }).click();
      await expect.poll(async () => (await harness(page).shows()).at(-1)).toMatchObject({ kind: 'image', name: 'Squat variant 8' });
    }
    await page.getByRole('button', { name: 'Collapse' }).click();
    await expect(page.locator('.live-pane.live-expanded')).toHaveCount(0);
  }

  // At 1000x400 in expanded mode, opening the Show dropdown keeps it inside the viewport and allows picking the 8th option.
  // Scrolling its anchor out of the rail hides the portaled menu so Collapse remains unobstructed.
  await page.setViewportSize({ width: 1000, height: 400 });
  await page.getByRole('button', { name: 'Expand' }).click();
  const search = page.getByRole('combobox', { name: 'Search exercises' });
  await search.scrollIntoViewIfNeeded();
  await search.fill('squat');
  const results = page.locator('ul.live-show-results');
  await expect(results).toBeVisible();
  const resultsBox = (await results.boundingBox())!;
  expect(resultsBox.y >= 0 && resultsBox.y + resultsBox.height <= 400 + 1).toBe(true);
  await page.getByRole('option', { name: /Squat variant 8/ }).click();
  await expect.poll(async () => (await harness(page).shows()).at(-1)).toMatchObject({ kind: 'image', name: 'Squat variant 8' });
  await search.scrollIntoViewIfNeeded();
  await search.fill('squat');
  await expect(results).toBeVisible();
  // Scroll just past the wrapped search input so the bottom of .live-show-row stays visible while the input is clipped.
  const partialClip = await page.evaluate(() => {
    const rail = document.querySelector('.live-rail') as HTMLElement;
    const row = document.querySelector('.live-show-row') as HTMLElement;
    const input = document.querySelector('input[aria-label="Search exercises"]') as HTMLElement;
    const railRect = rail.getBoundingClientRect();
    const inputRect = input.getBoundingClientRect();
    rail.scrollTop += (inputRect.bottom - railRect.top) + 2;
    const afterRail = rail.getBoundingClientRect();
    const afterRow = row.getBoundingClientRect();
    const afterInput = input.getBoundingClientRect();
    return {
      inputClipped: afterInput.bottom <= afterRail.top,
      rowStillVisible: afterRow.bottom > afterRail.top + 4,
    };
  });
  expect(partialClip.inputClipped, 'search input is fully clipped above the rail top').toBe(true);
  expect(partialClip.rowStillVisible, 'wrapped Show row bottom remains visible').toBe(true);
  await expect(results).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveAttribute('aria-expanded', 'false');
  await expect(search).not.toHaveAttribute('aria-controls');
  await expect(search).not.toHaveAttribute('aria-activedescendant');
  const showsBeforePartialEnter = (await harness(page).shows()).length;
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(results).toHaveCount(0);
  expect((await harness(page).shows()).length).toBe(showsBeforePartialEnter);
  await page.locator('.live-rail').evaluate((el) => { el.scrollTop = 0; });
  await expect(results).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveAttribute('aria-expanded', 'false');
  await expect(search).not.toHaveAttribute('aria-controls');
  await expect(search).not.toHaveAttribute('aria-activedescendant');
  const showsBeforeHiddenEnter = (await harness(page).shows()).length;
  await page.keyboard.press('Enter');
  await expect(results).toHaveCount(0);
  expect((await harness(page).shows()).length).toBe(showsBeforeHiddenEnter);
  await page.getByRole('button', { name: 'Collapse' }).click();
  await expect(page.locator('.live-pane.live-expanded')).toHaveCount(0);

  // At 560x450 docked, scrolling the page while Show is open recomputes placement inside the viewport.
  await page.setViewportSize({ width: 560, height: 450 });
  await search.scrollIntoViewIfNeeded();
  await search.fill('squat');
  await expect(results).toBeVisible();
  await page.evaluate(() => window.scrollBy(0, 150));
  await expect.poll(async () => {
    const box = await results.boundingBox();
    return Boolean(box && box.y >= 0 && box.y + box.height <= 450 + 1 && box.height >= 100);
  }, { message: 'docked Show dropdown stays inside viewport after page scroll' }).toBe(true);
  await page.getByRole('option', { name: /Squat variant 8/ }).click();
  await expect.poll(async () => (await harness(page).shows()).at(-1)).toMatchObject({ kind: 'image', name: 'Squat variant 8' });

  // At 560x1000 docked, resizing the client feed from 16:9 to 4:3 shifts the Show row down; the portaled menu follows it.
  await page.setViewportSize({ width: 560, height: 1000 });
  await harness(page).resizeClientVideo(1280, 720);
  await expect.poll(async () => {
    const box = await page.locator('.live-videos').boundingBox();
    return box && box.height > 0 ? Math.abs(box.width / box.height - 16 / 9) : Number.POSITIVE_INFINITY;
  }, { message: 'docked feed settles to 16:9 before resize check' }).toBeLessThan(0.04);
  await search.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await search.fill('squat');
  await expect(results).toBeVisible();
  const rowBefore = (await page.locator('.live-show-row').boundingBox())!;
  await harness(page).resizeClientVideo(640, 480);
  await expect.poll(async () => {
    const [rowAfter, box] = [await page.locator('.live-show-row').boundingBox(), await results.boundingBox()];
    if (!rowAfter || !box || rowAfter.y - rowBefore.y < 20) return false;
    const belowDelta = Math.abs(box.y - (rowAfter.y + rowAfter.height + 6));
    const aboveDelta = Math.abs(rowAfter.y - (box.y + box.height + 6));
    return belowDelta <= 2 || aboveDelta <= 2;
  }, { message: 'docked Show dropdown tracks row position after client video resize' }).toBe(true);
  await search.fill('');
  await search.press('Escape');

  // Give the idle timer one row. On a narrow rail Start can wrap even after
  // the timer expires, leaving the Show menu with no upward shift to track.
  // Too short for the run sheet, so the rail stays.
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.getByRole('button', { name: 'Expand' }).click();
  await expect(page.locator('.live-pane.live-expanded')).toBeVisible();
  await page.getByLabel('Custom time').fill('0:01');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await search.fill('squat');
  await expect(results).toBeVisible();
  const rowBeforeTimerEnd = (await page.locator('.live-show-row').boundingBox())!;
  await expect.poll(async () => {
    const [rowAfter, box] = [await page.locator('.live-show-row').boundingBox(), await results.boundingBox()];
    if (!rowAfter || !box || rowBeforeTimerEnd.y - rowAfter.y < 15) return false;
    const belowDelta = Math.abs(box.y - (rowAfter.y + rowAfter.height + 6));
    const aboveDelta = Math.abs(rowAfter.y - (box.y + box.height + 6));
    return belowDelta <= 2 || aboveDelta <= 2;
  }, { timeout: 6000, message: 'expanded Show dropdown tracks row upward after timer expires' }).toBe(true);
  await search.fill('');
  await search.press('Escape');
  await page.getByRole('button', { name: 'Collapse' }).click();
  await expect(page.locator('.live-pane.live-expanded')).toHaveCount(0);
});

// Connect just the clip controls between two pages. The camera and mic are
// synthetic, but both UIs, MediaRecorder, the ring and playback are real.
async function pairClipPages(coach: Page, client: Page) {
  await joinAsClient(client);
  await client.setViewportSize({ width: 1024, height: 768 });
  for (const page of [coach, client]) {
    await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.connectClips());
  }
  await expect(coach.getByRole('button', { name: 'Enable clips', exact: true })).toBeVisible();
  await expect(clipIndicator(client)).toHaveCount(0);
}
const clipIndicator = (client: Page) => client.getByRole('button', { name: /^Private clips/ });
async function enableClips(coach: Page, client: Page) {
  await coach.getByRole('button', { name: 'Enable clips', exact: true }).click();
  await expect(coach.getByText('Silent buffer on')).toBeVisible();
  await expect(clipIndicator(client)).toHaveAccessibleName(/Silent video buffer on/);
}

for (const [width, height] of [[390, 844], [844, 390]]) {
  test(`private clips stay visible and stoppable over a fullscreen demo after call controls fade (${width} × ${height})`, async ({ page, context }) => {
    await startAsCoach(page);
    const client = await context.newPage();
    await pairClipPages(page, client);
    await client.setViewportSize({ width, height });
    await client.getByRole('button', { name: 'Fullscreen', exact: true }).click();
    await harness(client).show({ kind: 'presentation', name: 'Squat', motionId: 'squat', sentAt: '2026-01-01T00:00:03.000Z' });
    const stage = client.locator(':fullscreen');
    const demo = stage.getByLabel('Live 3D demo');
    await expect(demo).toBeVisible();
    if (width > height) {
      await harness(client).receive({ count: 7, timer: 'off', remainingMs: 0, timerId: 0 });
      await expect(stage.getByRole('group', { name: 'Rep count' })).toBeVisible();
    }
    const before = await demo.boundingBox();
    await enableClips(page, client);
    const dot = clipIndicator(client);
    await expect(stage.getByRole('group', { name: 'Call controls' })).toHaveCSS('opacity', '0', { timeout: 7000 });
    await expect(dot).toBeInViewport({ ratio: 1 });
    const target = (await dot.boundingBox())!;
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
    expect(target.x + target.width).toBeLessThanOrEqual((await stage.getByLabel('Self-view', { exact: true }).boundingBox())!.x);
    await expect(dot).toHaveAttribute('aria-expanded', 'false');
    await expect(client.getByRole('button', { name: 'Stop and erase clips' })).toHaveCount(0);
    expect(await demo.boundingBox()).toEqual(before);
    const suffix = width > height ? '-landscape' : '';
    if (process.env.LIVE_LAYOUT_SHOTS) await client.screenshot({ path: `${process.env.LIVE_LAYOUT_SHOTS}/clips-dot${suffix}.png` });
    await dot.click();
    const details = stage.getByRole('region', { name: 'Private clip details' });
    await expect(details).toContainText('10 minutes');
    expect(await demo.boundingBox()).toEqual(before);
    await page.keyboard.press('r');
    await expect(details).toContainText('Recording your set without sound');
    if (process.env.LIVE_LAYOUT_SHOTS) await client.screenshot({ path: `${process.env.LIVE_LAYOUT_SHOTS}/clips-details${suffix}.png` });
    await details.getByRole('button', { name: 'Stop and erase clips' }).click();
    await expect(dot).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Enable clips', exact: true })).toBeVisible();
    await expect(demo).toBeVisible();
  });
}

test('private clips keep client sets silent, mark during a set and review voiced coach demos only in the Cockpit', async ({ page, context }) => {
  test.slow();
  const requests: string[] = [];
  await startAsCoach(page, requests, '/?view=live-coach&cockpit&dark');
  const client = await context.newPage();
  await pairClipPages(page, client);
  await harness(page).resizeClientVideo(1280, 720);
  await page.evaluate(() => {
    const live = (window as unknown as { liveHarness: Harness }).liveHarness;
    live.startClientAudio();
    live.startClientAudio(true);
  });
  await page.keyboard.press('v');
  await page.keyboard.press('r');
  await expect(page.getByText('Recording silent set')).toHaveCount(0);
  await enableClips(page, client);
  await page.keyboard.press('r');
  await expect(clipIndicator(client)).toHaveAccessibleName(/Recording your set without sound/);
  // Fill the complete lookback window, then capture the lead-out as well.
  await page.waitForTimeout(2900);
  await page.keyboard.press('v');
  await expect(page.getByText('1/12', { exact: true })).toBeVisible();
  await page.keyboard.press('r');
  await expect(page.getByText('2/12', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Record my demo + mic' }).click();
  await expect(clipIndicator(client)).toHaveAccessibleName(/Recording coach video and voice/);
  await page.waitForTimeout(1300);
  await page.getByRole('button', { name: 'End session', exact: true }).click();

  const tray = page.getByRole('region', { name: 'Private clip review' });
  const items = tray.getByRole('article');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText('Client set · silent');
  await expect(items.nth(1)).toContainText(/Client moment · (2\.[5-9]|3\.0)s/);
  await expect(items.nth(2)).toContainText('Coach demo · voice');
  await expect(clipIndicator(client)).toHaveCount(0);
  await expect(client.getByRole('region', { name: 'Private clip review' })).toHaveCount(0);
  const moment = items.nth(1);
  const slider = moment.getByRole('slider');
  await moment.getByText('0.25×').click();
  await moment.getByText('Play moment').click();
  await expect.poll(() => slider.inputValue()).not.toEqual('0');
  await slider.press('Home');
  await expect(moment.getByText('Play moment')).toBeVisible();
  await moment.getByLabel('Next frame').click();
  await expect(slider).toHaveValue('1');
  await moment.getByLabel('Previous frame').click();
  await expect(slider).toHaveValue('0');
  await slider.press('End');
  await slider.press('ArrowLeft');
  await moment.getByText('Loop').click();
  await moment.getByText('0.5×').click();
  await moment.getByText('Play moment').click();
  await expect.poll(async () => Number(await slider.inputValue())).toBeLessThan(5);
  await moment.getByText('Pause moment').click();
  if (process.env.LIVE_LAYOUT_SHOTS) await moment.screenshot({ path: `${process.env.LIVE_LAYOUT_SHOTS}/moment.png` });
  for (const [index, audio] of [0, 1].entries()) {
    const player = tray.locator('video').nth(index);
    await expect.poll(() => player.evaluate((v: HTMLVideoElement) =>
      Number.isFinite(v.duration) && v.duration > 0 && !v.seeking && v.currentTime === 0)).toBe(true);
    const card = items.nth(index * 2);
    await card.getByText('0.25×').click();
    await expect(player).toHaveJSProperty('playbackRate', 0.25);
    const decoded = await player.evaluate(async (video: HTMLVideoElement) => {
      await video.play();
      const stream = (video as HTMLVideoElement & { captureStream(): MediaStream }).captureStream();
      return [stream.getAudioTracks().length, video.videoWidth, video.videoHeight];
    });
    expect(decoded).toEqual(audio ? [1, 640, 480] : [0, 1280, 720]);
    await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
    await card.getByText('0.5×').click();
    await expect(player).toHaveJSProperty('playbackRate', 0.5);
    await card.getByText('1×').click();
    await expect(player).toHaveJSProperty('playbackRate', 1);
    await card.getByText('Loop').click();
    await player.evaluate((v: HTMLVideoElement) => { v.currentTime = v.duration - 0.15; return v.play(); });
    await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(0.8);
    await card.getByLabel('Next frame').click();
    await expect(player).toHaveJSProperty('paused', true);
    // The synthetic camera moves a yellow square across the middle row.
    const picture = async () => {
      await expect(player).toHaveJSProperty('seeking', false);
      return player.evaluate((v: HTMLVideoElement) => {
        const canvas = document.createElement('canvas');
        canvas.width = v.videoWidth;
        canvas.height = 1;
        canvas.getContext('2d')!.drawImage(v, 0, -v.videoHeight / 2);
        return canvas.toDataURL();
      });
    };
    const stepped = await picture();
    await card.getByLabel('Previous frame').click();
    expect(await picture()).not.toEqual(stepped);
    // A durationless WebM can end exactly at its last frame timestamp.
    await player.evaluate((v: HTMLVideoElement) => { v.currentTime = v.duration - 0.001; });
    for (let i = 0; i < 2; i++) {
      await card.getByLabel('Next frame').click();
      await expect(player).toHaveJSProperty('seeking', false);
      expect(await player.evaluate((v: HTMLVideoElement) => v.currentTime / v.duration)).toBeGreaterThan(0.9);
    }
    if (process.env.LIVE_LAYOUT_SHOTS) await card.screenshot({ path: `${process.env.LIVE_LAYOUT_SHOTS}/recording-${index}.png` });
  }
  const set = await tray.locator('video').first().evaluateHandle((v: HTMLVideoElement) => v);
  const url = await set.evaluate(async v => { await v.play(); return v.src; });
  const note = items.first().getByRole('textbox');
  await note.fill('Check balance');
  await tray.getByRole('button', { name: 'Accept observation' }).first().click();
  await expect(items.first().getByText('Accepted ✓')).toBeVisible();
  await note.fill('Check stance');
  await expect(items.first().getByText('Accept observation')).toBeVisible();
  await items.first().getByRole('button', { name: 'Discard clip' }).click();
  await expect(items).toHaveCount(2);
  await expect.poll(() => set.evaluate(v => v.paused && !v.src)).toBe(true);
  expect(await page.evaluate(url => fetch(url).then(() => false, () => true), url)).toBe(true);
  await expect(items.first().getByRole('textbox')).toHaveValue('');
  await tray.getByRole('button', { name: 'Erase all clips' }).click();
  await expect(tray).toHaveCount(0);
  expect(requests.filter(path => path.startsWith('POST'))).toEqual(['POST /api/live-sessions', 'POST /api/live-sessions/live-1/end']);
  await startCall(page);
  await expect(page.getByRole('button', { name: 'Enable clips', exact: true })).toBeVisible();
  await expect(clipIndicator(client)).toHaveCount(0);
});

test('private clips wait for a visible indicator on the current peer before sampling any frames', async ({ page, context }) => {
  await page.clock.install();
  await startAsCoach(page);
  const client = await context.newPage();
  await pairClipPages(page, client);
  const enable = page.getByRole('button', { name: 'Enable clips', exact: true });
  const samples = () => page.evaluate(() => Number(document.body.dataset.samples));
  await page.evaluate(() => {
    document.body.dataset.samples = '0';
    const encode = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (...args) {
      if (args[0] === 'image/jpeg') document.body.dataset.samples = String(Number(document.body.dataset.samples) + 1);
      return encode.apply(this, args);
    };
  });

  // Even with the call connected, an invisible dot must never start the buffer.
  const hide = await client.addStyleTag({ content: 'button[aria-label^="Private clips"] span { opacity: 0 }' });
  await enable.click();
  await expect(page.getByText(/Could not confirm the client indicator/)).toBeVisible();
  await hide.evaluate(style => { style.parentNode?.removeChild(style); });

  // Lose the first receipt. Neither the previous activation nor another peer
  // can start this one, even if they echo its timestamp.
  await harness(client).failNext(1);
  await enable.click();
  await expect(clipIndicator(client)).toHaveAccessibleName(/Starting video buffer/);
  const activation = await page.evaluate(() => {
    const live = (window as unknown as { liveHarness: Harness }).liveHarness;
    const [old, current] = live.broadcasts.filter(b => b.type === 'private-clips' && b.payload.action === 'enable');
    const reply = { ...current.payload, action: 'indicator-on' };
    live.receive('private-clips', { ...reply, id: old.payload.id }, 'client');
    live.receive('private-clips', { ...reply, sentAt: Number(current.payload.sentAt) - 1 }, 'client');
    live.receive('private-clips', reply, 'another-peer');
    live.receive('private-clips', { ...reply, action: 'allow' }, 'client');
    return current.payload;
  });
  await page.keyboard.press('r');
  await page.clock.runFor(500);
  await expect(page.getByText('Waiting for the client indicator…')).toBeVisible();
  expect(await samples()).toBe(0);
  await page.clock.fastForward(7100);
  await expect(page.getByText(/Could not confirm the client indicator/)).toBeVisible();
  await expect(clipIndicator(client)).toHaveCount(0);
  await page.evaluate(payload => {
    (window as unknown as { liveHarness: Harness }).liveHarness.receive('private-clips', { ...payload, action: 'indicator-on' }, 'client');
  }, activation);
  await expect(enable).toBeVisible();
  expect(await samples()).toBe(0);
  await enableClips(page, client);
  await expect.poll(samples).toBeGreaterThan(0);
});

test('private clips erase on withdrawal or camera loss and fail closed on a lost stop at call end', async ({ page, context }) => {
  await startAsCoach(page);
  const client = await context.newPage();
  await pairClipPages(page, client);
  const enable = page.getByRole('button', { name: 'Enable clips', exact: true });
  const dot = clipIndicator(client);
  await enableClips(page, client);
  await page.getByRole('button', { name: 'Record my demo + mic' }).click();
  await expect(page.getByText(/Turn on your camera and mic/)).toBeVisible();
  await page.keyboard.press('r');
  await expect(dot).toHaveAccessibleName(/Recording your set without sound/);
  await page.waitForTimeout(500);
  await page.keyboard.press('v');
  await expect(page.getByText('1/12', { exact: true })).toBeVisible();
  await dot.click();
  await client.getByRole('button', { name: 'Stop and erase clips' }).click();
  await expect(enable).toBeVisible();
  await expect(dot).toHaveCount(0);
  const old = await page.evaluate(() => (window as unknown as { liveHarness: Harness }).liveHarness.broadcasts
    .find(b => b.type === 'private-clips' && b.payload.action === 'enable')!.payload);
  await client.evaluate(payload => (window as unknown as { liveHarness: Harness }).liveHarness.receive('private-clips', payload, 'coach'), old);
  await expect(dot).toHaveCount(0);

  await enableClips(page, client);
  await expect(page.getByText('0/12', { exact: true })).toBeVisible();
  await client.getByRole('button', { name: 'Camera on', exact: true }).click();
  await expect(enable).toBeVisible();
  await expect(dot).toHaveCount(0);
  await client.getByRole('button', { name: 'Camera off', exact: true }).click();
  await expect(dot).toHaveCount(0);
  await enableClips(page, client);
  await harness(page).resizeClientVideo(720, 1280);
  await expect(enable).toBeVisible();
  await expect(dot).toHaveCount(0);
  await enableClips(page, client);
  await page.keyboard.press('r');
  await expect(dot).toHaveAccessibleName(/Recording your set without sound/);
  await dot.click();
  await harness(client).throwNext(1);
  await client.getByRole('button', { name: 'Stop and erase clips' }).click();
  await page.getByRole('button', { name: 'End session', exact: true }).click();
  await expect(page.getByText(/Session ended/)).toBeVisible();
  await expect(page.getByText(/could not be confirmed/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Private clip review' })).toHaveCount(0);
});

test('private clips are erased if the camera changes during the final status check', async ({ page, context }) => {
  await startAsCoach(page);
  const client = await context.newPage();
  await pairClipPages(page, client);
  await enableClips(page, client);
  await page.waitForTimeout(500);
  await page.keyboard.press('v');
  await expect(page.getByText('1/12', { exact: true })).toBeVisible();
  // Change the track in the same task, after sampling stops and before the
  // other page can reply to the final check.
  await page.getByRole('button', { name: 'End session', exact: true }).evaluate(button => {
    (button as HTMLButtonElement).click();
    (window as unknown as { liveHarness: Harness }).liveHarness.resizeClientVideo(720, 1280);
  });
  await expect(page.getByText(/Session ended/)).toBeVisible();
  await expect(page.getByText(/Clips erased/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Private clip review' })).toHaveCount(0);
  await expect(clipIndicator(client)).toHaveCount(0);
});

test('private clips expire and a failed video encoder leaves stereo archiving intact', async ({ page, context }) => {
  await openCoach(page, [], '/?view=live-coach');
  const recording = { enabled: true, revision: 4, engine: 'openai-stereo' };
  await page.route('**/api/live-sessions', route => route.fulfill({
    json: { session: { id: 'live-1', startedAt: 1 }, token: 'fixture', recording },
  }));
  await page.route('**/api/session-recording-settings?*', route => route.fulfill({ json: { recording } }));
  let upload: FormData | undefined;
  await page.route('**/api/session-jobs', async route => {
    const request = route.request();
    upload = await new Response(new Uint8Array(request.postDataBuffer()!), { headers: request.headers() }).formData();
    await route.fulfill({ json: { sessionId: 'audio-only', audioArchived: true } });
  });
  await startCall(page);
  const client = await context.newPage();
  await pairClipPages(page, client);
  await page.evaluate(() => {
    const live = (window as unknown as { liveHarness: Harness }).liveHarness;
    live.startClientAudio();
    live.startClientAudio(true);
  });
  await expect(page.getByText(/recording stereo/)).toBeVisible();
  await enableClips(page, client);
  await page.keyboard.press('r');
  await expect(clipIndicator(client)).toHaveAccessibleName(/Recording your set without sound/);
  await page.waitForTimeout(1200);
  await page.getByRole('button', { name: 'Stop and erase clips' }).click();
  await expect(clipIndicator(client)).toHaveCount(0);
  await expect(page.getByText(/recording stereo/)).toBeVisible();
  await enableClips(page, client);
  await page.evaluate(() => {
    window.MediaRecorder = class extends MediaRecorder {
      constructor(stream: MediaStream, options?: MediaRecorderOptions) {
        if (stream.getVideoTracks().length) throw new Error('No encoder');
        super(stream, options);
      }
    };
  });
  await page.keyboard.press('r');
  await expect(page.getByText(/Video recording unavailable/)).toBeVisible();
  await page.waitForTimeout(500);
  await page.keyboard.press('v');
  await expect(page.getByText('1/12', { exact: true })).toBeVisible();
  await page.clock.install();
  await page.getByRole('button', { name: 'End session', exact: true }).click();
  await expect(page.getByText(/Audio archived/)).toBeVisible();
  expect(upload?.get('audioLayout')).toBe('stereo-coach-client');
  const file = upload?.get('file') as File;
  expect(file.type).toMatch(/^audio\//);
  expect(file.size).toBeGreaterThan(1000);
  const tray = page.getByRole('region', { name: 'Private clip review' });
  await expect(tray.getByRole('article')).toHaveCount(1);
  await page.clock.fastForward(590_000);
  await expect(tray).toBeVisible();
  await page.clock.fastForward(11_000);
  await expect(tray).toHaveCount(0);
});

test('private clips stay off on rejoin and erase if the indicator stops answering', async ({ page, context }) => {
  await startAsCoach(page);
  const client = await context.newPage();
  await pairClipPages(page, client);
  await enableClips(page, client);
  await page.getByRole('textbox', { name: 'Custom time' }).pressSequentially('vr');
  await expect(page.getByText('Silent buffer on')).toBeVisible();
  await harness(page).run('removeClient');
  await expect(clipIndicator(client)).toHaveCount(0);
  await harness(page).run('addClient');
  await expect(page.getByRole('button', { name: 'Enable clips', exact: true })).toBeVisible();
  await expect(clipIndicator(client)).toHaveCount(0);
  await enableClips(page, client);
  await harness(client).failNext(10);
  await page.getByRole('button', { name: 'Silent set (R)' }).click();
  // The call and video remain live but the client stops answering status pings.
  await expect(page.getByText(/Lost contact with the clip indicator/)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: 'Enable clips', exact: true })).toBeVisible();
  await expect(clipIndicator(client)).toHaveCount(0);
  await expect(page.locator('.live-remote')).toHaveJSProperty('paused', false);
});

test('a demo without shoulder anatomy keeps playing after a failed cutaway', async ({ page }) => {
  // The synthetic mannequin has no shoulder skeleton or atlas attachment points.
  const show = await openSquat(page);
  await show();
  const panel = page.getByRole('region', { name: 'Present 3D demo' });
  const open = panel.getByRole('button', { name: 'Shoulder cutaway', exact: true });
  await expect(open).toBeVisible(RIG_STARTUP);
  await open.click();
  await expect(panel.getByText(/Shoulder anatomy could not load/)).toBeVisible();
  await expect(open).toHaveAttribute('aria-expanded', 'false');
  await panel.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
});
