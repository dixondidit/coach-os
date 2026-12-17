import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';

// This file assumes a freshly seeded catalogue: the first scenario asserts the
// complete listing and the Coach OS scenario searches for "coach", which also
// matches the coach-os-* provider ids of assets other specs upload. Run it in
// its own `node e2e/run.mjs` invocation, as CI does, not after other specs.
const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('production exposes a read-only provider-neutral Media Catalogue', async ({ request }) => {
  const providerMutationsBefore = await request.get('http://127.0.0.1:4321/test/provider-mutations');
  const initialProviderMutationCount = (await providerMutationsBefore.json() as { count: number }).count;
  const unauthenticated = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue');
  expect(unauthenticated.status()).toBe(401);

  const gated = await request.get('http://127.0.0.1:4323/api/admin/media/catalogue');
  expect(gated.status()).toBe(403);

  const response = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?q=coach&pageSize=2', {
    headers: serviceHeaders,
  });

  expect(response.status()).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    assets: [
      {
        stableId: 'media-asset:cloudflare-images:image-coach-squat',
        provider: 'cloudflare-images',
        providerAssetId: 'image-coach-squat',
        mediaType: 'image',
        filename: 'coach-squat.png',
        dimensions: { width: null, height: null },
        durationSeconds: null,
        sizeBytes: null,
        processingState: 'ready',
        accessState: 'signed',
        managementStatus: 'discovered',
      },
      {
        stableId: 'media-asset:cloudflare-stream:video-coach-row',
        provider: 'cloudflare-stream',
        providerAssetId: 'video-coach-row',
        mediaType: 'video',
        filename: 'coach-row.mp4',
        dimensions: { width: 1920, height: 1080 },
        durationSeconds: 42.5,
        sizeBytes: 4190963,
        processingState: 'ready',
        accessState: 'public',
        managementStatus: 'discovered',
      },
    ],
    nextCursor: null,
    complete: true,
  });
  const imagesProviderSearch = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('Cloudflare Images')}`, { headers: serviceHeaders });
  const imagesProviderBody = await imagesProviderSearch.json() as { assets: Array<{ provider: string }> };
  expect(imagesProviderBody.assets).toEqual(expect.arrayContaining([expect.objectContaining({ provider: 'cloudflare-images' })]));
  const streamProviderSearch = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('Cloudflare Stream')}`, { headers: serviceHeaders });
  const streamProviderBody = await streamProviderSearch.json() as { assets: Array<{ provider: string }> };
  expect(streamProviderBody.assets).toEqual(expect.arrayContaining([expect.objectContaining({ provider: 'cloudflare-stream' })]));

  const firstPage = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?pageSize=2', { headers: serviceHeaders });
  expect(firstPage.status()).toBe(200);
  const firstPageBody = await firstPage.json() as { assets: unknown[]; nextCursor: string | null; complete: boolean };
  expect(firstPageBody.assets).toHaveLength(2);
  expect(firstPageBody.nextCursor).not.toBeNull();
  expect(firstPageBody.complete).toBe(false);

  const remainingAssets: Array<{ provider: string; filename: string }> = [];
  let nextCursor = firstPageBody.nextCursor;
  let complete = firstPageBody.complete;
  for (let pageNumber = 2; !complete && pageNumber <= 10; pageNumber += 1) {
    const pageResponse = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?pageSize=2&cursor=${encodeURIComponent(nextCursor!)}`, { headers: serviceHeaders });
    expect(pageResponse.status()).toBe(200);
    const pageBody = await pageResponse.json() as {
      assets: Array<{ provider: string; filename: string }>;
      nextCursor: string | null;
      complete: boolean;
    };
    remainingAssets.push(...pageBody.assets);
    nextCursor = pageBody.nextCursor;
    complete = pageBody.complete;
  }
  expect(complete).toBe(true);
  expect(nextCursor).toBeNull();
  expect(remainingAssets).toEqual(expect.arrayContaining([
    expect.objectContaining({ provider: 'cloudflare-stream', filename: 'coach-row.mp4' }),
    expect.objectContaining({ provider: 'cloudflare-stream', filename: 'home-hero.mp4' }),
  ]));

  const managedAssetFixture = await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId: 'media-asset:managed-missing', providerAssetId: 'image-managed-missing', title: 'Archived Poster', attachExerciseName: 'E2E Z Generated 47' },
  });
  expect(managedAssetFixture.status()).toBe(200);
  const domainSearch = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?q=Archived%20Poster', { headers: serviceHeaders });
  await expect(domainSearch.json()).resolves.toMatchObject({
    assets: [{
      stableId: 'media-asset:managed-missing',
      providerAssetId: 'image-managed-missing',
      title: 'Archived Poster',
      managementStatus: 'managed',
      processingState: 'missing',
    }],
  });
  const exerciseSearch = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?q=E2E%20Z%20Generated%2047', { headers: serviceHeaders });
  const exerciseSearchBody = await exerciseSearch.json() as { assets: Array<{ stableId: string }> };
  expect(exerciseSearchBody.assets).toEqual(expect.arrayContaining([
    expect.objectContaining({ stableId: 'media-asset:managed-missing' }),
  ]));

  const providerMutations = await request.get('http://127.0.0.1:4321/test/provider-mutations');
  await expect(providerMutations.json()).resolves.toEqual({ count: initialProviderMutationCount });
});

test('production projects editable policy, version, and cleanup state for daily Media Catalogue management', async ({ request }) => {
  const fixture = await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: 'media-asset:e2e-catalogue-management',
      providerAssetId: 'e2e-catalogue-management',
      title: 'E2E Catalogue Management Poster',
      originalFilename: 'private-original-management-poster.png',
      lifecycleStatus: 'retired',
      attachExerciseName: 'E2E Z Generated 47',
      providerDiscoverable: true,
    },
  });
  expect(fixture.status()).toBe(200);

  const response = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('E2E Catalogue Management Poster')}`, {
    headers: serviceHeaders,
  });
  expect(response.status()).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    assets: [{
      stableId: 'media-asset:e2e-catalogue-management',
      accessPolicy: 'private',
      lifecycleStatus: 'retired',
      catalogueVersion: 1,
      attachedExerciseNames: ['E2E Z Generated 47'],
      cleanupStates: ['retired'],
    }],
  });
  const originalFilenameSearch = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('private-original-management-poster.png')}`, {
    headers: serviceHeaders,
  });
  await expect(originalFilenameSearch.json()).resolves.toMatchObject({
    assets: [{ stableId: 'media-asset:e2e-catalogue-management', filename: 'private-original-management-poster.png' }],
  });
  const stableIdentitySearch = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('media-asset:e2e-catalogue-management')}`, { headers: serviceHeaders });
  await expect(stableIdentitySearch.json()).resolves.toMatchObject({ assets: [{ stableId: 'media-asset:e2e-catalogue-management' }] });
});

