import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('production separates exact Media Asset reuse from weak duplicate evidence', async ({ request }) => {
  const exact = {
    stableId: 'media-asset:e2e-remote-exact',
    providerAssetId: 'e2e-remote-exact',
    title: 'Existing exact split squat',
    originalFilename: 'split-squat.png',
    sizeBytes: 2048,
    contentFingerprint: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  };
  const weak = {
    stableId: 'media-asset:e2e-remote-weak',
    providerAssetId: 'e2e-remote-weak',
    title: 'Possible split squat copy',
    originalFilename: 'split-squat.png',
    sizeBytes: 2048,
  };
  const different = {
    stableId: 'media-asset:e2e-remote-different',
    providerAssetId: 'e2e-remote-different',
    title: 'Known different split squat',
    originalFilename: 'split-squat.png',
    sizeBytes: 2048,
    contentFingerprint: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  };
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: exact })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: weak })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: different })).status()).toBe(200);

  const endpoint = 'http://127.0.0.1:4321/api/admin/media/reuse-candidates';
  const evidence = {
    provider: 'cloudflare-images',
    mediaType: 'image',
    filename: 'split-squat.png',
    sizeBytes: 2048,
    durationSeconds: null,
    contentFingerprint: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  };
  expect((await request.post(endpoint, { data: evidence })).status()).toBe(401);

  const response = await request.post(endpoint, { headers: serviceHeaders, data: evidence });
  expect(response.status()).toBe(200);
  await expect(response.json()).resolves.toEqual({
    exactMatches: [{
      stableId: exact.stableId,
      title: exact.title,
      provider: 'cloudflare-images',
      providerAssetId: exact.providerAssetId,
      mediaType: 'image',
      filename: exact.originalFilename,
      sizeBytes: 2048,
      durationSeconds: null,
      evidence: ['content fingerprint'],
    }],
    possibleMatches: [{
      stableId: weak.stableId,
      title: weak.title,
      provider: 'cloudflare-images',
      providerAssetId: weak.providerAssetId,
      mediaType: 'image',
      filename: weak.originalFilename,
      sizeBytes: 2048,
      durationSeconds: null,
      evidence: ['filename', 'size'],
    }],
  });

  const weakOnly = await request.post(endpoint, {
    headers: serviceHeaders,
    data: { ...evidence, contentFingerprint: null },
  });
  expect(weakOnly.status()).toBe(200);
  const weakPayload = await weakOnly.json() as { exactMatches: unknown[]; possibleMatches: Array<{ stableId: string }> };
  expect(weakPayload.exactMatches).toEqual([]);
  expect(weakPayload.possibleMatches.map((candidate) => candidate.stableId)).toEqual([
    exact.stableId,
    different.stableId,
    weak.stableId,
  ]);
});

test('production audits and replays a rejected remote import without retaining credentials', async ({ request }) => {
  const endpoint = 'http://127.0.0.1:4321/api/admin/media/imports';
  const input = {
    commandKey: 'command:e2e-import-remote-rejected',
    sourceUrl: 'https://cdn.example.com/exercises/private.png?token=do-not-retain',
    permissionConfirmed: true,
    confirmedSeparateCopy: false,
    title: 'Rejected private source',
    description: null,
    sourceNote: null,
  };

  const rejected = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(rejected.status()).toBe(400);
  await expect(rejected.json()).resolves.toEqual({
    error: 'Credential-bearing remote URLs are not allowed',
    recordedOutcome: false,
  });

  const replay = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(replay.status()).toBe(400);
  await expect(replay.json()).resolves.toEqual({
    error: 'Credential-bearing remote URLs are not allowed',
    recordedOutcome: true,
  });

  const action = await request.get(`http://127.0.0.1:4321/test/media-action/${encodeURIComponent(input.commandKey)}`);
  expect(action.status()).toBe(200);
  const recorded = await action.json() as { status: string; beforeJson: string };
  expect(recorded.status).toBe('failed');
  expect(recorded.beforeJson).not.toContain('do-not-retain');
});

