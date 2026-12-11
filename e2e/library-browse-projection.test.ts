import assert from 'node:assert/strict';
import test from 'node:test';
import { toLibraryBrowseExercise } from '../tools/coach-os/src/lib/libraryBrowse.ts';
import type { LibraryCardExercise } from '../tools/coach-os/src/components/ExerciseLibraryCard.tsx';

function exercise(): LibraryCardExercise {
  return {
    id: 1, stableId: 'exercise:heavy', name: 'Heavy Exercise', committedName: 'Heavy Exercise', baselineName: 'Heavy Exercise',
    tags: '["tag"]', tagTerms: [{ stableId: 'tag:1', type: 'tag', name: 'Tag', governanceStatus: 'canonical' }], baselineTagIds: ['tag:1'],
    modality: 'Barbell', modalityTerms: [{ stableId: 'modality:1', type: 'modality', name: 'Barbell', governanceStatus: 'canonical' }], baselineModalityIds: ['modality:1'],
    guides: ['squat'], baselineGuides: [],
    default_demo_url: 'https://example.test/demo', committedDemoUrl: 'https://example.test/demo', baselineDemoUrl: 'https://example.test/demo',
    primaryDemoMediaAssetStableId: 'asset:primary', committedMediaAssetStableId: 'asset:primary', baselineMediaAssetStableId: 'asset:primary',
    primaryDemoThumbnailTimeSeconds: 2, committedThumbnailTimeSeconds: 2, baselineThumbnailTimeSeconds: 2, primaryDemoTitle: 'A deliberately long media title',
    media: [
      { stableId: 'media:primary', mediaAssetStableId: 'asset:primary', url: 'https://example.test/demo', mediaType: 'video', isPrimary: true, displayOrder: 0, caption: 'caption '.repeat(2_000), accessibilityDescription: 'description '.repeat(2_000), thumbnail: { mediaAssetStableId: null, timeSeconds: 2 } },
      { stableId: 'media:secondary', mediaAssetStableId: 'asset:secondary', url: 'https://example.test/secondary', mediaType: 'video', isPrimary: false, displayOrder: 1, caption: 'secondary '.repeat(2_000), accessibilityDescription: null, thumbnail: null },
    ],
    baselineMedia: [], isActive: true, baselineIsActive: true, historicalPrescriptionCount: 2, directAssignmentCount: 1, aliasCount: 1, aliases: ['Heavy'], malformedLegacyFields: [], baselineMalformedLegacyFields: [],
  };
}

test('browse projection retains finder and quality facts without editor or media compositions', () => {
  const source = exercise();
  const browse = toLibraryBrowseExercise(source);
  const json = JSON.stringify(browse);

  assert.equal(browse.primaryDemo?.stableId, 'media:primary');
  assert.equal(browse.primaryDemo?.caption, null);
  assert.equal(browse.primaryDemo?.accessibilityDescription, null);
  assert.equal(browse.primaryDemo?.thumbnail?.timeSeconds, 2);
  assert.equal(browse.tagTerms[0]?.name, 'Tag');
  assert.equal(browse.aliases[0], 'Heavy');
  assert.equal('media' in browse, false);
  assert.equal('baselineMedia' in browse, false);
  assert.equal('baselineName' in browse, false);
  assert.equal('committedName' in browse, false);
  assert.equal(json.includes('secondary'), false);
  assert.equal(json.includes('caption caption'), false);
  assert.equal(source.media[0]?.caption?.startsWith('caption'), true, 'projection must not mutate the detail cache');
  assert.ok(Buffer.byteLength(json) < 1_500, `browse projection unexpectedly weighs ${Buffer.byteLength(json)} bytes`);
});
