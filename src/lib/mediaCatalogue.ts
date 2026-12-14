import type { D1Database } from '@cloudflare/workers-types';
import {
  deriveMediaCaptionIssues,
  type AgentNotesOrigin,
  type MediaAccessPolicy,
  type MediaCaptionTrack,
  type MediaManagementStatus,
  type MediaProvider,
  type MediaRecordedWith,
  type MediaRole,
  type MediaType,
} from './mediaModel';
import type { MediaDiscoveryAdapter, MediaProcessingState, MediaProviderAccessState } from './mediaProviders';
import { readMediaReconciliationSummary, type MediaReconciliationSummary } from './mediaReconciliation';

export interface MediaCatalogueItem {
  stableId: string;
  provider: MediaProvider;
  providerAssetId: string;
  mediaType: MediaType;
  filename: string | null;
  title: string | null;
  description: string | null;
  sourceNote: string | null;
  /** Asset-level facts for agents (issue #211); null until classified. */
  mediaRole: MediaRole | null;
  recordedWith: MediaRecordedWith | null;
  /** Markdown clip notes: what the clip shows and in what order, cues, angles, timestamps. */
  agentNotes: string | null;
  agentNotesOrigin: AgentNotesOrigin | null;
  attachedExerciseNames: string[];
  dimensions: { width: number | null; height: number | null };
  durationSeconds: number | null;
  sizeBytes: number | null;
  createdAt: string | null;
  modifiedAt: string | null;
  processingState: MediaProcessingState;
  accessState: MediaProviderAccessState;
  managementStatus: MediaManagementStatus;
  accessPolicy: MediaAccessPolicy | null;
  lifecycleStatus: 'active' | 'retired';
  /** The newer Media Asset that replaced this one (ADR 0025); hidden from the default catalogue view. */
  supersededByStableId: string | null;
  catalogueVersion: number | null;
  cleanupStates: MediaCleanupState[];
  containsSpokenInstruction: boolean;
  captionTracks: MediaCaptionTrack[];
  mediaIssues: Array<{ id: 'missing-ready-caption'; label: 'Missing Ready Caption Track' }>;
  providerReconciledAt: number | null;
  reconciliationStatus: 'unknown' | 'current' | 'manual-review' | 'error';
  reconciliationDifferences: Array<{ id: string; label: string }>;
  mediaErrors: Array<{ id: string; label: string }>;
  /** Unsigned compatibility projection used only when publishing an association. */
  associationUrl: string | null;
  adoptionReviewStatus: 'pending' | 'left-discovered' | 'adopted' | null;
  migrationEvidenceUrls: string[];
}

export type MediaCleanupState = 'possible-duplicate' | 'failed' | 'unattached' | 'retired' | 'superseded';

export interface MediaCataloguePage {
  assets: MediaCatalogueItem[];
  nextCursor: string | null;
  complete: boolean;
  refreshedAt: number;
  reconciliation: MediaReconciliationSummary;
}

type MediaAssetRow = {
  id: number;
  stableId: string;
  provider: MediaProvider;
  providerAssetId: string;
  managementStatus: MediaManagementStatus;
  accessPolicy: MediaAccessPolicy;
  lifecycleStatus: 'active' | 'retired';
  catalogueVersion: number;
  title: string | null;
  description: string | null;
  sourceNote: string | null;
  mediaRole: MediaRole | null;
  recordedWith: MediaRecordedWith | null;
  agentNotes: string | null;
  agentNotesOrigin: AgentNotesOrigin | null;
  supersededByStableId: string | null;
  mediaType: MediaType;
  originalFilename: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  providerCreatedAt: string | null;
  providerModifiedAt: string | null;
  attachedExerciseNames: string | null;
  providerMetadataJson: string;
  providerStatus: string | null;
  contentFingerprint: string | null;
  containsSpokenInstruction: number;
  adoptionReviewStatus: 'pending' | 'left-discovered' | 'adopted';
  providerReconciledAt: number | null;
  reconciliationStatus: 'unknown' | 'current' | 'manual-review' | 'error';
  reconciliationDifferencesJson: string;
  mediaErrorsJson: string;
};

type CaptionTrackRow = MediaCaptionTrack & { mediaAssetId: number };
type MigrationEvidenceRow = { mediaAssetId: number; originalUrl: string };

