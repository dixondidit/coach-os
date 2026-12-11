/**
 * Who a provider asset says it belongs to.
 *
 * Its own module with no imports: adoption and uploads write the marker and
 * reconciliation/verification judge it, and neither should have to reach through
 * the other to agree on what the marker is.
 */

export const DEFAULT_MEDIA_METADATA_PREFIX = 'coachOs';

export interface MediaMetadataConfig {
  prefix: string;
  legacyPrefix: string | null;
}

export interface MediaMetadataKeys {
  stableId: string;
  reservationId: string;
  expectedDurationSeconds: string;
  source: string;
}

export type MediaMetadataFieldSuffix =
  | 'StableId'
  | 'ReservationId'
  | 'ExpectedDurationSeconds'
  | 'Source';

function cleanPrefix(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** Resolve primary + optional legacy provider metadata prefixes. */
export function resolveMediaMetadataConfig(
  config?: Partial<MediaMetadataConfig> | null,
): MediaMetadataConfig {
  const prefix = cleanPrefix(config?.prefix) ?? DEFAULT_MEDIA_METADATA_PREFIX;
  const legacyCandidate = cleanPrefix(config?.legacyPrefix);
  const legacyPrefix = legacyCandidate && legacyCandidate !== prefix ? legacyCandidate : null;
  return { prefix, legacyPrefix };
}

/** Provider metadata key names for the configured primary prefix. */
export function mediaMetadataKeys(config?: Partial<MediaMetadataConfig> | null): MediaMetadataKeys {
  const { prefix } = resolveMediaMetadataConfig(config);
  return {
    stableId: `${prefix}StableId`,
    reservationId: `${prefix}ReservationId`,
    expectedDurationSeconds: `${prefix}ExpectedDurationSeconds`,
    source: `${prefix}Source`,
  };
}

/**
 * Dual-read a string metadata field: reads `<prefix><Suffix>` when present
 * (failing closed if non-string), else falls back to `<legacyPrefix><Suffix>`
 * when a legacy migration prefix is configured.
 */
export function readMediaMetadataField(
  metadata: Record<string, unknown> | null | undefined,
  suffix: MediaMetadataFieldSuffix,
  config?: Partial<MediaMetadataConfig> | null,
): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const { prefix, legacyPrefix } = resolveMediaMetadataConfig(config);
  const primaryKey = `${prefix}${suffix}`;
  if (Object.prototype.hasOwnProperty.call(metadata, primaryKey) && metadata[primaryKey] !== undefined) {
    return typeof metadata[primaryKey] === 'string' ? metadata[primaryKey] : null;
  }
  if (legacyPrefix) {
    const legacy = metadata[`${legacyPrefix}${suffix}`];
    return typeof legacy === 'string' ? legacy : null;
  }
  return null;
}

/**
 * The ownership metadata to write onto a Media Asset we manage.
 *
 * Merged onto whatever the provider already holds, because Cloudflare Images
 * replaces the whole metadata object on PATCH — writing only the marker would
 * erase the filename every asset carries.
 *
 * Values the provider cannot store are dropped rather than sent. Cloudflare
 * metadata is flat; a nested object makes the whole PATCH fail, which would
 * strand the repair on that asset.
 */
export function ownershipRepairMetadata(
  existing: Record<string, unknown>,
  stableId: string,
  config?: Partial<MediaMetadataConfig> | null,
): Record<string, string | number | boolean> {
  const keys = mediaMetadataKeys(config);
  const merged: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(existing)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') merged[key] = value;
  }
  merged[keys.stableId] = stableId;
  merged.managed = true;
  return merged;
}

/**
 * Whether an asset's provider metadata should be corrected to say we manage it.
 *
 * Adoption takes over media that already existed at the provider and never
 * wrote our marker onto it, so every adopted asset reconciles as ownership
 * drift — 243 of 250 after the #86 campaign, which is as uninformative as no
 * signal at all (#110).
 *
 * Only ever for media we manage. Writing the marker onto a Discovered asset
 * would claim something at the provider that we merely found.
 */
export function needsOwnershipRepair(
  asset: { managementStatus: string; ownershipStableId: string | null; managedMarker: boolean | null },
  stableId: string,
): boolean {
  if (asset.managementStatus !== 'managed') return false;
  return asset.ownershipStableId !== stableId || asset.managedMarker !== true;
}

/**
 * Whether a missing ownership marker is simply how this asset came to us.
 *
 * Adoption takes over media that already existed at the provider, and until the
 * marker was written at adoption time no adopted asset carried one. Reporting
 * that as drift says only "this was adopted", which the catalogue already
 * records — and it said it about 243 of 250 assets, drowning the signal it was
 * meant to be (#110).
 *
 * Two cases are still drift, and both matter more than the noise did:
 *
 * - An asset we created has lost its marker. Nothing adopted it, so something
 *   changed it at the provider.
 * - The marker names a *different* asset. Two catalogue records claiming one
 *   provider asset is a genuine conflict and exactly what a human should see.
 */
export function ownershipDriftIsExpected(
  asset: { adoptionReviewStatus: string; ownershipStableId: string | null; managedMarker: boolean | null },
  stableId: string,
): boolean {
  if (asset.adoptionReviewStatus !== 'adopted') return false;
  if (asset.ownershipStableId !== null && asset.ownershipStableId !== stableId) return false;
  return true;
}