test('permanent deletion requires a fresh unreferenced never-published provider check and exact irreversible confirmation', async ({ request }) => {
  const stableId = 'media-asset:e2e-permanent-deletion';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, providerAssetId: 'e2e-permanent-deletion', title: 'E2E Permanent Deletion', providerDiscoverable: true },
  })).status()).toBe(200);
  const endpoint = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`;

  const inspectionResponse = await request.post(`${endpoint}/deletion-checks`, { headers: serviceHeaders, data: { localReferences: [] } });
  expect(inspectionResponse.status()).toBe(200);
  await expect(inspectionResponse.json()).resolves.toMatchObject({
    inspection: {
      eligibility: { eligible: true, blockers: [] },
      references: [],
      provider: { exists: true, private: true, scheduledDeletionAt: null },
      warning: expect.stringContaining('Unknown external consumers cannot be disproven'),
    },
  });

  const incomplete = await request.delete(endpoint, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-delete-incomplete', confirmedStableId: stableId, acknowledgedExternalConsumers: false, localReferences: [] },
  });
  expect(incomplete.status()).toBe(400);

  const deleted = await request.delete(endpoint, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-delete-confirmed', confirmedStableId: stableId, acknowledgedExternalConsumers: true, localReferences: [] },
  });
  expect(deleted.status()).toBe(200);
  await expect(deleted.json()).resolves.toMatchObject({ deleted: true, stableId, recordedOutcome: false });

  const replay = await request.delete(endpoint, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-delete-confirmed', confirmedStableId: stableId, acknowledgedExternalConsumers: true, localReferences: [] },
  });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({ deleted: true, stableId, recordedOutcome: true });
});

test('a retired asset with a live Exercise reference stays undeletable, and its publication history is reported for acknowledgement', async ({ request }) => {
  const stableId = 'media-asset:e2e-published-retirement-safety';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, providerAssetId: 'e2e-published-retirement-safety', title: 'E2E Published Retirement Safety', providerDiscoverable: true, attachExerciseName: 'E2E Z Generated 46' },
  })).status()).toBe(200);
  const endpoint = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`;
  const retired = await request.post(`${endpoint}/retirements`, {
    headers: serviceHeaders,
    data: { commandKey: 'command:e2e-published-retirement', expectedCatalogueVersion: 1 },
  });
  expect(retired.status()).toBe(200);
  await expect(retired.json()).resolves.toMatchObject({ asset: { stableId, lifecycleStatus: 'retired', catalogueVersion: 2 } });
  const actionHistory = await request.get(`${endpoint}/actions`, { headers: serviceHeaders });
  await expect(actionHistory.json()).resolves.toMatchObject({ actions: [expect.objectContaining({
    actionType: 'retire-media-asset',
    status: 'succeeded',
    before: { lifecycleStatus: 'active' },
    after: { lifecycleStatus: 'retired' },
  })] });
  const inspection = await request.post(`${endpoint}/deletion-checks`, { headers: serviceHeaders, data: { localReferences: [] } });
  expect(inspection.status()).toBe(200);
  await expect(inspection.json()).resolves.toMatchObject({ inspection: {
    eligibility: {
      eligible: false,
      blockers: expect.arrayContaining([expect.stringContaining('published-exercise-media')]),
      requiresHistoricalPublicationAcknowledgement: true,
      warnings: [expect.stringContaining('previously published')],
    },
    references: expect.arrayContaining([expect.objectContaining({ class: 'published-exercise-media', count: 1 })]),
  } });
});