type VerifiedMediaAssetRow = Omit<MediaAssetRow, 'id' | 'attachedExerciseNames'> & {
  containsSpokenInstruction: number;
};

/**
 * Projects the provider facts recorded by a successful upload verification into
 * the same shape used by the catalogue. This deliberately does not depend on
 * provider discovery: the verification request has just proved that the asset
 * is ready and private, while discovery can briefly lag behind that stable
 * identity.
 */
export async function readVerifiedMediaCatalogueItem(db: D1Database, stableId: string): Promise<MediaCatalogueItem | null> {
  const row = await db.prepare(`
    SELECT stable_id AS stableId, provider, provider_asset_id AS providerAssetId,
           management_status AS managementStatus, access_policy AS accessPolicy,
           lifecycle_status AS lifecycleStatus, catalogue_version AS catalogueVersion,
           title, description, source_note AS sourceNote, media_type AS mediaType,
           media_role AS mediaRole, recorded_with AS recordedWith,
           agent_notes AS agentNotes, agent_notes_origin AS agentNotesOrigin,
           (SELECT successor.stable_id FROM media_assets AS successor WHERE successor.id = media_assets.superseded_by_media_asset_id) AS supersededByStableId,
           original_filename AS originalFilename, width, height,
           duration_seconds AS durationSeconds, size_bytes AS sizeBytes,
           provider_created_at AS providerCreatedAt, provider_modified_at AS providerModifiedAt,
           provider_status AS providerStatus, provider_metadata_json AS providerMetadataJson,
           content_fingerprint AS contentFingerprint,
           contains_spoken_instruction AS containsSpokenInstruction,
           adoption_review_status AS adoptionReviewStatus,
           provider_reconciled_at AS providerReconciledAt,
           reconciliation_status AS reconciliationStatus,
           reconciliation_differences_json AS reconciliationDifferencesJson,
           media_errors_json AS mediaErrorsJson
    FROM media_assets
    WHERE stable_id = ?
    LIMIT 1
  `).bind(stableId).first<VerifiedMediaAssetRow>();
  if (!row) return null;

  const metadata = parseMetadata(row.providerMetadataJson);
  const url = associationUrl(metadata);
  const mediaErrors = jsonList(row.mediaErrorsJson);
  const associationReady = row.managementStatus === 'managed'
    && row.lifecycleStatus === 'active'
    && row.providerStatus === 'ready'
    && row.accessPolicy === 'private'
    && metadata.requireSignedURLs === true
    && mediaErrors.length === 0
    && Boolean(url)
    && ((row.provider === 'cloudflare-images' && (row.mediaType === 'image' || row.mediaType === 'animation'))
      || (row.provider === 'cloudflare-stream' && row.mediaType === 'video'));
  if (!associationReady) return null;

  const tracks = await db.prepare(`
    SELECT language, label, origin, status
    FROM media_caption_tracks
    WHERE media_asset_id = (SELECT id FROM media_assets WHERE stable_id = ? LIMIT 1)
    ORDER BY language
  `).bind(stableId).all<MediaCaptionTrack>();
  const captionTracks = tracks.results || [];
  const containsSpokenInstruction = row.containsSpokenInstruction === 1;
  return {
    stableId: row.stableId,
    provider: row.provider,
    providerAssetId: row.providerAssetId,
    mediaType: row.mediaType,
    filename: row.originalFilename,
    title: row.title,
    description: row.description,
    sourceNote: row.sourceNote,
    mediaRole: row.mediaRole,
    recordedWith: row.recordedWith,
    agentNotes: row.agentNotes,
    agentNotesOrigin: row.agentNotesOrigin,
    attachedExerciseNames: [],
    dimensions: { width: row.width, height: row.height },
    durationSeconds: row.durationSeconds,
    sizeBytes: row.sizeBytes,
    createdAt: row.providerCreatedAt,
    modifiedAt: row.providerModifiedAt,
    processingState: 'ready',
    accessState: 'signed',
    managementStatus: 'managed',
    accessPolicy: 'private',
    lifecycleStatus: 'active',
    supersededByStableId: row.supersededByStableId,
    catalogueVersion: row.catalogueVersion,
    cleanupStates: [],
    containsSpokenInstruction,
    captionTracks,
    mediaIssues: deriveMediaCaptionIssues(containsSpokenInstruction, captionTracks),
    providerReconciledAt: row.providerReconciledAt,
    reconciliationStatus: row.reconciliationStatus,
    reconciliationDifferences: jsonList(row.reconciliationDifferencesJson),
    mediaErrors,
    associationUrl: url,
    adoptionReviewStatus: row.adoptionReviewStatus,
    migrationEvidenceUrls: [],
  };
}

