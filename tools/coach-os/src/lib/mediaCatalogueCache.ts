import { desc, notInArray } from 'drizzle-orm';
import { matchesMediaCatalogueSearch, type MediaCatalogueItem, type MediaCataloguePage } from '../../../../src/lib/mediaCatalogue';
import { db } from '../db';
import { libraryServiceHeaders } from './libraryApi';
import { matchesMediaCatalogueView, type MediaCatalogueView } from './mediaCatalogueView';
import { mediaCatalogueCache } from '../db/schema';

export interface CachedMediaCatalogue {
  assets: MediaCatalogueItem[];
  refreshedAt: number;
  reconciliation: MediaCataloguePage['reconciliation'];
}

export interface CoachMediaCataloguePage {
  assets: MediaCatalogueItem[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  search: string;
  type: 'all' | 'image' | 'video';
  sort: 'newest' | 'name-asc' | 'name-desc';
  view: MediaCatalogueView;
  source: 'live' | 'cache' | 'empty';
  online: boolean;
  cachedAt: number | null;
  error: string | null;
  reconciliation: MediaCataloguePage['reconciliation'];
}

export { matchesMediaCatalogueView, reconciliationNeedsReview, type MediaCatalogueView } from './mediaCatalogueView';

export async function readCachedMediaCatalogue(): Promise<CachedMediaCatalogue | null> {
  const [row] = await db.select().from(mediaCatalogueCache).orderBy(desc(mediaCatalogueCache.cachedAt)).limit(1);
  if (!row) return null;
  try {
    const snapshot = parseCachedSnapshot(JSON.parse(row.snapshotJson));
    return { ...snapshot, refreshedAt: row.cachedAt };
  } catch {
    return null;
  }
}

/** Readers only use the newest cached catalogue; a couple more are kept for inspection. */
const KEPT_SNAPSHOTS = 3;

/**
 * Fetch the whole production Media Catalogue, cache it as the newest snapshot, and
 * delete all but the newest few cached snapshots in the same transaction.
 */
export async function refreshMediaCatalogue(): Promise<CachedMediaCatalogue> {
  const apiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!apiUrl) throw new Error('Media Catalogue API is not configured');

  const assets: MediaCatalogueItem[] = [];
  let cursor: string | null = null;
  let refreshedAt = Date.now();
  let reconciliation: MediaCataloguePage['reconciliation'] | null = null;
  let pageCount = 0;
  do {
    const url = new URL('/api/admin/media/catalogue', apiUrl);
    url.searchParams.set('pageSize', '10000');
    if (cursor) url.searchParams.set('cursor', cursor);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: libraryServiceHeaders(),
        redirect: 'error',
      });
    } catch {
      throw new Error('Production Media Catalogue is unavailable');
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(payload.error || 'Production Media Catalogue is unavailable');
    }
    const page = parseRemotePage(await response.json());
    assets.push(...page.assets);
    cursor = page.nextCursor;
    refreshedAt = page.refreshedAt;
    reconciliation = page.reconciliation;
    pageCount += 1;
    if (pageCount > 100) throw new Error('Media Catalogue pagination limit exceeded');
  } while (cursor);

  if (!reconciliation) throw new Error('Media Catalogue reconciliation status is unavailable');
  const snapshot = { assets, refreshedAt, reconciliation };
  const snapshotJson = JSON.stringify(snapshot);
  db.transaction((transaction) => {
    transaction.insert(mediaCatalogueCache).values({
      version: `media-catalogue:${refreshedAt}`,
      snapshotJson,
      isComplete: true,
      continuationToken: null,
      cachedAt: refreshedAt,
    }).onConflictDoUpdate({
      target: mediaCatalogueCache.version,
      set: { snapshotJson, isComplete: true, continuationToken: null, cachedAt: refreshedAt },
    }).run();
    const newest = transaction.select({ id: mediaCatalogueCache.id }).from(mediaCatalogueCache)
      .orderBy(desc(mediaCatalogueCache.cachedAt), desc(mediaCatalogueCache.id)).limit(KEPT_SNAPSHOTS);
    transaction.delete(mediaCatalogueCache).where(notInArray(mediaCatalogueCache.id, newest)).run();
  });
  return snapshot;
}

export function browseMediaCatalogue(
  snapshot: CachedMediaCatalogue | null,
  query: {
    search: string;
    page: number;
    pageSize: number;
    view?: MediaCatalogueView;
    type?: CoachMediaCataloguePage['type'];
    sort?: CoachMediaCataloguePage['sort'];
    associationReady?: boolean;
  },
  state: { source: CoachMediaCataloguePage['source']; online: boolean; error?: string | null },
): CoachMediaCataloguePage {
  const view = query.view || 'all';
  const type = query.type || 'all';
  const sort = query.sort || 'newest';
  const matching = (snapshot?.assets || []).filter((asset) => matchesMediaCatalogueSearch(asset, query.search)
    && matchesMediaCatalogueView(asset, view)
    && matchesMediaType(asset, type)
    && (!query.associationReady || isAssociationReady(asset)))
    .sort((left, right) => compareMediaAssets(left, right, sort));
  const totalPages = Math.max(1, Math.ceil(matching.length / query.pageSize));
  const page = Math.min(query.page, totalPages);
  const start = (page - 1) * query.pageSize;
  return {
    assets: matching.slice(start, start + query.pageSize),
    page,
    pageSize: query.pageSize,
    total: matching.length,
    totalPages,
    search: query.search,
    type,
    sort,
    view,
    source: state.source,
    online: state.online,
    cachedAt: snapshot?.refreshedAt || null,
    error: state.error || null,
    reconciliation: snapshot?.reconciliation || emptyReconciliationSummary(),
  };
}

