import { expect, test } from '@playwright/test';
import { createHmac } from 'node:crypto';
import { serviceIdentity } from './support/service-identity';
import { registerClientFixture, savePlanFixture } from './support/plan-fixture';
import { publishedDay } from './support/published-plan';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('production reserves one private two-hour TUS Stream upload idempotently with preflight limits', async ({ request }) => {
  const endpoint = 'http://127.0.0.1:4321/api/admin/media/stream/reservations';
  const input = {
    commandKey: 'command:e2e-reserve-private-stream',
    filename: 'front-squat.mp4',
    contentType: 'video/mp4',
    sizeBytes: 1_500_000,
    durationSeconds: 42.5,
    title: 'Front squat demo',
    description: 'Front view from the studio.',
    sourceNote: 'Coach OS Stream upload.',
  };

  expect((await request.post(endpoint, { data: input })).status()).toBe(401);
  expect((await request.post('http://127.0.0.1:4323/api/admin/media/stream/reservations', { data: input })).status()).toBe(403);

  const before = Math.floor(Date.now() / 1000);
  const created = await request.post(endpoint, { headers: serviceHeaders, data: input });
  const createdText = await created.text();
  expect(created.status(), createdText).toBe(201);
  const body = JSON.parse(createdText) as {
    reservation: { id: string; stableId: string; providerAssetId: string; status: string; uploadUrlExpiresAt: number; expectedDurationSeconds: number };
    uploadUrl: string;
    recordedOutcome: boolean;
  };
  expect(body).toMatchObject({
    reservation: {
      id: expect.stringMatching(/^media-upload-reservation:/),
      stableId: expect.stringMatching(/^media-asset:/),
      providerAssetId: expect.stringMatching(/^stream-/),
      status: 'uploading',
      expectedDurationSeconds: input.durationSeconds,
    },
    uploadUrl: expect.stringContaining('/test/cloudflare/stream-upload/'),
    recordedOutcome: false,
  });
  expect(body.reservation.uploadUrlExpiresAt).toBeGreaterThanOrEqual(before + 2 * 60 * 60 - 2);
  expect(body.reservation.uploadUrlExpiresAt).toBeLessThanOrEqual(before + 2 * 60 * 60 + 5);

  const replay = await request.post(endpoint, { headers: serviceHeaders, data: input });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({
    reservation: { id: body.reservation.id, stableId: body.reservation.stableId, providerAssetId: body.reservation.providerAssetId },
    recordedOutcome: true,
    resumeRequired: true,
  });

  const oversized = await request.post(endpoint, {
    headers: serviceHeaders,
    data: { ...input, commandKey: 'command:e2e-oversized-stream', sizeBytes: 2 * 1024 * 1024 * 1024 + 1 },
  });
  expect(oversized.status()).toBe(413);
  await expect(oversized.json()).resolves.toMatchObject({ error: 'Videos must be 2 GB or smaller', recordedOutcome: true });

  const tooLong = await request.post(endpoint, {
    headers: serviceHeaders,
    data: { ...input, commandKey: 'command:e2e-too-long-stream', durationSeconds: 600.01 },
  });
  expect(tooLong.status()).toBe(422);
  await expect(tooLong.json()).resolves.toMatchObject({ error: 'Videos must be 10 minutes or shorter', recordedOutcome: true });
});

test('production observes a resumed TUS upload as processing and only creates Managed Media when Stream is ready', async ({ request }) => {
  const reservedResponse = await request.post('http://127.0.0.1:4321/api/admin/media/stream/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-process-stream-reservation',
      filename: 'split-squat.mp4',
      contentType: 'video/mp4',
      sizeBytes: 1000,
      durationSeconds: 28,
      title: 'Split squat video',
    },
  });
  expect(reservedResponse.status()).toBe(201);
  const reserved = await reservedResponse.json() as {
    reservation: { id: string; stableId: string; providerAssetId: string };
    uploadUrl: string;
  };

  const firstChunk = Buffer.alloc(400, 1);
  expect((await request.patch(reserved.uploadUrl, {
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
    data: firstChunk,
  })).status()).toBe(204);
  const resumedOffset = await request.head(reserved.uploadUrl, { headers: { 'Tus-Resumable': '1.0.0' } });
  expect(resumedOffset.status()).toBe(200);
  expect(resumedOffset.headers()['upload-offset']).toBe('400');
  expect((await request.patch(reserved.uploadUrl, {
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '400', 'Content-Type': 'application/offset+octet-stream' },
    data: Buffer.alloc(600, 2),
  })).status()).toBe(204);

  const reconcileUrl = `http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(reserved.reservation.id)}/reconcile`;
  const processingResponse = await request.post(reconcileUrl, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-process-stream-processing' },
  });
  expect(processingResponse.status()).toBe(200);
  await expect(processingResponse.json()).resolves.toMatchObject({
    reservation: { id: reserved.reservation.id, stableId: reserved.reservation.stableId, status: 'processing' },
    processingState: 'processing',
    recordedOutcome: false,
  });

  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(reserved.reservation.providerAssetId)}`)).status()).toBe(200);
  const [readyResponse, concurrentReadyResponse] = await Promise.all([
    request.post(reconcileUrl, { headers: serviceHeaders, data: { commandKey: 'command:e2e-process-stream-ready' } }),
    request.post(reconcileUrl, { headers: serviceHeaders, data: { commandKey: 'command:e2e-process-stream-ready-concurrent' } }),
  ]);
  expect(readyResponse.status()).toBe(200);
  expect(concurrentReadyResponse.status()).toBe(200);
  const readyBody = await readyResponse.json() as { recordedOutcome: boolean; [key: string]: unknown };
  const concurrentBody = await concurrentReadyResponse.json() as { recordedOutcome: boolean; [key: string]: unknown };

  // Either concurrent request can win the race to actually record the outcome —
  // which one wins is not deterministic, so assert order-agnostically that
  // exactly one reports having recorded it and the other observes the
  // already-completed (concurrent) state.
  expect([readyBody.recordedOutcome, concurrentBody.recordedOutcome].sort()).toEqual([false, true]);
  const [recordingBody, replayBody] = readyBody.recordedOutcome === false ? [readyBody, concurrentBody] : [concurrentBody, readyBody];

  expect(recordingBody).toMatchObject({
    reservation: { id: reserved.reservation.id, status: 'verified' },
    processingState: 'ready',
    asset: {
      stableId: reserved.reservation.stableId,
      providerAssetId: reserved.reservation.providerAssetId,
      provider: 'cloudflare-stream',
      mediaType: 'video',
      managementStatus: 'managed',
      accessPolicy: 'private',
      lifecycleStatus: 'active',
      title: 'Split squat video',
      durationSeconds: 28,
      sizeBytes: 1000,
      providerStatus: 'ready',
    },
    catalogueAsset: {
      stableId: reserved.reservation.stableId,
      processingState: 'ready',
      accessState: 'signed',
      associationUrl: expect.stringContaining(reserved.reservation.providerAssetId),
    },
    recordedOutcome: false,
  });
  expect(replayBody).toMatchObject({
    reservation: { id: reserved.reservation.id, status: 'verified' },
    processingState: 'ready',
    asset: { stableId: reserved.reservation.stableId },
    recordedOutcome: true,
  });

  const catalogue = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('Split squat video')}`, { headers: serviceHeaders });
  await expect(catalogue.json()).resolves.toMatchObject({
    assets: [{ stableId: reserved.reservation.stableId, provider: 'cloudflare-stream', processingState: 'ready', accessState: 'signed' }],
  });
});

