import type { D1Database } from '@cloudflare/workers-types';
import type { DiscoveredProviderAsset, MediaDiscoveryAdapter } from './mediaProviders';

interface LegacyExerciseMediaRow {
  exerciseMediaId: number;
  exerciseId: number;
  exerciseName: string;
  originalUrl: string;
  mediaAssetId: number | null;
}

export interface RecognizedCloudflareDelivery {
  provider: 'cloudflare-images' | 'cloudflare-stream';
  providerAssetId: string;
  accountDeliveryKey?: string;
}

export async function migrateLegacyExerciseMedia(options: {
  db: D1Database;
  adapters: MediaDiscoveryAdapter[];
}) {
  const [legacyResult, discoveredByProvider] = await Promise.all([
    options.db.prepare(`
      SELECT exercise_media.id AS exerciseMediaId, exercises.id AS exerciseId, exercises.name AS exerciseName,
             exercise_media.url AS originalUrl, exercise_media_details.media_asset_id AS mediaAssetId
      FROM exercise_media
      JOIN exercises ON exercises.id = exercise_media.exercise_id
      JOIN exercise_media_details ON exercise_media_details.exercise_media_id = exercise_media.id
      WHERE exercise_media.media_type = 'external'
      ORDER BY exercise_media.id
    `).all<LegacyExerciseMediaRow>(),
    Promise.all(options.adapters.map((adapter) => adapter.discover())),
  ]);
  const providerAssetByIdentity = new Map(discoveredByProvider.flat()
    .map((asset) => [providerIdentity(asset.provider, asset.providerAssetId), asset]));
  const migrated: Array<{ exerciseName: string; originalUrl: string; stableId: string }> = [];
  const unmatched: Array<{ exerciseName: string; originalUrl: string }> = [];
  let createdAssets = 0;
  let linkedAssociations = 0;

  for (const legacy of legacyResult.results) {
    const recognized = parseRecognizedCloudflareDeliveryUrl(legacy.originalUrl);
    const providerAsset = recognized
      ? providerAssetByIdentity.get(providerIdentity(recognized.provider, recognized.providerAssetId))
      : undefined;
    if (!recognized || !providerAsset || !belongsToDiscoveredAccount(recognized, providerAsset)) {
      unmatched.push({ exerciseName: legacy.exerciseName, originalUrl: legacy.originalUrl });
      continue;
    }
    const expectedStableId = `media-asset:${recognized.provider}:${recognized.providerAssetId}`;
    let asset = await readMediaAssetIdentity(options.db, recognized.provider, recognized.providerAssetId);
    if (!asset) {
      await insertDiscoveredMediaAsset(options.db, expectedStableId, providerAsset, legacy.originalUrl);
      asset = await readMediaAssetIdentity(options.db, recognized.provider, recognized.providerAssetId);
      if (!asset) throw new Error('Migrated Media Asset identity was not recorded');
      createdAssets += 1;
    }
    const evidence = await options.db.prepare(`
      SELECT exercise_id AS exerciseId
      FROM media_migration_evidence
      WHERE exercise_id = ? AND original_url = ?
      LIMIT 1
    `).bind(legacy.exerciseId, legacy.originalUrl).first<{ exerciseId: number }>();
    if (!evidence || legacy.mediaAssetId !== asset.id) {
      await options.db.batch([
        options.db.prepare(`
          INSERT INTO media_migration_evidence (
            exercise_id, media_asset_id, original_url, provider, provider_asset_id
          ) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(exercise_id, original_url) DO UPDATE SET
            media_asset_id = excluded.media_asset_id,
            provider = excluded.provider,
            provider_asset_id = excluded.provider_asset_id,
            migrated_at = unixepoch()
        `).bind(legacy.exerciseId, asset.id, legacy.originalUrl, recognized.provider, recognized.providerAssetId),
        options.db.prepare(`
          UPDATE exercise_media_details
          SET media_asset_id = ?, updated_at = unixepoch()
          WHERE exercise_media_id = ?
        `).bind(asset.id, legacy.exerciseMediaId),
      ]);
      linkedAssociations += 1;
    }
    migrated.push({ exerciseName: legacy.exerciseName, originalUrl: legacy.originalUrl, stableId: asset.stableId });
  }

  return { createdAssets, linkedAssociations, migrated, unmatched };
}

