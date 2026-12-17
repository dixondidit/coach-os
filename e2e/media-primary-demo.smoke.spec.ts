import { reviewAndPublish } from './support/review-and-publish';
import { registerClientFixture, savePlanFixture } from './support/plan-fixture';
import { expect, test } from '@playwright/test';
import { serviceIdentity } from './support/service-identity';
import type { ProgramDay } from '../src/lib/programGroups';
import { prescriptionNamed, publishedDay } from './support/published-plan';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('production publishes only Association-Ready images as Primary Demo and records stable presentation identity', async ({ request }) => {
  const snapshotEndpoint = 'http://127.0.0.1:4324/api/admin/library/snapshot';
  const publishEndpoint = 'http://127.0.0.1:4324/api/admin/library/publish';
  const baseline = await (await request.get(snapshotEndpoint)).json() as {
    version: string;
    exercises: Array<{
      stableId: string;
      canonicalName: string;
      primaryDemo: null | { url: string; mediaAssetStableId: string | null };
    }>;
  };
  const exercise = baseline.exercises.find((item) => item.canonicalName === 'E2E Z Generated 20')!;
  const blockedStableId = 'media-asset:e2e-not-association-ready';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: blockedStableId,
      providerAssetId: 'e2e-not-association-ready',
      title: 'Unmanaged candidate',
      managementStatus: 'discovered',
    },
  })).status()).toBe(200);

  const rejected = await request.post(publishEndpoint, {
    headers: serviceHeaders,
    data: {
      operations: [
        {
          stableId: exercise.stableId,
          field: 'canonicalName',
          baselineValue: exercise.canonicalName,
          proposedValue: 'E2E Atomic Rename Must Not Publish',
          baselineVersion: baseline.version,
        },
        {
          stableId: exercise.stableId,
          field: 'primaryDemo',
          baselineValue: exercise.primaryDemo!.url,
          proposedValue: 'https://imagedelivery.net/e2e-account-hash/e2e-not-association-ready/coach-preview',
          baselineMediaAssetStableId: exercise.primaryDemo!.mediaAssetStableId,
          proposedMediaAssetStableId: blockedStableId,
          baselineVersion: baseline.version,
        },
      ],
    },
  });
  expect(rejected.status()).toBe(409);
  await expect(rejected.json()).resolves.toMatchObject({
    error: 'Only an Association-Ready Media Asset can be added as Exercise Media',
    code: 'publication_conflict',
  });
  const afterRejection = await (await request.get(snapshotEndpoint)).json() as typeof baseline;
  expect(afterRejection.exercises.find((item) => item.stableId === exercise.stableId)?.canonicalName).toBe(exercise.canonicalName);

  const readyStableId = 'media-asset:e2e-association-ready';
  const readyDeliveryUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-association-ready/coach-preview';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: readyStableId,
      providerAssetId: 'e2e-association-ready',
      title: 'Association-ready Primary Demo',
      deliveryUrl: readyDeliveryUrl,
    },
  })).status()).toBe(200);
  const published = await request.post(publishEndpoint, {
    headers: serviceHeaders,
    data: {
      stableId: exercise.stableId,
      field: 'primaryDemo',
      baselineValue: exercise.primaryDemo!.url,
      proposedValue: readyDeliveryUrl,
      baselineMediaAssetStableId: exercise.primaryDemo!.mediaAssetStableId,
      proposedMediaAssetStableId: readyStableId,
      baselineVersion: baseline.version,
    },
  });
  expect(published.status()).toBe(200);
  const payload = await published.json() as { snapshot: typeof baseline };
  expect(payload.snapshot.exercises.find((item) => item.stableId === exercise.stableId)?.primaryDemo).toMatchObject({
    url: readyDeliveryUrl,
    mediaAssetStableId: readyStableId,
  });
  expect(JSON.stringify(payload)).not.toContain('sig=');

  const raceExercise = payload.snapshot.exercises.find((item) => item.canonicalName === 'E2E Z Generated 24')!;
  const raceStableId = 'media-asset:e2e-atomic-readiness-race';
  const raceDeliveryUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-atomic-readiness-race/coach-preview';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId: raceStableId, providerAssetId: 'e2e-atomic-readiness-race', title: 'Atomic readiness race', deliveryUrl: raceDeliveryUrl },
  })).status()).toBe(200);
  expect((await request.post('http://127.0.0.1:4321/test/retire-media-during-publication')).status()).toBe(200);
  const raced = await request.post(publishEndpoint, {
    headers: serviceHeaders,
    data: { operations: [{
      stableId: raceExercise.stableId,
      field: 'canonicalName',
      baselineValue: raceExercise.canonicalName,
      proposedValue: 'E2E Atomic Readiness Rename Must Roll Back',
      baselineVersion: payload.snapshot.version,
    }, {
      stableId: raceExercise.stableId,
      field: 'primaryDemo',
      baselineValue: raceExercise.primaryDemo!.url,
      proposedValue: raceDeliveryUrl,
      baselineMediaAssetStableId: raceExercise.primaryDemo!.mediaAssetStableId,
      proposedMediaAssetStableId: raceStableId,
      baselineVersion: payload.snapshot.version,
    }] },
  });
  expect(raced.status()).toBe(409);
  await expect(raced.json()).resolves.toEqual({ error: 'Media Asset is unavailable for publication', code: 'publication_conflict' });
  const afterRace = await (await request.get(snapshotEndpoint)).json() as typeof baseline;
  expect(afterRace.exercises.find((item) => item.stableId === raceExercise.stableId)).toMatchObject({
    canonicalName: raceExercise.canonicalName,
    primaryDemo: raceExercise.primaryDemo,
  });
});