test('production rejects unsigned Stream notifications and reconciles an authentic ready notification idempotently', async ({ request }) => {
  const reservationResponse = await request.post('http://127.0.0.1:4321/api/admin/media/stream/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-webhook-stream-reservation',
      filename: 'single-leg-rdl.mp4',
      contentType: 'video/mp4',
      sizeBytes: 512,
      durationSeconds: 35,
      title: 'Single-leg RDL video',
    },
  });
  const reserved = await reservationResponse.json() as { reservation: { stableId: string; providerAssetId: string }; uploadUrl: string };
  expect((await request.patch(reserved.uploadUrl, {
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
    data: Buffer.alloc(512, 3),
  })).status()).toBe(204);
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(reserved.reservation.providerAssetId)}`)).status()).toBe(200);

  const webhookUrl = 'http://127.0.0.1:4321/api/media/stream/webhook';
  const body = JSON.stringify({
    uid: reserved.reservation.providerAssetId,
    modified: '2026-07-13T18:00:00.000Z',
    readyToStream: true,
    status: { state: 'ready' },
  });
  expect((await request.post(webhookUrl, { data: body, headers: { 'Content-Type': 'application/json' } })).status()).toBe(401);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'e2e-stream-webhook-secret').update(`${timestamp}.${body}`).digest('hex');
  const headers = { 'Content-Type': 'application/json', 'Webhook-Signature': `time=${timestamp},sig1=${signature}` };
  const delivered = await request.post(webhookUrl, { data: body, headers });
  expect(delivered.status()).toBe(200);
  await expect(delivered.json()).resolves.toMatchObject({
    processingState: 'ready',
    asset: { stableId: reserved.reservation.stableId, providerAssetId: reserved.reservation.providerAssetId },
    recordedOutcome: false,
  });
  const replay = await request.post(webhookUrl, { data: body, headers });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({
    processingState: 'ready',
    asset: { stableId: reserved.reservation.stableId },
    recordedOutcome: true,
  });
});

test('a delayed polling failure cannot regress a Stream reservation verified by a concurrent webhook', async ({ request }) => {
  const reservationResponse = await request.post('http://127.0.0.1:4321/api/admin/media/stream/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-stream-webhook-wins-stale-poll-reservation',
      filename: 'stale-poll-race.mp4',
      contentType: 'video/mp4',
      sizeBytes: 512,
      durationSeconds: 24,
      title: 'Stale poll race video',
    },
  });
  expect(reservationResponse.status()).toBe(201);
  const reserved = await reservationResponse.json() as {
    reservation: { id: string; stableId: string; providerAssetId: string };
    uploadUrl: string;
  };
  expect((await request.patch(reserved.uploadUrl, {
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
    data: Buffer.alloc(512, 6),
  })).status()).toBe(204);

  expect((await request.post('http://127.0.0.1:4321/test/block-next-stream-inspection')).status()).toBe(200);
  const reconcileUrl = `http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(reserved.reservation.id)}/reconcile`;
  const stalePoll = request.post(reconcileUrl, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-stream-stale-timeout-reconcile' },
  });
  await expect.poll(async () => {
    const response = await request.get('http://127.0.0.1:4321/test/stream-inspection-blocked');
    return ((await response.json()) as { blocked: boolean }).blocked;
  }).toBe(true);

  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(reserved.reservation.providerAssetId)}`)).status()).toBe(200);
  const webhookBody = JSON.stringify({
    uid: reserved.reservation.providerAssetId,
    modified: '2026-07-13T18:01:00.000Z',
    readyToStream: true,
    status: { state: 'ready' },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'e2e-stream-webhook-secret').update(`${timestamp}.${webhookBody}`).digest('hex');
  const webhook = await request.post('http://127.0.0.1:4321/api/media/stream/webhook', {
    data: webhookBody,
    headers: { 'Content-Type': 'application/json', 'Webhook-Signature': `time=${timestamp},sig1=${signature}` },
  });
  expect(webhook.status()).toBe(200);
  await expect(webhook.json()).resolves.toMatchObject({
    reservation: { id: reserved.reservation.id, status: 'verified' },
    processingState: 'ready',
    asset: { stableId: reserved.reservation.stableId },
  });

  expect((await request.post('http://127.0.0.1:4321/test/release-stream-inspection')).status()).toBe(200);
  const stalePollResponse = await stalePoll;
  expect(stalePollResponse.status()).toBe(200);
  await expect(stalePollResponse.json()).resolves.toMatchObject({
    recordedOutcome: true,
    reservation: { id: reserved.reservation.id, status: 'verified' },
    processingState: 'ready',
    asset: { stableId: reserved.reservation.stableId },
  });

  const state = await request.get(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(reserved.reservation.id)}`, { headers: serviceHeaders });
  await expect(state.json()).resolves.toMatchObject({
    reservation: { status: 'verified' },
    actions: expect.arrayContaining([
      expect.objectContaining({ commandKey: 'command:e2e-stream-stale-timeout-reconcile', status: 'succeeded' }),
    ]),
  });
});

test('a delayed resume cannot replace a Stream asset verified by a concurrent webhook', async ({ request }) => {
  const reservationResponse = await request.post('http://127.0.0.1:4321/api/admin/media/stream/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-stream-webhook-wins-resume-reservation',
      filename: 'resume-race.mp4',
      contentType: 'video/mp4',
      sizeBytes: 512,
      durationSeconds: 26,
      title: 'Resume race video',
    },
  });
  expect(reservationResponse.status()).toBe(201);
  const reserved = await reservationResponse.json() as {
    reservation: { id: string; stableId: string; providerAssetId: string };
    uploadUrl: string;
  };
  expect((await request.patch(reserved.uploadUrl, {
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
    data: Buffer.alloc(512, 8),
  })).status()).toBe(204);

  expect((await request.post('http://127.0.0.1:4321/test/block-next-stream-creation')).status()).toBe(200);
  const resumeCommandKey = 'command:e2e-stream-stale-resume-attempt';
  const staleResume = request.post(
    `http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(reserved.reservation.id)}/upload-attempts`,
    { headers: serviceHeaders, data: { commandKey: resumeCommandKey } },
  );
  await expect.poll(async () => {
    const response = await request.get('http://127.0.0.1:4321/test/stream-creation-blocked');
    return ((await response.json()) as { blocked: boolean }).blocked;
  }).toBe(true);

  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(reserved.reservation.providerAssetId)}`)).status()).toBe(200);
  const webhookBody = JSON.stringify({
    uid: reserved.reservation.providerAssetId,
    modified: '2026-07-13T18:02:00.000Z',
    readyToStream: true,
    status: { state: 'ready' },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'e2e-stream-webhook-secret').update(`${timestamp}.${webhookBody}`).digest('hex');
  const webhook = await request.post('http://127.0.0.1:4321/api/media/stream/webhook', {
    data: webhookBody,
    headers: { 'Content-Type': 'application/json', 'Webhook-Signature': `time=${timestamp},sig1=${signature}` },
  });
  expect(webhook.status()).toBe(200);
  await expect(webhook.json()).resolves.toMatchObject({
    reservation: { id: reserved.reservation.id, providerAssetId: reserved.reservation.providerAssetId, status: 'verified' },
    processingState: 'ready',
  });

  expect((await request.post('http://127.0.0.1:4321/test/release-stream-creation')).status()).toBe(200);
  const staleResumeResponse = await staleResume;
  expect(staleResumeResponse.status()).toBe(201);
  await expect(staleResumeResponse.json()).resolves.toMatchObject({
    reservation: {
      id: reserved.reservation.id,
      providerAssetId: reserved.reservation.providerAssetId,
      status: 'verified',
    },
    recordedOutcome: false,
    resumeRequired: false,
  });

  const replay = await request.post(
    `http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(reserved.reservation.id)}/upload-attempts`,
    { headers: serviceHeaders, data: { commandKey: resumeCommandKey } },
  );
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({
    reservation: { providerAssetId: reserved.reservation.providerAssetId, status: 'verified' },
    recordedOutcome: true,
    resumeRequired: false,
  });

  const state = await request.get(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(reserved.reservation.id)}`, { headers: serviceHeaders });
  await expect(state.json()).resolves.toMatchObject({
    reservation: { providerAssetId: reserved.reservation.providerAssetId, status: 'verified' },
    actions: expect.arrayContaining([
      expect.objectContaining({ commandKey: resumeCommandKey, status: 'succeeded' }),
    ]),
  });
});

test('production records Stream timeout ambiguity and provider processing failure without publishing an asset', async ({ request }) => {
  const create = async (suffix: string) => {
    const response = await request.post('http://127.0.0.1:4321/api/admin/media/stream/reservations', {
      headers: serviceHeaders,
      data: {
        commandKey: `command:e2e-${suffix}-stream-reservation`,
        filename: `${suffix}.mp4`,
        contentType: 'video/mp4',
        sizeBytes: 256,
        durationSeconds: 20,
        title: `${suffix} Stream video`,
      },
    });
    expect(response.status()).toBe(201);
    const reserved = await response.json() as { reservation: { id: string; stableId: string; providerAssetId: string }; uploadUrl: string };
    expect((await request.patch(reserved.uploadUrl, {
      headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
      data: Buffer.alloc(256, 4),
    })).status()).toBe(204);
    return reserved;
  };

  const uncertain = await create('indeterminate');
  expect((await request.post('http://127.0.0.1:4321/test/fail-next-stream-inspection')).status()).toBe(200);
  const uncertainReconcile = await request.post(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(uncertain.reservation.id)}/reconcile`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-indeterminate-stream-reconcile' },
  });
  expect(uncertainReconcile.status()).toBe(503);
  await expect(uncertainReconcile.json()).resolves.toMatchObject({ error: 'E2E Stream inspection unavailable', recordedOutcome: true });
  const uncertainState = await request.get(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(uncertain.reservation.id)}`, { headers: serviceHeaders });
  await expect(uncertainState.json()).resolves.toMatchObject({
    reservation: { id: uncertain.reservation.id, stableId: uncertain.reservation.stableId, status: 'indeterminate' },
    actions: expect.arrayContaining([
      expect.objectContaining({ actionType: 'reserve-stream-upload', status: 'succeeded' }),
      expect.objectContaining({ actionType: 'reconcile-stream-upload', status: 'indeterminate' }),
    ]),
  });

  const failed = await create('malformed');
  expect((await request.post(`http://127.0.0.1:4321/test/stream-error/${encodeURIComponent(failed.reservation.providerAssetId)}`)).status()).toBe(200);
  const failedReconcile = await request.post(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(failed.reservation.id)}/reconcile`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-failed-stream-reconcile' },
  });
  expect(failedReconcile.status()).toBe(422);
  await expect(failedReconcile.json()).resolves.toMatchObject({ error: 'The video was malformed', recordedOutcome: true });
  const failedState = await request.get(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(failed.reservation.id)}`, { headers: serviceHeaders });
  await expect(failedState.json()).resolves.toMatchObject({ reservation: { status: 'failed' } });
  const delayedFacts = await create('delayed-facts');
  expect((await request.post('http://127.0.0.1:4321/test/omit-next-stream-facts')).status()).toBe(200);
  const delayedFactsProcessing = await request.post(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(delayedFacts.reservation.id)}/reconcile`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-delayed-facts-stream-processing' },
  });
  expect(delayedFactsProcessing.status()).toBe(200);
  await expect(delayedFactsProcessing.json()).resolves.toMatchObject({
    reservation: { id: delayedFacts.reservation.id, status: 'processing' },
    processingState: 'processing',
    recordedOutcome: false,
  });
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(delayedFacts.reservation.providerAssetId)}`)).status()).toBe(200);
  const delayedFactsReady = await request.post(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(delayedFacts.reservation.id)}/reconcile`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-delayed-facts-stream-ready' },
  });
  expect(delayedFactsReady.status()).toBe(200);
  await expect(delayedFactsReady.json()).resolves.toMatchObject({
    reservation: { id: delayedFacts.reservation.id, status: 'verified' },
    processingState: 'ready',
    asset: { stableId: delayedFacts.reservation.stableId, sizeBytes: 256, durationSeconds: 20, contentType: 'video/mp4' },
  });

  const missingReadyFacts = await create('missing-ready-facts');
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(missingReadyFacts.reservation.providerAssetId)}`)).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/omit-next-stream-facts')).status()).toBe(200);
  const missingFactsReconcile = await request.post(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(missingReadyFacts.reservation.id)}/reconcile`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-missing-ready-facts-stream-reconcile' },
  });
  expect(missingFactsReconcile.status()).toBe(422);
  await expect(missingFactsReconcile.json()).resolves.toMatchObject({ error: 'Cloudflare Stream did not return required size and duration facts' });
  const missingFactsCatalogue = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('missing-ready-facts Stream video')}`, { headers: serviceHeaders });
  await expect(missingFactsCatalogue.json()).resolves.toMatchObject({ assets: [] });
  const catalogue = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('malformed Stream video')}`, { headers: serviceHeaders });
  await expect(catalogue.json()).resolves.toMatchObject({ assets: [] });
});

test('production publishes only a ready private Stream asset with an Exercise-specific poster timestamp', async ({ request }) => {
  const reservationResponse = await request.post('http://127.0.0.1:4321/api/admin/media/stream/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-publish-stream-reservation',
      filename: 'cable-row.mp4',
      contentType: 'video/mp4',
      sizeBytes: 384,
      durationSeconds: 30,
      title: 'Cable row Stream video',
    },
  });
  const reserved = await reservationResponse.json() as { reservation: { id: string; stableId: string; providerAssetId: string }; uploadUrl: string };
  expect((await request.patch(reserved.uploadUrl, {
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
    data: Buffer.alloc(384, 5),
  })).status()).toBe(204);
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(reserved.reservation.providerAssetId)}`)).status()).toBe(200);
  expect((await request.post(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(reserved.reservation.id)}/reconcile`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-publish-stream-ready' },
  })).status()).toBe(200);

  const snapshotResponse = await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders });
  const snapshot = await snapshotResponse.json() as { version: string; exercises: Array<{ sourceId: number; stableId: string; canonicalName: string; primaryDemo: { url: string; mediaAssetStableId: string | null; thumbnail: unknown } | null }> };
  const cableRow = snapshot.exercises.find((exercise) => exercise.sourceId === 9135)!;
  const associationUrl = `https://customer-e2e.cloudflarestream.com/${reserved.reservation.providerAssetId}/watch`;
  const published = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: cableRow.stableId,
      field: 'primaryDemo',
      baselineValue: cableRow.primaryDemo?.url || null,
      proposedValue: associationUrl,
      baselineMediaAssetStableId: cableRow.primaryDemo?.mediaAssetStableId || null,
      proposedMediaAssetStableId: reserved.reservation.stableId,
      baselineThumbnailTimeSeconds: null,
      proposedThumbnailTimeSeconds: 12.5,
      baselineVersion: snapshot.version,
    },
  });
  const publishedText = await published.text();
  expect(published.status(), publishedText).toBe(200);
  const publishedBody = (JSON.parse(publishedText) as { snapshot: typeof snapshot }).snapshot;
  const publishedCableRow = publishedBody.exercises.find((exercise) => exercise.stableId === cableRow.stableId)!;
  expect(publishedCableRow.primaryDemo).toMatchObject({
    url: associationUrl,
    mediaAssetStableId: reserved.reservation.stableId,
    thumbnail: { mediaAssetStableId: null, timeSeconds: 12.5 },
  });

  const latestSnapshot = publishedBody;
  const splitSquat = latestSnapshot.exercises.find((exercise) => exercise.sourceId === 9136)!;
  const invalidPoster = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: splitSquat.stableId,
      field: 'primaryDemo',
      baselineValue: splitSquat.primaryDemo?.url || null,
      proposedValue: associationUrl,
      baselineMediaAssetStableId: splitSquat.primaryDemo?.mediaAssetStableId || null,
      proposedMediaAssetStableId: reserved.reservation.stableId,
      baselineThumbnailTimeSeconds: splitSquat.primaryDemo?.thumbnail && typeof splitSquat.primaryDemo.thumbnail === 'object' ? (splitSquat.primaryDemo.thumbnail as { timeSeconds?: number }).timeSeconds ?? null : null,
      proposedThumbnailTimeSeconds: 30.01,
      baselineVersion: latestSnapshot.version,
    },
  });
  expect(invalidPoster.status()).toBe(409);
  await expect(invalidPoster.json()).resolves.toMatchObject({ error: 'Thumbnail Selection must fall within the Stream video duration' });
});

