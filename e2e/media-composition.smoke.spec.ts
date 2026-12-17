import { reviewAndPublish } from './support/review-and-publish';
import { expect, test } from '@playwright/test';
import { duplicateEvidenceFingerprint, type QualityExercise } from '../src/lib/libraryQuality';
import { serviceIdentity } from './support/service-identity';
import type { ProgramDay } from '../src/lib/programGroups';
import { prescriptionNamed, prescriptionsIn } from './support/published-plan';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { coachDay } from '../tools/coach-os/src/lib/dateKeys';

const TEST_TIME_ZONE = 'America/Chicago';
// Seed "today" in the tenant's configured zone and show the pages in that zone, so the seed and
// the dashboard agree whatever zone the machine runs in (#380).
test.use({ timezoneId: TEST_TIME_ZONE });

const serviceHeaders = {
  'CF-Access-Client-Id': serviceIdentity.id,
  'CF-Access-Client-Secret': serviceIdentity.secret,
};

test('production atomically publishes one ordered mixed Exercise Media composition', async ({ request }) => {
  const imageUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-composition-image/coach-preview';
  const animationUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-composition-animation/coach-preview';
  const streamUrl = 'https://customer-e2e.cloudflarestream.com/e2e-composition-stream/watch';
  for (const fixture of [
    { stableId: 'media-asset:e2e-composition-image', providerAssetId: 'e2e-composition-image', provider: 'cloudflare-images', mediaType: 'image', title: 'Composition image', deliveryUrl: imageUrl },
    { stableId: 'media-asset:e2e-composition-animation', providerAssetId: 'e2e-composition-animation', provider: 'cloudflare-images', mediaType: 'animation', title: 'Composition animation', deliveryUrl: animationUrl },
    { stableId: 'media-asset:e2e-composition-thumbnail', providerAssetId: 'e2e-composition-thumbnail', provider: 'cloudflare-images', mediaType: 'image', title: 'Composition thumbnail override' },
    { stableId: 'media-asset:e2e-composition-stream', providerAssetId: 'e2e-composition-stream', provider: 'cloudflare-stream', mediaType: 'video', title: 'Composition Stream video', durationSeconds: 30, previewUrl: streamUrl },
  ]) {
    const response = await request.post('http://127.0.0.1:4321/test/media-asset', { data: fixture });
    expect(response.status()).toBe(200);
  }

  const before = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    version: string;
    exercises: Array<{ sourceId: number; stableId: string; canonicalName: string; media: unknown[] }>;
  };
  const exercise = before.exercises.find((candidate) => candidate.sourceId === 9141)!;
  const proposedValue = [
    {
      stableId: 'exercise-media:e2e-composition-primary',
      mediaAssetStableId: 'media-asset:e2e-composition-image',
      url: imageUrl,
      mediaType: 'image',
      isPrimary: true,
      displayOrder: 0,
      caption: 'Front view',
      accessibilityDescription: null,
      thumbnail: null,
    },
    {
      stableId: 'exercise-media:e2e-composition-stream',
      mediaAssetStableId: 'media-asset:e2e-composition-stream',
      url: streamUrl,
      mediaType: 'video',
      isPrimary: false,
      displayOrder: 1,
      caption: 'Side view with tempo cues',
      accessibilityDescription: 'Coach demonstrates the cable-row tempo from the side.',
      thumbnail: { mediaAssetStableId: null, timeSeconds: 6.5 },
    },
    {
      stableId: 'exercise-media:e2e-composition-animation',
      mediaAssetStableId: 'media-asset:e2e-composition-animation',
      url: animationUrl,
      mediaType: 'animation',
      isPrimary: false,
      displayOrder: 2,
      caption: 'Continuous movement reference',
      accessibilityDescription: null,
      thumbnail: { mediaAssetStableId: 'media-asset:e2e-composition-thumbnail', timeSeconds: null },
    },
  ];

  const published = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: exercise.stableId,
      field: 'exerciseMedia',
      baselineValue: exercise.media,
      proposedValue,
      baselineVersion: before.version,
    },
  });
  const publishedText = await published.text();
  expect(published.status(), publishedText).toBe(200);
  const body = JSON.parse(publishedText) as { snapshot: { exercises: Array<{ stableId: string; primaryDemo: unknown; media: unknown[] }> } };
  const after = body.snapshot.exercises.find((candidate) => candidate.stableId === exercise.stableId)!;
  expect(after.primaryDemo).toEqual(proposedValue[0]);
  expect(after.media).toEqual(proposedValue);
});

