import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediaCatalogueItem } from '../src/lib/mediaCatalogue';
import { browseExerciseMediaAssets, mergeExerciseMediaAssets } from '../tools/coach-os/src/lib/exerciseMediaCatalogue';
import { browseMediaCatalogue, type CachedMediaCatalogue } from '../tools/coach-os/src/lib/mediaCatalogueCache';

function asset(over: Partial<MediaCatalogueItem> = {}): MediaCatalogueItem {
  return {
    stableId: 'media-1',
    provider: 'cloudflare-images',
    providerAssetId: 'asset-1',
    mediaType: 'image',
    filename: 'asset-1.jpg',
    title: 'Asset One',
    description: 'A training asset',
    sourceNote: null,
    mediaRole: null,
    recordedWith: null,
    agentNotes: null,
    agentNotesOrigin: null,
    attachedExerciseNames: [],
    dimensions: { width: 100, height: 100 },
    durationSeconds: null,
    sizeBytes: 1000,
    createdAt: '2026-01-01T00:00:00Z',
    modifiedAt: '2026-01-01T00:00:00Z',
    processingState: 'ready',
    accessState: 'signed',
    managementStatus: 'managed',
    accessPolicy: 'private',
    lifecycleStatus: 'active',
    supersededByStableId: null,
    catalogueVersion: 1,
    cleanupStates: [],
    containsSpokenInstruction: false,
    captionTracks: [],
    mediaIssues: [],
    providerReconciledAt: null,
    reconciliationStatus: 'current',
    reconciliationDifferences: [],
    mediaErrors: [],
    associationUrl: 'https://imagedelivery.net/example/asset/public',
    adoptionReviewStatus: 'adopted',
    migrationEvidenceUrls: [],
    ...over,
  };
}

const browseAssets = [
  asset({ stableId: 'z-video', title: 'Bravo', mediaType: 'video', provider: 'cloudflare-stream', providerAssetId: 'z-video', filename: 'bravo.mp4', createdAt: '2026-02-01T00:00:00Z', associationUrl: 'https://videodelivery.net/z-video/watch' }),
  asset({ stableId: 'a-animation', title: 'Alpha', mediaType: 'animation', providerAssetId: 'a-animation', filename: 'alpha.gif', createdAt: '2026-01-01T00:00:00Z' }),
  asset({ stableId: 'b-image', title: 'alpha', providerAssetId: 'b-image', filename: 'alpha-2.jpg', createdAt: 'not-a-date' }),
  asset({ stableId: 'a-image', title: 'Alpha', providerAssetId: 'a-image', filename: 'alpha-1.jpg', createdAt: null }),
];

test('search uses the catalogue search fields without mutating assets', () => {
  const input = [...browseAssets];
  const result = browseExerciseMediaAssets(input, { search: 'BRAVO', type: 'all', sort: 'name-asc' });
  assert.deepEqual(result.map((item) => item.stableId), ['z-video']);
  assert.deepEqual(input, browseAssets);
});

test('all, image, and video filters treat animation as image', () => {
  assert.deepEqual(browseExerciseMediaAssets(browseAssets, { search: '', type: 'all', sort: 'name-asc' }).map((item) => item.stableId), ['a-animation', 'a-image', 'b-image', 'z-video']);
  assert.deepEqual(browseExerciseMediaAssets(browseAssets, { search: '', type: 'image', sort: 'name-asc' }).map((item) => item.stableId), ['a-animation', 'a-image', 'b-image']);
  assert.deepEqual(browseExerciseMediaAssets(browseAssets, { search: '', type: 'video', sort: 'name-asc' }).map((item) => item.stableId), ['z-video']);
});

test('newest sorts valid dates descending, invalid dates last, then name and stable ID', () => {
  assert.deepEqual(browseExerciseMediaAssets(browseAssets, { search: '', type: 'all', sort: 'newest' }).map((item) => item.stableId), ['z-video', 'a-animation', 'a-image', 'b-image']);
});

test('name ascending and descending use stable ID tie breakers', () => {
  assert.deepEqual(browseExerciseMediaAssets(browseAssets, { search: '', type: 'all', sort: 'name-asc' }).map((item) => item.stableId), ['a-animation', 'a-image', 'b-image', 'z-video']);
  assert.deepEqual(browseExerciseMediaAssets(browseAssets, { search: '', type: 'all', sort: 'name-desc' }).map((item) => item.stableId), ['z-video', 'a-animation', 'a-image', 'b-image']);
});

