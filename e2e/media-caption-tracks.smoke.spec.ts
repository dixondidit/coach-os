import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('production generates an English Caption Track idempotently and exposes its processing state', async ({ request }) => {
  const stableId = 'media-asset:e2e-caption-generation';
  const providerAssetId = 'stream-e2e-caption-generation';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      provider: 'cloudflare-stream',
      providerAssetId,
      mediaType: 'video',
      title: 'Caption generation demo',
      durationSeconds: 30,
      providerDiscoverable: true,
    },
  })).status()).toBe(200);

  const endpoint = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/captions/generate`;
  const input = { commandKey: 'command:e2e-generate-english-captions', language: 'en', confirmedCostAndAccuracy: true };
  expect((await request.post(endpoint, { data: input })).status()).toBe(401);

  const generated = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(generated.status()).toBe(202);
  await expect(generated.json()).resolves.toMatchObject({
    track: { language: 'en', label: 'English', origin: 'generated', status: 'processing' },
    recordedOutcome: false,
  });

  const replay = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({
    track: { language: 'en', origin: 'generated', status: 'processing' },
    recordedOutcome: true,
  });

  const tracks = await request.get(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/captions`, { headers: serviceHeaders });
  expect(tracks.status()).toBe(200);
  await expect(tracks.json()).resolves.toMatchObject({
    containsSpokenInstruction: true,
    tracks: [{ language: 'en', origin: 'generated', status: 'processing' }],
    issues: [{ id: 'missing-ready-caption', label: 'Missing Ready Caption Track' }],
  });
});

test('production replaces, inspects, and explicitly deletes a supplied WebVTT Caption Track', async ({ request }) => {
  const stableId = 'media-asset:e2e-supplied-caption';
  const providerAssetId = 'stream-e2e-supplied-caption';
  await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, provider: 'cloudflare-stream', providerAssetId, mediaType: 'video', title: 'Supplied caption demo', durationSeconds: 20, providerDiscoverable: true },
  });
  const base = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/captions`;
  const vtt = 'WEBVTT\n\n00:00.000 --> 00:01.500\nBrace your core.';

  const uploaded = await request.put(`${base}/en`, {
    headers: serviceHeaders,
    multipart: {
      commandKey: 'command:e2e-upload-english-caption',
      file: { name: 'supplied-caption.en.vtt', mimeType: 'text/vtt', buffer: Buffer.from(vtt) },
    },
  });
  expect(uploaded.status()).toBe(200);
  await expect(uploaded.json()).resolves.toMatchObject({
    track: { language: 'en', label: 'English', origin: 'supplied', status: 'ready' },
    state: { issues: [] },
    recordedOutcome: false,
  });

  const inspected = await request.get(`${base}/en/vtt`, { headers: serviceHeaders });
  expect(inspected.status()).toBe(200);
  expect(inspected.headers()['content-type']).toContain('text/vtt');
  expect(await inspected.text()).toBe(vtt);

  const deleted = await request.delete(`${base}/en`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-delete-english-caption', confirmedDelete: true },
  });
  expect(deleted.status()).toBe(200);
  await expect(deleted.json()).resolves.toMatchObject({
    deletedLanguage: 'en',
    state: { tracks: [], issues: [{ id: 'missing-ready-caption' }] },
    recordedOutcome: false,
  });

  const replay = await request.delete(`${base}/en`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-delete-english-caption', confirmedDelete: true },
  });
  await expect(replay.json()).resolves.toMatchObject({ deletedLanguage: 'en', recordedOutcome: true });
});

test('production refreshes provider Caption Track status and clears the derived Media Issue', async ({ request }) => {
  const stableId = 'media-asset:e2e-caption-refresh';
  const providerAssetId = 'stream-e2e-caption-refresh';
  await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, provider: 'cloudflare-stream', providerAssetId, mediaType: 'video', title: 'Caption refresh demo', durationSeconds: 25, providerDiscoverable: true },
  });
  const base = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/captions`;
  await request.post(`${base}/generate`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-caption-refresh-generate', language: 'en', confirmedCostAndAccuracy: true },
  });
  await request.post(`http://127.0.0.1:4321/test/caption-ready/${encodeURIComponent(providerAssetId)}/en`);

  const refreshed = await request.post(`${base}/refresh`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-refresh-caption-tracks' },
  });
  expect(refreshed.status()).toBe(200);
  await expect(refreshed.json()).resolves.toMatchObject({
    state: {
      tracks: [{ language: 'en', origin: 'generated', status: 'ready' }],
      issues: [],
    },
    recordedOutcome: false,
  });

  const replay = await request.post(`${base}/refresh`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-refresh-caption-tracks' },
  });
  await expect(replay.json()).resolves.toMatchObject({ recordedOutcome: true, state: { issues: [] } });
});