test('retired historical client playback remains authorized and returns a four-hour explicit view-only Stream embed', async ({ request, page }) => {
  const stableId = 'media-asset:e2e-private-stream-playback';
  const currentSnapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as { exercises: Array<{ sourceId: number; canonicalName: string; stableId: string }> };
  const { canonicalName: exerciseName, stableId: exerciseStableId } = currentSnapshot.exercises.find(exercise => exercise.sourceId === 9137)!;
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      provider: 'cloudflare-stream',
      providerAssetId: 'e2e-private-stream-playback',
      mediaType: 'video',
      title: 'Private Stream playback',
      durationSeconds: 30,
      attachExerciseName: exerciseName,
      providerStatus: 'ready',
      requireSignedURLs: true,
      containsSpokenInstruction: true,
      providerDiscoverable: true,
      previewUrl: 'https://customer-e2e.cloudflarestream.com/e2e-private-stream-playback/watch',
      thumbnailTimeSeconds: 4.5,
    },
  })).status()).toBe(200);
  const captionUpload = await request.put(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/captions/en`, {
    headers: serviceHeaders,
    multipart: {
      commandKey: 'command:e2e-private-stream-playback-caption',
      file: { name: 'playback.en.vtt', mimeType: 'text/vtt', buffer: Buffer.from('WEBVTT\n\n00:00.000 --> 00:01.000\nSet your stance.') },
    },
  });
  expect(captionUpload.status()).toBe(200);
  await expect(captionUpload.json()).resolves.toMatchObject({ state: { tracks: [{ language: 'en', status: 'ready' }], issues: [] } });
  // A retired asset can only appear in the Library through an already published prescription.
  const clientEmail = 'stream-client@example.com';
  const historical = publishedDay({ sections: [{ title: 'Main', exercises: [{
    name: exerciseName, exerciseStableId, reps: '8',
    exerciseMedia: [{
      exerciseMediaStableId: 'exercise-media:e2e-stream-playback', mediaAssetStableId: stableId,
      mediaType: 'video', isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null,
      containsSpokenInstruction: true, thumbnail: { mediaAssetStableId: null, timeSeconds: 4.5 },
    }],
  }] }] });
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: clientEmail, data: JSON.stringify({ name: 'Stream client', email: clientEmail, joined: '2026-01-01', trainingPlan: [historical] }) },
  });
  expect(saved.status(), await saved.text()).toBe(200);
  const retirement = await request.post(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/retirements`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-private-stream-playback-retirement', expectedCatalogueVersion: 1 },
  });
  expect(retirement.status()).toBe(200);
  await expect(retirement.json()).resolves.toMatchObject({ asset: { stableId, lifecycleStatus: 'retired' } });
  expect((await request.post('http://127.0.0.1:4321/test/client-exercise', {
    data: { email: clientEmail, exerciseName },
  })).status()).toBe(200);

  const before = Math.floor(Date.now() / 1000);
  const visible = await request.get(`http://127.0.0.1:4323/api/media/playback/${encodeURIComponent(stableId)}?impersonate=${encodeURIComponent(clientEmail)}&posterTimeSeconds=4.5`);
  expect(visible.status()).toBe(200);
  const visibleBody = await visible.json() as { delivery: { iframeUrl: string; expiresAt: number } };
  const iframeUrl = new URL(visibleBody.delivery.iframeUrl);
  expect(iframeUrl.origin).toBe('https://customer-e2e.cloudflarestream.com');
  expect(iframeUrl.pathname).toContain('/e2e-signed-token-e2e-private-stream-playback/iframe');
  expect(iframeUrl.searchParams.get('autoplay')).toBe('false');
  expect(iframeUrl.searchParams.get('loop')).toBe('false');
  expect(iframeUrl.searchParams.get('controls')).toBe('true');
  expect(iframeUrl.searchParams.get('poster')).toContain('/e2e-signed-token-e2e-private-stream-playback/thumbnails/thumbnail.jpg?time=4.5s');
  expect(visibleBody.delivery.expiresAt).toBeGreaterThanOrEqual(before + 4 * 60 * 60 - 2);
  expect(visibleBody.delivery.expiresAt).toBeLessThanOrEqual(before + 4 * 60 * 60 + 5);

  await registerClientFixture(request, 'unassigned@example.com');
  const hidden = await request.get(`http://127.0.0.1:4323/api/media/playback/${encodeURIComponent(stableId)}?impersonate=${encodeURIComponent('unassigned@example.com')}`);
  expect(hidden.status()).toBe(404);

  let playbackRequests = 0;
  let thumbnailRequests = 0;
  page.on('request', (browserRequest) => {
    if (browserRequest.url().includes(`/api/media/playback/${encodeURIComponent(stableId)}`)) playbackRequests += 1;
    if (browserRequest.url().includes(`/api/media/thumbnail/${encodeURIComponent(stableId)}`)) thumbnailRequests += 1;
  });
  await page.route('https://customer-e2e.cloudflarestream.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>E2E Stream player</title>' }));
  await page.goto(`http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=${encodeURIComponent(clientEmail)}`);
  await page.waitForFunction(() => {
    const input = document.querySelector('input[placeholder="Search exercises..."]');
    const island = input?.closest('astro-island');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByPlaceholder('Search exercises...').fill(exerciseName);
  await expect(page.getByText(exerciseName, { exact: true })).toBeVisible();
  // The row rests on the authored frame without a tap, and nothing is
  // authorised for playback until the client asks.
  const row = page.locator('[data-exercise-occurrence]').filter({ has: page.getByRole('heading', { name: exerciseName, exact: true }) });
  await expect(row.getByRole('button', { name: 'Show details' }).locator('img')).toHaveAttribute('src', /e2e-signed-token-e2e-private-stream-playback\/thumbnails\/thumbnail\.jpg\?time=4\.5s/);
  await expect.poll(() => thumbnailRequests).toBe(1);
  expect(playbackRequests).toBe(0);
  // The tap is the activation (ADR 0039): the player is authorised at once and
  // opens playing — and not muted, since this video talks the client through.
  await page.getByRole('button', { name: 'Show details' }).click();
  const player = page.getByTitle(exerciseName);
  await expect(player).toBeVisible();
  const playerSource = await player.getAttribute('src');
  expect(playerSource).not.toBeNull();
  const playerUrl = new URL(playerSource!);
  expect(playerUrl.pathname).toContain('/e2e-signed-token-e2e-private-stream-playback/iframe');
  expect(playerUrl.searchParams.get('autoplay')).toBe('true');
  expect(playerUrl.searchParams.get('muted')).toBeNull();
  expect(playerUrl.searchParams.get('loop')).toBe('false');
  expect(playerUrl.searchParams.get('controls')).toBe('true');
  expect(playerUrl.searchParams.get('poster')).toContain('/e2e-signed-token-e2e-private-stream-playback/thumbnails/thumbnail.jpg?time=4.5s');
  expect(playbackRequests).toBe(1);
  await expect(player).toHaveAttribute('allow', /autoplay/);
});