test('production rejects a stale Media Asset edit with the current version for refresh and retry', async ({ request }) => {
  const stableId = 'media-asset:e2e-catalogue-conflict';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, providerAssetId: 'e2e-catalogue-conflict', title: 'E2E Conflict Original' },
  })).status()).toBe(200);
  const endpoint = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`;

  const accepted = await request.patch(endpoint, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-catalogue-edit-accepted',
      expectedCatalogueVersion: 1,
      title: 'E2E Conflict Accepted',
      description: 'First editor won.',
      sourceNote: null,
      accessPolicy: 'private',
      lifecycleStatus: 'active',
    },
  });
  expect(accepted.status()).toBe(200);
  await expect(accepted.json()).resolves.toMatchObject({
    asset: {
      stableId,
      title: 'E2E Conflict Accepted',
      accessPolicy: 'private',
      lifecycleStatus: 'active',
      catalogueVersion: 2,
    },
  });

  const stale = await request.patch(endpoint, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-catalogue-edit-stale',
      expectedCatalogueVersion: 1,
      title: 'E2E Conflict Stale',
      description: null,
      sourceNote: null,
      accessPolicy: 'private',
      lifecycleStatus: 'active',
    },
  });
  expect(stale.status()).toBe(409);
  await expect(stale.json()).resolves.toMatchObject({
    error: 'Media Asset information changed. Refresh and retry.',
    currentAsset: {
      stableId,
      title: 'E2E Conflict Accepted',
      lifecycleStatus: 'active',
      catalogueVersion: 2,
    },
  });
});

test('production retains append-only Media Action history and restores earlier information through a new action', async ({ request }) => {
  const stableId = 'media-asset:e2e-catalogue-history';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId, providerAssetId: 'e2e-catalogue-history', title: 'E2E History Original', providerDiscoverable: true },
  })).status()).toBe(200);
  const assetEndpoint = `http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`;

  const edited = await request.patch(assetEndpoint, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-catalogue-history-edit',
      expectedCatalogueVersion: 1,
      title: 'E2E History Edited',
      description: 'A reversible edit.',
      sourceNote: 'Internal evidence only.',
      accessPolicy: 'public',
      lifecycleStatus: 'active',
    },
  });
  expect(edited.status()).toBe(200);

  const historyResponse = await request.get(`${assetEndpoint}/actions`, { headers: serviceHeaders });
  expect(historyResponse.status()).toBe(200);
  const history = await historyResponse.json() as {
    actions: Array<{ id: string; actionType: string; status: string; before: Record<string, unknown>; after: Record<string, unknown>; restorable: boolean }>;
  };
  expect(history.actions).toHaveLength(1);
  expect(history.actions[0]).toMatchObject({
    actionType: 'edit-media-information',
    status: 'succeeded',
    before: { title: 'E2E History Original', accessPolicy: 'private', lifecycleStatus: 'active' },
    after: { title: 'E2E History Edited', accessPolicy: 'public', lifecycleStatus: 'active' },
    restorable: true,
  });

  const restored = await request.post(`${assetEndpoint}/restores`, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-catalogue-history-restore',
      sourceActionId: history.actions[0].id,
      expectedCatalogueVersion: 2,
    },
  });
  expect(restored.status()).toBe(200);
  await expect(restored.json()).resolves.toMatchObject({
    asset: {
      stableId,
      title: 'E2E History Original',
      description: null,
      sourceNote: null,
      accessPolicy: 'private',
      lifecycleStatus: 'active',
      catalogueVersion: 3,
    },
    recordedOutcome: false,
  });

  const appendedHistory = await (await request.get(`${assetEndpoint}/actions`, { headers: serviceHeaders })).json() as { actions: Array<{ actionType: string }> };
  expect(appendedHistory.actions.map((action) => action.actionType)).toEqual(expect.arrayContaining([
    'restore-media-information',
    'edit-media-information',
  ]));
  expect(appendedHistory.actions).toHaveLength(2);
  const restoredCatalogue = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('E2E History Original')}`, { headers: serviceHeaders });
  await expect(restoredCatalogue.json()).resolves.toMatchObject({
    assets: [{ stableId, accessPolicy: 'private', accessState: 'signed' }],
  });
});

