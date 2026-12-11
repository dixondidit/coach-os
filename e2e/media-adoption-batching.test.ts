import assert from 'node:assert/strict';
import test from 'node:test';
import { MEDIA_ADOPTION_BATCH_LIMIT, mediaAdoptionBatchChunks } from '../src/lib/mediaAdoptionBatch';

test('the advertised batch limit is the number that was measured, not merely a plausible one', () => {
  // Pinned deliberately. This number is only trustworthy because someone watched
  // a batch that size complete: 2.82s per asset against production 2026-07-31,
  // inside Cloudflare's ~100s origin-response budget. Changing it should require
  // changing this test, and changing this test should require a new measurement.
  assert.equal(MEDIA_ADOPTION_BATCH_LIMIT, 25);
  assert.ok(MEDIA_ADOPTION_BATCH_LIMIT * 2.82 < 100, 'a full batch must fit the response budget');
});

test('a selection within one chunk is still sent as one request', () => {
  assert.deepEqual(mediaAdoptionBatchChunks(['a', 'b', 'c'], 3), [['a', 'b', 'c']]);
});

test('a selection larger than the limit is split in order, remainder last', () => {
  assert.deepEqual(mediaAdoptionBatchChunks(['a', 'b', 'c', 'd', 'e'], 2), [['a', 'b'], ['c', 'd'], ['e']]);
});

test('chunking is deterministic, so a resumed run rebuilds the same chunks', () => {
  const items = Array.from({ length: 57 }, (_, index) => `asset-${index}`);
  assert.deepEqual(mediaAdoptionBatchChunks(items, 25), mediaAdoptionBatchChunks(items, 25));
});

test('every asset lands in exactly one chunk', () => {
  const items = Array.from({ length: 57 }, (_, index) => `asset-${index}`);
  const chunks = mediaAdoptionBatchChunks(items, 25);
  assert.deepEqual(chunks.flat(), items);
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every((chunk) => chunk.length <= 25));
});

test('chunks are disjoint, so no asset is adopted under two command keys', () => {
  const items = Array.from({ length: 57 }, (_, index) => `asset-${index}`);
  const chunks = mediaAdoptionBatchChunks(items, 25);
  const seen = new Set(chunks.flat());
  assert.equal(seen.size, items.length);
});

test('an empty selection sends nothing rather than an empty request', () => {
  assert.deepEqual(mediaAdoptionBatchChunks([], 25), []);
});

test('the limit is the default, so the workshop and the route cannot drift apart', () => {
  const items = Array.from({ length: MEDIA_ADOPTION_BATCH_LIMIT + 1 }, (_, index) => index);
  assert.equal(mediaAdoptionBatchChunks(items).length, 2);
  assert.equal(mediaAdoptionBatchChunks(items)[0].length, MEDIA_ADOPTION_BATCH_LIMIT);
});

test('a nonsensical chunk size falls back to the limit rather than to one unbounded request', () => {
  // Falling back to "everything in one chunk" would hand the route a batch it
  // refuses and the platform cannot finish — the exact failure being fixed.
  const items = Array.from({ length: MEDIA_ADOPTION_BATCH_LIMIT + 1 }, (_, index) => index);
  for (const size of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    const chunks = mediaAdoptionBatchChunks(items, size);
    assert.ok(chunks.every((chunk) => chunk.length <= MEDIA_ADOPTION_BATCH_LIMIT), `size ${size} produced an oversized chunk`);
    assert.deepEqual(chunks.flat(), items);
  }
});