export async function readMediaCatalogue(input: {
  db: D1Database;
  adapters: MediaDiscoveryAdapter[];
  search: string;
  pageSize: number;
  cursor: string | null;
}): Promise<MediaCataloguePage> {
  const offset = decodeCursor(input.cursor);
  const [providerAssets, catalogueRows, captionRows, migrationEvidenceRows, reconciliation] = await Promise.all([
    Promise.all(input.adapters.map((adapter) => adapter.discover())),
    input.db.prepare(`
      SELECT media_assets.id, media_assets.stable_id AS stableId, media_assets.provider, media_assets.provider_asset_id AS providerAssetId,
             media_assets.management_status AS managementStatus, media_assets.access_policy AS accessPolicy,
             media_assets.lifecycle_status AS lifecycleStatus, media_assets.catalogue_version AS catalogueVersion,
             media_assets.title, media_assets.description, media_assets.source_note AS sourceNote, media_assets.media_type AS mediaType,
             media_assets.media_role AS mediaRole, media_assets.recorded_with AS recordedWith,
             media_assets.agent_notes AS agentNotes, media_assets.agent_notes_origin AS agentNotesOrigin,
             (SELECT successor.stable_id FROM media_assets AS successor WHERE successor.id = media_assets.superseded_by_media_asset_id) AS supersededByStableId,
             media_assets.original_filename AS originalFilename, media_assets.width, media_assets.height,
             media_assets.duration_seconds AS durationSeconds, media_assets.size_bytes AS sizeBytes,
             media_assets.provider_created_at AS providerCreatedAt, media_assets.provider_modified_at AS providerModifiedAt,
             media_assets.provider_status AS providerStatus, media_assets.provider_metadata_json AS providerMetadataJson,
             media_assets.content_fingerprint AS contentFingerprint,
             media_assets.contains_spoken_instruction AS containsSpokenInstruction,
             media_assets.adoption_review_status AS adoptionReviewStatus,
             media_assets.provider_reconciled_at AS providerReconciledAt,
             media_assets.reconciliation_status AS reconciliationStatus,
             media_assets.reconciliation_differences_json AS reconciliationDifferencesJson,
             media_assets.media_errors_json AS mediaErrorsJson,
             GROUP_CONCAT(DISTINCT COALESCE(exercises.name, anatomy_exercises.name)) AS attachedExerciseNames
      FROM media_assets
      LEFT JOIN exercise_media_details ON exercise_media_details.media_asset_id = media_assets.id
      LEFT JOIN exercise_media ON exercise_media.id = exercise_media_details.exercise_media_id
      LEFT JOIN exercises ON exercises.id = exercise_media.exercise_id
      LEFT JOIN exercise_anatomy_demos ON exercise_anatomy_demos.poster_media_asset_id = media_assets.id
      LEFT JOIN exercises AS anatomy_exercises ON anatomy_exercises.id = exercise_anatomy_demos.exercise_id
      GROUP BY media_assets.id
    `).all<MediaAssetRow>(),
    input.db.prepare(`
      SELECT media_asset_id AS mediaAssetId, language, label, origin, status
      FROM media_caption_tracks
      ORDER BY media_asset_id, language
    `).all<CaptionTrackRow>(),
    input.db.prepare(`
      SELECT media_asset_id AS mediaAssetId, original_url AS originalUrl
      FROM media_migration_evidence
      ORDER BY media_asset_id, id
    `).all<MigrationEvidenceRow>(),
    readMediaReconciliationSummary(input.db),
  ]);
  const tracksByAssetId = new Map<number, MediaCaptionTrack[]>();
  for (const track of captionRows.results || []) {
    const tracks = tracksByAssetId.get(track.mediaAssetId) || [];
    tracks.push({ language: track.language, label: track.label, origin: track.origin, status: track.status });
    tracksByAssetId.set(track.mediaAssetId, tracks);
  }
  const evidenceByAssetId = new Map<number, string[]>();
  for (const evidence of migrationEvidenceRows.results || []) {
    const urls = evidenceByAssetId.get(evidence.mediaAssetId) || [];
    urls.push(evidence.originalUrl);
    evidenceByAssetId.set(evidence.mediaAssetId, urls);
  }
  const rowByProviderIdentity = new Map(catalogueRows.results.map((row) => [`${row.provider}:${row.providerAssetId}`, row]));
  const returnedProviderIdentities = new Set<string>();
  const assets = providerAssets.flat().map((asset): MediaCatalogueItem => {
    const providerIdentity = `${asset.provider}:${asset.providerAssetId}`;
    returnedProviderIdentities.add(providerIdentity);
    const row = rowByProviderIdentity.get(`${asset.provider}:${asset.providerAssetId}`);
    const captionTracks = row ? tracksByAssetId.get(row.id) || [] : [];
    const containsSpokenInstruction = row?.containsSpokenInstruction === 1;
    return {
      stableId: row?.stableId || `media-asset:${asset.provider}:${asset.providerAssetId}`,
      provider: asset.provider,
      providerAssetId: asset.providerAssetId,
      mediaType: asset.mediaType,
      filename: row?.originalFilename || asset.filename,
      title: row?.title || null,
      description: row?.description || null,
      sourceNote: row?.sourceNote || null,
      mediaRole: row?.mediaRole || null,
      recordedWith: row?.recordedWith || null,
      agentNotes: row?.agentNotes || null,
      agentNotesOrigin: row?.agentNotesOrigin || null,
      attachedExerciseNames: splitExerciseNames(row?.attachedExerciseNames),
      dimensions: { width: asset.width ?? row?.width ?? null, height: asset.height ?? row?.height ?? null },
      durationSeconds: asset.durationSeconds ?? row?.durationSeconds ?? null,
      sizeBytes: asset.sizeBytes ?? row?.sizeBytes ?? null,
      createdAt: asset.createdAt,
      modifiedAt: asset.modifiedAt,
      processingState:
        row?.providerStatus === 'error' || row?.providerStatus === 'failed' || row?.providerStatus === 'missing'
          ? storedProcessingState(row.providerStatus)
          : asset.processingState,
      accessState: asset.accessState,
      managementStatus: row?.managementStatus || 'discovered',
      accessPolicy: row?.accessPolicy || null,
      lifecycleStatus: row?.lifecycleStatus || 'active',
      supersededByStableId: row?.supersededByStableId || null,
      catalogueVersion: row?.catalogueVersion || null,
      cleanupStates: [],
      containsSpokenInstruction,
      captionTracks,
      mediaIssues: deriveMediaCaptionIssues(containsSpokenInstruction, captionTracks),
      providerReconciledAt: row?.providerReconciledAt || null,
      reconciliationStatus: row?.reconciliationStatus || 'unknown',
      reconciliationDifferences: jsonList(row?.reconciliationDifferencesJson),
      mediaErrors: jsonList(row?.mediaErrorsJson),
      associationUrl: associationUrl(asset.metadata) || associationUrl(parseMetadata(row?.providerMetadataJson)),
      adoptionReviewStatus: row?.adoptionReviewStatus || null,
      migrationEvidenceUrls: row ? evidenceByAssetId.get(row.id) || [] : [],
    };
  });
  for (const row of catalogueRows.results) {
    if (returnedProviderIdentities.has(`${row.provider}:${row.providerAssetId}`)) continue;
    const captionTracks = tracksByAssetId.get(row.id) || [];
    const containsSpokenInstruction = row.containsSpokenInstruction === 1;
    assets.push({
      stableId: row.stableId,
      provider: row.provider,
      providerAssetId: row.providerAssetId,
      mediaType: row.mediaType,
      filename: row.originalFilename,
      title: row.title,
      description: row.description,
      sourceNote: row.sourceNote,
      mediaRole: row.mediaRole,
      recordedWith: row.recordedWith,
      agentNotes: row.agentNotes,
      agentNotesOrigin: row.agentNotesOrigin,
      attachedExerciseNames: splitExerciseNames(row.attachedExerciseNames),
      dimensions: { width: row.width, height: row.height },
      durationSeconds: row.durationSeconds,
      sizeBytes: row.sizeBytes,
      createdAt: row.providerCreatedAt,
      modifiedAt: row.providerModifiedAt,
      processingState: storedProcessingState(row.providerStatus),
      accessState: 'unknown',
      managementStatus: row.managementStatus,
      accessPolicy: row.accessPolicy,
      lifecycleStatus: row.lifecycleStatus,
      supersededByStableId: row.supersededByStableId,
      catalogueVersion: row.catalogueVersion,
      cleanupStates: [],
      containsSpokenInstruction,
      captionTracks,
      mediaIssues: deriveMediaCaptionIssues(containsSpokenInstruction, captionTracks),
      providerReconciledAt: row.providerReconciledAt,
      reconciliationStatus: row.reconciliationStatus,
      reconciliationDifferences: jsonList(row.reconciliationDifferencesJson),
      mediaErrors: jsonList(row.mediaErrorsJson),
      associationUrl: associationUrl(parseMetadata(row.providerMetadataJson)),
      adoptionReviewStatus: row.adoptionReviewStatus,
      migrationEvidenceUrls: evidenceByAssetId.get(row.id) || [],
    });
  }
  const duplicateStableIds = possibleDuplicateStableIds(catalogueRows.results, assets);
  const managedAssets = assets.map((asset) => ({
    ...asset,
    cleanupStates: deriveCleanupStates(asset, duplicateStableIds.has(asset.stableId)),
  }));
  const matchingAssets = managedAssets.filter((asset) => matchesMediaCatalogueSearch(asset, input.search));
  const pageAssets = matchingAssets.slice(offset, offset + input.pageSize);
  const nextOffset = offset + pageAssets.length;
  const nextCursor = nextOffset < matchingAssets.length ? encodeCursor(nextOffset) : null;
  return { assets: pageAssets, nextCursor, complete: nextCursor === null, refreshedAt: Date.now(), reconciliation };
}

