import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { callFixture, email, endsAt, opensAt, other, startsAt } from './support/appointment-calls';

test.use({
  timezoneId: 'UTC', viewport: { width: 1024, height: 768 }, hasTouch: true,
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
});

type Fixture = ReturnType<typeof callFixture>;
type MediaWindow = Window & {
  tracks: MediaStreamTrack[];
  liveHarness: {
    failJoin: boolean;
    startClientAudio: () => string;
    addClient: () => void;
    removeClient: () => void;
    connectClips: () => void;
    meeting: { self: { videoTrack?: MediaStreamTrack; audioTrack?: MediaStreamTrack; emit: (event: string, data: unknown) => void } } | null;
  };
};

async function install(context: BrowserContext, f: Fixture) {
  await context.addInitScript(() => {
    const devices = navigator.mediaDevices;
    const capture = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async options => {
      const stream = await capture(options);
      (window as unknown as MediaWindow).tracks = stream.getTracks();
      return stream;
    };
  });
  await context.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = async (handler: Promise<Response>) => {
      const result = await handler;
      return route.fulfill({ status: result.status, json: await result.json() });
    };
    if (path === '/api/communication/appointments') return respond(f.schedule());
    if (path === '/api/communication/live-sessions/wait') return respond(f.wait(request.postDataJSON()));
    if (path === '/api/communication/live-sessions/active') return respond(f.active());
    if (path.endsWith('/join')) return respond(f.join(path.split('/').at(-2)!));
    if (path === '/api/session-agenda') return route.fulfill({ json: { agendas: [] } });
    if (path === '/api/appointments') return respond(f.upcoming());
    if (path === '/api/live-sessions') {
      const body = request.postDataJSON();
      return respond(request.method() === 'PATCH' ? f.ready(body.sessionId) : f.start(body));
    }
    if (path === '/api/session-recording-settings') return route.fulfill({ json: { recording: { enabled: false, revision: 0 } } });
    return route.fulfill({ json: {} });
  });
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const waiting = async (f: Fixture) => (await (await f.upcoming()).json()).appointments[0]?.waiting;
const stopped = (page: Page) => page.evaluate(() => (window as unknown as MediaWindow).tracks.every(track => track.readyState === 'ended'));

async function playback(video: Locator) {
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !el.paused && el.videoWidth > 0 && el.currentTime > 0)).toBe(true);
  expect(await video.evaluate(async (el: HTMLVideoElement) => {
    const frame = () => new Promise<number>(resolve => el.requestVideoFrameCallback((_, info) => resolve(info.presentedFrames)));
    const first = await frame();
    return (await frame()) > first;
  })).toBe(true);
}

