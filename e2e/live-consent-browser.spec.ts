import { expect, test, type Page } from '@playwright/test';

/**
 * Call recording and private clips stop when consent does, and both screens say what is running.
 * Real coach pane, client call screen and recorder, with a stand-in RealtimeKit.
 */
type Win = { liveHarness: { addClient(): void; connectClips(): void; startClientAudio(coach?: boolean): string } };
const EMAIL = 'browser.fixture@example.com';

/** A Coach OS server with one mutable preference. The start response keeps the revision it read. */
async function serve(page: Page, options: { startGate?: Promise<void>; revokeFails?: boolean; uploadFails?: boolean } = {}) {
  const state = { recording: { enabled: true, revision: 4, engine: 'workers-ai' }, writes: [] as string[] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') state.writes.push(path);
    if (path === '/api/session-agenda') return route.fulfill({ json: { agendas: [] } });
    if (path === '/api/library-exercise-index') return route.fulfill({ json: { version: 'v1', exercises: [] } });
    if (path === '/api/session-recording-settings') return route.fulfill({ json: { recording: state.recording, history: [] } });
    if (path === '/api/live-sessions') {
      const recording = { ...state.recording }; // Read before the slow part, as the real route does.
      await options.startGate;
      return route.fulfill({ json: { session: { id: 'live-0001', clientEmail: EMAIL, status: 'active', transcribeOnEnd: true, startedAt: 1, endedAt: null }, token: 'fixture', recording } });
    }
    if (path.endsWith('/revoke')) {
      if (options.revokeFails) return route.abort();
      return route.fulfill({ json: { ok: true, remoteRevoked: true, recording: state.recording } });
    }
    if (path === '/api/session-jobs' && options.uploadFails) return route.fulfill({ status: 503, json: { error: 'busy' } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/?view=live-coach');
  return state;
}
const withdraw = async (page: Page, state: Awaited<ReturnType<typeof serve>>, broadcast: boolean) => {
  state.recording = { ...state.recording, enabled: false, revision: 5 };
  if (broadcast) await page.evaluate(email => {
    const channel = new BroadcastChannel('coach-os-recording-consent');
    channel.postMessage({ email, enabled: false, revision: 5 });
    channel.close();
  }, EMAIL);
};
const live = async (page: Page) => {
  await expect(page.locator('.live-waiting')).toBeVisible();
  await page.evaluate(() => { const h = (window as unknown as Win).liveHarness; h.addClient(); h.startClientAudio(); h.startClientAudio(true); });
};
const revokes = (writes: string[]) => writes.filter(path => path.endsWith('/revoke')).length;
const uploads = (writes: string[]) => writes.filter(path => path === '/api/session-jobs').length;
const stored = (page: Page) => page.evaluate(() => new Promise<{ recordings: number; chunks: number }>((resolve, reject) => {
  const request = indexedDB.open('coach-os-live-audio', 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const tx = request.result.transaction(['recordings', 'chunks'], 'readonly');
    const a = tx.objectStore('recordings').count(), b = tx.objectStore('chunks').count();
    tx.oncomplete = () => { request.result.close(); resolve({ recordings: a.result, chunks: b.result }); };
  };
}));

async function startThenWithdrawWhileConnecting(page: Page) {
  let connect = () => {};
  const state = await serve(page, { startGate: new Promise<void>(resolve => { connect = resolve; }) });
  await page.getByRole('button', { name: /Start live session/ }).click();
  await expect(page.getByRole('button', { name: 'Connecting…' })).toBeVisible();
  await expect.poll(() => state.writes.length).toBe(1);
  await withdraw(page, state, true);
  await page.waitForTimeout(200);
  connect();
  await live(page);
  return state;
}

test('connecting: capture does not run after consent was turned off before the call connected', async ({ page }) => {
  const state = await startThenWithdrawWhileConnecting(page);
  await page.waitForTimeout(2000);
  const status = await page.locator('.live-status').innerText();
  await expect.poll(() => revokes(state.writes), { timeout: 15_000 }).toBe(1);
  await expect.poll(async () => (await stored(page)).recordings).toBe(0);
  expect(uploads(state.writes)).toBe(0);
  expect(status, 'two seconds into a call that started after consent was off').not.toMatch(/recording stereo/);
});

test('connecting then a quick End: Cloudflare is told not to transcribe', async ({ page }) => {
  const state = await startThenWithdrawWhileConnecting(page);
  await page.waitForTimeout(3000);
  await page.getByRole('button', { name: 'End session', exact: true }).click();
  await expect(page.getByText(/Session ended/)).toBeVisible();
  await page.waitForTimeout(1500);
  expect(uploads(state.writes)).toBe(0);
  expect(revokes(state.writes), 'revoke sent to Cloudflare').toBe(1);
});

test('withdrawn on another device just before End: Cloudflare is told not to transcribe', async ({ page }) => {
  const state = await serve(page);
  await page.getByRole('button', { name: /Start live session/ }).click();
  await live(page);
  await page.waitForTimeout(1500);
  await withdraw(page, state, false);
  await page.getByRole('button', { name: 'End session', exact: true }).click();
  await expect(page.getByText(/Session ended/)).toBeVisible();
  await page.waitForTimeout(1500);
  expect(uploads(state.writes)).toBe(0);
  expect(revokes(state.writes), 'revoke sent to Cloudflare').toBe(1);
});

test('a discard that never reached Coach OS is sent again after a reload', async ({ page }) => {
  const options = { revokeFails: true };
  const state = await serve(page, options);
  await page.getByRole('button', { name: /Start live session/ }).click();
  await live(page);
  await page.getByRole('button', { name: 'Discard this recording only' }).click();
  await expect(page.getByRole('button', { name: 'Retry Cloudflare revoke' })).toBeVisible();
  options.revokeFails = false;
  await page.reload();
  await expect(page.getByRole('button', { name: /Start live session/ })).toBeVisible();
  await expect.poll(() => revokes(state.writes)).toBe(2);
  await expect(page.getByText('Recording discarded. Future recording preference unchanged.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry Cloudflare revoke' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: /Start live session/ })).toBeVisible();
  await page.waitForTimeout(500);
  expect(revokes(state.writes), 'a confirmed discard is forgotten').toBe(2);
});

test('audio left by a failed upload is deleted when consent is turned off, without reopening the Cockpit', async ({ page }) => {
  const state = await serve(page, { uploadFails: true });
  await page.getByRole('button', { name: /Start live session/ }).click();
  await live(page);
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: 'End session', exact: true }).click();
  await expect(page.getByText(/Unsaved live audio/)).toBeVisible();
  await page.getByRole('button', { name: 'Open Build' }).click(); // Another mode of the same client.
  await withdraw(page, state, true);
  await page.waitForTimeout(3000);
  const whileAway = await stored(page);
  await page.getByRole('button', { name: 'Open Cockpit' }).click();
  await expect.poll(async () => (await stored(page)).recordings).toBe(0);
  expect(whileAway.recordings).toBe(0);
});

