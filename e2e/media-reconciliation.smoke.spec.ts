import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('full reconciliation recovers an uploaded image after browser confirmation is lost', async ({ request }) => {
  const reservationResponse = await request.post('http://127.0.0.1:4321/api/admin/media/images/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-reconciliation-lost-image-reservation',
      filename: 'lost-confirmation.png',
      contentType: 'image/png',
      sizeBytes: 2048,
      title: 'Lost confirmation image',
    },
  });
  expect(reservationResponse.status()).toBe(201);
  const reserved = await reservationResponse.json() as {
    reservation: { id: string; stableId: string };
    uploadUrl: string;
  };
  expect((await request.post(reserved.uploadUrl, {
    multipart: {
      file: {
        name: 'lost-confirmation.png',
        mimeType: 'image/png',
        buffer: Buffer.from(fakePng(800, 600, 2048)),
      },
    },
  })).status()).toBe(200);

  const reconciled = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-lost-image', trigger: 'manual' },
  });
  expect(reconciled.status()).toBe(200);
  const run = (await reconciled.json() as { run: { trigger: string; status: string; recoveredReservations: number } }).run;
  expect(run).toMatchObject({ trigger: 'manual', status: 'succeeded' });
  expect(run.recoveredReservations).toBeGreaterThanOrEqual(1);

  const reservation = await request.get(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`, {
    headers: serviceHeaders,
  });
  await expect(reservation.json()).resolves.toMatchObject({ reservation: { status: 'verified' } });

  const catalogue = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?q=Lost%20confirmation%20image', {
    headers: serviceHeaders,
  });
  await expect(catalogue.json()).resolves.toMatchObject({
    assets: [{ stableId: reserved.reservation.stableId, managementStatus: 'managed', processingState: 'ready' }],
  });
});

test('full reconciliation leaves a fresh unfinished upload pending without reporting a failure', async ({ request }) => {
  const reserved = await reserveImage(request, 'fresh-unfinished');

  const reconciled = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-fresh-unfinished', trigger: 'manual' },
  });
  expect(reconciled.status()).toBe(200);
  await expect(reconciled.json()).resolves.toMatchObject({
    run: { status: 'succeeded', recoveredReservations: 0, abandonedReservations: 0, failedItems: 0 },
  });

  const reservation = await request.get(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`, {
    headers: serviceHeaders,
  });
  await expect(reservation.json()).resolves.toMatchObject({ reservation: { status: 'uploading' } });
});

test('reconciliation abandons a provider-slot failure that never received a hosted asset identity', async ({ request }) => {
  const commandKey = 'command:e2e-no-provider-asset-reservation';
  const created = await request.post('http://127.0.0.1:4321/api/admin/media/images/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey,
      filename: 'no-provider-asset.png',
      contentType: 'image/png',
      sizeBytes: 2048,
      title: 'No provider asset reservation',
    },
  });
  expect(created.status()).toBe(201);
  const aged = await request.post('http://127.0.0.1:4321/test/age-media-reservation', {
    data: { commandKey, status: 'indeterminate', clearProviderAssetId: true, abandonSecondsAgo: 60 },
  });
  expect(aged.status()).toBe(200);
  const reservationId = (await aged.json() as { reservation: { id: string } }).reservation.id;

  const reconciled = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-no-provider-asset', trigger: 'manual' },
  });
  await expect(reconciled.json()).resolves.toMatchObject({ run: { status: 'succeeded', abandonedReservations: 1 } });
  const reservation = await request.get(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reservationId)}`, { headers: serviceHeaders });
  await expect(reservation.json()).resolves.toMatchObject({ reservation: { status: 'abandoned' } });
});

test('an expired reservation survives a temporary provider outage and recovers on the next run', async ({ request }) => {
  const reserved = await reserveImage(request, 'transient-provider-outage');
  expect((await request.post(reserved.uploadUrl, {
    multipart: {
      file: {
        name: 'transient-provider-outage.png',
        mimeType: 'image/png',
        buffer: Buffer.from(fakePng(641, 480, 2048)),
      },
    },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/age-media-reservation', {
    data: { id: reserved.reservation.id, abandonSecondsAgo: 60 },
  })).status()).toBe(200);
  expect((await request.post(
    `http://127.0.0.1:4321/test/fail-next-image-inspection?providerAssetId=${encodeURIComponent(reserved.reservation.providerAssetId)}`,
  )).status()).toBe(200);

  const unavailable = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-transient-provider-outage', trigger: 'manual' },
  });
  const unavailableRun = (await unavailable.json() as { run: { status: string; failedItems: number } }).run;
  expect(unavailableRun.status).toBe('partial');
  expect(unavailableRun.failedItems).toBeGreaterThanOrEqual(1);
  const reservationEndpoint = `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`;
  await expect((await request.get(reservationEndpoint, { headers: serviceHeaders })).json()).resolves.toMatchObject({
    reservation: { status: 'uploading' },
  });

  const recovered = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-recover-after-provider-outage', trigger: 'manual' },
  });
  expect((await recovered.json() as { run: { recoveredReservations: number } }).run.recoveredReservations).toBeGreaterThanOrEqual(1);
  await expect((await request.get(reservationEndpoint, { headers: serviceHeaders })).json()).resolves.toMatchObject({
    reservation: { status: 'verified' },
  });
});