test('Exercise merge preserves managed media identities, presentation details, and the chosen Primary Demo', async ({ request }) => {
  const imageUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-merge-survivor/coach-preview';
  const streamUrl = 'https://customer-e2e.cloudflarestream.com/e2e-merge-stream/watch';
  const supplementalUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-merge-supplemental/coach-preview';
  for (const fixture of [
    { stableId: 'media-asset:e2e-merge-survivor', providerAssetId: 'e2e-merge-survivor', title: 'Merge survivor image', deliveryUrl: imageUrl },
    { stableId: 'media-asset:e2e-merge-stream', providerAssetId: 'e2e-merge-stream', provider: 'cloudflare-stream', mediaType: 'video', title: 'Merge chosen Stream', durationSeconds: 40, previewUrl: streamUrl },
    { stableId: 'media-asset:e2e-merge-supplemental', providerAssetId: 'e2e-merge-supplemental', title: 'Merge supplemental image', deliveryUrl: supplementalUrl },
  ]) {
    expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: fixture })).status()).toBe(200);
  }

  type Exercise = QualityExercise & {
    sourceId: number;
    media: Array<Record<string, unknown>>;
  };
  const snapshot = async () => (await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json()) as {
    version: string;
    exercises: Exercise[];
  };
  const publishComposition = async (exercise: Exercise, version: string, media: Array<Record<string, unknown>>) => {
    const response = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
      headers: serviceHeaders,
      data: { stableId: exercise.stableId, field: 'exerciseMedia', baselineValue: exercise.media, proposedValue: media, baselineVersion: version },
    });
    expect(response.status(), await response.text()).toBe(200);
  };

  let baseline = await snapshot();
  let survivor = baseline.exercises.find((exercise) => exercise.sourceId === 9134)!;
  await publishComposition(survivor, baseline.version, [{
    stableId: 'exercise-media:e2e-merge-survivor', mediaAssetStableId: 'media-asset:e2e-merge-survivor', url: imageUrl,
    mediaType: 'image', isPrimary: true, displayOrder: 0, caption: 'Survivor front view', accessibilityDescription: null, thumbnail: null,
  }]);

  baseline = await snapshot();
  const losing = baseline.exercises.find((exercise) => exercise.sourceId === 9135)!;
  await publishComposition(losing, baseline.version, [
    {
      stableId: 'exercise-media:e2e-merge-stream', mediaAssetStableId: 'media-asset:e2e-merge-stream', url: streamUrl,
      mediaType: 'video', isPrimary: true, displayOrder: 0, caption: 'Chosen side view', accessibilityDescription: 'Tempo demonstration from the side.',
      thumbnail: { mediaAssetStableId: null, timeSeconds: 7.5 },
    },
    {
      stableId: 'exercise-media:e2e-merge-supplemental', mediaAssetStableId: 'media-asset:e2e-merge-supplemental', url: supplementalUrl,
      mediaType: 'image', isPrimary: false, displayOrder: 1, caption: 'Supplemental setup', accessibilityDescription: null, thumbnail: null,
    },
  ]);

  baseline = await snapshot();
  survivor = baseline.exercises.find((exercise) => exercise.sourceId === 9134)!;
  const losingWithMedia = baseline.exercises.find((exercise) => exercise.sourceId === 9135)!;
  const merged = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: `merge:${losingWithMedia.stableId}`,
      field: 'exerciseMerge',
      baselineValue: duplicateEvidenceFingerprint(survivor, losingWithMedia),
      proposedValue: {
        survivorStableId: survivor.stableId,
        losingStableId: losingWithMedia.stableId,
        primaryDemoSourceStableId: losingWithMedia.stableId,
      },
      baselineVersion: baseline.version,
    },
  });
  expect(merged.status(), await merged.text()).toBe(200);

  const after = await snapshot();
  const mergedSurvivor = after.exercises.find((exercise) => exercise.stableId === survivor.stableId)!;
  expect(after.exercises.find((exercise) => exercise.stableId === losingWithMedia.stableId)?.isActive).toBe(false);
  expect(mergedSurvivor.primaryDemo).toMatchObject({
    stableId: 'exercise-media:e2e-merge-stream',
    mediaAssetStableId: 'media-asset:e2e-merge-stream',
    caption: 'Chosen side view',
    thumbnail: { mediaAssetStableId: null, timeSeconds: 7.5 },
  });
  expect(mergedSurvivor.media).toEqual(expect.arrayContaining([
    expect.objectContaining({ stableId: 'exercise-media:e2e-merge-survivor', mediaAssetStableId: 'media-asset:e2e-merge-survivor', caption: 'Survivor front view' }),
    expect.objectContaining({ stableId: 'exercise-media:e2e-merge-stream', mediaAssetStableId: 'media-asset:e2e-merge-stream', caption: 'Chosen side view' }),
    expect.objectContaining({ stableId: 'exercise-media:e2e-merge-supplemental', mediaAssetStableId: 'media-asset:e2e-merge-supplemental', caption: 'Supplemental setup' }),
  ]));
  expect(mergedSurvivor.media.map((item) => item.displayOrder)).toEqual([0, 1, 2]);
});

