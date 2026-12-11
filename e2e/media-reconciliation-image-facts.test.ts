import assert from 'node:assert/strict';
import test from 'node:test';
import { imageBytesAvailability, managedImageFacts, managedImageFactsWithBytes, providerFailureLabel, providerRefusedImageBytes, reconciledFactIsKnown } from '../src/lib/mediaReconciliation';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';

const details = {
  providerAssetId: '144c9fde-4c35-4564-6898-e281de275101',
  filename: 'bench-fly.gif',
  uploadedAt: '2026-01-02T03:04:05Z',
  requireSignedUrls: true,
  draft: false,
  metadata: { coachOsStableId: 'media-asset:cloudflare-images:bench-fly', managed: true },
  deliveryUrl: 'https://imagedelivery.net/account-hash/144c9fde-4c35-4564-6898-e281de275101/public',
};

test('a details-only inspection reports what it saw', () => {
  const facts = managedImageFacts(details);
  assert.equal(facts.private, true);
  assert.equal(facts.ready, true);
  assert.equal(facts.failed, false);
  assert.equal(facts.originalFilename, 'bench-fly.gif');
  assert.equal(facts.createdAt, '2026-01-02T03:04:05Z');
  assert.equal(facts.ownershipStableId, 'media-asset:cloudflare-images:bench-fly');
  assert.equal(facts.managedMarker, true);
  assert.deepEqual(facts.providerMetadata, {
    metadata: details.metadata,
    requireSignedURLs: true,
    deliveryUrl: details.deliveryUrl,
  });

  // Legacy prefix is read ONLY when explicitly enabled via legacyPrefix, otherwise fails closed.
  const legacyOnly = { ...details, metadata: { legacybrandStableId: 'media-asset:legacy', managed: true } };
  assert.equal(managedImageFacts(legacyOnly).ownershipStableId, null);
  assert.equal(managedImageFacts(legacyOnly, { legacyPrefix: 'legacybrand' }).ownershipStableId, 'media-asset:legacy');
});

test('bytes-derived facts are unknown, not null, because the bytes were never read', () => {
  // This account returns 403 for `GET /images/v1/{id}/blob`, which is why
  // reconciliation stopped asking for it. Reporting null would erase what the
  // catalogue already knows; undefined says "not observed".
  const facts = managedImageFacts(details);
  for (const value of [facts.contentType, facts.width, facts.height, facts.sizeBytes, facts.contentFingerprint]) {
    assert.equal(value, undefined);
  }
});

test('facts an image genuinely does not have are still null', () => {
  // An image has no duration and no provider-side modification time. Those are
  // known absences, and must overwrite any stale value.
  const facts = managedImageFacts(details);
  assert.equal(facts.durationSeconds, null);
  assert.equal(facts.modifiedAt, null);
});

test('a draft image is still reported as not ready', () => {
  assert.equal(managedImageFacts({ ...details, draft: true }).ready, false);
});

test('a public image is reported as not private', () => {
  assert.equal(managedImageFacts({ ...details, requireSignedUrls: false }).private, false);
});

test('an image without our ownership marker reports it missing rather than inventing one', () => {
  const facts = managedImageFacts({ ...details, metadata: {} });
  assert.equal(facts.ownershipStableId, null);
  assert.equal(facts.managedMarker, false);
});

// --- What the writer does with an unobserved fact (#110) ---

test('an unobserved fact is not written, so the catalogue keeps what it knew', () => {
  assert.equal(reconciledFactIsKnown(undefined), 0);
});

test('an observed fact is written, including a genuine null', () => {
  // The distinction is the whole point: a blanket "skip falsy" would stop an
  // asset ever losing a value it should lose.
  assert.equal(reconciledFactIsKnown(null), 1);
  assert.equal(reconciledFactIsKnown(0), 1);
  assert.equal(reconciledFactIsKnown(''), 1);
  assert.equal(reconciledFactIsKnown('image/gif'), 1);
});

// --- When the account can read the bytes (#110) ---

const withBytes = {
  ...details,
  contentType: 'image/gif',
  width: 1200,
  height: 900,
  sizeBytes: 512,
  contentFingerprint: 'sha256:abc',
};

test('an account that permits the blob download still records dimensions and a fingerprint', () => {
  const facts = managedImageFactsWithBytes(withBytes);
  assert.equal(facts.contentType, 'image/gif');
  assert.equal(facts.width, 1200);
  assert.equal(facts.height, 900);
  assert.equal(facts.sizeBytes, 512);
  assert.equal(facts.contentFingerprint, 'sha256:abc');
});

test('a bytes-derived fact observed as absent is recorded as absent, not preserved', () => {
  // Enrichment that succeeded and saw nothing must be able to clear a stale
  // value; only an inspection that never looked leaves the value alone.
  const facts = managedImageFactsWithBytes({ ...withBytes, width: null, contentFingerprint: null });
  assert.equal(reconciledFactIsKnown(facts.width), 1);
  assert.equal(reconciledFactIsKnown(facts.contentFingerprint), 1);
});

// --- Which provider failures are worth degrading past (#110) ---

test('only an authorization refusal degrades to a details-only inspection', () => {
  // 401 and 403 are this account saying it will never hand over image bytes —
  // a standing fact about the token, not a fault in the asset. Everything else
  // is a real fault: a transient 503, a rejected image, a missing one.
  // Degrading past those would report an asset healthy that reconciliation
  // could not actually inspect.
  assert.equal(providerRefusedImageBytes(new MediaProviderRequestError('forbidden', 'failed', 403)), true);
  assert.equal(providerRefusedImageBytes(new MediaProviderRequestError('Authentication error', 'failed', 401)), true);
  assert.equal(providerRefusedImageBytes(new MediaProviderRequestError('unavailable', 'indeterminate', 503)), false);
  assert.equal(providerRefusedImageBytes(new MediaProviderRequestError('unprocessable', 'failed', 422)), false);
  assert.equal(providerRefusedImageBytes(new MediaProviderRequestError('gone', 'failed', 404)), false);
  assert.equal(providerRefusedImageBytes(new Error('403')), false);
});

test('a recorded provider failure names its status, so the next diagnosis is not guesswork', () => {
  // "Authentication error" alone is what made this bug take three wrong
  // theories: the message is a symptom shared by unrelated causes.
  assert.equal(providerFailureLabel(new MediaProviderRequestError('Authentication error', 'failed', 403)), 'Authentication error (HTTP 403)');
  assert.equal(providerFailureLabel(new MediaProviderRequestError('', 'failed', 500)), 'Hosted content inspection failed (HTTP 500)');
  assert.equal(providerFailureLabel(new MediaProviderRequestError('unreachable', 'indeterminate')), 'unreachable');
});

// --- Asking the provider once per run, not once per image (#110) ---

test('the byte inspection is attempted until the account refuses, then not again', () => {
  const availability = imageBytesAvailability();
  assert.equal(availability.shouldAttempt(), true);
  availability.recordRefusal();
  assert.equal(availability.shouldAttempt(), false);
  assert.equal(availability.shouldAttempt(), false);
});

test('each run asks again, so a re-issued token is picked up without a deploy', () => {
  const first = imageBytesAvailability();
  first.recordRefusal();
  assert.equal(imageBytesAvailability().shouldAttempt(), true);
  assert.equal(first.shouldAttempt(), false);
});