test('reconciliation cannot abandon a retry that renewed the live deadline', async ({ request }) => {
  const reserved = await reserveImage(request, 'deadline-renewed-during-reconciliation');
  expect((await request.post('http://127.0.0.1:4321/test/age-media-reservation', {
    data: { id: reserved.reservation.id, abandonSecondsAgo: 60 },
  })).status()).toBe(200);
  expect((await request.post(
    `http://127.0.0.1:4321/test/block-image-inspection?providerAssetId=${encodeURIComponent(reserved.reservation.providerAssetId)}`,
  )).status()).toBe(200);
  const reconciliationPromise = request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-during-deadline-renewal', trigger: 'manual' },
  });
  await expect.poll(async () => {
    const response = await request.get('http://127.0.0.1:4321/test/image-inspection-blocked');
    return (await response.json() as { blocked: boolean }).blocked;
  }).toBe(true);

  const retried = await request.post(
    `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}/upload-attempts`,
    { headers: serviceHeaders, data: { commandKey: 'command:e2e-renew-deadline-during-reconciliation' } },
  );
  expect(retried.status()).toBe(201);
  const retriedReservation = (await retried.json() as { reservation: { providerAssetId: string } }).reservation;
  expect(retriedReservation.providerAssetId).not.toBe(reserved.reservation.providerAssetId);
  expect((await request.post('http://127.0.0.1:4321/test/release-image-inspection')).status()).toBe(200);
  await expect(reconciliationPromise.then((response) => response.json())).resolves.toMatchObject({
    run: { status: 'succeeded', abandonedReservations: 0 },
  });

  const reservation = await request.get(
    `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`,
    { headers: serviceHeaders },
  );
  await expect(reservation.json()).resolves.toMatchObject({
    reservation: { status: 'uploading', providerAssetId: retriedReservation.providerAssetId },
  });
});

