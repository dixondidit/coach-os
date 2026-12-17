import { savePlanFixture } from './support/plan-fixture';
import { expect, test } from '@playwright/test';
import { deriveLibraryIssues, isLibraryReady, type QualityExercise } from '../src/lib/libraryQuality';
import { serviceIdentity } from './support/service-identity';
import { publishedDay } from './support/published-plan';

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('an External Primary Demo is visible as a nonblocking Library Issue', () => {
  const exercise: QualityExercise = {
    stableId: 'exercise:e2e-external-primary',
    canonicalName: 'E2E External Primary',
    isActive: true,
    primaryDemo: {
      stableId: 'exercise-media:e2e-external-primary',
      mediaAssetStableId: null,
      url: 'https://www.youtube.com/watch?v=external-demo',
      mediaType: 'external',
      isPrimary: true,
      displayOrder: 0,
      caption: null,
      accessibilityDescription: null,
      thumbnail: null,
    },
    tags: [{ stableId: 'tag:strength', type: 'tag', name: 'Strength', governanceStatus: 'canonical' }],
    modalities: [{ stableId: 'modality:bodyweight', type: 'modality', name: 'Bodyweight', governanceStatus: 'canonical' }],
    aliases: [],
    historicalPrescriptionCount: 1,
    directAssignmentCount: 0,
    malformedLegacyFields: [],
  };

  expect(deriveLibraryIssues(exercise, [exercise])).toContain('external-primary-demo');
  expect(isLibraryReady(exercise, [exercise])).toBe(true);
});

test('production migrates only recognized account media while preserving external delivery and evidence', async ({ request }) => {
  const fixtures = [
    {
      exerciseName: 'E2E Z Generated 45',
      url: 'https://imagedelivery.net/e2e-account-hash/image-coach-squat/public',
    },
    {
      exerciseName: 'E2E Z Generated 46',
      url: 'https://customer-e2e.cloudflarestream.com/video-coach-row/watch',
    },
    {
      exerciseName: 'E2E Z Generated 47',
      url: 'https://www.youtube.com/watch?v=external-demo',
    },
    {
      exerciseName: 'E2E Z Generated 48',
      url: 'https://imagedelivery.net/another-account/not-in-this-account/public',
    },
    {
      exerciseName: 'E2E Z Generated 43',
      url: 'https://imagedelivery.net/another-account/image-coach-squat/public',
    },
    {
      exerciseName: 'E2E Z Generated 44',
      url: 'https://imagedelivery.net/e2e-account-hash/image-site-logo/public',
    },
    {
      exerciseName: 'E2E Z Generated 49',
      url: 'https://customer-e2e.cloudflarestream.com/video-home-hero/iframe',
    },
  ];
  for (const fixture of fixtures) {
    expect((await request.post('http://127.0.0.1:4321/test/legacy-media-reference', { data: fixture })).status()).toBe(200);
  }

  const endpoint = 'http://127.0.0.1:4321/api/admin/media/migrations/legacy-exercise-media';
  expect((await request.post(endpoint)).status()).toBe(401);
  const migrated = await request.post(endpoint, { headers: serviceHeaders });
  expect(migrated.status()).toBe(200);
  await expect(migrated.json()).resolves.toMatchObject({
    createdAssets: 4,
    linkedAssociations: 4,
    migrated: expect.arrayContaining([
      {
        exerciseName: 'E2E Z Generated 45',
        originalUrl: fixtures[0].url,
        stableId: 'media-asset:cloudflare-images:image-coach-squat',
      },
      {
        exerciseName: 'E2E Z Generated 46',
        originalUrl: fixtures[1].url,
        stableId: 'media-asset:cloudflare-stream:video-coach-row',
      },
    ]),
    unmatched: expect.arrayContaining([
      { exerciseName: 'E2E Z Generated 47', originalUrl: fixtures[2].url },
      { exerciseName: 'E2E Z Generated 48', originalUrl: fixtures[3].url },
      { exerciseName: 'E2E Z Generated 43', originalUrl: fixtures[4].url },
    ]),
  });

  const replay = await request.post(endpoint, { headers: serviceHeaders });
  expect(replay.status()).toBe(200);
  await expect(replay.json()).resolves.toMatchObject({ createdAssets: 0, linkedAssociations: 0 });

  const snapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    version: string;
    exercises: Array<{
      stableId: string;
      canonicalName: string;
      media: unknown[];
      primaryDemo: { mediaAssetStableId: string | null; mediaType: string; url: string } | null;
    }>;
  };
  const primary = (name: string) => snapshot.exercises.find((exercise) => exercise.canonicalName === name)?.primaryDemo;
  expect(primary('E2E Z Generated 45')).toMatchObject({
    mediaAssetStableId: 'media-asset:cloudflare-images:image-coach-squat',
    mediaType: 'external',
    url: fixtures[0].url,
  });
  expect(primary('E2E Z Generated 46')).toMatchObject({
    mediaAssetStableId: 'media-asset:cloudflare-stream:video-coach-row',
    mediaType: 'external',
    url: fixtures[1].url,
  });
  expect(primary('E2E Z Generated 47')).toMatchObject({ mediaAssetStableId: null, mediaType: 'external', url: fixtures[2].url });
  expect(primary('E2E Z Generated 48')).toMatchObject({ mediaAssetStableId: null, mediaType: 'external', url: fixtures[3].url });
  expect(primary('E2E Z Generated 43')).toMatchObject({ mediaAssetStableId: null, mediaType: 'external', url: fixtures[4].url });

  const linkedExternal = snapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 44')!;
  const variantMedia = (linkedExternal.media as Array<Record<string, unknown>>).map((item) => ({
    ...item,
    url: 'https://imagedelivery.net/e2e-account-hash/image-site-logo/thumbnail',
  }));
  const rejectedVariant = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: linkedExternal.stableId,
      field: 'exerciseMedia',
      baselineValue: linkedExternal.media,
      proposedValue: variantMedia,
      baselineVersion: snapshot.version,
    },
  });
  expect(rejectedVariant.status()).toBe(409);
  const republished = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: linkedExternal.stableId,
      field: 'exerciseMedia',
      baselineValue: linkedExternal.media,
      proposedValue: linkedExternal.media,
      baselineVersion: snapshot.version,
    },
  });
  expect(republished.status(), await republished.text()).toBe(200);

  const catalogue = await request.get('http://127.0.0.1:4321/api/admin/media/catalogue?q=image-coach-squat', { headers: serviceHeaders });
  await expect(catalogue.json()).resolves.toMatchObject({
    assets: [{
      stableId: 'media-asset:cloudflare-images:image-coach-squat',
      managementStatus: 'discovered',
      attachedExerciseNames: ['E2E Z Generated 45'],
      migrationEvidenceUrls: [fixtures[0].url],
    }],
  });
});