test('Coach OS preserves and publishes a Primary Demo identity-only change', async ({ request }) => {
  // Astro 7's CSRF origin check 403s bodyless POSTs (no Content-Type) whose
  // Origin doesn't match; Playwright's request fixture sends no Origin.
  expect((await request.post('http://127.0.0.1:4322/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } })).status()).toBe(200);
  const baseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    version: string;
    exercises: Array<{ stableId: string; canonicalName: string; primaryDemo: { url: string; mediaAssetStableId: string | null } | null }>;
  };
  const exercise = baseline.exercises.find((candidate) => candidate.canonicalName === 'E2E Z Generated 23')!;
  const mediaAssetStableId = 'media-asset:e2e-identity-only-primary-demo';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: mediaAssetStableId,
      providerAssetId: 'e2e-identity-only-primary-demo',
      title: 'Identity-only Primary Demo',
      deliveryUrl: exercise.primaryDemo!.url,
    },
  })).status()).toBe(200);
  const operation = {
    stableId: exercise.stableId,
    field: 'primaryDemo',
    baselineValue: exercise.primaryDemo!.url,
    proposedValue: exercise.primaryDemo!.url,
    baselineMediaAssetStableId: exercise.primaryDemo!.mediaAssetStableId,
    proposedMediaAssetStableId: mediaAssetStableId,
    baselineVersion: baseline.version,
  };
  const beforeCount = await (await request.get('http://127.0.0.1:4322/api/library-changes')).json() as { count: number };
  const staged = await request.post('http://127.0.0.1:4322/api/library-changes', { data: { operations: [operation] } });
  const stagedPayload = await staged.json() as { count?: number; error?: string };
  expect(staged.status(), stagedPayload.error).toBe(200);
  expect(stagedPayload).toMatchObject({ count: beforeCount.count + 1 });

  const published = await request.post('http://127.0.0.1:4322/api/library-publish', { data: operation });
  expect(published.status(), await published.text()).toBe(200);
  const after = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as typeof baseline;
  expect(after.exercises.find((candidate) => candidate.stableId === exercise.stableId)?.primaryDemo).toMatchObject({
    url: exercise.primaryDemo!.url,
    mediaAssetStableId,
  });
});