function parseMetadata(value: string | undefined) {
  if (!value) return {};
  try { return JSON.parse(value) as Record<string, unknown>; } catch { return {}; }
}

function associationUrl(metadata: Record<string, unknown>) {
  if (typeof metadata.deliveryUrl === 'string' && metadata.deliveryUrl.startsWith('https://imagedelivery.net/')) return metadata.deliveryUrl;
  if (typeof metadata.previewUrl === 'string' && isCloudflareStreamWatchUrl(metadata.previewUrl)) return metadata.previewUrl;
  if (Array.isArray(metadata.variants)) {
    const variant = metadata.variants.find((value): value is string => typeof value === 'string' && value.startsWith('https://imagedelivery.net/'));
    if (variant) return variant;
  }
  return null;
}

function isCloudflareStreamWatchUrl(value: string) {
  try {
    const url = new URL(value);
    const validHost = (url.protocol === 'https:' && url.hostname.endsWith('.cloudflarestream.com'))
      || (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost'));
    return validHost && url.pathname.endsWith('/watch');
  } catch {
    return false;
  }
}

export function matchesMediaCatalogueSearch(asset: MediaCatalogueItem, search: string) {
  const needle = search.trim().toLocaleLowerCase();
  if (!needle) return true;
  return [
    asset.stableId,
    asset.title,
    asset.description,
    asset.sourceNote,
    asset.filename,
    asset.providerAssetId,
    asset.provider,
    asset.provider === 'cloudflare-images' ? 'Cloudflare Images' : 'Cloudflare Stream',
    asset.mediaType,
    asset.processingState,
    asset.accessState,
    asset.managementStatus,
    asset.lifecycleStatus,
    asset.mediaRole,
    asset.mediaRole?.replaceAll('-', ' '),
    asset.recordedWith,
    asset.recordedWith?.replaceAll('-', ' '),
    asset.agentNotes,
    asset.containsSpokenInstruction ? 'spoken instruction' : null,
    ...asset.captionTracks.flatMap((track) => [track.language, track.label, track.origin, track.status]),
    ...asset.mediaIssues.flatMap((issue) => [issue.id, issue.label]),
    ...asset.reconciliationDifferences.flatMap((difference) => [difference.id, difference.label]),
    ...asset.mediaErrors.flatMap((error) => [error.id, error.label]),
    ...asset.cleanupStates.flatMap((state) => [state, state.replaceAll('-', ' ')]),
    ...asset.attachedExerciseNames,
  ].some((value) => value?.toLocaleLowerCase().includes(needle));
}

function jsonList(value: string | undefined): Array<{ id: string; label: string }> {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is { id: string; label: string } => Boolean(item) && typeof item.id === 'string' && typeof item.label === 'string')
      : [];
  } catch {
    return [];
  }
}