test('production derives suggestion-only duplicate, failed, and Unattached cleanup states', async ({ request }) => {
  const fixtures = [
    {
      stableId: 'media-asset:e2e-cleanup-duplicate-a',
      providerAssetId: 'e2e-cleanup-duplicate-a',
      title: 'E2E Cleanup Duplicate A',
      contentFingerprint: 'sha256:e2e-same-content',
      originalFilename: 'same-coach-demo.png',
      sizeBytes: 4_000_000,
    },
    {
      stableId: 'media-asset:e2e-cleanup-duplicate-b',
      providerAssetId: 'e2e-cleanup-duplicate-b',
      title: 'E2E Cleanup Duplicate B',
      contentFingerprint: 'sha256:e2e-same-content',
      originalFilename: 'same-coach-demo.png',
      sizeBytes: 4_000_000,
      attachExerciseName: 'E2E Z Generated 47',
    },
    {
      stableId: 'media-asset:e2e-cleanup-failed',
      providerAssetId: 'e2e-cleanup-failed',
      title: 'E2E Cleanup Failed',
      providerStatus: 'error',
      originalFilename: 'same-coach-demo.png',
      sizeBytes: 4_000_000,
    },
  ];
  for (const fixture of fixtures) {
    expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: fixture })).status()).toBe(200);
  }

  const response = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?q=E2E%20Cleanup&pageSize=20', { headers: serviceHeaders });
  expect(response.status()).toBe(200);
  const payload = await response.json() as { assets: Array<{ stableId: string; cleanupStates: string[] }> };
  const states = Object.fromEntries(payload.assets.map((asset) => [asset.stableId, asset.cleanupStates]));
  expect(states).toMatchObject({
    'media-asset:e2e-cleanup-duplicate-a': ['possible-duplicate', 'unattached'],
    'media-asset:e2e-cleanup-duplicate-b': ['possible-duplicate'],
    'media-asset:e2e-cleanup-failed': ['possible-duplicate', 'failed', 'unattached'],
  });
});

