import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesMediaCatalogueView, needsMetadataReview, reconciliationNeedsReview, MEDIA_CATALOGUE_VIEWS } from '../tools/coach-os/src/lib/mediaCatalogueView';

const asset = (over: Partial<{ cleanupStates: string[]; reconciliationStatus: string }> = {}) => ({
  cleanupStates: [],
  reconciliationStatus: 'current',
  ...over,
}) as never;

test('an asset reconciliation could not settle needs review', () => {
  assert.equal(reconciliationNeedsReview('manual-review'), true);
  assert.equal(reconciliationNeedsReview('error'), true);
});

test('a settled or never-reconciled asset does not', () => {
  // `unknown` is a Discovered asset nothing has reconciled — absence of a
  // finding, not a finding. Surfacing it would refill the view with the noise
  // this exists to remove.
  assert.equal(reconciliationNeedsReview('current'), false);
  assert.equal(reconciliationNeedsReview('unknown'), false);
});

test('the review view selects exactly the assets with a live finding', () => {
  assert.equal(matchesMediaCatalogueView(asset({ reconciliationStatus: 'manual-review' }), 'needs-review'), true);
  assert.equal(matchesMediaCatalogueView(asset({ reconciliationStatus: 'error' }), 'needs-review'), true);
  assert.equal(matchesMediaCatalogueView(asset({ reconciliationStatus: 'current' }), 'needs-review'), false);
  assert.equal(matchesMediaCatalogueView(asset({ reconciliationStatus: 'unknown' }), 'needs-review'), false);
});

test('the existing cleanup views keep filtering on cleanup state', () => {
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['retired'] }), 'retired'), true);
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['failed'] }), 'retired'), false);
});

test('a reconciliation finding does not leak into a cleanup view', () => {
  // The two vocabularies are independent: an asset in manual review is not
  // thereby "failed", which means something else entirely here.
  assert.equal(matchesMediaCatalogueView(asset({ reconciliationStatus: 'error' }), 'failed'), false);
});

test('every asset matches the all view unless it has been superseded', () => {
  assert.equal(matchesMediaCatalogueView(asset({ reconciliationStatus: 'error' }), 'all'), true);
  assert.equal(matchesMediaCatalogueView(asset(), 'all'), true);
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['retired'] }), 'all'), true);
});

test('a superseded asset is hidden from the all view even when it is also retired', () => {
  // The replace flow retires the old asset after recording the successor, so a
  // superseded asset is usually both. It must not reappear in the default list.
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['superseded'] }), 'all'), false);
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['retired', 'superseded'] }), 'all'), false);
});

test('the superseded view shows only superseded assets', () => {
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['superseded'] }), 'superseded'), true);
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['retired', 'superseded'] }), 'superseded'), true);
  assert.equal(matchesMediaCatalogueView(asset(), 'superseded'), false);
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['retired'] }), 'superseded'), false);
});

test('a superseded asset still matches the cleanup views for its other states', () => {
  assert.equal(matchesMediaCatalogueView(asset({ cleanupStates: ['retired', 'superseded'] }), 'retired'), true);
});

test('the workshop offers the superseded view', () => {
  assert.ok(MEDIA_CATALOGUE_VIEWS.includes('superseded'));
});

test('every view the workshop offers is one the request schema accepts', () => {
  // These were separate lists once. `needs-review` reached the filter row and
  // the cache but not the route's enum, so clicking it returned 400 and the
  // workshop showed "cached data while the production catalogue is
  // unavailable" — a filter that presented as an outage.
  assert.ok(MEDIA_CATALOGUE_VIEWS.includes('needs-review'));
  for (const view of MEDIA_CATALOGUE_VIEWS) {
    assert.equal(typeof matchesMediaCatalogueView(asset(), view), 'boolean');
  }
});

// A managed asset with every agent fact set and its notes reviewed: the one
// shape that does not need metadata review. Each case below breaks one thing.
const described = (over: Record<string, unknown> = {}) => asset({
  managementStatus: 'managed',
  mediaRole: 'demonstration',
  recordedWith: 'coach',
  agentNotesOrigin: 'reviewed',
  ...over,
} as never);

test('the workshop offers the metadata review view, so the request schema and chip row can accept it', () => {
  assert.ok(MEDIA_CATALOGUE_VIEWS.includes('metadata-review'));
  // A separate view from the reconciliation finding, not a rename of it.
  assert.ok(MEDIA_CATALOGUE_VIEWS.includes('needs-review'));
});

test('a managed asset with no media role needs metadata review', () => {
  assert.equal(matchesMediaCatalogueView(described({ mediaRole: null }), 'metadata-review'), true);
});

test('a managed asset with no recorded-with needs metadata review', () => {
  assert.equal(matchesMediaCatalogueView(described({ recordedWith: null }), 'metadata-review'), true);
});

test('a managed asset whose notes an agent drafted needs metadata review', () => {
  assert.equal(matchesMediaCatalogueView(described({ agentNotesOrigin: 'generated' }), 'metadata-review'), true);
});

test('a managed asset with every fact set and reviewed notes does not', () => {
  assert.equal(matchesMediaCatalogueView(described(), 'metadata-review'), false);
});

test('an asset with no notes at all is not flagged for the notes alone', () => {
  // Only a drafted note awaits review; having no notes is the coach's choice.
  assert.equal(matchesMediaCatalogueView(described({ agentNotesOrigin: null }), 'metadata-review'), false);
});

test('a discovered asset is never in the metadata review view', () => {
  // It cannot be edited, so listing it would offer work the Coach cannot do.
  assert.equal(matchesMediaCatalogueView(described({ managementStatus: 'discovered', mediaRole: null }), 'metadata-review'), false);
});

test('a superseded asset is never in the metadata review view', () => {
  assert.equal(matchesMediaCatalogueView(described({ cleanupStates: ['superseded'], mediaRole: null }), 'metadata-review'), false);
  assert.equal(matchesMediaCatalogueView(described({ cleanupStates: ['retired', 'superseded'], agentNotesOrigin: 'generated' }), 'metadata-review'), false);
});

test('a retired asset that is still managed stays in the metadata review view', () => {
  // Retirement is a lifecycle state, not history: only a recorded successor
  // makes an asset superseded.
  assert.equal(matchesMediaCatalogueView(described({ cleanupStates: ['retired'], mediaRole: null }), 'metadata-review'), true);
});

test('metadata review does not depend on reconciliation, and reconciliation does not leak into it', () => {
  assert.equal(matchesMediaCatalogueView(described({ reconciliationStatus: 'error', mediaRole: null }), 'metadata-review'), true);
  assert.equal(matchesMediaCatalogueView(described({ reconciliationStatus: 'error' }), 'metadata-review'), false);
  assert.equal(matchesMediaCatalogueView(described({ mediaRole: null }), 'needs-review'), false);
});

test('the walkthrough reads the same predicate the view does', () => {
  for (const over of [{}, { mediaRole: null }, { recordedWith: null }, { agentNotesOrigin: 'generated' }, { managementStatus: 'discovered', mediaRole: null }]) {
    const candidate = described(over);
    assert.equal(needsMetadataReview(candidate), matchesMediaCatalogueView(candidate, 'metadata-review'));
  }
});

test('an item from an older Worker that omits the agent facts needs metadata review', () => {
  // A refresh hands over the Worker's items unnormalised; absent reads as not set.
  assert.equal(needsMetadataReview({ managementStatus: 'managed', cleanupStates: [] } as never), true);
});