test('production batch generation requires confirmation and returns independent per-asset outcomes', async ({ request }) => {
  const assets = [
    { stableId: 'media-asset:e2e-caption-batch-success', providerAssetId: 'stream-e2e-caption-batch-success', title: 'Batch success video' },
    { stableId: 'media-asset:e2e-caption-batch-failure', providerAssetId: 'stream-e2e-caption-batch-failure', title: 'Batch failure video' },
  ];
  for (const asset of assets) {
    await request.post('http://127.0.0.1:4321/test/media-asset', {
      data: { ...asset, provider: 'cloudflare-stream', mediaType: 'video', durationSeconds: 30, providerDiscoverable: true },
    });
  }
  await request.post(`http://127.0.0.1:4321/test/fail-caption-generation/${encodeURIComponent(assets[1].providerAssetId)}`);
  const endpoint = 'http://127.0.0.1:4321/api/admin/media/captions/generate-batch';
  const items = assets.map((asset, index) => ({ stableId: asset.stableId, commandKey: `command:e2e-caption-batch-${index + 1}` }));

  const unconfirmed = await request.post(endpoint, { headers: serviceHeaders, data: { language: 'en', confirmedCostAndAccuracy: false, items } });
  expect(unconfirmed.status()).toBe(400);

  const response = await request.post(endpoint, {
    headers: serviceHeaders,
    data: { language: 'en', confirmedCostAndAccuracy: true, items },
  });
  expect(response.status()).toBe(207);
  await expect(response.json()).resolves.toMatchObject({
    outcomes: [
      { stableId: assets[0].stableId, status: 'succeeded', track: { language: 'en', origin: 'generated', status: 'processing' }, recordedOutcome: false },
      { stableId: assets[1].stableId, status: 'failed', error: 'E2E caption generation failed', recordedOutcome: true },
    ],
  });
});

