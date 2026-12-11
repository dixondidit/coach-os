import assert from 'node:assert/strict';
import test from 'node:test';
import {
  blockedMediaAssetStableIds,
  prescriptionMediaReferences,
  surfacedUnresolvedPrescriptions,
} from '../src/lib/librarySnapshot';
import { providerIdentity } from '../src/lib/mediaMigration';

const squatImage = 'https://imagedelivery.net/account-hash/image-coach-squat/public';
const rowVideo = 'https://customer-1.cloudflarestream.com/video-coach-row/manifest/video.m3u8';

// --- What one Prescription still names (#99) ---

test('a Prescription is read for every recognized delivery URL anywhere inside it', () => {
  assert.deepEqual(prescriptionMediaReferences({
    name: 'Kettlebell Rows',
    sets: '3',
    notes: 'See https://example.invalid/not-a-provider.jpg',
    demo: { gif: squatImage, images: [rowVideo] },
  }), {
    identities: [],
    deliveryKeys: [
      providerIdentity('cloudflare-images', 'image-coach-squat'),
      providerIdentity('cloudflare-stream', 'video-coach-row'),
    ],
  });
});

test('a Prescription is read for the Media Asset identities it names, in either key casing', () => {
  assert.deepEqual(prescriptionMediaReferences({
    exerciseMedia: [{ mediaAssetStableId: 'media-asset:one', thumbnail: { media_asset_stable_id: 'media-asset:two' } }],
    ignored: { mediaAssetStableId: 42 },
  }), { identities: ['media-asset:one', 'media-asset:two'], deliveryKeys: [] });
});

test('reading a Prescription that is not an object yields nothing rather than throwing', () => {
  assert.deepEqual(prescriptionMediaReferences(null), { identities: [], deliveryKeys: [] });
  assert.deepEqual(prescriptionMediaReferences('Kettlebell Rows'), { identities: [], deliveryKeys: [] });
});

// --- Which Media Assets that Prescription holds back (#99) ---

const catalogue = new Map<string, readonly string[]>([
  [providerIdentity('cloudflare-images', 'image-coach-squat'), ['media-asset:cloudflare-images:image-coach-squat']],
  [providerIdentity('cloudflare-stream', 'video-coach-row'), ['media-asset:cloudflare-stream:video-coach-row']],
]);

test('a raw delivery URL blocks the Media Asset the catalogue answers to', () => {
  assert.deepEqual(
    blockedMediaAssetStableIds({ identities: [], deliveryKeys: [providerIdentity('cloudflare-images', 'image-coach-squat')] }, catalogue),
    ['media-asset:cloudflare-images:image-coach-squat'],
  );
});

test('a raw delivery URL for an asset the catalogue does not hold blocks nothing', () => {
  assert.deepEqual(
    blockedMediaAssetStableIds({ identities: [], deliveryKeys: [providerIdentity('cloudflare-images', 'image-unknown')] }, catalogue),
    [],
  );
});

test('an asset answering to both its rotated and its pre-adoption id is still one asset', () => {
  // Cloudflare Images rotates an image's id when its Access Policy changes, so
  // the catalogue answers to the migration evidence's id as well as its own. A
  // plan frozen before adoption names the old one; both must not count twice.
  const rotated = new Map<string, readonly string[]>([
    [providerIdentity('cloudflare-images', 'image-coach-squat-00'), ['media-asset:cloudflare-images:image-coach-squat']],
    [providerIdentity('cloudflare-images', 'image-coach-squat-01'), ['media-asset:cloudflare-images:image-coach-squat']],
  ]);
  assert.deepEqual(
    blockedMediaAssetStableIds({
      identities: [],
      deliveryKeys: [providerIdentity('cloudflare-images', 'image-coach-squat-00'), providerIdentity('cloudflare-images', 'image-coach-squat-01')],
    }, rotated),
    ['media-asset:cloudflare-images:image-coach-squat'],
  );
});

test('a Prescription naming the identity beside its raw URL is not holding that asset back', () => {
  assert.deepEqual(
    blockedMediaAssetStableIds({
      identities: ['media-asset:cloudflare-images:image-coach-squat'],
      deliveryKeys: [providerIdentity('cloudflare-images', 'image-coach-squat'), providerIdentity('cloudflare-stream', 'video-coach-row')],
    }, catalogue),
    ['media-asset:cloudflare-stream:video-coach-row'],
  );
});

// --- Which unresolved names reach the Coach (#99) ---

const occurrence = { clientEmail: 'coach@example.com', date: '2026-08-01', sectionTitle: 'Main Set' };
const unresolvedByName = new Map([
  ['kettlebell rows', { name: 'Kettlebell Rows', count: 11, occurrences: [occurrence] }],
  ['seated triceps extensions', { name: 'Seated Triceps Extensions', count: 15, occurrences: [occurrence] }],
  ['e2e ghost curl', { name: 'E2E Ghost Curl', count: 1, occurrences: [occurrence] }],
  ['retired warmup', { name: 'Retired Warmup', count: 4, occurrences: [occurrence] }],
]);

const surfaced = (historicalOnly: string[]) => surfacedUnresolvedPrescriptions({
  unresolvedByName,
  historicalOnlyNames: new Set(historicalOnly),
  // Kettlebell Rows keeps an unadopted asset out of the campaign; Seated Triceps
  // Extensions still names one by raw URL but that asset is already adopted.
  rawMediaAssetsByName: new Map([
    ['kettlebell rows', new Set(['media-asset:kettlebell-row'])],
    ['seated triceps extensions', new Set(['media-asset:seated-triceps'])],
  ]),
  adoptableMediaAssetStableIds: new Set(['media-asset:kettlebell-row']),
});

test('an undecided unresolved name reaches the Coach whether or not it names any media', () => {
  assert.deepEqual(surfaced([]).map((item) => item.name).sort(), [
    'E2E Ghost Curl', 'Kettlebell Rows', 'Retired Warmup', 'Seated Triceps Extensions',
  ]);
});

test('a historical-only name naming no media at all stays off the surface', () => {
  const names = surfaced(['retired warmup', 'e2e ghost curl']).map((item) => item.name);
  assert.equal(names.includes('Retired Warmup'), false);
  assert.equal(names.includes('E2E Ghost Curl'), false);
});

test('a historical-only name still holding a raw provider URL returns to the surface with its consequence', () => {
  const items = surfaced(['kettlebell rows', 'seated triceps extensions']);
  assert.deepEqual(items.find((item) => item.name === 'Kettlebell Rows'), {
    name: 'Kettlebell Rows',
    count: 11,
    occurrences: [occurrence],
    historicalOnly: true,
    rawMediaAssetCount: 1,
    blockedMediaAssetCount: 1,
  });
  // Already adopted, so it blocks no adoption — but its Prescriptions still
  // serve the raw URL, which is why the name is still worth deciding.
  assert.deepEqual(items.find((item) => item.name === 'Seated Triceps Extensions'), {
    name: 'Seated Triceps Extensions',
    count: 15,
    occurrences: [occurrence],
    historicalOnly: true,
    rawMediaAssetCount: 1,
    blockedMediaAssetCount: 0,
  });
});
