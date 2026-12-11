import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MEDIA_RECONCILIATION_ASSET_LIMIT,
  nextReconciliationCursor,
  reconciliationCoverage,
} from '../src/lib/mediaReconciliation';

const page = (count: number, from = 1) => Array.from({ length: count }, (_, index) => ({ id: from + index }));

test('the asset bound is a size that was measured completing, not a guess', () => {
  // 0.35s per asset measured across a full production sweep on 2026-07-31 —
  // 250 assets, 5 pages, 87.3s — inside Cloudflare's ~100s origin-response
  // budget. Pinned so that changing it requires changing this test, and
  // changing this test requires measuring again.
  assert.equal(MEDIA_RECONCILIATION_ASSET_LIMIT, 60);
  assert.ok(MEDIA_RECONCILIATION_ASSET_LIMIT * 0.35 < 100, 'a full page must fit the response budget');
});

test('a full page hands back a cursor, because more may remain', () => {
  assert.equal(nextReconciliationCursor(page(60, 101), 60), 160);
});

test('a short page reached the end and hands back no cursor', () => {
  assert.equal(nextReconciliationCursor(page(17, 101), 60), null);
});

test('an empty page reached the end', () => {
  assert.equal(nextReconciliationCursor([], 60), null);
});

test('a single-asset run is never treated as a page to resume', () => {
  // The asset-detail trigger reconciles one named asset. It is not a sweep, so
  // it must not leave a cursor implying the catalogue was half-covered.
  assert.equal(nextReconciliationCursor(page(1, 42), 60, { single: true }), null);
});

test('coverage says plainly whether the catalogue was finished', () => {
  assert.deepEqual(reconciliationCoverage({ resumedAfterAssetId: null, nextAssetId: 160 }), {
    resumedAfterAssetId: null,
    nextAssetId: 160,
    complete: false,
  });
  assert.deepEqual(reconciliationCoverage({ resumedAfterAssetId: 160, nextAssetId: null }), {
    resumedAfterAssetId: 160,
    nextAssetId: null,
    complete: true,
  });
});

test('a resumed run reports where it started, so a partial sweep is not mistaken for a clean one', () => {
  const first = reconciliationCoverage({ resumedAfterAssetId: null, nextAssetId: 160 });
  const second = reconciliationCoverage({ resumedAfterAssetId: first.nextAssetId, nextAssetId: null });
  assert.equal(first.complete, false);
  assert.equal(second.resumedAfterAssetId, 160);
  assert.equal(second.complete, true);
});
