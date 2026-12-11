import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';

/**
 * Which Media Assets a catalogue view shows.
 *
 * Its own module with no runtime imports, because the workshop's browser code
 * decides this too. Reaching it through `mediaCatalogueCache` drags Drizzle and
 * the local database into the client bundle, which stops the page hydrating and
 * leaves every control disabled — the same boundary `mediaAdoptionBatch` keeps.
 *
 * `all` leaves out superseded assets and `superseded` shows only them, so a clip
 * the replace flow has replaced stops appearing next to its replacement.
 */
/**
 * Every catalogue view, in the order the workshop offers them.
 *
 * One list, because the request schema and the filter buttons must agree. Added
 * to the type but not the route's `z.enum`, `needs-review` returned 400 and the
 * workshop fell back to cached data with an "unavailable" warning — a filter
 * that looked like an outage.
 */
export const MEDIA_CATALOGUE_VIEWS = ['all', 'needs-review', 'metadata-review', 'possible-duplicate', 'failed', 'unattached', 'retired', 'superseded'] as const;

export type MediaCatalogueView = (typeof MEDIA_CATALOGUE_VIEWS)[number];

/**
 * Whether reconciliation left a finding a Coach should look at.
 *
 * `unknown` is deliberately not a finding: it means nothing has reconciled the
 * asset yet, which is an absence rather than a result. Including it would refill
 * this view with the noise it exists to remove.
 */
export function reconciliationNeedsReview(status: string): boolean {
  return status === 'manual-review' || status === 'error';
}

/**
 * Whether a Managed Media Asset still has agent-facing metadata to fill in or
 * confirm: no media role, no recorded-with, or notes an agent drafted that
 * nobody has reviewed. The `metadata-review` view and the dictation
 * walkthrough's "Select page" both read this.
 *
 * Separate from `reconciliationNeedsReview`, which is a provider finding. Managed
 * only, because a Discovered asset cannot be edited, and never superseded, since
 * that clip is history and its replacement carries the metadata now.
 */
export function needsMetadataReview(
  asset: Pick<MediaCatalogueItem, 'managementStatus' | 'cleanupStates' | 'mediaRole' | 'recordedWith' | 'agentNotesOrigin'>,
): boolean {
  if (asset.managementStatus !== 'managed') return false;
  if (asset.cleanupStates.includes('superseded')) return false;
  // `== null`, not `=== null`: a catalogue refresh hands over the Worker's
  // items unnormalised, and an older Worker omits these fields entirely.
  return asset.mediaRole == null || asset.recordedWith == null || asset.agentNotesOrigin === 'generated';
}

/**
 * Whether an asset belongs in a catalogue view.
 *
 * Reconciliation findings and cleanup states are separate vocabularies and stay
 * that way — an asset in manual review is not thereby "failed", which means
 * something else here.
 *
 * `all` is everything except superseded assets: once the replace flow records a
 * successor, the old asset is history, and leaving it in the default list shows
 * the Coach two copies of the same clip. The `superseded` view is the only place
 * they appear, so nothing is hidden for good.
 */
export function matchesMediaCatalogueView(
  asset: Pick<MediaCatalogueItem, 'cleanupStates' | 'reconciliationStatus' | 'managementStatus' | 'mediaRole' | 'recordedWith' | 'agentNotesOrigin'>,
  view: MediaCatalogueView,
): boolean {
  if (view === 'all') return !asset.cleanupStates.includes('superseded');
  if (view === 'needs-review') return reconciliationNeedsReview(asset.reconciliationStatus);
  if (view === 'metadata-review') return needsMetadataReview(asset);
  return asset.cleanupStates.includes(view);
}