test('a delayed image retry cannot revive a concurrently dismissed reservation', async ({ request }) => {
  const reserved = await reserveImage(request, 'dismissed-during-retry');
  expect((await request.post('http://127.0.0.1:4321/test/block-next-image-creation')).status()).toBe(200);
  const retryPromise = request.post(
    `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}/upload-attempts`,
    { headers: serviceHeaders, data: { commandKey: 'command:e2e-delayed-image-retry' } },
  );
  await expect.poll(async () => {
    const response = await request.get('http://127.0.0.1:4321/test/image-creation-blocked');
    return (await response.json() as { blocked: boolean }).blocked;
  }).toBe(true);

  const dismissed = await request.post(
    `http://127.0.0.1:4321/api/admin/media/reservations/${encodeURIComponent(reserved.reservation.id)}/dismissals`,
    { headers: serviceHeaders, data: { commandKey: 'command:e2e-dismiss-during-image-retry' } },
  );
  expect(dismissed.status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/release-image-creation')).status()).toBe(200);
  expect((await retryPromise).status()).toBe(409);

  const reservation = await request.get(
    `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`,
    { headers: serviceHeaders },
  );
  await expect(reservation.json()).resolves.toMatchObject({ reservation: { status: 'dismissed' } });
});

test('a delayed image retry replays the verified terminal outcome consistently', async ({ request }) => {
  const reserved = await reserveImage(request, 'verified-during-retry');
  expect((await request.post(reserved.uploadUrl, {
    multipart: { file: { name: 'verified-during-retry.png', mimeType: 'image/png', buffer: Buffer.from(fakePng(700, 500, 2048)) } },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/block-next-image-creation')).status()).toBe(200);
  const commandKey = 'command:e2e-delayed-image-retry-verified';
  const retryEndpoint = `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}/upload-attempts`;
  const retryPromise = request.post(retryEndpoint, { headers: serviceHeaders, data: { commandKey } });
  await expect.poll(async () => {
    const response = await request.get('http://127.0.0.1:4321/test/image-creation-blocked');
    return (await response.json() as { blocked: boolean }).blocked;
  }).toBe(true);

  const verified = await request.post(
    `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}/verify`,
    { headers: serviceHeaders, data: { commandKey: 'command:e2e-verify-during-image-retry' } },
  );
  expect(verified.status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/release-image-creation')).status()).toBe(200);
  const first = await retryPromise;
  expect(first.status()).toBe(201);
  await expect(first.json()).resolves.toMatchObject({
    reservation: { status: 'verified' },
    recordedOutcome: false,
    resumeRequired: false,
  });

  const replay = await request.post(retryEndpoint, { headers: serviceHeaders, data: { commandKey } });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({
    reservation: { status: 'verified' },
    recordedOutcome: true,
    resumeRequired: false,
  });
});

test('a claimed retry lease prevents 30-day purge during provider creation', async ({ request }) => {
  const reserved = await reserveImage(request, 'claimed-before-purge');
  expect((await request.post('http://127.0.0.1:4321/test/age-media-reservation', {
    data: { id: reserved.reservation.id, status: 'abandoned', updatedSecondsAgo: 31 * 24 * 60 * 60 },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/block-next-image-creation')).status()).toBe(200);
  const retryPromise = request.post(
    `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}/upload-attempts`,
    { headers: serviceHeaders, data: { commandKey: 'command:e2e-claim-before-purge' } },
  );
  await expect.poll(async () => {
    const response = await request.get('http://127.0.0.1:4321/test/image-creation-blocked');
    return (await response.json() as { blocked: boolean }).blocked;
  }).toBe(true);

  const reconciled = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-purge-during-claimed-retry', trigger: 'daily' },
  });
  await expect(reconciled.json()).resolves.toMatchObject({ run: { status: 'succeeded', purgedReservations: 0 } });
  expect((await request.post('http://127.0.0.1:4321/test/release-image-creation')).status()).toBe(200);
  expect((await retryPromise).status()).toBe(201);

  const reservation = await request.get(
    `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`,
    { headers: serviceHeaders },
  );
  await expect(reservation.json()).resolves.toMatchObject({ reservation: { status: 'uploading' } });
});

test('full reconciliation recovers a ready Stream upload after its completion notification is lost', async ({ request }) => {
  const reservedResponse = await request.post('http://127.0.0.1:4321/api/admin/media/stream/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-reconciliation-lost-stream-reservation',
      filename: 'lost-stream-notification.mp4',
      contentType: 'video/mp4',
      sizeBytes: 512,
      durationSeconds: 18,
      title: 'Lost Stream notification',
    },
  });
  expect(reservedResponse.status()).toBe(201);
  const reserved = await reservedResponse.json() as {
    reservation: { id: string; stableId: string; providerAssetId: string };
    uploadUrl: string;
  };
  expect((await request.patch(reserved.uploadUrl, {
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream' },
    data: Buffer.alloc(512, 7),
  })).status()).toBe(204);
  expect((await request.post(`http://127.0.0.1:4321/test/stream-ready/${encodeURIComponent(reserved.reservation.providerAssetId)}`)).status()).toBe(200);

  const reconciled = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-lost-stream-notification', trigger: 'manual' },
  });
  expect(reconciled.status()).toBe(200);
  await expect(reconciled.json()).resolves.toMatchObject({
    run: { status: 'succeeded', recoveredReservations: 1 },
  });
  const reservation = await request.get(`http://127.0.0.1:4321/api/admin/media/stream/reservations/${encodeURIComponent(reserved.reservation.id)}`, {
    headers: serviceHeaders,
  });
  await expect(reservation.json()).resolves.toMatchObject({ reservation: { status: 'verified' } });
  expect(await catalogueAsset(request, 'Lost Stream notification')).toMatchObject({
    stableId: reserved.reservation.stableId,
    provider: 'cloudflare-stream',
    processingState: 'ready',
  });
});

test('reconciliation abandons an empty reservation after 24 hours while preserving Coach OS retry and dismissal', async ({ request, page }) => {
  const reserved = await reserveImage(request, 'abandoned-retry');
  expect((await request.post('http://127.0.0.1:4321/test/age-media-reservation', {
    data: { id: reserved.reservation.id, abandonSecondsAgo: 60 },
  })).status()).toBe(200);

  const reconciled = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-abandoned-retry', trigger: 'manual' },
  });
  await expect(reconciled.json()).resolves.toMatchObject({
    run: { status: 'succeeded', abandonedReservations: 1 },
  });
  const reservationEndpoint = `http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`;
  await expect((await request.get(reservationEndpoint, { headers: serviceHeaders })).json()).resolves.toMatchObject({
    reservation: { status: 'abandoned', stableId: reserved.reservation.stableId },
  });

  const retried = await request.post(`${reservationEndpoint}/upload-attempts`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-retry-abandoned-reservation' },
  });
  expect(retried.status()).toBe(201);
  await expect(retried.json()).resolves.toMatchObject({
    reservation: { status: 'uploading', stableId: reserved.reservation.stableId },
  });
  const retryWindow = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-retry-window', trigger: 'manual' },
  });
  await expect(retryWindow.json()).resolves.toMatchObject({
    run: { status: 'succeeded', abandonedReservations: 0 },
  });
  await expect((await request.get(reservationEndpoint, { headers: serviceHeaders })).json()).resolves.toMatchObject({
    reservation: { status: 'uploading' },
  });

  await page.addInitScript(({ pending }) => {
    window.sessionStorage.setItem('coach-os-pending-image-upload', JSON.stringify(pending));
  }, {
    pending: {
      reservation: { id: reserved.reservation.id, stableId: reserved.reservation.stableId, providerAssetId: '', status: 'uploading' },
      filename: 'abandoned-retry.png',
      contentType: 'image/png',
      sizeBytes: 2048,
    },
  });
  await page.goto('/media');
  const dismissal = page.waitForResponse((response) => response.url().includes('/dismissals') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Dismiss upload' }).click();
  expect((await dismissal).status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Start upload' })).toBeVisible();
  const dismissed = await request.get(reservationEndpoint, { headers: serviceHeaders });
  await expect(dismissed.json()).resolves.toMatchObject({
    reservation: { status: 'dismissed', stableId: reserved.reservation.stableId },
  });
});

test('reconciliation purges a 30-day empty reservation without erasing its Media Action history', async ({ request }) => {
  const reserved = await reserveImage(request, 'purged-empty');
  expect((await request.post('http://127.0.0.1:4321/test/age-media-reservation', {
    data: { id: reserved.reservation.id, status: 'abandoned', updatedSecondsAgo: 31 * 24 * 60 * 60 },
  })).status()).toBe(200);

  const reconciled = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-reconcile-purged-empty', trigger: 'daily' },
  });
  await expect(reconciled.json()).resolves.toMatchObject({
    run: { status: 'succeeded', purgedReservations: 1 },
  });
  expect((await request.get(`http://127.0.0.1:4321/api/admin/media/images/reservations/${encodeURIComponent(reserved.reservation.id)}`, {
    headers: serviceHeaders,
  })).status()).toBe(404);
  await expect((await request.get('http://127.0.0.1:4321/test/media-action/command%3Ae2e-purged-empty-reservation')).json()).resolves.toMatchObject({
    status: 'succeeded',
  });
});