test('sleep: clips leave the tray once the promised ten minutes have passed on the wall clock', async ({ page, context }) => {
  const state = await serve(page);
  state.recording.enabled = false;
  await page.reload();
  await page.getByRole('button', { name: /Start live session/ }).click();
  await live(page);
  const client = await context.newPage();
  await client.route('**/api/communication/live-sessions/active', route => route.fulfill({ json: { session: { id: 'live-0001', startedAt: 1 }, configured: true } }));
  await client.route('**/api/communication/live-sessions/live-0001/join', route => route.fulfill({ json: { token: 'fixture' } }));
  await client.goto('/?view=live-client');
  await client.getByRole('button', { name: 'Join session' }).click();
  await expect(client.getByRole('button', { name: 'Leave' })).toBeVisible();
  for (const each of [page, client]) await each.evaluate(() => (window as unknown as Win).liveHarness.connectClips());
  await page.getByRole('button', { name: 'Enable clips', exact: true }).click();
  await expect(page.getByText('Silent buffer on')).toBeVisible();
  await page.waitForTimeout(500);
  await page.keyboard.press('v');
  await expect(page.getByText('1/12', { exact: true })).toBeVisible();
  await page.clock.install();
  await page.getByRole('button', { name: 'End session', exact: true }).click();
  const tray = page.getByRole('region', { name: 'Private clip review' });
  await expect(tray).toBeVisible();
  // A suspended machine: the wall clock moves on, pending timers do not.
  await page.clock.setSystemTime(Date.now() + 11 * 60_000);
  await page.waitForTimeout(3000);
  await expect(tray).toHaveCount(0);
});