test('production revalidates every composition asset and rolls back the whole Publication Batch', async ({ request }) => {
  const retiredUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-composition-retired/coach-preview';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', {
    data: {
      stableId: 'media-asset:e2e-composition-retired',
      providerAssetId: 'e2e-composition-retired',
      provider: 'cloudflare-images',
      mediaType: 'image',
      title: 'Retired composition image',
      deliveryUrl: retiredUrl,
      lifecycleStatus: 'retired',
    },
  })).status()).toBe(200);

  const before = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    version: string;
    exercises: Array<{ sourceId: number; stableId: string; canonicalName: string; media: unknown[] }>;
  };
  const exercise = before.exercises.find((candidate) => candidate.sourceId === 9142)!;
  const response = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      operations: [
        {
          stableId: exercise.stableId,
          field: 'canonicalName',
          baselineValue: exercise.canonicalName,
          proposedValue: 'E2E Split Squat should roll back',
          baselineVersion: before.version,
        },
        {
          stableId: exercise.stableId,
          field: 'exerciseMedia',
          baselineValue: exercise.media,
          proposedValue: [{
            stableId: 'exercise-media:e2e-retired-primary',
            mediaAssetStableId: 'media-asset:e2e-composition-retired',
            url: retiredUrl,
            mediaType: 'image',
            isPrimary: true,
            displayOrder: 0,
            caption: null,
            accessibilityDescription: null,
            thumbnail: null,
          }],
          baselineVersion: before.version,
        },
      ],
    },
  });
  expect(response.status()).toBe(409);
  await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining('Association-Ready') });

  const after = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as typeof before;
  const unchanged = after.exercises.find((candidate) => candidate.stableId === exercise.stableId)!;
  expect(unchanged.canonicalName).toBe(exercise.canonicalName);
  expect(unchanged.media).toEqual(exercise.media);
});

test('a new Exercise publishes its complete staged media composition', async ({ request }) => {
  const imageUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-new-exercise-composition/coach-preview';
  expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: { stableId: 'media-asset:e2e-new-exercise-composition', providerAssetId: 'e2e-new-exercise-composition', title: 'New Exercise composition', deliveryUrl: imageUrl } })).status()).toBe(200);
  const snapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    version: string;
    vocabulary: Array<{ stableId: string; type: 'tag' | 'modality' }>;
  };
  const media = [{
    stableId: 'exercise-media:e2e-new-exercise-primary', mediaAssetStableId: 'media-asset:e2e-new-exercise-composition', url: imageUrl, mediaType: 'image', isPrimary: true, displayOrder: 0, caption: 'Set-up', accessibilityDescription: null, thumbnail: null,
  }, {
    stableId: 'exercise-media:e2e-new-exercise-external', mediaAssetStableId: null, url: 'https://example.invalid/e2e-new-exercise-reference', mediaType: 'external', isPrimary: false, displayOrder: 1, caption: 'Long-form reference', accessibilityDescription: null, thumbnail: null,
  }];
  const published = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: 'exercise:e2e-new-exercise-composition',
      field: 'newExercise',
      baselineValue: null,
      proposedValue: {
        canonicalName: 'E2E New Exercise Composition',
        primaryDemo: imageUrl,
        primaryDemoMediaAssetStableId: 'media-asset:e2e-new-exercise-composition',
        primaryDemoThumbnailTimeSeconds: null,
        media,
        tagStableIds: [snapshot.vocabulary.find((term) => term.type === 'tag')!.stableId],
        modalityStableIds: [snapshot.vocabulary.find((term) => term.type === 'modality')!.stableId],
      },
      baselineVersion: snapshot.version,
    },
  });
  const text = await published.text();
  expect(published.status(), text).toBe(200);
  const body = JSON.parse(text) as { snapshot: { exercises: Array<{ canonicalName: string; media: unknown[] }> } };
  expect(body.snapshot.exercises.find((exercise) => exercise.canonicalName === 'E2E New Exercise Composition')?.media).toEqual(media);
});