test('a draft Exercise preserves its managed Primary Demo identity through Review and Publish', async ({ page, request }) => {
  // Astro 7's CSRF origin check 403s bodyless POSTs (no Content-Type) whose
  // Origin doesn't match; Playwright's request fixture sends no Origin.
  expect((await request.post('http://127.0.0.1:4322/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } })).status()).toBe(200);
  const baseline = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    vocabulary: Array<{ stableId: string; type: 'tag' | 'modality' }>;
    exercises: Array<{ canonicalName: string }>;
  };
  const name = 'E2E Draft Managed Primary Demo';
  const mediaAssetStableId = 'media-asset:e2e-draft-managed-primary-demo';
  const deliveryUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-draft-managed-primary-demo/coach-preview';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: { stableId: mediaAssetStableId, providerAssetId: 'e2e-draft-managed-primary-demo', title: 'Draft managed Primary Demo', deliveryUrl },
  })).status()).toBe(200);
  // Astro 7's CSRF origin check 403s bodyless POSTs (no Content-Type) whose
  // Origin doesn't match; Playwright's request fixture sends no Origin.
  const created = await request.post('http://127.0.0.1:4322/api/library-drafts', { headers: { Origin: 'http://127.0.0.1:4322' } });
  const draft = await created.json() as { stableId: string };
  expect(created.status()).toBe(201);
  const updates = [
    { field: 'canonicalName', value: name },
    { field: 'primaryDemo', value: deliveryUrl, mediaAssetStableId },
    { field: 'tags', value: [baseline.vocabulary.find((term) => term.type === 'tag')!.stableId] },
    { field: 'modalities', value: [baseline.vocabulary.find((term) => term.type === 'modality')!.stableId] },
  ];
  for (const update of updates) {
    const response = await request.put('http://127.0.0.1:4322/api/library-drafts', { data: { stableId: draft.stableId, ...update } });
    expect(response.status(), await response.text()).toBe(200);
  }

  await page.goto(`/library?view=all&q=${encodeURIComponent(name)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
  const tile = page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name, exact: true });
  await tile.getByRole('button', { name, exact: true }).click();
  const card = page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('article', { name: `${name} draft`, exact: true });
  await card.getByText('More publishing options', { exact: true }).click();
  const addToReview = card.getByRole('button', { name: 'Add to Review & Publish' });
  await expect(addToReview).toBeEnabled();
  await addToReview.click();
  const staged = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: 'Add Exercise' });
  await expect(staged).toContainText(name);
  const [publication] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/library-publish') && response.request().method() === 'POST'),
    staged.getByRole('button', { name: 'Publish staged change' }).click(),
  ]);
  expect(publication.status()).toBe(200);
  const after = await (await request.get('http://127.0.0.1:4324/api/admin/library/snapshot')).json() as {
    exercises: Array<{ canonicalName: string; primaryDemo: { url: string; mediaAssetStableId: string | null } | null }>;
  };
  expect(after.exercises.find((exercise) => exercise.canonicalName === name)?.primaryDemo).toMatchObject({ url: deliveryUrl, mediaAssetStableId });
});

test('signed client delivery projects the current Exercise demo while retaining the Prescription snapshot and fails closed', async ({ page, request }) => {
  const prescriptionClient = 'e2e-signed-prescription@example.com';
  const assignedClient = 'e2e-signed-assignment@example.com';
  const deniedClient = 'e2e-signed-denied@example.com';
  const workoutDate = await page.evaluate(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  });
  const prescriptionAsset = {
    stableId: 'media-asset:e2e-prescription-delivery',
    providerAssetId: 'e2e-prescription-delivery',
    title: 'Prescription delivery image',
  };
  const assignedAsset = {
    stableId: 'media-asset:e2e-assignment-delivery',
    providerAssetId: 'e2e-assignment-delivery',
    title: 'Assignment delivery image',
    attachExerciseName: 'E2E Z Generated 21',
  };
  const unavailableAsset = {
    stableId: 'media-asset:e2e-unavailable-delivery',
    providerAssetId: 'e2e-unavailable-delivery',
    title: 'Unavailable delivery image',
    deliveryUrl: 'https://example.invalid/unsigned-provider-value',
  };
  const currentExerciseAsset = {
    stableId: 'media-asset:e2e-current-exercise-delivery',
    providerAssetId: 'e2e-current-exercise-delivery',
    title: 'Current exercise delivery image',
    attachExerciseName: 'E2E Z Generated 01',
  };
  for (const asset of [prescriptionAsset, assignedAsset, unavailableAsset, currentExerciseAsset]) {
    expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: asset })).status()).toBe(200);
  }
  expect((await request.post('http://127.0.0.1:4321/test/client-exercise', {
    data: { email: assignedClient, exerciseName: assignedAsset.attachExerciseName },
  })).status()).toBe(200);

  const plan = {
    name: 'Signed Client',
    email: prescriptionClient,
    joined: '2026-01-01',
    trainingPlan: [publishedDay({
      date: workoutDate,
      title: 'Signed delivery day',
      sections: [{
        title: 'Main',
        exercises: [{
          exerciseStableId: 'exercise:9100',
          name: 'Prescription snapshot image',
          sets: '2',
          reps: '8',
          exerciseMedia: [{
            exerciseMediaStableId: 'exercise-media:e2e-prescription-snapshot',
            mediaAssetStableId: prescriptionAsset.stableId,
            mediaType: 'image',
            isPrimary: true,
            displayOrder: 0,
            caption: 'Prescription snapshot caption',
            accessibilityDescription: 'Coach demonstrates the starting position',
            thumbnail: null,
          }],
        }, {
          exerciseStableId: 'exercise:9101',
          name: 'Unavailable snapshot image',
          sets: '2',
          reps: '8',
          exerciseMedia: [{
            exerciseMediaStableId: 'exercise-media:e2e-unavailable-snapshot',
            mediaAssetStableId: unavailableAsset.stableId,
            mediaType: 'image',
            isPrimary: true,
            displayOrder: 0,
            caption: null,
            accessibilityDescription: null,
            thumbnail: null,
          }],
        }],
      }],
    })],
  };
  const saved = await savePlanFixture(request, 'http://127.0.0.1:4324/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: prescriptionClient, data: JSON.stringify(plan) },
  });
  expect(saved.status()).toBe(200);

  const before = Math.floor(Date.now() / 1000);
  const prescriptionDelivery = await request.get(`http://127.0.0.1:4323/api/media/delivery/${encodeURIComponent(prescriptionAsset.stableId)}?impersonate=${encodeURIComponent(prescriptionClient)}`);
  expect(prescriptionDelivery.status()).toBe(200);
  const prescriptionPayload = await prescriptionDelivery.json() as { delivery: { url: string; expiresAt: number } };
  expect(prescriptionPayload.delivery.url).toMatch(/^https:\/\/imagedelivery\.net\/.*[?&]exp=.*[?&]sig=/);
  expect(prescriptionPayload.delivery.expiresAt).toBeGreaterThanOrEqual(before + 4 * 60 * 60 - 2);
  expect(prescriptionPayload.delivery.expiresAt).toBeLessThanOrEqual(before + 4 * 60 * 60 + 5);

  const assignedDelivery = await request.get(`http://127.0.0.1:4323/api/media/delivery/${encodeURIComponent(assignedAsset.stableId)}?impersonate=${encodeURIComponent(assignedClient)}`);
  expect(assignedDelivery.status()).toBe(200);
  await expect(assignedDelivery.json()).resolves.toMatchObject({ delivery: { url: expect.stringContaining('sig=') } });

  // The plan intentionally contains only the old Prescription snapshot. Its
  // Exercise identity authorizes the newly published current demonstration.
  const currentDelivery = await request.get(`http://127.0.0.1:4323/api/media/delivery/${encodeURIComponent(currentExerciseAsset.stableId)}?impersonate=${encodeURIComponent(prescriptionClient)}`);
  expect(currentDelivery.status()).toBe(200);
  await expect(currentDelivery.json()).resolves.toMatchObject({ delivery: { url: expect.stringContaining('sig=') } });

  await registerClientFixture(request, deniedClient);
  const denied = await request.get(`http://127.0.0.1:4323/api/media/delivery/${encodeURIComponent(prescriptionAsset.stableId)}?impersonate=${encodeURIComponent(deniedClient)}`);
  expect(denied.status()).toBe(404);
  await expect(denied.json()).resolves.toEqual({ error: 'Media not found' });

  const unavailable = await request.get(`http://127.0.0.1:4323/api/media/delivery/${encodeURIComponent(unavailableAsset.stableId)}?impersonate=${encodeURIComponent(prescriptionClient)}`);
  expect(unavailable.status()).toBe(503);
  const unavailablePayload = await unavailable.json();
  expect(unavailablePayload).toEqual({ error: 'Media temporarily unavailable', retryable: true });
  expect(JSON.stringify(unavailablePayload)).not.toContain(unavailableAsset.deliveryUrl);

  const stored = await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(prescriptionClient)}`)).json() as { data: string };
  expect(prescriptionNamed(JSON.parse(stored.data).trainingPlan, 'Prescription snapshot image')?.exerciseMedia?.[0].mediaAssetStableId)
    .toBe(prescriptionAsset.stableId);

  for (const pattern of ['https://imagedelivery.net/**', '**/cdn-cgi/image/**']) {
    await page.route(pattern, async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3" />' });
    });
  }
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(prescriptionClient)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(h1)');
    return island && !island.hasAttribute('ssr');
  });
  // Day buttons are named by their readable date, as the week strip reads them out.
  const [year, month, day] = workoutDate.split('-').map(Number);
  const readableWorkoutDate = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date(year, month - 1, day));
  await page.getByRole('button', { name: new RegExp(`^${readableWorkoutDate},`) }).click();
  const prescriptionRow = page.locator('[data-exercise-occurrence]').filter({ has: page.getByRole('heading', { name: 'Prescription snapshot image', exact: true }) });
  await prescriptionRow.getByRole('button', { name: 'Show details' }).click();
  await expect(prescriptionRow.locator('img').first()).toHaveAttribute('src', /e2e-current-exercise-delivery/);

  await page.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.locator('#printable-workout img').first()).toHaveAttribute('src', /e2e-current-exercise-delivery/);

  await page.goto(`http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=${encodeURIComponent(prescriptionClient)}`);
  // Search and the details button only work once the Library island has hydrated.
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island[component-url*="ClientExerciseLibrary"]');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByPlaceholder('Search exercises...').fill('E2E Z Generated 01');
  const libraryRow = page.locator('[data-exercise-occurrence]').filter({ has: page.getByRole('heading', { name: 'E2E Z Generated 01', exact: true }) });
  // Tapping directly on the exercise name opens details via the stretched full-row button.
  const titleBox = (await libraryRow.getByRole('heading', { name: 'E2E Z Generated 01', exact: true }).boundingBox())!;
  await page.mouse.click(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2);
  await expect(libraryRow.getByRole('img', { name: 'E2E Z Generated 01' })).toHaveAttribute('src', /e2e-current-exercise-delivery/);
});

test('Coach OS uploads and stages a managed Primary Demo, publishes its identity, and the client renders a signed URL', async ({ page, request }) => {
  const exerciseName = 'E2E Z Generated 22';
  const clientEmail = 'e2e-primary-demo-client@example.com';
  const snapshotEndpoint = 'http://127.0.0.1:4324/api/admin/library/snapshot';

  // Astro 7's CSRF origin check 403s bodyless POSTs (no Content-Type) whose
  // Origin doesn't match; Playwright's request fixture sends no Origin.
  const pullResponse = await request.post('http://127.0.0.1:4322/api/library-baseline', { headers: { Origin: 'http://127.0.0.1:4322' } });
  expect(pullResponse.status(), await pullResponse.text()).toBe(200);
  await page.goto(`/library?view=all&q=${encodeURIComponent(exerciseName)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has([aria-label="Exercise browser"])');
    return island && !island.hasAttribute('ssr');
  });
  const tile = page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name: exerciseName, exact: true });
  await tile.getByRole('button', { name: exerciseName, exact: true }).click();
  const card = page.getByRole('complementary', { name: 'Selected exercise editor' }).getByRole('article', { name: `Exercise card ${exerciseName}`, exact: true });
  await expect(card).toBeVisible();
  await expect(card.getByLabel('Primary Demo URL')).toHaveCount(0);
  await card.getByRole('button', { name: /^(Add|Manage) media$/ }).click();

  const drawer = page.getByRole('dialog', { name: `Compose Exercise Media for ${exerciseName}` });
  await expect(drawer.getByText('Link or import', { exact: true })).toBeVisible();
  await expect(drawer.getByText('Loading Media Catalogue…')).toHaveCount(0);
  await page.route('**/api/media-catalogue?**', async (route) => {
    const response = await route.fetch();
    const payload = await response.json() as { assets?: Array<{ title?: string | null }>; total?: number };
    if (Array.isArray(payload.assets)) {
      payload.assets = payload.assets.filter((asset) => asset.title !== 'E2E managed Primary Demo');
      if (typeof payload.total === 'number') payload.total = payload.assets.length;
    }
    await route.fulfill({ response, json: payload });
  });
  await drawer.getByRole('button', { name: 'Upload image' }).click();
  await drawer.getByLabel('Image file').setInputFiles({
    name: 'primary-demo.png',
    mimeType: 'image/png',
    buffer: fakePng(),
  });
  await drawer.getByText('Private asset details', { exact: true }).click();
  await drawer.getByLabel('Title', { exact: true }).fill('E2E managed Primary Demo');
  await drawer.getByRole('button', { name: 'Start upload' }).click();
  await expect(drawer.getByText('Media saved to this exercise.', { exact: true })).toBeVisible();
  await drawer.getByText('Choose existing media', { exact: true }).click();
  const readyAssets = drawer.getByRole('region', { name: 'Association-Ready Media Assets' });
  await expect(readyAssets.getByRole('article', { name: 'E2E managed Primary Demo Media Asset' })).toBeVisible();
  await expect(readyAssets.getByRole('button', { name: 'Already added' })).toBeDisabled();
  await drawer.getByRole('region', { name: 'Ordered Exercise Media' }).getByRole('article', { name: /E2E managed Primary Demo/ }).getByRole('button', { name: 'Make Primary Demo' }).click();
  await drawer.getByRole('button', { name: 'Save media' }).click();
  await expect(drawer.getByText('Media saved to this exercise.', { exact: true })).toBeVisible();
  await drawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();

  const reviewDetails = page.getByText(/^Review & Publish \(\d+\)$/).locator('..');
  if (!await reviewDetails.evaluate((details: HTMLDetailsElement) => details.open)) {
    await page.getByText(/^Review & Publish \(\d+\)$/).click();
  }
  const review = page.getByRole('region', { name: 'Review staged changes' });
  const staged = review.getByRole('article').filter({ hasText: exerciseName }).filter({ hasText: 'Exercise Media' });
  const before = await (await request.get(snapshotEndpoint)).json() as { exercises: Array<{ canonicalName: string; primaryDemo: { mediaAssetStableId: string | null } | null }> };
  const beforeAssetId = before.exercises.find((exercise) => exercise.canonicalName === exerciseName)?.primaryDemo?.mediaAssetStableId;
  await staged.getByLabel('Include in Publication Batch').check();
  await review.getByRole('button', { name: /Publish selected 1 changes atomically/ }).click();
  await expect(page.getByText('Published change', { exact: true })).toBeVisible();

  const after = await (await request.get(snapshotEndpoint)).json() as typeof before;
  const publishedDemo = after.exercises.find((exercise) => exercise.canonicalName === exerciseName)?.primaryDemo;
  expect(publishedDemo?.mediaAssetStableId).toMatch(/^media-asset:/);
  expect(publishedDemo?.mediaAssetStableId).not.toBe(beforeAssetId);

  await page.goto(`/builder/${clientEmail}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByPlaceholder('Search Exercises...').fill(exerciseName);
  const libraryResult = page.locator('div.group').filter({ hasText: exerciseName }).first();
  await expect(libraryResult.getByText(exerciseName, { exact: true })).toBeVisible();
  await libraryResult.getByTitle('Add to workout').click();
  const [planPublication] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/api/publish') && response.request().method() === 'POST'),
    reviewAndPublish(page),
  ]);
  expect(planPublication.status(), await planPublication.text()).toBe(200);
  const storedPlanPayload = await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(clientEmail)}`)).json() as { data: string };
  const storedPlan = JSON.parse(storedPlanPayload.data) as { trainingPlan: ProgramDay[] };
  const prescribedExercise = prescriptionNamed(storedPlan.trainingPlan, exerciseName) as Record<string, unknown> | undefined;
  expect(prescribedExercise).toMatchObject({ name: exerciseName });
  expect((prescribedExercise!.exerciseMedia as Array<Record<string, unknown>>)[0]).toMatchObject({ mediaAssetStableId: publishedDemo!.mediaAssetStableId, mediaType: 'image', isPrimary: true });
  expect(prescribedExercise).not.toHaveProperty('demo');

  const signedRequests: string[] = [];
  // The row's still is the zone transformation over its signed link, so it
  // arrives at this origin's /cdn-cgi/image/ path, not at imagedelivery.
  for (const pattern of ['https://imagedelivery.net/**', '**/cdn-cgi/image/**']) {
    await page.route(pattern, async (route) => {
      signedRequests.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3" />' });
    });
  }
  await page.goto(`http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=${encodeURIComponent(clientEmail)}`);
  await page.waitForFunction(() => {
    const input = document.querySelector('input[placeholder="Search exercises..."]');
    const island = input?.closest('astro-island');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByPlaceholder('Search exercises...').fill(exerciseName);
  await page.getByRole('button', { name: 'Show details' }).click();
  const demo = page.getByRole('img', { name: exerciseName });
  await expect(demo).toHaveAttribute('src', /imagedelivery\.net.*exp=.*sig=/);
  // Two signed links: the row's resting still, the zone transformation over
  // the signed upload (ADR 0039), and the full upload the open panel shows.
  await expect.poll(() => signedRequests.length).toBe(2);
  const still = signedRequests.find((url) => url.includes('/cdn-cgi/image/anim=false,width=640,height=480,fit=scale-down/') && url.includes('/cdn-cgi/imagedelivery/'));
  const full = signedRequests.find((url) => !url.includes('/cdn-cgi/image/'));
  expect(still).toBeDefined();
  expect(full).toBeDefined();
  for (const url of signedRequests) {
    expect(url).toContain('exp=');
    expect(url).toContain('sig=');
  }

  await registerClientFixture(request, 'e2e-primary-demo-denied@example.com');
  const denied = await page.evaluate(async ({ mediaAssetStableId }) => {
    const response = await fetch(`/api/media/delivery/${encodeURIComponent(mediaAssetStableId)}?impersonate=e2e-primary-demo-denied%40example.com`);
    return { status: response.status, body: await response.json() };
  }, { mediaAssetStableId: publishedDemo!.mediaAssetStableId! });
  expect(denied).toEqual({ status: 404, body: { error: 'Media not found' } });
});

function fakePng() {
  return Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7l3RVAAAAFElEQVR42mNkYGD4z8DAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
}