test('merge preserves a verified upload when the provider list omits it', () => {
  const preserved = asset({ stableId: 'same', title: 'Verified upload', associationUrl: 'https://imagedelivery.net/example/verified' });
  assert.equal(mergeExerciseMediaAssets([], [preserved])[0], preserved);
});

test('merge preserves verified proof through the catalogue fallback with unknown provider access', () => {
  const preserved = asset({ stableId: 'same', title: 'Verified upload', associationUrl: 'https://imagedelivery.net/example/verified' });
  const fallback = asset({ stableId: 'same', title: 'Stored fallback', accessState: 'unknown', associationUrl: preserved.associationUrl });
  assert.equal(mergeExerciseMediaAssets([fallback], [preserved])[0], preserved);
});

test('merge never exposes unrelated or preserved assets that fail readiness checks', () => {
  const unavailable = asset({ stableId: 'unavailable', accessState: 'unknown', associationUrl: null });
  assert.deepEqual(mergeExerciseMediaAssets([unavailable], [unavailable]), []);
});

test('merge drops preserved proof when the catalogue reports a definitive readiness failure', () => {
  const preserved = asset({ stableId: 'same', title: 'Verified upload' });
  const retired = asset({ stableId: 'same', lifecycleStatus: 'retired' });
  assert.deepEqual(mergeExerciseMediaAssets([retired], [preserved]), []);
});

test('merge prefers an association-ready catalogue item', () => {
  const preserved = asset({ stableId: 'same', title: 'Old upload' });
  const discovered = asset({ stableId: 'same', title: 'Catalogue item' });
  assert.equal(mergeExerciseMediaAssets([discovered], [preserved])[0], discovered);
});

test('server browse filters association readiness and media type before paginating', () => {
  const snapshot: CachedMediaCatalogue = {
    assets: [
      asset({ stableId: 'new-video', title: 'Coach demo', mediaType: 'video', provider: 'cloudflare-stream', associationUrl: 'https://videodelivery.net/new-video/watch', createdAt: '2026-03-01T00:00:00Z' }),
      asset({ stableId: 'old-video', title: 'Coach alternate', mediaType: 'video', provider: 'cloudflare-stream', associationUrl: 'https://videodelivery.net/old-video/watch', createdAt: '2026-02-01T00:00:00Z' }),
      asset({ stableId: 'image', title: 'Coach poster', createdAt: '2026-04-01T00:00:00Z' }),
      asset({ stableId: 'unready-video', title: 'Coach processing', mediaType: 'video', provider: 'cloudflare-stream', processingState: 'processing', associationUrl: null }),
    ],
    refreshedAt: 1,
    reconciliation: { latestRun: null, lastSuccessfulAt: null, stale: false, staleAfterSeconds: 86_400 },
  };

  const first = browseMediaCatalogue(snapshot, {
    search: 'coach', page: 1, pageSize: 1, type: 'video', sort: 'newest', associationReady: true,
  }, { source: 'cache', online: false });
  const second = browseMediaCatalogue(snapshot, {
    search: 'coach', page: 2, pageSize: 1, type: 'video', sort: 'newest', associationReady: true,
  }, { source: 'cache', online: false });

  assert.deepEqual(first.assets.map((item) => item.stableId), ['new-video']);
  assert.deepEqual(second.assets.map((item) => item.stableId), ['old-video']);
  assert.equal(first.total, 2);
  assert.equal(first.totalPages, 2);
  assert.equal(first.type, 'video');
  assert.equal(first.sort, 'newest');
});

test('server browse applies name sort before selecting a page', () => {
  const snapshot: CachedMediaCatalogue = {
    assets: browseAssets,
    refreshedAt: 1,
    reconciliation: { latestRun: null, lastSuccessfulAt: null, stale: false, staleAfterSeconds: 86_400 },
  };
  const result = browseMediaCatalogue(snapshot, {
    search: '', page: 2, pageSize: 2, sort: 'name-asc', associationReady: true,
  }, { source: 'cache', online: false });
  assert.deepEqual(result.assets.map((item) => item.stableId), ['b-image', 'z-video']);
});
