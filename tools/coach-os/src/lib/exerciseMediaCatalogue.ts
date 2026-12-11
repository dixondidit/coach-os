import { isAssociationReadyMedia } from '../components/MediaAssetPicker';
import { matchesMediaCatalogueSearch, type MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';

export type ExerciseMediaTypeFilter = 'all' | 'image' | 'video';
export type ExerciseMediaSort = 'newest' | 'name-asc' | 'name-desc';

export function mergeExerciseMediaAssets(
  catalogue: MediaCatalogueItem[],
  preserved: MediaCatalogueItem[],
): MediaCatalogueItem[] {
  const preservedByStableId = new Map<string, MediaCatalogueItem>();
  for (const asset of preserved) {
    if (isAssociationReadyMedia(asset) && !preservedByStableId.has(asset.stableId)) preservedByStableId.set(asset.stableId, asset);
  }

  const merged = new Map<string, MediaCatalogueItem>();
  const catalogueByStableId = new Map<string, MediaCatalogueItem>();
  for (const asset of catalogue) {
    catalogueByStableId.set(asset.stableId, asset);
    if (isAssociationReadyMedia(asset)) merged.set(asset.stableId, asset);
  }
  for (const asset of preservedByStableId.values()) {
    const catalogueAsset = catalogueByStableId.get(asset.stableId);
    if (!merged.has(asset.stableId) && (!catalogueAsset || isProviderDiscoveryLag(catalogueAsset))) {
      merged.set(asset.stableId, asset);
    }
  }
  return [...merged.values()];
}

function isProviderDiscoveryLag(asset: MediaCatalogueItem) {
  return asset.accessState === 'unknown'
    && isAssociationReadyMedia({ ...asset, accessState: 'signed' });
}

export function browseExerciseMediaAssets(
  assets: MediaCatalogueItem[],
  options: { search: string; type: ExerciseMediaTypeFilter; sort: ExerciseMediaSort },
): MediaCatalogueItem[] {
  const filtered = assets.filter((asset) => {
    const matchesType = options.type === 'all'
      || (options.type === 'image' && (asset.mediaType === 'image' || asset.mediaType === 'animation'))
      || (options.type === 'video' && asset.mediaType === 'video');
    return matchesType && matchesMediaCatalogueSearch(asset, options.search);
  });

  return filtered.toSorted((left, right) => compareAssets(left, right, options.sort));
}

function compareAssets(left: MediaCatalogueItem, right: MediaCatalogueItem, sort: ExerciseMediaSort) {
  if (sort === 'newest') {
    const leftDate = validTimestamp(left.createdAt);
    const rightDate = validTimestamp(right.createdAt);
    if (leftDate !== rightDate) {
      if (leftDate === null) return 1;
      if (rightDate === null) return -1;
      return rightDate - leftDate;
    }
  }

  const nameComparison = compareText(displayName(left), displayName(right));
  if (nameComparison !== 0) return sort === 'name-desc' ? -nameComparison : nameComparison;
  return compareText(left.stableId, right.stableId);
}

function displayName(asset: MediaCatalogueItem) {
  return asset.title || asset.filename || asset.providerAssetId;
}

function validTimestamp(value: string | null) {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : timestamp;
}

function compareText(left: string, right: string) {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
}