test('production imports a private remote image idempotently and retains a confirmed separate copy', async ({ request }) => {
  const endpoint = 'http://127.0.0.1:4321/api/admin/media/imports';
  const input = {
    commandKey: 'command:e2e-import-remote-image',
    sourceUrl: 'https://cdn.example.com/exercises/remote-split-squat.png',
    permissionConfirmed: true,
    confirmedSeparateCopy: false,
    title: 'Remote split squat image',
    description: 'Copied from an approved coaching source.',
    sourceNote: 'Permission confirmed for Coach OS.',
  };
  expect((await request.post(endpoint, { data: input })).status()).toBe(401);

  const created = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(created.status()).toBe(201);
  const first = await created.json() as {
    reservation: { id: string; stableId: string; status: string };
    asset: { stableId: string; accessPolicy: string; managementStatus: string; contentFingerprint: string };
    recordedOutcome: boolean;
  };
  expect(first).toMatchObject({
    reservation: { stableId: first.asset.stableId, status: 'verified' },
    asset: { accessPolicy: 'private', managementStatus: 'managed' },
    recordedOutcome: false,
  });
  expect(first.asset.contentFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);

  const mutationsAfterCreate = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  const replay = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({
    reservation: { id: first.reservation.id, stableId: first.asset.stableId, status: 'verified' },
    asset: { stableId: first.asset.stableId },
    recordedOutcome: true,
  });
  const mutationsAfterReplay = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  expect(mutationsAfterReplay).toEqual(mutationsAfterCreate);

  const duplicate = await request.post(endpoint, {
    headers: serviceHeaders,
    data: { ...input, commandKey: 'command:e2e-import-remote-image-duplicate' },
  });
  expect(duplicate.status()).toBe(409);
  await expect(duplicate.json()).resolves.toMatchObject({
    error: 'An exact Managed Media Asset already contains this content',
    reuseCandidates: { exactMatches: [{ stableId: first.asset.stableId }] },
  });

  const retained = await request.post(endpoint, {
    headers: serviceHeaders,
    data: {
      ...input,
      commandKey: 'command:e2e-import-remote-image-separate',
      confirmedSeparateCopy: true,
      title: 'Remote split squat image — separate lifecycle',
    },
  });
  expect(retained.status()).toBe(201);
  const second = await retained.json() as { asset: { stableId: string; contentFingerprint: string } };
  expect(second.asset.stableId).not.toBe(first.asset.stableId);
  expect(second.asset.contentFingerprint).toBe(first.asset.contentFingerprint);

  const history = await request.get(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(first.asset.stableId)}/actions`, {
    headers: serviceHeaders,
  });
  await expect(history.json()).resolves.toMatchObject({
    actions: [expect.objectContaining({ actionType: 'import-remote-image', status: 'succeeded' })],
  });
});

test('production imports a remote Stream video through reservation and verified processing', async ({ request }) => {
  const endpoint = 'http://127.0.0.1:4321/api/admin/media/imports';
  const input = {
    commandKey: 'command:e2e-import-remote-stream',
    sourceUrl: 'https://cdn.example.com/exercises/remote-cable-row.mp4',
    permissionConfirmed: true,
    confirmedSeparateCopy: false,
    title: 'Remote cable row video',
    description: null,
    sourceNote: 'Coach owns the source recording.',
  };
  const created = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(created.status()).toBe(202);
  const first = await created.json() as {
    reservation: { id: string; stableId: string; providerAssetId: string; status: string };
    processingState: string;
    recordedOutcome: boolean;
  };
  expect(first).toMatchObject({
    reservation: { status: 'processing' },
    processingState: 'processing',
    recordedOutcome: false,
  });

  const mutationsAfterCreate = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  const replay = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({
    reservation: { id: first.reservation.id, providerAssetId: first.reservation.providerAssetId, status: 'processing' },
    processingState: 'processing',
    recordedOutcome: true,
  });
  const mutationsAfterReplay = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  expect(mutationsAfterReplay).toEqual(mutationsAfterCreate);

  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(first.reservation.providerAssetId)}`)).status()).toBe(200);
  const reconciled = await request.post(
    `http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(first.reservation.id)}/reconcile`,
    { headers: serviceHeaders, data: { commandKey: 'command:e2e-reconcile-remote-stream' } },
  );
  expect(reconciled.status()).toBe(200);
  await expect(reconciled.json()).resolves.toMatchObject({
    processingState: 'ready',
    asset: {
      stableId: first.reservation.stableId,
      accessPolicy: 'private',
      managementStatus: 'managed',
      contentFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    },
  });

  const duplicate = await request.post(endpoint, {
    headers: serviceHeaders,
    data: { ...input, commandKey: 'command:e2e-import-remote-stream-duplicate' },
  });
  expect(duplicate.status()).toBe(409);
  await expect(duplicate.json()).resolves.toMatchObject({
    error: 'An exact Managed Media Asset already contains this content',
    reuseCandidates: { exactMatches: [{ stableId: first.reservation.stableId }] },
  });
});

test('Coach OS offers reuse instead of silently importing duplicate remote media', async ({ page }) => {
  await page.goto('/media');
  await page.getByRole('button', { name: 'Import from URL' }).click();
  await page.getByLabel('Remote media URL').fill('https://cdn.example.com/exercises/remote-split-squat.png');
  await page.getByLabel('Remote import title').fill('Duplicate remote split squat');
  await page.getByLabel('I confirm I have permission to copy this media').check();
  await page.getByRole('button', { name: 'Check and import' }).click();

  const importer = page.getByLabel('Import remote media');
  await expect(importer.getByRole('heading', { name: 'Exact Media Asset match found' })).toBeVisible();
  await expect(importer.getByText('Remote split squat image', { exact: true })).toBeVisible();
  await expect(importer.getByRole('button', { name: 'Import as a separate copy' })).toBeVisible();
  await importer.getByRole('button', { name: 'Reuse Remote split squat image', exact: true }).click();

  await expect(importer.getByRole('status')).toContainText('No new provider asset was created');
  await expect(page.getByRole('article', { name: /Remote split squat image Media Asset/ }).first()).toBeVisible();
});