test('production applies an explicit Images access-policy edit to Cloudflare before recording it', async ({ request }) => {
  const stableId = 'media-asset:e2e-images-public-policy';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      providerAssetId: 'e2e-images-public-policy',
      title: 'E2E Images Public Policy',
      providerDiscoverable: true,
      requireSignedURLs: true,
      attachExerciseName: 'E2E Z Generated 32',
    },
  })).status()).toBe(200);
  const mutationsBefore = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };

  const edited = await request.patch(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-images-public-policy',
      expectedCatalogueVersion: 1,
      title: 'E2E Images Public Policy',
      description: null,
      sourceNote: null,
      accessPolicy: 'public',
      lifecycleStatus: 'active',
    },
  });
  const editedBody = await edited.json();
  expect(edited.status(), JSON.stringify(editedBody)).toBe(200);
  expect(editedBody).toMatchObject({ asset: { stableId, accessPolicy: 'public', catalogueVersion: 2 } });
  const mutationsAfter = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  expect(mutationsAfter.count).toBe(mutationsBefore.count + 1);

  const catalogue = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('E2E Images Public Policy')}`, { headers: serviceHeaders });
  await expect(catalogue.json()).resolves.toMatchObject({
    assets: [{ stableId, accessPolicy: 'public', accessState: 'public' }],
  });

  const publicSnapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    exercises: Array<{ canonicalName: string; primaryDemo: { url: string; mediaType: string; mediaAssetStableId: string | null } | null }>;
  };
  expect(publicSnapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 32')?.primaryDemo).toMatchObject({
    url: 'https://imagedelivery.net/e2e-account-hash/e2e-images-public-policy/coach-preview',
    mediaType: 'external',
    mediaAssetStableId: stableId,
  });

  const restoredPrivate = await request.patch(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-images-private-policy',
      expectedCatalogueVersion: 2,
      title: 'E2E Images Public Policy',
      description: null,
      sourceNote: null,
      accessPolicy: 'private',
      lifecycleStatus: 'active',
    },
  });
  const restoredPrivateBody = await restoredPrivate.json();
  expect(restoredPrivate.status(), JSON.stringify(restoredPrivateBody)).toBe(200);
  expect(restoredPrivateBody).toMatchObject({ asset: { stableId, accessPolicy: 'private', catalogueVersion: 3 } });
  const privateSnapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as typeof publicSnapshot;
  expect(privateSnapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 32')?.primaryDemo).toMatchObject({
    url: 'https://imagedelivery.net/e2e-account-hash/e2e-images-public-policy/coach-preview',
    mediaType: 'image',
    mediaAssetStableId: stableId,
  });
});

test('production applies an explicit Stream access-policy edit to Cloudflare before recording it', async ({ request }) => {
  const stableId = 'media-asset:e2e-stream-public-policy';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      provider: 'cloudflare-stream',
      providerAssetId: 'e2e-stream-public-policy',
      mediaType: 'video',
      title: 'E2E Stream Public Policy',
      providerDiscoverable: true,
      requireSignedURLs: true,
    },
  })).status()).toBe(200);

  const edited = await request.patch(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-stream-public-policy',
      expectedCatalogueVersion: 1,
      title: 'E2E Stream Public Policy',
      description: null,
      sourceNote: null,
      accessPolicy: 'public',
      lifecycleStatus: 'active',
      containsSpokenInstruction: true,
    },
  });
  expect(edited.status()).toBe(200);
  await expect(edited.json()).resolves.toMatchObject({ asset: { stableId, accessPolicy: 'public', catalogueVersion: 2 } });

  const catalogue = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('E2E Stream Public Policy')}`, { headers: serviceHeaders });
  await expect(catalogue.json()).resolves.toMatchObject({
    assets: [{ stableId, accessPolicy: 'public', accessState: 'public' }],
  });
});