export function parseRecognizedCloudflareDeliveryUrl(value: string): RecognizedCloudflareDelivery | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (url.hostname === 'imagedelivery.net' && segments.length === 3 && segments.every(safeProviderSegment)) {
    return { provider: 'cloudflare-images', providerAssetId: decodeSegment(segments[1]), accountDeliveryKey: decodeSegment(segments[0]) };
  }
  const streamHost = url.hostname.endsWith('.cloudflarestream.com') || url.hostname.endsWith('.videodelivery.net');
  const streamPath = (segments.length === 2 && (segments[1] === 'watch' || segments[1] === 'iframe'))
    || (segments.length === 3 && segments[1] === 'manifest' && (segments[2] === 'video.m3u8' || segments[2] === 'video.mpd'));
  if (streamHost && streamPath && safeProviderSegment(segments[0])) {
    return { provider: 'cloudflare-stream', providerAssetId: decodeSegment(segments[0]) };
  }
  return null;
}

export function recognizedDeliveryMatchesAsset(
  value: string,
  asset: Pick<RecognizedCloudflareDelivery, 'provider' | 'providerAssetId'>,
  evidenceUrls: string[],
) {
  const recognized = parseRecognizedCloudflareDeliveryUrl(value);
  if (!recognized || recognized.provider !== asset.provider || recognized.providerAssetId !== asset.providerAssetId) return false;
  if (recognized.provider !== 'cloudflare-images') return true;
  return evidenceUrls.some((evidenceUrl) => {
    const evidence = parseRecognizedCloudflareDeliveryUrl(evidenceUrl);
    return evidence?.provider === 'cloudflare-images' && evidence.accountDeliveryKey === recognized.accountDeliveryKey;
  });
}

async function insertDiscoveredMediaAsset(db: D1Database, stableId: string, asset: DiscoveredProviderAsset, originalUrl: string) {
  const accessPolicy = asset.accessState === 'signed' ? 'private' : 'public';
  const providerStatus = asset.processingState === 'ready' ? 'ready'
    : asset.processingState === 'error' ? 'error'
      : asset.processingState;
  const providerMetadata = asset.provider === 'cloudflare-images'
    ? { ...asset.metadata, deliveryUrl: originalUrl, requireSignedURLs: asset.accessState === 'signed' }
    : { ...asset.metadata, previewUrl: streamWatchUrl(originalUrl, asset.providerAssetId), requireSignedURLs: asset.accessState === 'signed' };
  await db.prepare(`
    INSERT OR IGNORE INTO media_assets (
      stable_id, provider, provider_asset_id, media_type, management_status,
      access_policy, lifecycle_status, original_filename, width, height,
      duration_seconds, size_bytes, provider_created_at, provider_modified_at,
      provider_status, provider_metadata_json, adoption_review_status
    ) VALUES (?, ?, ?, ?, 'discovered', ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
  `).bind(
    stableId, asset.provider, asset.providerAssetId, asset.mediaType, accessPolicy,
    asset.filename, asset.width, asset.height, asset.durationSeconds, asset.sizeBytes,
    asset.createdAt, asset.modifiedAt, providerStatus, JSON.stringify(providerMetadata),
  ).run();
}

async function readMediaAssetIdentity(db: D1Database, provider: string, providerAssetId: string) {
  return db.prepare(`
    SELECT id, stable_id AS stableId
    FROM media_assets
    WHERE provider = ? AND provider_asset_id = ?
    LIMIT 1
  `).bind(provider, providerAssetId).first<{ id: number; stableId: string }>();
}

/** The key a provider asset, a delivery URL and a piece of evidence all agree on. */
export function providerIdentity(provider: string, providerAssetId: string) {
  return `${provider}:${providerAssetId}`;
}

function belongsToDiscoveredAccount(recognized: RecognizedCloudflareDelivery, asset: DiscoveredProviderAsset) {
  if (recognized.provider !== 'cloudflare-images') return true;
  const variants = Array.isArray(asset.metadata.variants)
    ? asset.metadata.variants.filter((value): value is string => typeof value === 'string')
    : [];
  return variants.some((variant) => {
    try {
      const url = new URL(variant);
      return url.hostname === 'imagedelivery.net'
        && decodeSegment(url.pathname.split('/').filter(Boolean)[0] || '') === recognized.accountDeliveryKey;
    } catch { return false; }
  });
}

function safeProviderSegment(value: string) {
  const encoded = value.toLocaleLowerCase();
  return Boolean(value) && value.length <= 1024 && !encoded.includes('%2f') && !encoded.includes('%5c');
}

function decodeSegment(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function streamWatchUrl(originalUrl: string, providerAssetId: string) {
  const url = new URL(originalUrl);
  return new URL(`/${encodeURIComponent(providerAssetId)}/watch`, url.origin).toString();
}