function matchesMediaType(asset: MediaCatalogueItem, type: CoachMediaCataloguePage['type']) {
  return type === 'all'
    || (type === 'image' && (asset.mediaType === 'image' || asset.mediaType === 'animation'))
    || (type === 'video' && asset.mediaType === 'video');
}

function isAssociationReady(asset: MediaCatalogueItem) {
  const supportedProviderType = (asset.provider === 'cloudflare-images' && (asset.mediaType === 'image' || asset.mediaType === 'animation'))
    || (asset.provider === 'cloudflare-stream' && asset.mediaType === 'video');
  return supportedProviderType
    && asset.managementStatus === 'managed'
    && asset.lifecycleStatus === 'active'
    && asset.processingState === 'ready'
    && asset.accessState === 'signed'
    && asset.mediaErrors.length === 0
    && Boolean(asset.associationUrl);
}

function compareMediaAssets(left: MediaCatalogueItem, right: MediaCatalogueItem, sort: CoachMediaCataloguePage['sort']) {
  if (sort === 'newest') {
    const leftDate = parseTimestamp(left.createdAt);
    const rightDate = parseTimestamp(right.createdAt);
    if (leftDate !== rightDate) {
      if (leftDate === null) return 1;
      if (rightDate === null) return -1;
      return rightDate - leftDate;
    }
  }
  const name = compareText(left.title || left.filename || left.providerAssetId, right.title || right.filename || right.providerAssetId);
  if (name !== 0) return sort === 'name-desc' ? -name : name;
  return compareText(left.stableId, right.stableId);
}

function parseTimestamp(value: string | null) {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : timestamp;
}

function compareText(left: string, right: string) {
  return left.trim().toLowerCase().localeCompare(right.trim().toLowerCase());
}

function parseRemotePage(value: unknown): MediaCataloguePage {
  if (!value || typeof value !== 'object') throw new Error('Invalid Media Catalogue response');
  const page = value as Partial<MediaCataloguePage>;
  if (!Array.isArray(page.assets) || (page.nextCursor !== null && typeof page.nextCursor !== 'string') || typeof page.refreshedAt !== 'number' || !page.reconciliation) {
    throw new Error('Invalid Media Catalogue response');
  }
  return page as MediaCataloguePage;
}

function parseCachedSnapshot(value: unknown): CachedMediaCatalogue {
  if (!value || typeof value !== 'object') throw new Error('Invalid cached Media Catalogue');
  const snapshot = value as Partial<CachedMediaCatalogue>;
  if (!Array.isArray(snapshot.assets)) throw new Error('Invalid cached Media Catalogue');
  return {
    assets: (snapshot.assets as Array<MediaCatalogueItem & { sourceNote?: string | null; attachedExerciseNames?: string[] }>).map((asset) => ({
      ...asset,
      sourceNote: asset.sourceNote || null,
      attachedExerciseNames: Array.isArray(asset.attachedExerciseNames) ? asset.attachedExerciseNames : [],
      accessPolicy: asset.accessPolicy === 'private' || asset.accessPolicy === 'public' ? asset.accessPolicy : null,
      catalogueVersion: typeof asset.catalogueVersion === 'number' ? asset.catalogueVersion : null,
      cleanupStates: Array.isArray(asset.cleanupStates) ? asset.cleanupStates : [],
      containsSpokenInstruction: asset.containsSpokenInstruction === true,
      captionTracks: Array.isArray(asset.captionTracks) ? asset.captionTracks : [],
      mediaIssues: Array.isArray(asset.mediaIssues) ? asset.mediaIssues : [],
      providerReconciledAt: typeof asset.providerReconciledAt === 'number' ? asset.providerReconciledAt : null,
      reconciliationStatus: asset.reconciliationStatus === 'current' || asset.reconciliationStatus === 'manual-review' || asset.reconciliationStatus === 'error'
        ? asset.reconciliationStatus
        : 'unknown',
      reconciliationDifferences: Array.isArray(asset.reconciliationDifferences) ? asset.reconciliationDifferences : [],
      mediaErrors: Array.isArray(asset.mediaErrors) ? asset.mediaErrors : [],
      adoptionReviewStatus: asset.adoptionReviewStatus === 'pending' || asset.adoptionReviewStatus === 'left-discovered' || asset.adoptionReviewStatus === 'adopted'
        ? asset.adoptionReviewStatus
        : null,
      migrationEvidenceUrls: Array.isArray(asset.migrationEvidenceUrls) ? asset.migrationEvidenceUrls : [],
      // Snapshots cached before issue #211 carry none of these; null reads as "not set".
      mediaRole: asset.mediaRole ?? null,
      recordedWith: asset.recordedWith ?? null,
      agentNotes: typeof asset.agentNotes === 'string' ? asset.agentNotes : null,
      agentNotesOrigin: asset.agentNotesOrigin ?? null,
      supersededByStableId: typeof asset.supersededByStableId === 'string' ? asset.supersededByStableId : null,
    })),
    refreshedAt: typeof snapshot.refreshedAt === 'number' ? snapshot.refreshedAt : 0,
    reconciliation: snapshot.reconciliation || emptyReconciliationSummary(),
  };
}

function emptyReconciliationSummary(): MediaCataloguePage['reconciliation'] {
  return { latestRun: null, lastSuccessfulAt: null, stale: true, staleAfterSeconds: 24 * 60 * 60 };
}