test('reconciliation repairs only weakened privacy and surfaces other provider drift for review', async ({ request }) => {
  const weakenedStableId = 'media-asset:e2e-reconcile-weakened-privacy';
  const stricterStableId = 'media-asset:e2e-reconcile-stricter-provider';
  const missingStableId = 'media-asset:e2e-reconcile-missing';
  const refreshedStreamStableId = 'media-asset:e2e-reconcile-stream-provider-facts';
  const failedStableId = 'media-asset:e2e-reconcile-definitive-failure';
  const metadataDriftStableId = 'media-asset:e2e-reconcile-metadata-drift';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: weakenedStableId,
      providerAssetId: 'e2e-reconcile-weakened-privacy',
      title: 'Weakened privacy asset',
      sizeBytes: 512,
      requireSignedURLs: false,
      providerDiscoverable: true,
    },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: refreshedStreamStableId,
      providerAssetId: 'e2e-reconcile-stream-provider-facts',
      provider: 'cloudflare-stream',
      mediaType: 'video',
      title: 'Refreshed Stream provider facts',
      durationSeconds: 30,
      providerDiscoverable: true,
    },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: stricterStableId,
      providerAssetId: 'e2e-reconcile-stricter-provider',
      title: 'Stricter provider asset',
      accessPolicy: 'public',
      requireSignedURLs: true,
      providerDiscoverable: true,
    },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: missingStableId,
      providerAssetId: 'e2e-reconcile-missing',
      title: 'Missing hosted asset',
      providerDiscoverable: false,
    },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: failedStableId,
      providerAssetId: 'e2e-reconcile-definitive-failure',
      title: 'Definitively failed hosted asset',
      providerDiscoverable: true,
    },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: metadataDriftStableId,
      providerAssetId: 'e2e-reconcile-metadata-drift',
      title: 'Provider ownership metadata drift',
      providerDiscoverable: true,
      providerStableId: 'media-asset:wrong-provider-owner',
      providerManaged: false,
    },
  })).status()).toBe(200);
  expect((await request.post(
    'http://127.0.0.1:4321/test/fail-next-image-inspection?providerAssetId=e2e-reconcile-definitive-failure&status=422',
  )).status()).toBe(200);
  const mutationsBefore = await providerMutationCount(request);

  const reconciliationRun = await sweepReconciliation(request, 'command:e2e-reconcile-provider-drift');
  expect(reconciliationRun).toMatchObject({ status: 'succeeded', failedItems: 0 });
  expect(reconciliationRun.repairedAssets).toBeGreaterThanOrEqual(1);
  expect(reconciliationRun.manualReviewAssets).toBeGreaterThanOrEqual(1);
  expect(reconciliationRun.mediaErrorAssets).toBeGreaterThanOrEqual(1);
  expect(await providerMutationCount(request)).toBe(mutationsBefore + 1);

  const weakened = await catalogueAsset(request, 'Weakened privacy asset');
  expect(weakened).toMatchObject({
    stableId: weakenedStableId,
    accessState: 'signed',
    reconciliationStatus: 'current',
    reconciliationDifferences: [],
    mediaErrors: [],
    // The fake refuses the bytes as production does (#332) and there is no
    // hosted Images binding here: dimensions stay unobserved, and the size the
    // catalogue already held is kept rather than blanked (#110).
    dimensions: { width: null, height: null },
    sizeBytes: 512,
  });
  const actionHistory = await request.get(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(weakenedStableId)}/actions`, { headers: serviceHeaders });
  await expect(actionHistory.json()).resolves.toMatchObject({
    actions: [expect.objectContaining({ actionType: 'repair-media-privacy', status: 'succeeded' })],
  });

  const stricter = await catalogueAsset(request, 'Stricter provider asset');
  expect(stricter).toMatchObject({
    stableId: stricterStableId,
    accessState: 'signed',
    accessPolicy: 'public',
    reconciliationStatus: 'manual-review',
    reconciliationDifferences: [expect.objectContaining({ id: 'provider-more-private-than-policy' })],
    mediaErrors: [],
  });

  const missing = await catalogueAsset(request, 'Missing hosted asset');
  expect(missing).toMatchObject({
    stableId: missingStableId,
    processingState: 'missing',
    reconciliationStatus: 'error',
    mediaErrors: [expect.objectContaining({ id: 'hosted-content-missing' })],
  });
  expect(await catalogueAsset(request, 'Refreshed Stream provider facts')).toMatchObject({
    stableId: refreshedStreamStableId,
    dimensions: { width: 1080, height: 1920 },
    durationSeconds: 30,
    sizeBytes: 512,
    modifiedAt: expect.any(String),
    reconciliationStatus: 'current',
  });
  expect(await catalogueAsset(request, 'Definitively failed hosted asset')).toMatchObject({
    stableId: failedStableId,
    processingState: 'error',
    reconciliationStatus: 'error',
    mediaErrors: [expect.objectContaining({ id: 'hosted-content-failed' })],
  });
  expect(await catalogueAsset(request, 'Provider ownership metadata drift')).toMatchObject({
    stableId: metadataDriftStableId,
    reconciliationStatus: 'manual-review',
    reconciliationDifferences: expect.arrayContaining([
      expect.objectContaining({ id: 'provider-stable-id-mismatch' }),
      expect.objectContaining({ id: 'provider-managed-marker-missing' }),
    ]),
    mediaErrors: [],
  });

  const snapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    version: string;
    exercises: Array<{ sourceId: number; stableId: string; media: unknown[] }>;
  };
  const exercise = snapshot.exercises.find((candidate) => candidate.sourceId === 9143)!;
  const blocked = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: exercise.stableId,
      field: 'exerciseMedia',
      baselineValue: exercise.media,
      proposedValue: [{
        stableId: 'exercise-media:e2e-missing-hosted-content',
        mediaAssetStableId: missingStableId,
        url: 'https://imagedelivery.net/e2e-account-hash/e2e-reconcile-missing/coach-preview',
        mediaType: 'image',
        isPrimary: true,
        displayOrder: 0,
        caption: null,
        accessibilityDescription: null,
        thumbnail: null,
      }],
      baselineVersion: snapshot.version,
    },
  });
  expect(blocked.status()).toBe(409);
  await expect(blocked.json()).resolves.toMatchObject({ error: expect.stringContaining('Association-Ready') });

  const failedBlocked = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: exercise.stableId,
      field: 'exerciseMedia',
      baselineValue: exercise.media,
      proposedValue: [{
        stableId: 'exercise-media:e2e-failed-hosted-content',
        mediaAssetStableId: failedStableId,
        url: 'https://imagedelivery.net/e2e-account-hash/e2e-reconcile-definitive-failure/coach-preview',
        mediaType: 'image',
        isPrimary: true,
        displayOrder: 0,
        caption: null,
        accessibilityDescription: null,
        thumbnail: null,
      }],
      baselineVersion: snapshot.version,
    },
  });
  expect(failedBlocked.status()).toBe(409);
  await expect(failedBlocked.json()).resolves.toMatchObject({ error: expect.stringContaining('Association-Ready') });
});

test('the catalogue exposes partial reconciliation and becomes stale 24 hours after the last success', async ({ request }) => {
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: 'media-asset:e2e-partial-reconciliation-target',
      providerAssetId: 'e2e-partial-reconciliation-target',
      title: 'Partial reconciliation target',
      providerDiscoverable: true,
    },
  })).status()).toBe(200);
  expect((await request.post(
    'http://127.0.0.1:4321/test/fail-next-image-inspection?providerAssetId=e2e-partial-reconciliation-target',
  )).status()).toBe(200);
  expect(await sweepReconciliation(request, 'command:e2e-reconcile-partial-status')).toMatchObject({ status: 'partial', failedItems: 1 });

  const current = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?pageSize=1', { headers: serviceHeaders });
  await expect(current.json()).resolves.toMatchObject({
    reconciliation: {
      latestRun: { status: 'partial', failedItems: 1 },
      lastSuccessfulAt: expect.any(Number),
      stale: false,
      staleAfterSeconds: 24 * 60 * 60,
    },
  });

  expect((await request.post('http://127.0.0.1:4321/test/age-media-reconciliation', {
    data: { successfulSecondsAgo: 24 * 60 * 60 + 1 },
  })).status()).toBe(200);
  const stale = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?pageSize=1', { headers: serviceHeaders });
  await expect(stale.json()).resolves.toMatchObject({ reconciliation: { stale: true } });

  const stableId = 'media-asset:e2e-detail-does-not-refresh-catalogue';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      providerAssetId: 'e2e-detail-does-not-refresh-catalogue',
      title: 'Detail does not refresh catalogue',
      providerDiscoverable: true,
    },
  })).status()).toBe(200);
  expect((await request.post(
    `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/reconciliations`,
    { headers: serviceHeaders, data: { commandKey: 'command:e2e-detail-does-not-refresh-catalogue' } },
  )).status()).toBe(200);
  const stillStale = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?pageSize=1', { headers: serviceHeaders });
  await expect(stillStale.json()).resolves.toMatchObject({
    reconciliation: {
      latestRun: { trigger: 'manual', status: 'partial' },
      stale: true,
    },
  });
});

test('asset detail reconciliation refreshes only the requested Media Asset', async ({ request }) => {
  const stableId = 'media-asset:e2e-detail-reconciliation';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      providerAssetId: 'e2e-detail-reconciliation',
      title: 'Detail reconciliation asset',
      requireSignedURLs: false,
      providerDiscoverable: true,
    },
  })).status()).toBe(200);
  const refreshed = await request.post(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}/reconciliations`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-detail-reconciliation' },
  });
  expect(refreshed.status()).toBe(200);
  await expect(refreshed.json()).resolves.toMatchObject({
    run: { trigger: 'asset-detail', status: 'succeeded', inspectedAssets: 1, repairedAssets: 1 },
  });
  expect((await catalogueAsset(request, 'Detail reconciliation asset'))).toMatchObject({
    stableId,
    accessState: 'signed',
    reconciliationStatus: 'current',
  });
});