test('Coach OS requests four-hour Stream playback through the media-management seam', async ({ request }) => {
  const stableId = 'media-asset:e2e-coach-stream-preview';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      provider: 'cloudflare-stream',
      providerAssetId: 'e2e-coach-stream-preview',
      mediaType: 'video',
      title: 'Coach Stream preview',
      durationSeconds: 30,
      providerStatus: 'ready',
      requireSignedURLs: true,
      previewUrl: 'https://customer-e2e.cloudflarestream.com/e2e-coach-stream-preview/watch',
    },
  })).status()).toBe(200);

  const productionEndpoint = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/playback?posterTimeSeconds=4.5`;
  expect((await request.get(productionEndpoint)).status()).toBe(401);

  const before = Math.floor(Date.now() / 1000);
  const production = await request.get(productionEndpoint, { headers: serviceHeaders });
  expect(production.status(), await production.text()).toBe(200);
  const productionBody = await production.json() as { playback: { iframeUrl: string; expiresAt: number } };
  const productionPlayer = new URL(productionBody.playback.iframeUrl);
  expect(productionPlayer.pathname).toContain('/e2e-signed-token-e2e-coach-stream-preview/iframe');
  expect(productionPlayer.searchParams.get('poster')).toContain('/e2e-signed-token-e2e-coach-stream-preview/thumbnails/thumbnail.jpg?time=4.5s');
  expect(productionBody.playback.expiresAt).toBeGreaterThanOrEqual(before + 4 * 60 * 60 - 2);
  expect(productionBody.playback.expiresAt).toBeLessThanOrEqual(before + 4 * 60 * 60 + 5);

  const proxied = await request.get(`http://127.0.0.1:4322/api/media-assets/${encodeURIComponent(stableId)}/playback?posterTimeSeconds=4.5`);
  expect(proxied.status(), await proxied.text()).toBe(200);
  await expect(proxied.json()).resolves.toMatchObject({
    playback: { iframeUrl: expect.stringContaining('/e2e-signed-token-e2e-coach-stream-preview/iframe') },
  });

  const invalidPoster = await request.get(
    `http://127.0.0.1:4322/api/media-assets/${encodeURIComponent(stableId)}/playback?posterTimeSeconds=30.01`,
  );
  expect(invalidPoster.status()).toBe(400);
  await expect(invalidPoster.json()).resolves.toMatchObject({ error: 'Poster time must fall within the Stream video duration' });

  const publicStableId = 'media-asset:e2e-public-coach-stream-preview';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: publicStableId,
      provider: 'cloudflare-stream',
      providerAssetId: 'e2e-public-coach-stream-preview',
      mediaType: 'video',
      title: 'Public Coach Stream preview',
      durationSeconds: 30,
      accessPolicy: 'public',
      providerStatus: 'ready',
      requireSignedURLs: false,
      previewUrl: 'https://customer-e2e.cloudflarestream.com/e2e-public-coach-stream-preview/watch',
    },
  })).status()).toBe(200);
  const publicPlayback = await request.get(
    `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(publicStableId)}/playback`,
    { headers: serviceHeaders },
  );
  expect(publicPlayback.status(), await publicPlayback.text()).toBe(200);
  const publicBody = await publicPlayback.json() as { playback: { iframeUrl: string; expiresAt: number } };
  expect(new URL(publicBody.playback.iframeUrl).pathname).toBe('/e2e-public-coach-stream-preview/iframe');
  expect(publicBody.playback.expiresAt).toBe(0);
});