function possibleDuplicateStableIds(rows: MediaAssetRow[], assets: MediaCatalogueItem[]) {
  const stableIdsByFingerprint = new Map<string, string[]>();
  const assetsByWeakEvidence = new Map<string, MediaCatalogueItem[]>();
  const stableIdsByProviderIdentity = new Map<string, string[]>();
  for (const row of rows) {
    if (row.contentFingerprint) {
      const stableIds = stableIdsByFingerprint.get(row.contentFingerprint) || [];
      stableIds.push(row.stableId);
      stableIdsByFingerprint.set(row.contentFingerprint, stableIds);
    }
  }
  const fingerprintByStableId = new Map(rows.map((row) => [row.stableId, row.contentFingerprint]));
  for (const asset of assets) {
    const weakEvidence = weakDuplicateEvidence(asset);
    if (weakEvidence) {
      const candidates = assetsByWeakEvidence.get(weakEvidence) || [];
      candidates.push(asset);
      assetsByWeakEvidence.set(weakEvidence, candidates);
    }
    const providerIdentity = `${asset.provider}:${asset.providerAssetId}`;
    const providerMatches = stableIdsByProviderIdentity.get(providerIdentity) || [];
    providerMatches.push(asset.stableId);
    stableIdsByProviderIdentity.set(providerIdentity, providerMatches);
  }
  const exactMatches = [...stableIdsByFingerprint.values()].filter((stableIds) => stableIds.length > 1).flat();
  const weakMatches = [...assetsByWeakEvidence.values()]
    .filter((candidates) => candidates.length > 1 && candidates.some((candidate) => !fingerprintByStableId.get(candidate.stableId)))
    .flatMap((candidates) => candidates.map((candidate) => candidate.stableId));
  const identityMatches = [...stableIdsByProviderIdentity.values()].filter((stableIds) => stableIds.length > 1).flat();
  return new Set([...exactMatches, ...weakMatches, ...identityMatches]);
}