test('Coach OS runs Media Reconciliation and presents freshness, errors, and manual review', async ({ page }) => {
  await page.goto('/media?q=Missing%20hosted%20asset');
  await expect(page.getByRole('heading', { name: 'Media Catalogue' })).toBeVisible();
  await expect(page.getByText(/Last successful reconciliation/)).toBeVisible();
  await page.getByRole('button', { name: 'Reconcile now' }).click();
  // The button runs the shared sweep, which resumes page by page to the end
  // of the catalogue (#353; multi-page coverage is in media-reconciliation-sweep.test.ts).
  await expect(page.getByText(/^Media Reconciliation succeeded · \d+ assets? in \d+ pages?$/)).toBeVisible();

  const missing = page.getByRole('article', { name: 'Missing hosted asset Media Asset' });
  await expect(missing.getByText('Hosted content is missing')).toBeVisible();
  await page.getByLabel('Search Media Catalogue').fill('Stricter provider asset');
  await page.getByRole('button', { name: 'Search' }).click();
  const manualReview = page.getByRole('article', { name: 'Stricter provider asset Media Asset' });
  await expect(manualReview.getByText('Provider access is more private than Media Access Policy')).toBeVisible();
});

interface SweptRun {
  status: string;
  repairedAssets: number;
  manualReviewAssets: number;
  mediaErrorAssets: number;
  failedItems: number;
  pages: number;
}

