import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('disabled media rollout gates fail closed while the enabled profile exposes contract readiness and management', async ({ request }) => {
  expect((await request.get('http://127.0.0.1:4321/api/admin/media/contract-readiness')).status()).toBe(401);

  const forbiddenRead = await request.get('http://127.0.0.1:4325/api/admin/media/catalogue', { headers: serviceHeaders });
  expect(forbiddenRead.status()).toBe(403);
  await expect(forbiddenRead.json()).resolves.toEqual({ error: 'Media Catalogue read capability is disabled' });

  const forbiddenWrite = await request.post('http://127.0.0.1:4325/api/admin/media/images/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-read-only-rollout-write',
      filename: 'must-not-upload.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      title: 'Must not upload',
      description: null,
      sourceNote: 'Gate verification',
    },
  });
  expect(forbiddenWrite.status()).toBe(403);
  await expect(forbiddenWrite.json()).resolves.toEqual({ error: 'Media Catalogue management capability is disabled' });

  const fullyEnabled = await request.get('http://127.0.0.1:4321/api/admin/media/contract-readiness', { headers: serviceHeaders });
  expect(fullyEnabled.status()).toBe(200);
  const readiness = (await fullyEnabled.json() as { readiness: {
    managedAssociations: number;
    urlOnlyManagedDependencies: number;
    managedRawUrlProjections: number;
    unreconciledManagedAssociations: number;
    managedProviderErrorAssets: number;
    successfulReconciliationRuns: number;
    ready: boolean;
  } }).readiness;
  expect(readiness.urlOnlyManagedDependencies).toBe(0);
  expect(readiness.managedRawUrlProjections).toBe(0);
  expect(readiness.ready).toBe(
    readiness.unreconciledManagedAssociations === 0
      && readiness.managedProviderErrorAssets === 0
      && (readiness.managedAssociations === 0 || readiness.successfulReconciliationRuns > 0),
  );

  const disabledDeliveryAsset = {
    stableId: 'media-asset:e2e-disabled-rollout-delivery',
    providerAssetId: 'e2e-disabled-rollout-delivery',
    title: 'Disabled rollout delivery',
    attachExerciseName: 'E2E Z Generated 21',
  };
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: disabledDeliveryAsset })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/client-exercise', {
    data: { email: 'e2e-disabled-rollout@example.com', exerciseName: disabledDeliveryAsset.attachExerciseName },
  })).status()).toBe(200);
  const disabledDelivery = await request.get(
    `http://127.0.0.1:4325/api/media/delivery/${encodeURIComponent(disabledDeliveryAsset.stableId)}?impersonate=e2e-disabled-rollout%40example.com`,
  );
  expect(disabledDelivery.status()).toBe(503);
  await expect(disabledDelivery.json()).resolves.toEqual({ error: 'Media temporarily unavailable', retryable: true });

  const enabledWrite = await request.post('http://127.0.0.1:4321/api/admin/media/images/reservations', {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-enabled-rollout-write',
      filename: 'disposable-rollout-check.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      title: 'Disposable rollout check',
      description: null,
      sourceNote: 'Gate verification',
    },
  });
  const enabledBody = await enabledWrite.json() as { reservation?: { id: string } };
  expect(enabledWrite.status(), JSON.stringify(enabledBody)).toBe(201);
  const reservationId = enabledBody.reservation!.id;
  const dismissed = await request.post(`http://127.0.0.1:4321/api/admin/media/reservations/${encodeURIComponent(reservationId)}/dismissals`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-dismiss-enabled-rollout-write' },
  });
  expect(dismissed.status()).toBe(200);
});