test('Coach OS reuses signed Stream playback across preview surfaces', async ({ request, page }) => {
  const stableId = 'media-asset:e2e-shared-coach-stream-preview';
  const exerciseName = 'E2E Z Generated 49';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      provider: 'cloudflare-stream',
      providerAssetId: 'e2e-shared-coach-stream-preview',
      mediaType: 'video',
      title: 'Shared Coach Stream preview',
      durationSeconds: 30,
      attachExerciseName: exerciseName,
      thumbnailTimeSeconds: 6.5,
      providerStatus: 'ready',
      requireSignedURLs: true,
      previewUrl: 'https://customer-e2e.cloudflarestream.com/e2e-shared-coach-stream-preview/watch',
    },
  })).status()).toBe(200);
  // Astro 7's CSRF origin check 403s bodyless POSTs (no Content-Type) whose
  // Origin doesn't match; Playwright's request fixture sends no Origin.
  expect((await request.post('http://127.0.0.1:4322/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } })).status()).toBe(200);

  let playbackRequests = 0;
  page.on('request', (browserRequest) => {
    if (browserRequest.url().includes(`/api/media-assets/${encodeURIComponent(stableId)}/playback`)) playbackRequests += 1;
  });
  await page.route('https://customer-e2e.cloudflarestream.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>E2E Coach Stream player</title>' }));

  await page.goto(`/library?view=all&q=${encodeURIComponent(exerciseName)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
  const tile = page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name: exerciseName, exact: true });
  await tile.getByRole('button', { name: `Preview ${exerciseName}` }).click();
  const libraryPlayer = page.getByTitle(`${exerciseName} video demo`);
  await expect(libraryPlayer).toHaveAttribute('src', /e2e-signed-token-e2e-shared-coach-stream-preview\/iframe/);
  await page.getByRole('button', { name: 'Close preview' }).click();
  await tile.getByRole('button', { name: `Preview ${exerciseName}` }).click();
  await expect(page.getByTitle(`${exerciseName} video demo`)).toHaveAttribute('src', /e2e-signed-token-e2e-shared-coach-stream-preview\/iframe/);
  expect(playbackRequests).toBe(1);

  await page.goto(`/builder/${encodeURIComponent('coach@example.com')}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByPlaceholder('Search Exercises...').fill(exerciseName);
  // Scope to the result card rather than climbing one level from the name —
  // `..` breaks whenever the name gains a wrapper element.
  const planBuilderItem = page.locator('div.group').filter({ hasText: exerciseName }).first();
  await planBuilderItem.getByTitle('View Demo').click();
  await expect(page.getByTitle(`${exerciseName} video demo`)).toHaveAttribute('src', /e2e-signed-token-e2e-shared-coach-stream-preview\/iframe/);

  const initialCatalogueRefresh = page.waitForResponse((response) => response.url().includes('/api/media-catalogue') && response.url().includes('refresh=1'));
  await page.goto('/media');
  await initialCatalogueRefresh;
  await page.getByLabel('Search Media Catalogue').fill('Shared Coach Stream preview');
  const catalogueSearch = page.waitForResponse((response) => new URL(response.url()).searchParams.get('q') === 'Shared Coach Stream preview');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await catalogueSearch;
  const catalogueCard = page.getByRole('article', { name: 'Shared Coach Stream preview Media Asset' });
  await catalogueCard.getByRole('button', { name: 'Preview video' }).click();
  const catalogueDialog = page.getByRole('dialog', { name: 'Preview Shared Coach Stream preview' });
  await expect(catalogueDialog.getByTitle('Shared Coach Stream preview video demo')).toHaveAttribute('src', /e2e-signed-token-e2e-shared-coach-stream-preview\/iframe/);
});