test('scheduled dashboard opens on the boundary, previews privately and connects only to the matching coach with mic muted', async ({ page, context }) => {
  const f = callFixture();
  f.clock.time = opensAt - 1;
  await install(context, f);
  await page.goto('/dashboard');
  await expect(page.getByText(/Next session/)).toBeVisible();
  await expect(button(page, 'Join')).toHaveCount(0);
  f.clock.time++;
  await expect(page.getByText(/go live when your coach starts/)).toBeVisible();
  await button(page, 'Join').tap();
  await playback(page.getByLabel('Private camera preview'));
  await button(page, 'Mic on').tap();
  await expect.poll(() => waiting(f)).toBe(1);
  expect(f.calls).toEqual([]);
  await page.screenshot({ path: 'test-results/scheduled-preview.png' });

  const coach = await context.newPage();
  await coach.goto('/?view=live-coach&scheduled&cockpit&dark');
  await expect(coach.getByText('Client waiting')).toBeVisible();
  await expect(button(coach, 'Start unscheduled call')).toBeVisible();
  await coach.screenshot({ path: 'test-results/scheduled-coach.png' });
  await f.start({ email: other });
  await f.start({ email });
  await page.waitForResponse(response => response.url().endsWith('/wait'));
  expect(await page.evaluate(() => (window as unknown as MediaWindow).liveHarness.meeting)).toBeNull();
  await coach.getByRole('button', { name: /Start .* appointment/ }).click();
  await expect(coach.getByRole('status').filter({ hasText: 'Client not here yet' })).toBeVisible();
  await playback(page.getByLabel('Self-view'));
  await playback(page.locator('video').first());
  await expect(button(page, 'Mic off')).toBeVisible();
  await expect(button(page, 'Camera on')).toBeVisible();
  expect(await page.evaluate(() => {
    const { liveHarness, tracks } = window as unknown as MediaWindow;
    const self = liveHarness.meeting!.self;
    return [tracks.includes(self.videoTrack!), self.audioTrack === undefined, tracks.find(t => t.kind === 'audio')?.readyState];
  })).toEqual([true, true, 'ended']);
  expect(f.calls.filter(c => c.startsWith('client:'))).toEqual(['client:room-3']);
  expect(await waiting(f)).toBe(0);
  await coach.evaluate(() => (window as unknown as MediaWindow).liveHarness.addClient());
  await expect(coach.getByRole('region', { name: "On the client's screen" })).toBeVisible();

  // Simulate autoplay denial, then verify real synthetic sound playback on tap.
  await page.evaluate(() => {
    const play = HTMLAudioElement.prototype.play;
    HTMLAudioElement.prototype.play = function () {
      HTMLAudioElement.prototype.play = play;
      return Promise.reject(new DOMException('Blocked', 'NotAllowedError'));
    };
    (window as unknown as MediaWindow).liveHarness.startClientAudio();
  });
  await button(page, 'Tap to turn on sound').tap();
  await expect.poll(() => page.locator('audio').evaluate((el: HTMLAudioElement) => !el.paused && el.currentTime > 0)).toBe(true);
  const indicator = page.getByRole('button', { name: /^Private clips/ });
  await expect(indicator).toHaveCount(0);
  for (const side of [coach, page]) await side.evaluate(() => (window as unknown as MediaWindow).liveHarness.connectClips());
  await button(coach, 'Enable clips').click();
  await expect(indicator).toHaveAccessibleName(/Silent video buffer on/);
  await page.locator('video').first().tap();
  await button(page, 'Leave').tap();
  await expect.poll(() => stopped(page)).toBe(true);
});

test('late arrival, failed auto-join and reconnect retain camera-off and use the original room', async ({ page, context }) => {
  const f = callFixture();
  f.clock.time = startsAt + 120;
  await install(context, f);
  await page.goto('/dashboard');
  await button(page, 'Join').tap();
  await playback(page.getByLabel('Private camera preview'));
  await button(page, 'Camera on').tap();
  await page.evaluate(() => { (window as unknown as MediaWindow).liveHarness.failJoin = true; });
  const { session } = await (await f.start()).json();
  await f.ready(session.id);
  await expect(page.getByRole('alert')).toContainText('Could not connect');
  expect(await stopped(page)).toBe(true);
  await button(page, 'Try joining again').tap();
  await playback(page.locator('video').first());
  await expect(button(page, 'Camera off')).toBeVisible();
  await expect(button(page, 'Mic on')).toBeVisible();
  await button(page, 'Mic on').tap();
  await expect(button(page, 'Mic off')).toBeVisible();
  await page.evaluate(() => (window as unknown as MediaWindow).liveHarness.meeting!.self.emit('roomLeft', { state: 'failed' }));
  await expect(page.getByRole('alert')).toContainText('connection dropped');
  await button(page, 'Try joining again').tap();
  await playback(page.locator('video').first());
  await expect(button(page, 'Camera off')).toBeVisible();
  await expect(button(page, 'Mic off')).toBeVisible();
  expect(f.calls.filter(c => c.startsWith('create:'))).toEqual(['create:false']);
  expect(f.calls.filter(c => c.startsWith('client:'))).toEqual(Array(3).fill('client:room-1'));
});

