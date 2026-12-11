import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HISTORICAL_PUBLICATION_WARNING,
  deletionEligibility,
  discoveredDeletionEligibility,
  mediaAssetReferencesInJson,
  providerAssetUrlReferencesInJson,
  replaceMediaIdentityInComposition,
  type MediaAssetReference,
} from '../src/lib/mediaLifecycle';

const classes: MediaAssetReference['class'][] = [
  'published-exercise-media',
  'published-thumbnail',
  'historical-prescription',
  'staged-exercise-media',
  'draft-exercise-media',
  'draft-prescription',
  'migration-evidence',
];

test('every known current, staged, draft, historical, thumbnail, and migration reference blocks deletion', () => {
  for (const referenceClass of classes) {
    const eligibility = deletionEligibility({
      managementStatus: 'managed',
      everPublishedAt: null,
      references: [{ class: referenceClass, count: 1, labels: ['example'] }],
      provider: { exists: true, private: true, ready: true, scheduledDeletionAt: null },
    });
    assert.equal(eligibility.eligible, false, referenceClass);
    assert.ok(eligibility.blockers.some((blocker) => blocker.includes(referenceClass)));
  }
});

test('publication history becomes an acknowledged warning once every live reference is gone (ADR 0037)', () => {
  assert.deepEqual(deletionEligibility({
    managementStatus: 'managed',
    everPublishedAt: 1_784_000_000,
    references: [],
    provider: { exists: true, private: true, ready: true, scheduledDeletionAt: null },
  }), {
    eligible: true,
    blockers: [],
    warnings: [HISTORICAL_PUBLICATION_WARNING],
    requiresHistoricalPublicationAcknowledgement: true,
  });
});

test('publication history never outranks a live reference', () => {
  const eligibility = deletionEligibility({
    managementStatus: 'managed',
    everPublishedAt: 1_784_000_000,
    references: [{ class: 'historical-prescription', count: 2, labels: ['client@example.com'] }],
    provider: { exists: true, private: true, ready: true, scheduledDeletionAt: null },
  });
  assert.equal(eligibility.eligible, false);
  assert.deepEqual(eligibility.blockers, ['historical-prescription: 2 known references']);
  assert.equal(eligibility.requiresHistoricalPublicationAcknowledgement, true);
});

test('a never-published unreferenced managed provider asset is deletion eligible without acknowledgement', () => {
  assert.deepEqual(deletionEligibility({
    managementStatus: 'managed',
    everPublishedAt: null,
    references: [],
    provider: { exists: true, private: true, ready: true, scheduledDeletionAt: null },
  }), { eligible: true, blockers: [], warnings: [], requiresHistoricalPublicationAcknowledgement: false });
});

test('provider-scheduled deletion is detected instead of becoming an alternate deletion control', () => {
  assert.deepEqual(deletionEligibility({
    managementStatus: 'managed', everPublishedAt: null, references: [],
    provider: { exists: true, private: true, ready: true, scheduledDeletionAt: '2026-08-01T00:00:00Z' },
  }), { eligible: false, blockers: ['Provider-scheduled deletion is enabled'], warnings: [], requiresHistoricalPublicationAcknowledgement: false });
});

test('a Discovered provider asset is deletable only when every reference class is empty and the provider still has it', () => {
  const provider = { exists: true, private: false, ready: true, scheduledDeletionAt: null };
  assert.deepEqual(discoveredDeletionEligibility({ references: [], provider }), { eligible: true, blockers: [] });
  for (const referenceClass of ['catalogue-row', 'exercise-media-url', 'exercise-default-demo', 'migration-evidence', 'upload-reservation', 'plan-demo-url', 'draft-prescription'] as const) {
    const eligibility = discoveredDeletionEligibility({ references: [{ class: referenceClass, count: 1, labels: [] }], provider });
    assert.equal(eligibility.eligible, false, referenceClass);
    assert.ok(eligibility.blockers.some((blocker) => blocker.startsWith(referenceClass)));
  }
  assert.deepEqual(discoveredDeletionEligibility({ references: [], provider: { ...provider, exists: false } }), {
    eligible: false, blockers: ['Provider asset could not be confirmed'],
  });
});

test('raw delivery URLs for exactly one provider asset are counted anywhere in a plan', () => {
  const parse = (value: string) => {
    const match = /^https:\/\/imagedelivery\.net\/acct\/([0-9a-f-]+)\/public$/.exec(value);
    return match ? { provider: 'cloudflare-images', providerAssetId: match[1] } : null;
  };
  const plan = {
    trainingPlan: [{
      date: '2026-03-01',
      nodes: [
        { kind: 'prescription', name: 'A', demo: { gif: 'https://imagedelivery.net/acct/aaaa-1/public', images: ['https://imagedelivery.net/acct/aaaa-1/public', 'https://imagedelivery.net/acct/bbbb-2/public'] } },
        { kind: 'group', children: [{ kind: 'prescription', name: 'B', exerciseMedia: [{ url: 'https://imagedelivery.net/acct/aaaa-1/public', mediaAssetStableId: null }] }] },
        { kind: 'prescription', name: 'C', notes: 'aaaa-1 appears in free text but is not a delivery URL' },
      ],
    }],
  };
  assert.equal(providerAssetUrlReferencesInJson(plan, { provider: 'cloudflare-images', providerAssetId: 'aaaa-1' }, parse), 3);
  assert.equal(providerAssetUrlReferencesInJson(plan, { provider: 'cloudflare-images', providerAssetId: 'bbbb-2' }, parse), 1);
  assert.equal(providerAssetUrlReferencesInJson(plan, { provider: 'cloudflare-stream', providerAssetId: 'aaaa-1' }, parse), 0);
});

test('recursive draft and Prescription snapshots find asset and thumbnail identities', () => {
  const value = {
    trainingPlan: [{ nodes: [{ kind: 'group', rounds: 3, children: [{ kind: 'prescription', exerciseMedia: [
      { mediaAssetStableId: 'media-asset:target', thumbnail: null },
      { mediaAssetStableId: 'other', thumbnail: { mediaAssetStableId: 'media-asset:target' } },
    ] }] }] }],
  };
  assert.equal(mediaAssetReferencesInJson(value, 'media-asset:target'), 2);
  assert.equal(mediaAssetReferencesInJson(value, 'media-asset:missing'), 0);
});

test('binary replacement changes selected Exercise Media snapshots without mutating the original Prescription snapshot', () => {
  const historical = [{ stableId: 'association:one', mediaAssetStableId: 'media-asset:old', url: 'https://old.example/asset', mediaType: 'image', isPrimary: true, displayOrder: 0, caption: null, accessibilityDescription: null, thumbnail: null }];
  const staged = replaceMediaIdentityInComposition(historical, {
    oldStableId: 'media-asset:old', newStableId: 'media-asset:new', newUrl: 'https://new.example/asset', newMediaType: 'video',
  });
  assert.equal(staged[0].mediaAssetStableId, 'media-asset:new');
  assert.equal(staged[0].url, 'https://new.example/asset');
  assert.equal(staged[0].mediaType, 'video');
  assert.equal(historical[0].mediaAssetStableId, 'media-asset:old');
  assert.equal(historical[0].url, 'https://old.example/asset');
});