test('Coach OS browses and retains a clearly labeled Media Catalogue cache', async ({ page }) => {
  const initialRefresh = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/media-catalogue' && url.searchParams.get('refresh') === '1';
  });
  await page.goto('/media?pageSize=2');
  await initialRefresh;

  await expect(page.getByRole('heading', { name: 'Media Catalogue' })).toBeVisible();
  await expect(page.getByText('Live catalogue')).toBeVisible();
  await expect(page.getByText(/Last refreshed/)).toBeVisible();
  const allAssets = page.getByRole('button', { name: 'All assets', exact: true });
  await expect(allAssets).toHaveAttribute('aria-pressed', 'true');
  for (const button of [page.getByRole('button', { name: 'Refresh catalogue', exact: true }), allAssets]) {
    await expect(button).toHaveCSS('background-color', 'rgb(119, 229, 197)');
    await expect(button).toHaveCSS('color', 'rgb(0, 0, 0)');
  }
  await page.screenshot({ path: 'test-results/playwright/media-catalogue.png' });

  const assetTitles = page.getByRole('article', { name: /Media Asset/ }).getByRole('heading', { level: 3 });
  // Both pages hold two cards, so a card count cannot tell page 2 from page 1.
  // Each turn waits for the catalogue response the click issues; the component
  // rewrites the URL only after that response is applied, and the titles are
  // polled rather than read once so a not-yet-rendered page cannot be sampled.
  async function turnPage(name: 'Next page' | 'Previous page', targetPage: number) {
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => {
        const url = new URL(candidate.url());
        return url.pathname === '/api/media-catalogue'
          && candidate.request().method() === 'GET'
          && url.searchParams.get('page') === String(targetPage);
      }),
      page.getByRole('button', { name }).click(),
    ]);
    expect(response.status(), `${name} catalogue request`).toBe(200);
  }

  const firstPageAssets = await assetTitles.allTextContents();
  expect(firstPageAssets).toHaveLength(2);
  await turnPage('Next page', 2);
  await expect(page).toHaveURL(/[?&]page=2/);
  await expect.poll(() => assetTitles.allTextContents()).not.toEqual(firstPageAssets);
  await turnPage('Previous page', 1);
  await expect(page).not.toHaveURL(/[?&]page=\d/);
  await expect.poll(() => assetTitles.allTextContents()).toEqual(firstPageAssets);

  await page.getByLabel('Search Media Catalogue').fill('coach');
  await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/media-catalogue') && response.request().method() === 'GET'),
    page.getByRole('button', { name: 'Search' }).click(),
  ]);

  const image = page.getByRole('article', { name: 'coach-squat.png Media Asset' });
  await image.getByText('Provider details', { exact: true }).click();
  await expect(image).toContainText('Cloudflare Images');
  await expect(image).toContainText('Dimensions—');
  await expect(image).toContainText('Size—');
  await expect(image).toContainText('Ready');
  await expect(image).toContainText('Signed');
  await expect(image).toContainText('Discovered');

  const video = page.getByRole('article', { name: 'coach-row.mp4 Media Asset' });
  await video.getByText('Provider details', { exact: true }).click();
  await expect(video).toContainText('Cloudflare Stream');
  await expect(video).toContainText('42.5 sec');
  await expect(video).toContainText('4 MB');
  await expect(page.getByRole('article', { name: /Media Asset/ })).toHaveCount(2);

  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await expect(page.getByText('Cached catalogue')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh catalogue' })).toBeDisabled();

  await page.route('**/api/media-catalogue**', (route) => route.abort());
  await page.reload();
  await expect(page.getByText('Cached catalogue')).toBeVisible();
  // The message now surfaces the actual fetch-failure reason instead of a
  // generic "production catalogue is unavailable" line (#120) — assert the
  // stable prefix rather than the exact reason text, which is browser-specific.
  await expect(page.getByText(/^Showing cached data — .+\.$/)).toBeVisible();
  await expect(page.getByRole('article', { name: 'coach-squat.png Media Asset' })).toBeVisible();
  await expect(page.getByRole('article', { name: 'coach-row.mp4 Media Asset' })).toBeVisible();
});

