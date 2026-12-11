import assert from 'node:assert/strict';
import test from 'node:test';
import { needsOwnershipRepair, ownershipDriftIsExpected, ownershipRepairMetadata } from '../src/lib/mediaOwnership';

const stableId = 'media-asset:cloudflare-images:bench-fly';

test('the marker is added without discarding metadata the provider already holds', () => {
  // Cloudflare Images replaces the whole metadata object on PATCH, so a write
  // that did not merge would erase the filename every asset carries.
  assert.deepEqual(ownershipRepairMetadata({ name: 'bench-fly.gif' }, stableId), {
    name: 'bench-fly.gif',
    coachOsStableId: stableId,
    managed: true,
  });
});

test('an asset with no metadata at all gets just the marker', () => {
  assert.deepEqual(ownershipRepairMetadata({}, stableId), {
    coachOsStableId: stableId,
    managed: true,
  });
});

test('a stale or wrong marker is corrected rather than preserved', () => {
  assert.deepEqual(
    ownershipRepairMetadata({ coachOsStableId: 'media-asset:someone-else', managed: false }, stableId),
    { coachOsStableId: stableId, managed: true },
  );
  assert.deepEqual(
    ownershipRepairMetadata({ name: 'x.gif' }, stableId, { prefix: 'customBrand' }),
    { name: 'x.gif', customBrandStableId: stableId, managed: true },
  );
});

test('metadata values the provider cannot store are dropped rather than sent', () => {
  // Cloudflare metadata is flat string/number/boolean. Sending an object makes
  // the whole PATCH fail, which would strand the repair on that one asset.
  assert.deepEqual(
    ownershipRepairMetadata({ name: 'x.gif', nested: { a: 1 }, list: [1, 2], missing: null, count: 3, flag: false }, stableId),
    { name: 'x.gif', count: 3, flag: false, coachOsStableId: stableId, managed: true },
  );
});

// --- When the repair is worth making ---

test('a managed asset missing our marker is repaired', () => {
  assert.equal(needsOwnershipRepair({ managementStatus: 'managed', ownershipStableId: null, managedMarker: false }, stableId), true);
});

test('a managed asset carrying another identity is repaired', () => {
  assert.equal(needsOwnershipRepair({ managementStatus: 'managed', ownershipStableId: 'media-asset:other', managedMarker: true }, stableId), true);
});

test('an asset already marked correctly is left alone', () => {
  assert.equal(needsOwnershipRepair({ managementStatus: 'managed', ownershipStableId: stableId, managedMarker: true }, stableId), false);
});

test('a discovered asset is never marked, because we do not own it', () => {
  // Writing our marker onto media we merely found would claim someone else's
  // asset at the provider.
  assert.equal(needsOwnershipRepair({ managementStatus: 'discovered', ownershipStableId: null, managedMarker: false }, stableId), false);
});

// --- Ownership drift that is expected rather than reportable (#110) ---

const adopted = { adoptionReviewStatus: 'adopted', ownershipStableId: null, managedMarker: false } as const;

test('an adopted asset with no marker is expected, not drift', () => {
  // Adoption takes over media that already existed at the provider. Before the
  // marker was written at adoption time, no adopted asset carried one — so
  // reporting it says only "this was adopted", which the catalogue already knows.
  assert.equal(ownershipDriftIsExpected(adopted, stableId), true);
});

test('an asset we created that has lost its marker is real drift', () => {
  // Nothing adopted it; we wrote the marker at upload. Its absence means
  // something changed the asset at the provider.
  assert.equal(ownershipDriftIsExpected({ ...adopted, adoptionReviewStatus: 'pending' }, stableId), false);
});

test('a marker naming a different asset is always drift, adopted or not', () => {
  // Two catalogue records claiming one provider asset is a genuine conflict,
  // and exactly the case a human should look at.
  assert.equal(ownershipDriftIsExpected({ ...adopted, ownershipStableId: 'media-asset:someone-else' }, stableId), false);
});

test('an adopted asset already marked correctly is not drift at all', () => {
  assert.equal(needsOwnershipRepair({ managementStatus: 'managed', ownershipStableId: stableId, managedMarker: true }, stableId), false);
});