test('Coach OS resumes a browser TUS upload and stages the ready Stream video with an Exercise poster', async ({ request, page }) => {
  expect((await request.post('http://127.0.0.1:4321/test/fail-next-stream-patch')).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/ready-next-stream-upload')).status()).toBe(200);

  await page.goto('/media');
  await page.getByRole('button', { name: 'Upload video' }).click();
  const file = { name: 'browser-resume.mp4', mimeType: 'video/mp4', buffer: Buffer.alloc(768, 7) };
  await page.getByLabel('Video file').setInputFiles(file);
  await page.getByLabel('Internal title').fill('Browser resumed Stream video');
  await page.getByLabel('Description').fill('Uploaded and resumed from Coach OS.');
  await page.getByRole('button', { name: 'Start video upload' }).click();
  await expect(page.getByRole('alert')).toContainText('Upload interrupted');

  await page.getByRole('button', { name: 'Resume video upload' }).click();
  await expect(page.getByRole('status')).toContainText('Private Stream video ready', { timeout: 15_000 });
  await expect(page.getByRole('heading', { name: 'Browser resumed Stream video' })).toBeVisible();

  const catalogueCard = page.getByRole('article', { name: 'Browser resumed Stream video Media Asset' });
  await catalogueCard.getByRole('button', { name: 'Manage information' }).click();
  const informationDialog = page.getByRole('dialog', { name: 'Manage Browser resumed Stream video' });
  await informationDialog.getByLabel('Internal title').fill('Browser managed Stream video');
  await informationDialog.getByLabel('Source note').fill('Managed entirely from Coach OS.');
  await informationDialog.getByRole('button', { name: 'Save information' }).click();
  await expect(page.getByRole('heading', { name: 'Browser managed Stream video' })).toBeVisible();

  const storedPending = await page.evaluate(() => sessionStorage.getItem('coach-os-pending-stream-upload'));
  expect(storedPending).toBeNull();
  const exposedUploadUrl = await page.evaluate(() => Object.values(sessionStorage).some((value) => value.includes('/test/cloudflare/stream-upload/')));
  expect(exposedUploadUrl).toBe(false);

  const currentSnapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as { exercises: Array<{ sourceId: number; canonicalName: string }> };
  const exerciseName = currentSnapshot.exercises.find((exercise) => exercise.sourceId === 9138)!.canonicalName;
  await page.goto(`/library?view=all&q=${encodeURIComponent(exerciseName)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
  const noBaseline = page.getByText('No Library Baseline pulled yet.');
  if (await noBaseline.count()) {
    const syncDetails = page.locator('details.library-sync');
    if (!await syncDetails.evaluate((details: HTMLDetailsElement) => details.open)) {
      await page.getByText('Library sync', { exact: true }).click();
    }
    await page.getByRole('button', { name: 'Pull latest Library Baseline' }).click();
    await page.waitForLoadState('networkidle');
    await page.waitForFunction(() => {
      const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
      return island && !island.hasAttribute('ssr');
    });
  }
  const tile = page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name: exerciseName, exact: true });
  await tile.getByRole('button', { name: exerciseName, exact: true }).click();
  const card = page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('article', { name: `Exercise card ${exerciseName}`, exact: true });
  await card.getByRole('button', { name: /^(Add|Manage) media$/ }).click();
  const drawer = page.getByRole('dialog', { name: `Compose Exercise Media for ${exerciseName}` });
  await drawer.getByText('Choose existing media', { exact: true }).click();
  // The drawer opens the cached catalogue, which still has the upload's original title.
  await drawer.getByRole('button', { name: 'Refresh media' }).click();
  const videoCard = drawer.getByRole('article', { name: /Browser managed Stream video/ });
  await videoCard.getByRole('button', { name: 'Add to Exercise Media' }).click();
  const videoAssociation = drawer.getByRole('region', { name: 'Ordered Exercise Media' }).getByRole('article', { name: /Browser managed Stream video/ });
  await videoAssociation.getByRole('button', { name: 'Make Primary Demo' }).click();
  await videoAssociation.getByText('Caption & preview options', { exact: true }).click();
  await videoAssociation.getByLabel('Poster time for Browser managed Stream video').fill('10.5');
  const posterResponse = page.waitForResponse(response => {
    if (!response.url().endsWith('/api/media-assets/previews') || response.request().method() !== 'POST') return false;
    const { requests } = response.request().postDataJSON() as { requests: Array<{ timeSeconds: number | null }> };
    return requests.some(item => item.timeSeconds === 10.5);
  });
  await drawer.getByRole('button', { name: 'Save media' }).click();
  await expect(drawer.getByText('Media saved to this exercise.', { exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();
  expect((await posterResponse).status()).toBe(200);
  await expect(card.locator('img')).toHaveAttribute('src', /signed-token.*thumbnails\/thumbnail\.jpg\?time=10\.5s/);

  const staged = await request.get('http://127.0.0.1:4322/api/library-changes');
  expect(staged.status()).toBe(200);
  const stagedBody = await staged.json() as { count: number };
  expect(stagedBody.count).toBeGreaterThan(0);
});