test('Coach OS stages and publishes ordered mixed Exercise Media as one composition', async ({ request, page }) => {
  for (const pattern of ['https://imagedelivery.net/**', '**/cdn-cgi/image/**']) {
    await page.route(pattern, (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3" />' }));
  }
  const imageUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-coach-composition-image/coach-preview';
  const thumbnailUrl = 'https://imagedelivery.net/e2e-account-hash/e2e-coach-composition-thumbnail/coach-preview';
  const streamUrl = 'https://customer-e2e.cloudflarestream.com/e2e-coach-composition-stream/watch';
  for (const fixture of [
    { stableId: 'media-asset:e2e-coach-composition-image', providerAssetId: 'e2e-coach-composition-image', provider: 'cloudflare-images', mediaType: 'image', title: 'Coach composition image', deliveryUrl: imageUrl, providerDiscoverable: true },
    { stableId: 'media-asset:e2e-coach-composition-thumbnail', providerAssetId: 'e2e-coach-composition-thumbnail', provider: 'cloudflare-images', mediaType: 'image', title: 'Coach thumbnail override', deliveryUrl: thumbnailUrl, providerDiscoverable: true },
    { stableId: 'media-asset:e2e-coach-composition-stream', providerAssetId: 'e2e-coach-composition-stream', provider: 'cloudflare-stream', mediaType: 'video', title: 'Coach composition video', durationSeconds: 24, previewUrl: streamUrl, providerDiscoverable: true },
  ]) {
    expect((await request.post('http://127.0.0.1:4321/test/media-asset', { data: fixture })).status()).toBe(200);
  }

  const current = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as { exercises: Array<{ sourceId: number; stableId: string; canonicalName: string }> };
  const targetExercise = current.exercises.find((exercise) => exercise.sourceId === 9140)!;
  const exerciseName = targetExercise.canonicalName;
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
  await card.getByRole('button', { name: /^(Add|Manage) media$/ }).click();
  const drawer = page.getByRole('dialog', { name: `Compose Exercise Media for ${exerciseName}` });

  await drawer.getByText('Choose existing media', { exact: true }).click();
  const readyAssets = drawer.getByRole('region', { name: 'Association-Ready Media Assets' });
  // Coach OS browses its cached Media Catalogue and only refreshes an empty
  // cache on an unsearched open; an earlier spec may have filled the cache
  // before these fixtures existed, so pull the catalogue explicitly first.
  await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/media-catalogue') && response.url().includes('refresh=1')),
    readyAssets.getByRole('button', { name: 'Refresh media' }).click(),
  ]);
  const search = readyAssets.getByLabel('Search Association-Ready assets');
  await search.fill('Coach composition');
  await expect(readyAssets.getByRole('article')).toHaveCount(2);
  await readyAssets.getByLabel('Sort Association-Ready assets').selectOption('name-asc');
  await expect(readyAssets.getByRole('article').nth(0)).toHaveAccessibleName('Coach composition image Media Asset');
  await expect(readyAssets.getByRole('article').nth(1)).toHaveAccessibleName('Coach composition video Media Asset');
  await readyAssets.getByLabel('Sort Association-Ready assets').selectOption('name-desc');
  await expect(readyAssets.getByRole('article').nth(0)).toHaveAccessibleName('Coach composition video Media Asset');
  await readyAssets.getByRole('button', { name: 'Image', exact: true }).click();
  await expect(readyAssets.getByRole('article', { name: 'Coach composition image Media Asset' })).toBeVisible();
  await expect(readyAssets.getByRole('article', { name: 'Coach composition video Media Asset' })).toHaveCount(0);
  await readyAssets.getByRole('button', { name: 'Video', exact: true }).click();
  await expect(readyAssets.getByRole('article', { name: 'Coach composition image Media Asset' })).toHaveCount(0);
  await expect(readyAssets.getByRole('article', { name: 'Coach composition video Media Asset' })).toBeVisible();
  await search.fill('no matching association-ready asset');
  await expect(readyAssets.getByText('No Association-Ready Media Assets match the current search and media type.')).toBeVisible();
  await search.fill('');
  await readyAssets.getByRole('button', { name: 'All', exact: true }).click();

  await drawer.getByRole('article', { name: 'Coach composition image Media Asset' }).getByRole('button', { name: 'Add to Exercise Media' }).click();
  await drawer.getByRole('article', { name: 'Coach composition video Media Asset' }).getByRole('button', { name: 'Add to Exercise Media' }).click();
  const imageAssociation = drawer.getByRole('article', { name: /Coach composition image/ }).first();
  await imageAssociation.getByRole('button', { name: 'Make Primary Demo' }).click();
  await imageAssociation.getByText('Caption & preview options', { exact: true }).click();
  await imageAssociation.getByLabel(/Thumbnail override for/).selectOption('media-asset:e2e-coach-composition-thumbnail');
  const videoAssociation = drawer.getByRole('article', { name: /Coach composition video/ }).first();
  await videoAssociation.getByRole('button', { name: /Move Coach composition video up/ }).click();
  await videoAssociation.getByText('Caption & preview options', { exact: true }).click();
  await videoAssociation.getByLabel('Caption for Coach composition video').pressSequentially('Side view with breathing cues');
  await videoAssociation.getByLabel('Accessibility Description for Coach composition video').pressSequentially('Coach rows the cable while demonstrating the breathing rhythm.');
  await videoAssociation.getByLabel('Poster time for Coach composition video').fill('5.5');
  const externalAssociation = drawer.getByRole('article', { name: /Linked demonstration/ }).first();
  await externalAssociation.getByText('Caption & preview options', { exact: true }).click();
  await externalAssociation.getByLabel(/Thumbnail override for/).selectOption('media-asset:e2e-coach-composition-thumbnail');

  await drawer.getByRole('button', { name: 'Save media' }).click();
  await expect(drawer.getByRole('status')).toContainText('Media saved to this exercise.');
  await drawer.getByRole('button', { name: 'Close Exercise Media drawer' }).click();

  const reviewDetails = page.getByText(/^Review & Publish \(\d+\)$/).locator('..');
  if (!await reviewDetails.evaluate((details: HTMLDetailsElement) => details.open)) {
    await page.getByText(/^Review & Publish \(\d+\)$/).click();
  }
  const review = page.getByRole('region', { name: 'Review staged changes' }).getByRole('article').filter({ hasText: exerciseName }).filter({ hasText: 'Exercise Media' });
  await expect(review).toBeVisible();
  const publication = page.waitForResponse((response) => response.url().endsWith('/api/library-publish') && response.request().method() === 'POST');
  await review.getByRole('button', { name: 'Publish staged change' }).click();
  const publicationResponse = await publication;
  expect(publicationResponse.status()).toBe(200);

  const snapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as {
    version: string;
    exercises: Array<{ sourceId: number; stableId: string; canonicalName: string; media: Array<{ stableId: string; mediaAssetStableId: string | null; url: string; mediaType: string; isPrimary: boolean; displayOrder: number; caption: string | null; accessibilityDescription: string | null; thumbnail: { mediaAssetStableId: string | null; timeSeconds: number | null } | null }> }>;
  };
  const media = snapshot.exercises.find((exercise) => exercise.sourceId === 9140)!.media;
  expect(media.map((item) => item.mediaAssetStableId)).toEqual([
    'media-asset:e2e-coach-composition-image',
    'media-asset:e2e-coach-composition-stream',
    null,
  ]);
  expect(media[0]).toMatchObject({ isPrimary: true, displayOrder: 0, thumbnail: { mediaAssetStableId: 'media-asset:e2e-coach-composition-thumbnail', timeSeconds: null } });
  expect(media[1]).toMatchObject({ displayOrder: 1, caption: 'Side view with breathing cues', accessibilityDescription: 'Coach rows the cable while demonstrating the breathing rhythm.', thumbnail: { mediaAssetStableId: null, timeSeconds: 5.5 } });
  expect(media[2]).toMatchObject({ displayOrder: 2, thumbnail: { mediaAssetStableId: 'media-asset:e2e-coach-composition-thumbnail', timeSeconds: null } });
  const publishedTile = page.getByRole('region', { name: 'Exercise browser' }).getByRole('article', { name: exerciseName, exact: true });
  // Grid stills are authorised lazily, once the tile nears the viewport; the
  // open Review & Publish panel can hold the tile below the fold.
  await publishedTile.scrollIntoViewIfNeeded();
  await expect(publishedTile.getByRole('button', { name: `Preview ${exerciseName}` }).locator('img')).toHaveAttribute('src', /\/cdn-cgi\/image\/anim=false.*e2e-coach-composition-thumbnail/);

  const clientEmail = 'e2e-ordered-media-client@example.com';
  await page.goto(`/builder/${clientEmail}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByPlaceholder('Search Exercises...').fill(exerciseName);
  const libraryResult = page.locator('div.group').filter({ hasText: exerciseName }).first();
  await libraryResult.getByTitle('Add to workout').click();
  const planPublication = page.waitForResponse((response) => response.url().endsWith('/api/publish') && response.request().method() === 'POST');
  await reviewAndPublish(page);
  expect((await planPublication).status()).toBe(200);
  const storedPayload = await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(clientEmail)}`)).json() as { data: string };
  const stored = JSON.parse(storedPayload.data) as { trainingPlan: ProgramDay[] };
  const prescription = prescriptionNamed(stored.trainingPlan, exerciseName)!;
  expect(prescription.exerciseMedia).toEqual(media.map((item) => ({
    exerciseMediaStableId: item.stableId,
    mediaAssetStableId: item.mediaAssetStableId,
    mediaType: item.mediaType,
    // A snapshot carries the provider URL as a fallback whenever one exists —
    // external references always, and managed media whose stored URL is still a
    // real provider URL — so it renders both before and after adoption.
    ...(item.mediaType === 'external' || /^https?:\/\//i.test(item.url) ? { url: item.url } : {}),
    isPrimary: item.isPrimary,
    displayOrder: item.displayOrder,
    caption: item.caption,
    accessibilityDescription: item.accessibilityDescription,
    ...(item.mediaType === 'video' ? { containsSpokenInstruction: true } : {}),
    thumbnail: item.thumbnail,
  })));

  const playbackRequests: string[] = [];
  const thumbnailRequests: string[] = [];
  page.on('request', (pageRequest) => {
    if (pageRequest.url().includes(`/api/media/playback/${encodeURIComponent('media-asset:e2e-coach-composition-stream')}`)) playbackRequests.push(pageRequest.url());
    if (pageRequest.url().includes(`/api/media/thumbnail/${encodeURIComponent('media-asset:e2e-coach-composition-stream')}`)) thumbnailRequests.push(pageRequest.url());
  });
  await page.goto(`http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=${encodeURIComponent(clientEmail)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(input[placeholder="Search exercises..."])');
    return island && !island.hasAttribute('ssr');
  });
  // Confirm React is responding before opening the row; Astro's island marker
  // can clear before the client root has committed its event handlers.
  await page.getByPlaceholder('Search exercises...').pressSequentially('no-match-ready-check', { delay: 15 });
  await expect(page.getByText('No exercises found.', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Search exercises...').fill(exerciseName);
  await expect(page.getByRole('heading', { name: exerciseName, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show details' }).click();
  const gallery = page.getByRole('region', { name: `Exercise media for ${exerciseName}` });
  await expect(gallery.getByRole('button', { name: `Show media 1: ${exerciseName}` })).toBeVisible();
  const supplementalSelector = gallery.getByRole('button', { name: 'Show media 2: Coach rows the cable while demonstrating the breathing rhythm.' });
  await expect(supplementalSelector).toBeVisible();
  await expect(gallery.getByRole('button', { name: `Show media 3: ${exerciseName}` })).toBeVisible();
  await expect(gallery.getByRole('img', { name: exerciseName })).toBeVisible();
  // Choosing the video is its activation (ADR 0039): the player is authorised
  // at once, over the authored frame, and opens playing.
  await supplementalSelector.click();
  const player = gallery.locator('iframe');
  await expect(player).toHaveAttribute('src', /cloudflarestream\.com.*\/iframe\?.*autoplay=true/);
  await expect.poll(() => playbackRequests.length).toBe(1);
  expect(playbackRequests[0]).toContain('posterTimeSeconds=5.5');
  expect(playbackRequests[0]).toContain('autoplay=1');
  await expect.poll(() => thumbnailRequests.length).toBe(1);
  expect(thumbnailRequests[0]).toContain('timeSeconds=5.5');
  await gallery.getByRole('button', { name: `Show media 3: ${exerciseName}` }).click();
  // The external reference rests on its thumbnail override: the zone
  // transformation over the override's signed upload (ADR 0040).
  await expect(gallery.getByRole('img', { name: exerciseName })).toHaveAttribute('src', /\/cdn-cgi\/image\/anim=false.*\/cdn-cgi\/imagedelivery\/.*e2e-coach-composition-thumbnail.*[?&]sig=/);

  const futureMedia = media.map((item) => item.displayOrder === 1 ? { ...item, caption: 'Updated cue for future prescriptions' } : item);
  const currentSnapshot = await (await request.get('http://127.0.0.1:4321/api/admin/library/snapshot', { headers: serviceHeaders })).json() as typeof snapshot;
  const laterPublication = await request.post('http://127.0.0.1:4321/api/admin/library/publish', {
    headers: serviceHeaders,
    data: {
      stableId: targetExercise.stableId,
      field: 'exerciseMedia',
      baselineValue: media,
      proposedValue: futureMedia,
      baselineVersion: currentSnapshot.version,
    },
  });
  expect(laterPublication.status()).toBe(200);
  const historicalPayload = await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(clientEmail)}`)).json() as { data: string };
  expect(JSON.parse(historicalPayload.data)).toEqual(JSON.parse(storedPayload.data));
  await page.goto(`http://127.0.0.1:4323/dashboard/library?view=exercises&impersonate=${encodeURIComponent(clientEmail)}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(input[placeholder="Search exercises..."])');
    return island && !island.hasAttribute('ssr');
  });
  // Confirm React is responding before opening the row; Astro's island marker
  // can clear before the client root has committed its event handlers.
  await page.getByPlaceholder('Search exercises...').pressSequentially('no-match-ready-check', { delay: 15 });
  await expect(page.getByText('No exercises found.', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Search exercises...').fill(exerciseName);
  await expect(page.getByRole('heading', { name: exerciseName, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show details' }).click();
  const historicalGallery = page.getByRole('region', { name: `Exercise media for ${exerciseName}` });
  await expect(historicalGallery.getByRole('button', { name: 'Show media 2: Coach rows the cable while demonstrating the breathing rhythm.' })).toBeVisible();
  // The client's Library page resolves the current Exercise Media (875b718) and
  // keeps a Prescription's own snapshot only for Exercises the Library no longer
  // holds, so the later caption shows here; the stored plan above is what stays
  // immutable.
  await expect(historicalGallery.getByText('Updated cue for future prescriptions')).toBeVisible();

  const futureClient = 'e2e-future-ordered-media-client@example.com';
  await page.goto(`/builder/${futureClient}`);
  await page.waitForFunction(() => {
    const island = document.querySelector('astro-island:has(button[aria-pressed])');
    return island && !island.hasAttribute('ssr');
  });
  await page.getByRole('button', { name: 'Build', exact: true }).click();
  await page.getByPlaceholder('Search Exercises...').fill(exerciseName);
  await page.locator('div.group').filter({ hasText: exerciseName }).first().getByTitle('Add to workout').click();
  const futurePlanPublication = page.waitForResponse((response) => response.url().endsWith('/api/publish') && response.request().method() === 'POST');
  await reviewAndPublish(page);
  expect((await futurePlanPublication).status()).toBe(200);
  const futurePayload = await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(futureClient)}`)).json() as { data: string };
  expect(futurePayload.data).toContain('Updated cue for future prescriptions');
});