function weakDuplicateEvidence(asset: MediaCatalogueItem) {
  const filename = asset.filename?.trim().toLocaleLowerCase();
  if (!filename || asset.sizeBytes === null) return null;
  const duration = asset.durationSeconds === null ? 'none' : asset.durationSeconds.toFixed(3);
  return `${asset.provider}:${asset.mediaType}:${filename}:${asset.sizeBytes}:${duration}`;
}

function deriveCleanupStates(asset: MediaCatalogueItem, possibleDuplicate: boolean): MediaCleanupState[] {
  const states: MediaCleanupState[] = [];
  if (possibleDuplicate) states.push('possible-duplicate');
  if (asset.processingState === 'error') states.push('failed');
  if (asset.attachedExerciseNames.length === 0) states.push('unattached');
  if (asset.lifecycleStatus === 'retired') states.push('retired');
  if (asset.supersededByStableId) states.push('superseded');
  return states;
}

function storedProcessingState(status: string | null): MediaProcessingState {
  if (status === 'error' || status === 'failed') return 'error';
  if (status === 'processing' || status === 'queued' || status === 'uploading') return 'processing';
  return 'missing';
}

function splitExerciseNames(value: string | null | undefined) {
  return value ? value.split(',').filter(Boolean) : [];
}

function encodeCursor(offset: number) {
  return btoa(JSON.stringify({ offset }));
}

function decodeCursor(cursor: string | null) {
  if (!cursor) return 0;
  try {
    const decoded = JSON.parse(atob(cursor)) as { offset?: unknown };
    if (!Number.isSafeInteger(decoded.offset) || Number(decoded.offset) < 0) throw new Error('Invalid offset');
    return Number(decoded.offset);
  } catch {
    throw new Error('Invalid Media Catalogue cursor');
  }
}
