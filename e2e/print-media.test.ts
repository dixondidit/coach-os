import assert from 'node:assert/strict';
import test from 'node:test';
import { prescriptionStill, type PrescriptionMediaSnapshot } from '../src/lib/prescriptionMedia';

const imageUrl = 'https://cdn.example.invalid/squat.jpg';
const extensionlessUrl = 'https://imagedelivery.net/account-hash/image-coach-squat/public';

const snapshot = (overrides: Partial<PrescriptionMediaSnapshot> = {}): PrescriptionMediaSnapshot => ({
  exerciseMediaStableId: 'exercise-media:squat-primary',
  mediaAssetStableId: 'media-asset:squat',
  mediaType: 'image',
  url: imageUrl,
  isPrimary: true,
  displayOrder: 0,
  caption: null,
  accessibilityDescription: null,
  thumbnail: null,
  ...overrides,
});

// --- ADR 0034's ladder, as the printed sheet has to walk it (#136) ---

test('a composed image is fetched by identity, with its own reference held as the fallback', () => {
  assert.deepEqual(prescriptionStill({ exerciseMedia: [snapshot()] }), {
    source: 'signed',
    endpoint: 'delivery',
    mediaAssetStableId: 'media-asset:squat',
    fallbackUrl: imageUrl,
  });
});

test('a legacy demo is read only where nothing was composed', () => {
  assert.deepEqual(
    prescriptionStill({ demo: { images: ['https://cdn.example.invalid/legacy.png'] } }),
    { source: 'url', url: 'https://cdn.example.invalid/legacy.png' },
  );
  // The same Prescription, once media was composed: `demo` never competes.
  assert.deepEqual(
    prescriptionStill({ demo: { images: ['https://cdn.example.invalid/legacy.png'] }, exerciseMedia: [snapshot()] }),
    { source: 'signed', endpoint: 'delivery', mediaAssetStableId: 'media-asset:squat', fallbackUrl: imageUrl },
  );
});

test('a legacy gif stands in for an absent images list, and a legacy video has no still behind it', () => {
  assert.deepEqual(
    prescriptionStill({ demo: { gif: 'https://cdn.example.invalid/legacy.gif' } }),
    { source: 'url', url: 'https://cdn.example.invalid/legacy.gif' },
  );
  assert.equal(prescriptionStill({ demo: { video: 'https://cdn.example.invalid/legacy.mp4' } }), null);
});

test('the primary snapshot is the one that prints, whatever order it was stored in', () => {
  const still = prescriptionStill({
    exerciseMedia: [
      snapshot({ exerciseMediaStableId: 'exercise-media:side', mediaAssetStableId: 'media-asset:side', isPrimary: false, displayOrder: 1 }),
      snapshot({ exerciseMediaStableId: 'exercise-media:front', mediaAssetStableId: 'media-asset:front', isPrimary: true, displayOrder: 0 }),
    ],
  });
  assert.equal(still?.source === 'signed' && still.mediaAssetStableId, 'media-asset:front');
});

// --- Media that is not itself a still ---

test('a video prints the poster frame the session view would show', () => {
  assert.deepEqual(
    prescriptionStill({ exerciseMedia: [snapshot({ mediaType: 'video', url: undefined, thumbnail: { mediaAssetStableId: null, timeSeconds: 6.5 } })] }),
    { source: 'signed', endpoint: 'thumbnail', mediaAssetStableId: 'media-asset:squat', timeSeconds: 6.5 },
  );
});

test('an overriding thumbnail asset outranks a frame time', () => {
  assert.deepEqual(
    prescriptionStill({ exerciseMedia: [snapshot({ mediaType: 'video', url: undefined, thumbnail: { mediaAssetStableId: 'media-asset:poster', timeSeconds: 6.5 } })] }),
    { source: 'signed', endpoint: 'delivery', mediaAssetStableId: 'media-asset:poster' },
  );
});

test('a video with no thumbnail selection rests on its opening frame, as Coach OS shows it', () => {
  assert.deepEqual(
    prescriptionStill({ exerciseMedia: [snapshot({ mediaType: 'video', url: undefined, thumbnail: null })] }),
    { source: 'signed', endpoint: 'thumbnail', mediaAssetStableId: 'media-asset:squat', timeSeconds: 0 },
  );
});

// --- External references (ADR 0018) ---

test('an external reference prints only where the session view would render it as an image', () => {
  const external = { mediaType: 'external' as const, mediaAssetStableId: '', thumbnail: null };
  assert.deepEqual(
    prescriptionStill({ exerciseMedia: [snapshot({ ...external, url: imageUrl })] }),
    { source: 'url', url: imageUrl },
  );
  // #144: a provider delivery URL carries no extension, so neither surface
  // shows it. Print inherits that decision rather than diverging from it.
  assert.equal(prescriptionStill({ exerciseMedia: [snapshot({ ...external, url: extensionlessUrl })] }), null);
});

test('a Prescription with no media of any kind prints nothing', () => {
  assert.equal(prescriptionStill({}), null);
  assert.equal(prescriptionStill({ exerciseMedia: [] }), null);
});