test('production refresh reconciles an accepted indeterminate generation into its original audit outcome', async ({ request }) => {
  const stableId = 'media-asset:e2e-caption-indeterminate-accepted';
  const providerAssetId = 'stream-e2e-caption-indeterminate-accepted';
  await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, provider: 'cloudflare-stream', providerAssetId, mediaType: 'video', title: 'Accepted uncertain captions', durationSeconds: 30, providerDiscoverable: true },
  });
  await request.post(`http://127.0.0.1:4321/test/accepted-indeterminate-caption-generation/${encodeURIComponent(providerAssetId)}`);
  const commandKey = 'command:e2e-caption-indeterminate-accepted';
  const batchEndpoint = 'http://127.0.0.1:4321/api/admin/media/captions/generate-batch';
  const batchInput = { language: 'en', confirmedCostAndAccuracy: true, items: [{ stableId, commandKey }] };

  const uncertain = await request.post(batchEndpoint, { headers: serviceHeaders, data: batchInput });
  expect(uncertain.status()).toBe(207);
  await expect(uncertain.json()).resolves.toMatchObject({ outcomes: [{ stableId, status: 'indeterminate', recordedOutcome: true }] });

  const refreshed = await request.post(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/captions/refresh`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-accepted-caption' },
  });
  expect(refreshed.status()).toBe(200);
  await expect(refreshed.json()).resolves.toMatchObject({
    state: { tracks: [{ language: 'en', status: 'processing' }] },
    reconciledCommands: [{ commandKey, outcome: 'succeeded' }],
  });

  const replay = await request.post(batchEndpoint, { headers: serviceHeaders, data: batchInput });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({ outcomes: [{ stableId, status: 'succeeded', recordedOutcome: true }] });
});

test('Coach OS manages shared Caption Tracks without confusing them with Exercise captions', async ({ page, request }) => {
  const stableId = 'media-asset:e2e-caption-ui';
  await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, provider: 'cloudflare-stream', providerAssetId: 'stream-e2e-caption-ui', mediaType: 'video', title: 'Caption UI demo', durationSeconds: 30, providerDiscoverable: true },
  });
  await page.goto('/media?q=Caption%20UI%20demo');
  const asset = page.getByRole('article', { name: 'Caption UI demo Media Asset' });
  await expect(asset).toContainText('Missing Ready Caption Track');

  await asset.getByRole('button', { name: 'Manage Caption Tracks' }).click();
  const manager = page.getByRole('dialog', { name: 'Manage Caption Tracks for Caption UI demo' });
  await expect(manager.getByText('Asset Caption Tracks')).toBeVisible();
  await expect(manager.getByText('No Caption Tracks')).toBeVisible();
  await manager.getByRole('button', { name: 'Generate English captions' }).click();
  await manager.getByLabel('I understand generation may incur costs and generated captions require accuracy review').check();
  await manager.getByRole('button', { name: 'Confirm English generation' }).click();
  await expect(manager.getByText('English', { exact: true })).toBeVisible();
  await expect(manager.getByText('Generated', { exact: true })).toBeVisible();
  await expect(manager.getByText('Processing', { exact: true })).toBeVisible();
  await expect(manager.getByText('Generated captions require review before relying on them.')).toBeVisible();
  await manager.getByRole('button', { name: 'Close' }).click();
  await asset.getByRole('button', { name: 'Manage information' }).click();
  const information = page.getByRole('dialog', { name: 'Manage Caption UI demo' });
  await information.getByLabel('Contains spoken instruction').uncheck();
  await information.getByRole('button', { name: 'Save information' }).click();
  await expect(asset).not.toContainText('Missing Ready Caption Track');

  await asset.getByRole('button', { name: 'Manage information' }).click();
  const restoredInformation = page.getByRole('dialog', { name: 'Manage Caption UI demo' });
  await restoredInformation.getByLabel('Contains spoken instruction').check();
  await restoredInformation.getByRole('button', { name: 'Save information' }).click();
  await expect(asset).toContainText('Missing Ready Caption Track');
});

test('Coach OS sends only a reviewed, explicitly confirmed Caption Track batch', async ({ page, request }) => {
  for (const suffix of ['one', 'two']) {
    await request.post('http://127.0.0.1:4321/test/media-asset', {
      data: { stableId: `media-asset:e2e-caption-ui-batch-${suffix}`, provider: 'cloudflare-stream', providerAssetId: `stream-e2e-caption-ui-batch-${suffix}`, mediaType: 'video', title: `Caption batch UI ${suffix}`, durationSeconds: 30, providerDiscoverable: true },
    });
  }
  await page.goto('/media?q=Caption%20batch%20UI');
  await page.getByLabel('Review Caption batch UI one for caption generation').check();
  await page.getByLabel('Review Caption batch UI two for caption generation').check();
  await page.getByRole('button', { name: 'Generate captions for reviewed batch (2)' }).click();
  let dialog = page.getByRole('dialog', { name: 'Confirm Caption Track batch generation' });
  await expect(dialog.getByText('2 ready Stream assets')).toBeVisible();
  await dialog.getByLabel('I understand generation may incur costs and generated captions require accuracy review').check();
  await expect(dialog.getByRole('button', { name: 'Generate English captions for batch' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'Generate captions for reviewed batch (2)' }).click();
  dialog = page.getByRole('dialog', { name: 'Confirm Caption Track batch generation' });
  await expect(dialog.getByLabel('I understand generation may incur costs and generated captions require accuracy review')).not.toBeChecked();
  await expect(dialog.getByRole('button', { name: 'Generate English captions for batch' })).toBeDisabled();
  await dialog.getByLabel('I understand generation may incur costs and generated captions require accuracy review').check();
  await dialog.getByRole('button', { name: 'Generate English captions for batch' }).click();
  await expect(page.getByText('2 caption requests succeeded')).toBeVisible();
});

test('Coach OS identifies failed batch assets and lets the coach retry with a fresh command', async ({ page, request }) => {
  const stableId = 'media-asset:e2e-caption-ui-batch-retry';
  const providerAssetId = 'stream-e2e-caption-ui-batch-retry';
  await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, provider: 'cloudflare-stream', providerAssetId, mediaType: 'video', title: 'Caption batch retry UI', durationSeconds: 30, providerDiscoverable: true },
  });
  await request.post(`http://127.0.0.1:4321/test/fail-caption-generation/${encodeURIComponent(providerAssetId)}`);

  await page.goto('/media?q=Caption%20batch%20retry%20UI');
  await page.getByLabel('Review Caption batch retry UI for caption generation').check();
  await page.getByRole('button', { name: 'Generate captions for reviewed batch (1)' }).click();
  let dialog = page.getByRole('dialog', { name: 'Confirm Caption Track batch generation' });
  await dialog.getByLabel('I understand generation may incur costs and generated captions require accuracy review').check();
  await dialog.getByRole('button', { name: 'Generate English captions for batch' }).click();

  const outcome = page.getByRole('status', { name: 'Caption batch outcomes' });
  await expect(outcome).toContainText('Caption batch retry UI');
  await expect(outcome).toContainText('E2E caption generation failed');
  await expect(page.getByRole('button', { name: 'Generate captions for reviewed batch (1)' })).toBeEnabled();

  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await expect(page.getByRole('button', { name: 'Generate captions for reviewed batch (1)' })).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/media-catalogue') && response.url().includes('refresh=1')),
    page.getByRole('button', { name: 'Refresh catalogue' }).click(),
  ]);
  await page.getByLabel('Review Caption batch retry UI for caption generation').check();
  await expect(page.getByRole('button', { name: 'Generate captions for reviewed batch (1)' })).toBeEnabled();

  await page.getByRole('button', { name: 'Generate captions for reviewed batch (1)' }).click();
  dialog = page.getByRole('dialog', { name: 'Confirm Caption Track batch generation' });
  await dialog.getByLabel('I understand generation may incur costs and generated captions require accuracy review').check();
  await dialog.getByRole('button', { name: 'Generate English captions for batch' }).click();
  await expect(outcome).toContainText('Caption batch retry UI · succeeded');
});