test('Coach OS exposes cleanup views, read-only provider facts, attachment usage, and advisory usage warnings', async ({ request, page }, { retry }) => {
  // Playwright retries share the same disposable catalogue.
  const unattachedId = `e2e-browser-unattached-${retry}`;
  const attachedId = `e2e-browser-attached-${retry}`;
  const unattachedTitle = `E2E Browser Unattached Video ${retry}`;
  const attachedTitle = `E2E Browser Attached Video ${retry}`;
  for (const fixture of [
    { providerAssetId: unattachedId, title: unattachedTitle },
    { providerAssetId: attachedId, title: attachedTitle, attachExerciseName: 'E2E Z Generated 47' },
  ]) {
    const response = await request.post('http://127.0.0.1:4321/test/media-asset', { data: {
      ...fixture,
      stableId: `media-asset:${fixture.providerAssetId}`,
      provider: 'cloudflare-stream',
      mediaType: 'video',
      durationSeconds: 90,
      contentFingerprint: `sha256:e2e-browser-duplicate-${retry}`,
      providerDiscoverable: true,
    } });
    expect(response.status(), await response.text()).toBe(200);
  }

  await page.goto('/media?pageSize=48');
  const unattachedCard = page.getByRole('article', { name: `${unattachedTitle} Media Asset`, exact: true });
  const attachedCard = page.getByRole('article', { name: `${attachedTitle} Media Asset`, exact: true });
  await expect(unattachedCard).toBeVisible();
  await expect(unattachedCard.getByText('Provider ID', { exact: true })).toBeHidden();
  await unattachedCard.getByText('Provider details', { exact: true }).click();
  await expect(unattachedCard).toContainText('Provider facts · read-only');
  await expect(unattachedCard).toContainText('Provider ID');
  await expect(unattachedCard).toContainText(unattachedId);
  await expect(unattachedCard).toContainText('Uploaded');
  await expect(unattachedCard).toContainText('Provider modified');
  await expect(unattachedCard).toContainText('Used by 0 Exercises');
  await expect(attachedCard).toContainText('Used by 1 Exercise');

  const filter = page.getByRole('button', { name: 'Unattached', exact: true });
  await filter.click();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(unattachedCard).toBeVisible();
  await expect(attachedCard).not.toBeVisible();

  await page.getByText('Usage warning settings').click();
  await page.getByLabel('Size warning threshold in MB').fill('0.0001');
  await page.getByLabel('Duration warning threshold in minutes').fill('0.1');
  await page.getByRole('button', { name: 'Save usage warnings' }).click();
  await expect(unattachedCard).toContainText('Size usage warning');
  await expect(unattachedCard).toContainText('Duration usage warning');
});