type Live = {
  broadcasts: { type: string; payload: Record<string, unknown> }[];
  throwNext: number;
  addClient(): void;
  connectClips(): void;
  startClientAudio(coach?: boolean): string;
};
type LiveWin = { liveHarness: Live };
const recordingOn = { enabled: true, revision: 4, engine: 'workers-ai' };

async function coach(page: Page, options: { recording?: boolean; upload?: Promise<void> } = {}) {
  const recording = options.recording ? recordingOn : { enabled: false, revision: 1, engine: 'workers-ai' };
  const agenda = { agendaId: 'queue', clientEmail: 'browser.fixture@example.com', scheduledDate: '2026-12-07', revision: 1, status: 'active', items: [], liveNote: '', exercises: [] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session-agenda') return route.fulfill({ json: { agendas: [agenda] } });
    if (path === '/api/library-exercise-index') return route.fulfill({ json: { version: 'v1', exercises: [] } });
    if (path === '/api/session-recording-settings') return route.fulfill({ json: { recording } });
    if (path === '/api/live-sessions') return route.fulfill({ json: {
      session: { id: 'live-0001', clientEmail: 'browser.fixture@example.com', status: 'active', transcribeOnEnd: !!options.recording, startedAt: 1, endedAt: null },
      token: 'fixture', recording,
    } });
    if (path === '/api/session-jobs') {
      await options.upload;
      return route.fulfill({ json: { sessionId: 'archived', audioArchived: true } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto('/?view=live-coach');
}

async function start(page: Page) {
  await page.getByRole('button', { name: /Start live session/ }).click();
  await expect(page.locator('.live-waiting')).toBeVisible();
  await page.evaluate(() => (window as unknown as LiveWin).liveHarness.addClient());
  await expect(page.getByRole('region', { name: "On the client's screen" })).toBeVisible();
}

const dot = (client: Page) => client.getByRole('button', { name: /^Private clips/ });

async function pair(page: Page, client: Page) {
  await client.route('**/api/communication/live-sessions/active', route => route.fulfill({ json: { session: { id: 'live-0001', startedAt: 1 }, configured: true } }));
  await client.route('**/api/communication/live-sessions/live-0001/join', route => route.fulfill({ json: { token: 'fixture' } }));
  await client.goto('/?view=live-client');
  await client.getByRole('button', { name: 'Join session' }).click();
  await expect(client.getByRole('button', { name: 'Leave' })).toBeVisible();
  for (const each of [page, client]) await each.evaluate(() => (window as unknown as LiveWin).liveHarness.connectClips());
  await page.getByRole('button', { name: 'Enable clips', exact: true }).click();
  await expect(page.getByText('Silent buffer on')).toBeVisible();
  await expect(dot(client)).toHaveAccessibleName(/Silent video buffer on/);
}

test('the coach is not told recording is off while Cloudflare is still set to transcribe the call', async ({ page }) => {
  await page.addInitScript(() => {
    // Browser storage for the local copy is unavailable (full disk, blocked site data).
    IDBFactory.prototype.open = () => { throw new DOMException('Storage unavailable', 'QuotaExceededError'); };
  });
  const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') writes.push(new URL(request.url()).pathname); });
  await coach(page, { recording: true });
  await start(page);
  await expect(page.getByText(/local audio archive could not start/)).toBeVisible();
  // Still opted in: nothing revoked it, and the discard controls remain.
  await expect(page.getByRole('button', { name: 'Discard this recording only' })).toBeVisible();
  const heading = await page.getByRole('heading', { name: /Live session/ }).first().innerText();
  const status = await page.locator('.live-status').innerText();
  // The call was opened with transcribeOnEnd and no revoke was sent, so its transcript will be ingested.
  expect(writes).toEqual(['/api/live-sessions']);
  expect.soft(heading).not.toMatch(/Audio recording:\s*Off/);
  expect.soft(status).not.toMatch(/recording stopped/);
});

test('the client is told a set is recording even when the first notice hits the send limit', async ({ page, context }) => {
  await coach(page);
  await start(page);
  const client = await context.newPage();
  await pair(page, client);
  await client.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { seen: string[] }).seen = seen;
    const read = () => { const label = document.querySelector('button[aria-label^="Private clips"]')?.getAttribute('aria-label'); if (label && seen.at(-1) !== label) seen.push(label); };
    new MutationObserver(read).observe(document.body, { subtree: true, childList: true, attributes: true });
    read();
  });
  // The SDK's own limiter: a fixed window of five sends a second, then a synchronous throw.
  await page.evaluate(() => {
    const participants = (window as unknown as { liveHarness: { meeting: { participants: { broadcastMessage(type: string, payload: unknown): Promise<void> } } } }).liveHarness.meeting.participants;
    const send = participants.broadcastMessage.bind(participants);
    let count = 0, since = Date.now();
    participants.broadcastMessage = (type, payload) => {
      const now = Date.now();
      if (now - since > 1000) { since = now; count = 0; }
      if (count >= 5) throw new Error('Method rate limit 5 invocations/1sec exceeded');
      count += 1;
      return send(type, payload);
    };
  });
  const pings = () => page.evaluate(() => (window as unknown as LiveWin).liveHarness.broadcasts.filter(b => b.type === 'private-clips' && b.payload.action === 'buffer').length);
  const before = await pings();
  await expect.poll(pings, { intervals: [20] }).toBeGreaterThan(before);
  // Five quick reps, then a set.
  for (let rep = 0; rep < 5; rep += 1) await page.keyboard.press('Space');
  await page.keyboard.press('r');
  await expect(page.getByText('Recording silent set')).toBeVisible();
  await page.waitForTimeout(1300);
  await page.keyboard.press('r');
  await expect(page.getByText('1/12', { exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  const seen = await client.evaluate(() => (window as unknown as { seen: string[] }).seen);
  expect(seen.join('\n')).toContain('Recording your set without sound');
});

for (const minutes of [0, 4]) {
  test(`clips can be reviewed after End when the audio upload takes ${minutes} minutes`, async ({ page, context }) => {
    let finish = () => {};
    const upload = new Promise<void>(resolve => { finish = resolve; });
    await coach(page, { recording: true, upload });
    await start(page);
    await page.evaluate(() => {
      (window as unknown as LiveWin).liveHarness.startClientAudio();
      (window as unknown as LiveWin).liveHarness.startClientAudio(true);
    });
    const client = await context.newPage();
    await pair(page, client);
    await page.waitForTimeout(500);
    await page.keyboard.press('v');
    await expect(page.getByText('1/12', { exact: true })).toBeVisible();
    await page.clock.install();
    await page.getByRole('button', { name: 'End session', exact: true }).click();
    await expect(page.getByText(/Archiving stereo audio/)).toBeVisible();
    await expect(dot(client)).toHaveCount(0);
    const tray = page.getByRole('region', { name: 'Private clip review' });
    if (!minutes) finish(); // Control: with a quick upload the tray opens.
    else {
      // The ten minutes promised to the client are already running.
      await page.clock.fastForward(minutes * 60_000);
      await expect(page.getByText(/Archiving stereo audio/)).toBeVisible();
    }
    try {
      await expect(tray, 'review tray open').toBeVisible();
    } finally { finish(); }
  });
}