for (const ending of ['Leave', 'cancel', 'move', 'no-show'] as const) {
  test(`private preview releases the camera and microphone on ${ending}`, async ({ page, context }) => {
    const f = callFixture();
    if (ending === 'no-show') f.clock.time = endsAt - 4;
    await install(context, f);
    await page.goto('/dashboard');
    await button(page, 'Join').tap();
    await playback(page.getByLabel('Private camera preview'));
    await expect.poll(() => waiting(f)).toBe(1);
    if (ending === 'Leave') {
      await page.setViewportSize({ width: 844, height: 390 });
      await expect(button(page, 'Leave')).toBeInViewport({ ratio: 1 });
      await button(page, 'Leave').tap();
    } else {
      if (ending === 'cancel') f.sqlite.exec("UPDATE session_appointments SET revision = 2, status = 'cancelled'");
      if (ending === 'move') f.sqlite.exec('UPDATE session_appointments SET revision = 2, starts_at = starts_at + 60');
      if (ending === 'no-show') f.clock.time = endsAt;
      await expect(page.getByRole('alert')).toContainText('Waiting has ended');
    }
    await expect.poll(() => stopped(page)).toBe(true);
    await expect.poll(async () => !!await waiting(f)).toBe(false);
    expect(f.calls).toEqual([]);
  });
}

test('unscheduled calls still go from the dashboard banner to an explicit join', async ({ context, page }) => {
  const f = callFixture();
  await install(context, f);
  const coach = await context.newPage();
  await coach.goto('/?view=live-coach&scheduled&cockpit&dark');
  await button(coach, 'Start unscheduled call').click();
  await expect(coach.getByRole('status').filter({ hasText: 'Client not here yet' })).toBeVisible();
  await page.goto('/dashboard');
  await page.getByRole('link', { name: /Join live session/ }).click();
  await button(page, 'Join session').click();
  await playback(page.getByLabel('Self-view'));
  expect(f.calls).toEqual(['create:false', 'coach:room-1', 'client:room-1']);
});

test('denied permission offers retry and leaving during a delayed handoff prevents publication', async ({ context, page }) => {
  const f = callFixture();
  await install(context, f);
  const { session } = await (await f.start()).json();
  await f.ready(session.id);
  await page.goto('/dashboard');
  await page.evaluate(() => {
    const capture = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = async () => {
      navigator.mediaDevices.getUserMedia = capture;
      throw new DOMException('Denied', 'NotAllowedError');
    };
  });
  await button(page, 'Join').tap();
  await expect(page.getByRole('alert')).toContainText('Allow camera and microphone access');
  expect(await waiting(f)).toBe(0);
  const gate = Promise.withResolvers<void>();
  await page.route('**/live-sessions/wait', async route => {
    if (route.request().postDataJSON().action !== 'connect') return route.fallback();
    await gate.promise;
    return route.fulfill({ json: { ok: true } });
  });
  const connect = page.waitForRequest(request => request.url().endsWith('/wait') && request.postDataJSON().action === 'connect');
  await button(page, 'Try joining again').tap();
  await connect;
  await button(page, 'Leave').tap();
  gate.resolve();
  await expect.poll(() => stopped(page)).toBe(true);
  await expect.poll(() => waiting(f)).toBe(0);
  expect(await page.evaluate(() => {
    const self = (window as unknown as MediaWindow).liveHarness.meeting!.self;
    return Boolean(self.videoTrack || self.audioTrack);
  })).toBe(false);
});

test('a coach who disappears during handoff leaves the client private even if the server room is still active', async ({ context, page }) => {
  const f = callFixture();
  await install(context, f);
  const { session } = await (await f.start()).json();
  await f.ready(session.id);
  await page.route('**/live-sessions/wait', async route => {
    if (route.request().postDataJSON().action === 'connect') {
      await page.evaluate(() => (window as unknown as MediaWindow).liveHarness.removeClient());
    }
    return route.fallback();
  });
  await page.goto('/dashboard');
  await button(page, 'Join').tap();
  await expect(page.getByRole('alert')).toContainText('Could not confirm your coach');
  await expect(button(page, 'Try joining again')).toBeVisible();
  expect(await stopped(page)).toBe(true);
  expect(await waiting(f)).toBe(0);
});