test('one traversal reaches every exit: composed media, published history, and the client page', async ({ page, request }) => {
  // #131 makes composed Media Asset identity disagreeing with itself
  // structurally impossible — one representation, one shared walker. What is
  // left to prove is that the walker is the *single* traversal, and that is
  // proven by observing the exits rather than by unit-testing the walker: a
  // walker test stays green while a consumer walks its own way (#134).
  const clientEmail = 'e2e-grouped-session@example.com';
  const today = coachDay(new Date(), TEST_TIME_ZONE);
  const prescribe = (name: string, perRound: Array<{ reps: string; load: string; rpe: string }>) => ({
    kind: 'prescription', name, perRound, uniform: perRound.length === 1, notes: '',
  });

  // A nested pair inside a circuit, plus a ramp: the case no flat shape can
  // express. Flattened, the nested pair published as `sets: "2"` and the
  // circuit's three rounds simply vanished.
  const session = {
    date: today,
    title: 'Grouped Session',
    nodes: [{
      kind: 'group', rounds: 1, title: 'Circuit Option A', notes: 'Keep the rest honest.',
      children: [{
        kind: 'group', rounds: 3,
        children: [
          {
            kind: 'group', rounds: 2,
            children: [prescribe('E2E Split Squat', [{ reps: '10', load: '20kg', rpe: '' }]), prescribe('E2E Cable Row', [{ reps: '12', load: '', rpe: '' }])],
          },
          prescribe('E2E Split Squat', [
            { reps: '10', load: '20kg', rpe: '6' },
            { reps: '15', load: '30kg', rpe: '8' },
            { reps: '16', load: '40kg', rpe: '9' },
          ]),
        ],
      }],
    }],
  };
  // The two Exercises Coach OS's local library actually holds, so every leaf
  // resolves to a history row. The ramp repeats the first one deliberately:
  // position, not name, is what the three exits have to agree on.
  const names = ['E2E Split Squat', 'E2E Cable Row', 'E2E Split Squat'];

  expect((await request.post('http://127.0.0.1:4322/api/publish', { data: { email: clientEmail, trainingPlan: [session] } })).status()).toBe(200);

  // Exit 1 — the composed record that was stored.
  const storedPayload = await (await request.get(`http://127.0.0.1:4321/test/client-plan?email=${encodeURIComponent(clientEmail)}`)).json() as { data: string };
  const storedPlan = JSON.parse(storedPayload.data) as { trainingPlan: ProgramDay[] };
  expect(prescriptionsIn(storedPlan.trainingPlan).map((prescription) => prescription.name)).toEqual(names);

  // Exit 2 — the per-exercise history rows `/api/publish` wrote. The round
  // count that used to be stamped as `sets` comes off the enclosing group, so
  // the nested pair reads 2 and the ramp reads 3 — and the ramp still joins to
  // the "10→15→16" form history has always used.
  const coachDb = new DatabaseSync(path.join(process.cwd(), '.e2e-state/coach.db'), { readOnly: true });
  const historyRows = coachDb.prepare(`
    SELECT exercises.name AS name, history.sets AS sets, history.reps AS reps, history.load AS load
    FROM history JOIN exercises ON exercises.id = history.exercise_id
    WHERE history.client_email = ? AND history.date = ? ORDER BY history.id
  `).all(clientEmail, today) as Array<{ name: string; sets: string; reps: string; load: string | null }>;
  coachDb.close();
  expect(historyRows.map((row) => row.name)).toEqual(names);
  expect(historyRows.map((row) => row.sets)).toEqual(['2', '2', '3']);
  expect(historyRows[2]).toMatchObject({ reps: '10→15→16', load: '20kg→30kg→40kg' });

  // Exit 3 — what the client actually reads.
  await page.goto(`http://127.0.0.1:4323/dashboard?impersonate=${encodeURIComponent(clientEmail)}`);
  const main = page.locator('main');
  // The sectioned ledger (PR #194) heads each section with an h2 and each
  // exercise row with an h3, so the section title is no longer in the h3 list.
  await expect(main.getByRole('heading', { level: 2, name: 'Circuit Option A' })).toBeVisible();
  // Read the rendered exercise headings in DOM order.
  expect(await main.getByRole('heading', { level: 3 }).allInnerTexts()).toEqual(names);

  // Rounds are said twice now: the section header's round tracker ticks the
  // hoisted block's rounds, and the block badge names its shape and rounds.
  // Nesting is a second badge rather than a flattened one.
  await expect(main.getByRole('img', { name: 'Round 3', exact: true })).toBeVisible();
  await expect(main.getByText('Superset · 3 rounds', { exact: true })).toBeVisible();
  await expect(main.getByText('Superset · 2 rounds inside each round', { exact: true })).toBeVisible();
  // A ramp opens into a per-round table; RPE shows because it was authored.
  await expect(main.getByRole('columnheader', { name: 'RPE' })).toBeVisible();
  await expect(main.getByRole('cell', { name: '40kg' })).toBeVisible();
});