test('Coach OS refreshes stale edits, retries, and restores earlier Media Asset information from history', async ({ request, page }) => {
  const stableId = 'media-asset:e2e-browser-history';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      providerAssetId: 'e2e-browser-history',
      title: 'E2E Browser History Original',
      providerDiscoverable: true,
    },
  })).status()).toBe(200);

  await page.goto(`/media?q=${encodeURIComponent('E2E Browser History Original')}&pageSize=48`);
  const originalCard = page.getByRole('article', { name: 'E2E Browser History Original Media Asset' });
  await originalCard.getByRole('button', { name: 'Manage information' }).click();
  let dialog = page.getByRole('dialog', { name: 'Manage E2E Browser History Original' });
  await expect(dialog.getByLabel('Media Access Policy')).toHaveValue('private');
  await expect(dialog).toContainText('Lifecycle: Active');

  const concurrent = await request.patch(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-browser-history-concurrent',
      expectedCatalogueVersion: 1,
      title: 'E2E Browser History Concurrent',
      description: 'Saved by another editor.',
      sourceNote: null,
      accessPolicy: 'private',
      lifecycleStatus: 'active',
    },
  });
  expect(concurrent.status()).toBe(200);

  await dialog.getByLabel('Internal title').fill('E2E Browser History Stale');
  await dialog.getByRole('button', { name: 'Save information' }).click();
  await expect(dialog.getByRole('alert')).toContainText('refreshed to the current values');
  await expect(dialog.getByLabel('Internal title')).toHaveValue('E2E Browser History Concurrent');

  await dialog.getByLabel('Internal title').fill('E2E Browser History Retry');
  await dialog.getByLabel('Media Access Policy').selectOption('public');
  // Asset-level facts for agents (issue #211) ride on the same edit command.
  await dialog.getByLabel('Media role').selectOption('demonstration');
  await dialog.getByLabel('Recorded with').selectOption('client-session');
  await dialog.getByLabel('Agent notes (Markdown)').fill('Front view, then side at 0:40. Cue: ribs down.');
  await expect(dialog).toContainText('Reviewed');
  await dialog.getByRole('button', { name: 'Save information' }).click();
  const retryCard = page.getByRole('article', { name: 'E2E Browser History Retry Media Asset' });
  await expect(retryCard).toBeVisible();
  const retried = await request.get(`http://127.0.0.1:4321/api/admin/media/catalogue?q=${encodeURIComponent('E2E Browser History Retry')}`, { headers: serviceHeaders });
  await expect(retried.json()).resolves.toMatchObject({
    assets: [{
      stableId,
      mediaRole: 'demonstration',
      recordedWith: 'client-session',
      agentNotes: 'Front view, then side at 0:40. Cue: ribs down.',
      agentNotesOrigin: 'reviewed',
      supersededByStableId: null,
    }],
  });

  await retryCard.getByText('Manage asset', { exact: true }).click();
  await retryCard.getByRole('button', { name: 'Retire' }).click();
  const retirementDialog = page.getByRole('dialog', { name: 'Retire E2E Browser History Retry' });
  await retirementDialog.getByRole('button', { name: 'Confirm retirement' }).click();
  await expect(retirementDialog).not.toBeVisible();

  await retryCard.getByRole('button', { name: 'Manage information' }).click();
  dialog = page.getByRole('dialog', { name: 'Manage E2E Browser History Retry' });
  const history = dialog.getByRole('region', { name: 'Media Action history' });
  await expect(history).toContainText('Edit Media Information');
  await expect(history).toContainText('Description');
  await expect(history).toContainText('Media Access Policy');
  await expect(history).toContainText('Lifecycle');
  await expect(history).toContainText('Media role');
  await expect(history).toContainText('— → Demonstration');
  await expect(history).toContainText('Agent notes');
  const restoreButton = history.getByRole('button', { name: 'Restore values from before E2E Browser History Retry' });

  const restoreConflict = await request.patch(`http://127.0.0.1:4321/api/admin/media/assets/${encodeURIComponent(stableId)}`, {
    headers: serviceHeaders,
    data: {
      commandKey: 'command:e2e-browser-history-restore-conflict',
      expectedCatalogueVersion: 4,
      title: 'E2E Browser History Restore Conflict',
      description: 'Changed while restore history was open.',
      sourceNote: 'Concurrent attribution',
      accessPolicy: 'public',
      lifecycleStatus: 'retired',
    },
  });
  expect(restoreConflict.status()).toBe(200);

  await restoreButton.click();
  await expect(dialog.getByRole('alert')).toContainText('refreshed to the current values');
  await expect(dialog.getByLabel('Internal title')).toHaveValue('E2E Browser History Restore Conflict');
  await expect(restoreButton.locator('..')).toContainText('Restore preview · current → earlier values');
  await expect(restoreButton.locator('..')).toContainText('Concurrent attribution → —');
  await restoreButton.click();
  await expect(page.getByRole('article', { name: 'E2E Browser History Concurrent Media Asset' })).toBeVisible();
});

test('client delivery and dashboard surfaces exclude Media Catalogue-only information', async ({ request, page }) => {
  const stableId = 'media-asset:e2e-client-visibility';
  const clientEmail = 'e2e-media-visibility@example.com';
  const exerciseName = 'E2E Z Generated 47';
  const internalValues = [
    'E2E Internal Catalogue Title',
    'E2E internal catalogue description',
    'E2E private source evidence',
    'e2e-private-original-filename.png',
  ];
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId,
      providerAssetId: 'e2e-client-visibility',
      title: internalValues[0],
      description: internalValues[1],
      sourceNote: internalValues[2],
      originalFilename: internalValues[3],
      providerDiscoverable: true,
      attachExerciseName: exerciseName,
    },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/client-exercise', {
    data: { email: clientEmail, exerciseName },
  })).status()).toBe(200);

  const delivery = await request.get(`http://127.0.0.1:4323/api/media/delivery/${encodeURIComponent(stableId)}?impersonate=${encodeURIComponent(clientEmail)}`);
  expect(delivery.status()).toBe(200);
  const deliveryBody = await delivery.text();
  for (const value of internalValues) expect(deliveryBody).not.toContain(value);

  await page.goto(`http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=${encodeURIComponent(clientEmail)}`);
  await expect(page.getByText(exerciseName, { exact: true })).toBeVisible();
  const dashboard = await page.locator('body').innerText();
  for (const value of internalValues) expect(dashboard).not.toContain(value);
});