test('Coach OS previews every selected Adoption Review item before a shared access decision', async ({ page, request }) => {
  expect((await request.post('http://127.0.0.1:4321/test/client-exercise', {
    data: { email: 'adoption-client@example.com', exerciseName: 'E2E Z Generated 45' },
  })).status()).toBe(200);
  await page.goto('http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=adoption-client%40example.com');
  await waitForClientLibraryHydration(page);
  const beforeCard = page.getByRole('heading', { name: 'E2E Z Generated 45' }).locator('..').locator('..').locator('..');
  await beforeCard.getByRole('button', { name: 'Show details' }).click();
  await expect(beforeCard.getByRole('region', { name: 'Exercise media for E2E Z Generated 45' }).locator('img')).toHaveAttribute('src', 'https://imagedelivery.net/e2e-account-hash/image-coach-squat/public');

  const linkedPlanUrl = 'https://imagedelivery.net/e2e-account-hash/image-site-logo/public';
  const linkedPlan = {
    name: 'Adoption plan client',
    email: 'adoption-plan@example.com',
    joined: '2026-07-14',
    trainingPlan: [publishedDay({
      date: '2026-07-14',
      title: 'Migration day',
      sections: [{
        title: 'Main',
        exercises: [{
          exerciseStableId: 'exercise:e2e-z-generated-44',
          name: 'E2E Z Generated 44',
          sets: '3',
          reps: '8',
          exerciseMedia: [{
            exerciseMediaStableId: 'exercise-media:e2e-z-generated-44',
            mediaAssetStableId: 'media-asset:cloudflare-images:image-site-logo',
            mediaType: 'external',
            url: linkedPlanUrl,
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
  const savedPlan = await savePlanFixture(request, 'http://127.0.0.1:4321/api/admin/save-plan', {
    headers: serviceHeaders,
    data: { email: linkedPlan.email, data: JSON.stringify(linkedPlan) },
  });
  expect(savedPlan.status(), await savedPlan.text()).toBe(200);
  await page.goto(`http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=${encodeURIComponent(linkedPlan.email)}`);
  await waitForClientLibraryHydration(page);
  const linkedPlanCard = page.getByRole('heading', { name: 'E2E Z Generated 44' }).locator('..').locator('..').locator('..');
  await linkedPlanCard.getByRole('button', { name: 'Show details' }).click();
  await expect(linkedPlanCard.getByRole('link', { name: 'Open external media' })).toHaveAttribute('href', linkedPlanUrl);

  await page.goto('/media');
  await page.getByRole('button', { name: 'Adoption Review' }).click();
  await expect(page.getByRole('heading', { name: 'Adopt existing Cloudflare media' })).toBeVisible();
  await page.getByRole('button', { name: 'Scan existing Cloudflare URLs' }).click();
  await expect(page.getByRole('status')).toContainText('Migration scan complete');
  await page.getByRole('checkbox', { name: 'Select image-site-logo' }).check();
  await page.getByRole('checkbox', { name: 'Select video-home-hero' }).check();
  await page.getByLabel('Shared access decision').selectOption('public');
  await page.getByRole('button', { name: 'Review selected batch' }).click();
  const dialog = page.getByRole('dialog', { name: 'Preview Media Adoption batch' });
  await expect(dialog).toContainText('image-site-logo');
  await expect(dialog).toContainText('video-home-hero');
  await expect(dialog).toContainText('Unknown external consumers may still use the original URL');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
});

test('Adoption Review manages public/private decisions, durable deferral, and independent batch outcomes', async ({ request }) => {
  const reviewEndpoint = 'http://127.0.0.1:4321/api/admin/media/adoption-review';
  const adoptionEndpoint = 'http://127.0.0.1:4321/api/admin/media/adoptions';
  const review = await request.get(reviewEndpoint, { headers: serviceHeaders });
  expect(review.status()).toBe(200);
  const initialReview = await review.json() as { assets: Array<Record<string, unknown>> };
  expect(initialReview.assets.find((asset) => asset.stableId === 'media-asset:cloudflare-images:image-coach-squat')).toMatchObject({
    knownConsumers: expect.arrayContaining([
      { type: 'exercise', exerciseName: 'E2E Z Generated 45' },
      { type: 'client-assignment', clientEmail: 'adoption-client@example.com', exerciseName: 'E2E Z Generated 45' },
    ]),
    originalUrls: ['https://imagedelivery.net/e2e-account-hash/image-coach-squat/public'],
    unknownExternalConsumers: true,
    privateReadiness: { eligible: true, reasons: [] },
  });
  expect(initialReview.assets.find((asset) => asset.stableId === 'media-asset:cloudflare-images:image-site-logo')).toMatchObject({
    knownConsumers: expect.arrayContaining([{ type: 'client-plan', clientEmail: 'adoption-plan@example.com' }]),
    privateReadiness: {
      eligible: false,
      reasons: expect.arrayContaining(['A historical prescription still contains only the original URL']),
    },
  });

  const publicCommand = {
    stableId: 'media-asset:cloudflare-stream:video-coach-row',
    commandKey: 'e2e-adopt-row-public',
    decision: 'public',
    title: 'Coach row video',
  };
  const publicAdoption = await request.post(adoptionEndpoint, { headers: serviceHeaders, data: publicCommand });
  expect(publicAdoption.status()).toBe(200);
  await expect(publicAdoption.json()).resolves.toMatchObject({
    replayed: false,
    asset: { managementStatus: 'managed', accessPolicy: 'public', adoptionReviewStatus: 'adopted', title: 'Coach row video' },
  });

  expect((await request.post('http://127.0.0.1:4321/test/raw-media-consumer', {
    data: { email: 'raw-media@example.com', url: 'https://imagedelivery.net/e2e-account-hash/image-coach-squat/thumbnail?width=640' },
  })).status()).toBe(200);
  const blockedReview = await (await request.get(reviewEndpoint, { headers: serviceHeaders })).json() as {
    assets: Array<{
      stableId: string;
      knownConsumers: Array<{ type: string; clientEmail?: string }>;
      privateReadiness: { eligible: boolean; reasons: string[] };
    }>;
  };
  const blockedAsset = blockedReview.assets.find((asset) => asset.stableId.endsWith('image-coach-squat'));
  expect(blockedAsset?.knownConsumers).toEqual(expect.arrayContaining([
    { type: 'client-plan', clientEmail: 'raw-media@example.com' },
  ]));
  expect(blockedAsset?.privateReadiness).toMatchObject({
    eligible: false,
    reasons: expect.arrayContaining(['A historical prescription still contains only the original URL']),
  });
  const blockedPrivate = await request.post(adoptionEndpoint, {
    headers: serviceHeaders,
    data: {
      stableId: 'media-asset:cloudflare-images:image-coach-squat',
      commandKey: 'e2e-adopt-squat-private-blocked',
      decision: 'private',
      title: 'Coach squat image',
    },
  });
  expect(blockedPrivate.status()).toBe(409);

  expect((await request.delete('http://127.0.0.1:4321/test/raw-media-consumer?email=raw-media%40example.com')).status()).toBe(200);
  const privateCommand = {
    stableId: 'media-asset:cloudflare-images:image-coach-squat',
    commandKey: 'e2e-adopt-squat-private',
    decision: 'private',
    title: 'Coach squat image',
  };
  const privateAdoption = await request.post(adoptionEndpoint, { headers: serviceHeaders, data: privateCommand });
  expect(privateAdoption.status()).toBe(200);
  await expect(privateAdoption.json()).resolves.toMatchObject({
    replayed: false,
    asset: { managementStatus: 'managed', accessPolicy: 'private', adoptionReviewStatus: 'adopted', title: 'Coach squat image' },
  });
  const mutationsBeforeReplay = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  await expect((await request.post(adoptionEndpoint, { headers: serviceHeaders, data: privateCommand })).json()).resolves.toMatchObject({ replayed: true });
  const mutationsAfterReplay = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  expect(mutationsAfterReplay.count).toBe(mutationsBeforeReplay.count);

  const leaveCommand = {
    stableId: 'media-asset:cloudflare-stream:video-home-hero',
    commandKey: 'e2e-leave-home-hero-discovered',
    decision: 'leave-discovered',
  };
  await expect((await request.post(adoptionEndpoint, { headers: serviceHeaders, data: leaveCommand })).json()).resolves.toMatchObject({
    replayed: false,
    asset: { managementStatus: 'discovered', adoptionReviewStatus: 'left-discovered' },
  });

  const batch = await request.post('http://127.0.0.1:4321/api/admin/media/adoptions/batch', {
    headers: serviceHeaders,
    data: {
      commandKey: 'e2e-adopt-public-batch',
      decision: 'public',
      confirmed: true,
      items: [
        { stableId: 'media-asset:cloudflare-images:image-site-logo', title: 'Site logo image' },
        { stableId: 'media-asset:cloudflare-stream:video-home-hero', title: 'Home hero video' },
      ],
    },
  });
  expect(batch.status()).toBe(200);
  await expect(batch.json()).resolves.toMatchObject({
    outcomes: [
      { stableId: 'media-asset:cloudflare-images:image-site-logo', status: 'succeeded' },
      { stableId: 'media-asset:cloudflare-stream:video-home-hero', status: 'succeeded' },
    ],
  });
  const mutationsBeforeBatchReplay = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  const reorderedReplay = await request.post('http://127.0.0.1:4321/api/admin/media/adoptions/batch', {
    headers: serviceHeaders,
    data: {
      commandKey: 'e2e-adopt-public-batch',
      decision: 'public',
      confirmed: true,
      items: [
        { stableId: 'media-asset:cloudflare-stream:video-home-hero', title: 'Home hero video' },
        { stableId: 'media-asset:cloudflare-images:image-site-logo', title: 'Site logo image' },
      ],
    },
  });
  expect(reorderedReplay.status()).toBe(200);
  await expect(reorderedReplay.json()).resolves.toMatchObject({
    outcomes: [
      { stableId: 'media-asset:cloudflare-stream:video-home-hero', status: 'succeeded', result: { replayed: true } },
      { stableId: 'media-asset:cloudflare-images:image-site-logo', status: 'succeeded', result: { replayed: true } },
    ],
  });
  const mutationsAfterBatchReplay = await (await request.get('http://127.0.0.1:4321/test/provider-mutations')).json() as { count: number };
  expect(mutationsAfterBatchReplay.count).toBe(mutationsBeforeBatchReplay.count);
  const changedBatch = await request.post('http://127.0.0.1:4321/api/admin/media/adoptions/batch', {
    headers: serviceHeaders,
    data: {
      commandKey: 'e2e-adopt-public-batch',
      decision: 'public',
      confirmed: true,
      items: [
        { stableId: 'media-asset:cloudflare-images:image-site-logo', title: 'A changed title' },
        { stableId: 'media-asset:cloudflare-stream:video-home-hero', title: 'Home hero video' },
      ],
    },
  });
  expect(changedBatch.status()).toBe(409);

  const publicSnapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    version: string;
    exercises: Array<{ stableId: string; canonicalName: string; media: unknown[] }>;
  };
  const publicExercise = publicSnapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 44')!;
  const publicRepublish = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: publicExercise.stableId,
      field: 'exerciseMedia',
      baselineValue: publicExercise.media,
      proposedValue: publicExercise.media,
      baselineVersion: publicSnapshot.version,
    },
  });
  expect(publicRepublish.status(), await publicRepublish.text()).toBe(200);

  const snapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    exercises: Array<{ canonicalName: string; primaryDemo: { mediaType: string; url: string } | null }>;
  };
  expect(snapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 45')?.primaryDemo).toMatchObject({
    mediaType: 'image',
    url: 'https://imagedelivery.net/e2e-account-hash/image-coach-squat/public',
  });
  expect(snapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 46')?.primaryDemo).toMatchObject({
    mediaType: 'external',
  });
  expect(snapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E Z Generated 44')?.primaryDemo).toMatchObject({
    mediaType: 'external',
    url: 'https://imagedelivery.net/e2e-account-hash/image-site-logo/public',
  });

  expect((await request.post('http://127.0.0.1:4321/test/client-exercise', {
    data: { email: 'adoption-client@example.com', exerciseName: 'E2E Z Generated 45' },
  })).status()).toBe(200);
  const signedDelivery = await request.get(
    'http://127.0.0.1:4323/api/media/delivery/media-asset%3Acloudflare-images%3Aimage-coach-squat?impersonate=adoption-client%40example.com',
  );
  expect(signedDelivery.status()).toBe(200);
  const deliveryPayload = await signedDelivery.json() as { delivery: { url: string } };
  expect(deliveryPayload.delivery.url).toContain('exp=');
  expect(deliveryPayload.delivery.url).toContain('sig=');
});

test('client delivery switches from retained raw evidence to signed identity after private adoption', async ({ page, request }) => {
  await page.goto('http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=adoption-plan%40example.com');
  await waitForClientLibraryHydration(page);
  const publicCard = page.getByRole('heading', { name: 'E2E Z Generated 44' }).locator('..').locator('..').locator('..');
  await publicCard.getByRole('button', { name: 'Show details' }).click();
  await expect(publicCard.getByRole('link', { name: 'Open external media' })).toHaveAttribute('href', 'https://imagedelivery.net/e2e-account-hash/image-site-logo/public');

  await page.goto('http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=adoption-client%40example.com');
  await waitForClientLibraryHydration(page);
  const afterCard = page.getByRole('heading', { name: 'E2E Z Generated 45' }).locator('..').locator('..').locator('..');
  await afterCard.getByRole('button', { name: 'Show details' }).click();
  // Both the row's resting still and the open panel are signed.
  await expect(afterCard.getByRole('button', { name: 'Show details for E2E Z Generated 45', expanded: true }).locator('img')).toHaveAttribute('src', /[?&]sig=/);
  await expect(afterCard.getByRole('region', { name: 'Exercise media for E2E Z Generated 45' }).locator('img')).toHaveAttribute('src', /[?&]sig=/);
  expect((await request.post('http://127.0.0.1:4321/test/reset-media-adoption')).status()).toBe(200);
});

async function waitForClientLibraryHydration(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => {
    const input = document.querySelector('input[placeholder="Search exercises..."]');
    const island = input?.closest('astro-island');
    return island && !island.hasAttribute('ssr');
  });
}