test('Coach OS preserves an indeterminate batch command and requires provider reconciliation', async ({ page, request }) => {
  const stableId = 'media-asset:e2e-caption-ui-batch-indeterminate';
  const providerAssetId = 'stream-e2e-caption-ui-batch-indeterminate';
  await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, provider: 'cloudflare-stream', providerAssetId, mediaType: 'video', title: 'Caption batch uncertain UI', durationSeconds: 30, providerDiscoverable: true },
  });
  await request.post(`http://127.0.0.1:4321/test/indeterminate-caption-generation/${encodeURIComponent(providerAssetId)}`);

  await page.goto('/media?q=Caption%20batch%20uncertain%20UI');
  await page.getByLabel('Review Caption batch uncertain UI for caption generation').check();
  await page.getByRole('button', { name: 'Generate captions for reviewed batch (1)' }).click();
  const dialog = page.getByRole('dialog', { name: 'Confirm Caption Track batch generation' });
  await dialog.getByLabel('I understand generation may incur costs and generated captions require accuracy review').check();
  await dialog.getByRole('button', { name: 'Generate English captions for batch' }).click();

  const outcome = page.getByRole('status', { name: 'Caption batch outcomes' });
  await expect(outcome).toContainText('Caption batch uncertain UI · indeterminate');
  await expect(outcome).toContainText('Refresh Caption Tracks before retrying');
  await expect(page.getByRole('button', { name: 'Generate captions for reviewed batch (0)' })).toBeDisabled();
  expect(await page.evaluate((key) => sessionStorage.getItem(key), `coach-os-caption-batch:${stableId}:en`)).not.toBeNull();

  const asset = page.getByRole('article', { name: 'Caption batch uncertain UI Media Asset' });
  await asset.getByRole('button', { name: 'Manage Caption Tracks' }).click();
  const manager = page.getByRole('dialog', { name: 'Manage Caption Tracks for Caption batch uncertain UI' });
  await Promise.all([
    page.waitForResponse((response) => response.url().includes(`/api/media-assets/${encodeURIComponent(stableId)}/captions/refresh`) && response.request().method() === 'POST'),
    manager.getByRole('button', { name: 'Refresh track status' }).click(),
  ]);
  await expect(manager.getByText('No Caption Tracks')).toBeVisible();
  expect(await page.evaluate((key) => sessionStorage.getItem(key), `coach-os-caption-batch:${stableId}:en`)).toBeNull();
  await expect(outcome).toContainText('Caption batch uncertain UI · failed');
  await manager.getByRole('button', { name: 'Close' }).click();

  await expect(page.getByLabel('Review Caption batch uncertain UI for caption generation')).toBeChecked();
  await page.getByRole('button', { name: 'Generate captions for reviewed batch (1)' }).click();
  const retryDialog = page.getByRole('dialog', { name: 'Confirm Caption Track batch generation' });
  await retryDialog.getByLabel('I understand generation may incur costs and generated captions require accuracy review').check();
  await retryDialog.getByRole('button', { name: 'Generate English captions for batch' }).click();
  await expect(outcome).toContainText('Caption batch uncertain UI · succeeded');
});