/**
 * Drive a reconciliation sweep to completion.
 *
 * A run covers a bounded page of managed assets and answers with `nextAssetId`;
 * resuming is the caller's job. The disposable library holds more managed assets
 * than one page, so a fixture late in id order is only reached by resuming —
 * which is exactly what a real caller must do, and therefore what this asserts.
 */
async function sweepReconciliation(request: APIRequestContext, commandKeyPrefix: string): Promise<SweptRun> {
  const total: SweptRun = { status: 'succeeded', repairedAssets: 0, manualReviewAssets: 0, mediaErrorAssets: 0, failedItems: 0, pages: 0 };
  let afterAssetId: number | null = null;
  for (let page = 0; page < 50; page += 1) {
    const response: APIResponse = await request.post('http://127.0.0.1:4321/api/admin/media/reconciliations', {
      headers: serviceHeaders,
      data: { commandKey: `${commandKeyPrefix}:page-${page}`, trigger: 'manual', afterAssetId },
    });
    expect(response.status()).toBe(200);
    const run = (await response.json() as { run: { status: string; repairedAssets: number; manualReviewAssets: number; mediaErrorAssets: number; failedItems: number; complete: boolean; nextAssetId: number | null } }).run;
    total.pages += 1;
    total.repairedAssets += run.repairedAssets;
    total.manualReviewAssets += run.manualReviewAssets;
    total.mediaErrorAssets += run.mediaErrorAssets;
    total.failedItems += run.failedItems;
    if (run.status === 'partial') total.status = 'partial';
    if (run.complete) return total;
    afterAssetId = run.nextAssetId;
  }
  throw new Error('Reconciliation never reported a complete sweep');
}

async function reserveImage(request: APIRequestContext, suffix: string) {
  const response = await request.post('http://127.0.0.1:4321/api/admin/media/images/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: `command:e2e-${suffix}-reservation`,
      filename: `${suffix}.png`,
      contentType: 'image/png',
      sizeBytes: 2048,
      title: `${suffix} image`,
    },
  });
  expect(response.status()).toBe(201);
  return response.json() as Promise<{ reservation: { id: string; stableId: string; providerAssetId: string }; uploadUrl: string }>;
}

async function providerMutationCount(request: APIRequestContext) {
  const response = await request.get('http://127.0.0.1:4321/test/provider-mutations');
  return (await response.json() as { count: number }).count;
}

async function catalogueAsset(request: APIRequestContext, title: string) {
  const response = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent(title)}`, { headers: serviceHeaders });
  expect(response.status()).toBe(200);
  return (await response.json() as { assets: unknown[] }).assets[0];
}

function fakePng(width: number, height: number, size: number) {
  const bytes = Buffer.alloc(Math.max(size, 24));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}
