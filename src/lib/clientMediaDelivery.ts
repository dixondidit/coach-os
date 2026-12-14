import type { D1Database } from '@cloudflare/workers-types';
import { signCloudflareImagePreview, signCloudflareImageStill } from './cloudflareImagesManagement';
import type { CloudflareStreamManagementAdapter } from './cloudflareStreamManagement';

const CLIENT_DELIVERY_LIFETIME_SECONDS = 4 * 60 * 60;

export class ClientMediaNotFound extends Error {}
export class ClientMediaUnavailable extends Error {}

/** What the catalogue knows about an image a client is asking to see. */
export interface ClientImageAssetFacts {
  provider: string;
  mediaType: string;
  managementStatus: string;
  accessPolicy: string;
  /** Cloudflare's own readiness, deliberately not consulted — see below. */
  providerStatus: string | null;
  requireSignedURLs: unknown;
  deliveryUrl: unknown;
}

/**
 * Whether an image can be signed for a client, and the URL to sign.
 *
 * `requireSignedURLs` and a `deliveryUrl` are what prove the image exists at
 * the provider and is being served privately — so they stand in for readiness
 * rather than joining it.
 *
 * **`providerStatus` is deliberately not consulted.** It derives from
 * Cloudflare's `draft` flag, and Cloudflare reports `draft: true` for images
 * whose id it rotated when signing was switched on — 221 of them after the #86
 * campaign. Those images serve perfectly over a signed URL; re-inspecting them
 * returns the same answer, so it is the provider's flag that is wrong, not a
 * stale row. Trusting it withheld nearly all client media while every admin
 * surface, which never consulted it, could see the same images fine (#106).
 *
 * Delivery is the ground truth here: an image that genuinely is not there fails
 * at Cloudflare with a signed URL in hand, which is a better failure than
 * silently refusing one that would have worked.
 */
export function clientDeliverableImage(asset: ClientImageAssetFacts | null): { deliveryUrl: string } | null {
  if (!asset
    || asset.provider !== 'cloudflare-images'
    || !['image', 'animation'].includes(asset.mediaType)
    || asset.managementStatus !== 'managed'
    || asset.accessPolicy !== 'private'
    || asset.requireSignedURLs !== true
    || typeof asset.deliveryUrl !== 'string'
    || !asset.deliveryUrl) return null;
  return { deliveryUrl: asset.deliveryUrl };
}

export async function signClientVisibleImage(options: {
  db: D1Database;
  clientEmail: string;
  mediaAssetStableId: string;
  signingKey?: string;
  enabled?: boolean;
  now?: number;
  /** `still` signs the static, bounded frame a row or a sheet rests on instead of the full upload. */
  variant?: 'full' | 'still';
  /** The zone whose image transformation produces a still; unset, a still is the signed upload. */
  stillTransformOrigin?: string;
}) {
  if (!await clientCanSeeMediaAsset(options.db, options.clientEmail, options.mediaAssetStableId)) {
    throw new ClientMediaNotFound();
  }
  if (options.enabled === false || !options.signingKey) throw new ClientMediaUnavailable();
  const asset = await options.db.prepare(`
    SELECT provider, media_type AS mediaType, management_status AS managementStatus,
           access_policy AS accessPolicy, provider_status AS providerStatus,
           provider_metadata_json AS providerMetadataJson
    FROM media_assets WHERE stable_id = ? LIMIT 1
  `).bind(options.mediaAssetStableId).first<{
    provider: string;
    mediaType: string;
    managementStatus: string;
    accessPolicy: string;
    providerStatus: string | null;
    providerMetadataJson: string;
  }>();
  const metadata = asset ? parseMetadata(asset.providerMetadataJson) : {};
  const deliverable = clientDeliverableImage(asset ? { ...asset, requireSignedURLs: metadata.requireSignedURLs, deliveryUrl: metadata.deliveryUrl } : null);
  if (!deliverable) throw new ClientMediaUnavailable();
  try {
    const now = options.now ?? Math.floor(Date.now() / 1000);
    return options.variant === 'still'
      ? await signCloudflareImageStill(deliverable.deliveryUrl, options.signingKey, now, options.stillTransformOrigin)
      : await signCloudflareImagePreview(deliverable.deliveryUrl, options.signingKey, now + CLIENT_DELIVERY_LIFETIME_SECONDS);
  } catch {
    throw new ClientMediaUnavailable();
  }
}

export async function signClientVisibleStream(options: {
  db: D1Database;
  clientEmail: string;
  mediaAssetStableId: string;
  adapter: CloudflareStreamManagementAdapter;
  enabled?: boolean;
  now?: number;
  posterTimeSeconds?: number | null;
  /** The client's tap created this player, so it opens playing (ADR 0039). */
  autoplay?: boolean;
}) {
  if (!await clientCanSeeMediaAsset(options.db, options.clientEmail, options.mediaAssetStableId)) {
    throw new ClientMediaNotFound();
  }
  if (options.enabled === false) throw new ClientMediaUnavailable();
  const asset = await visibleStreamAsset(options.db, options.mediaAssetStableId);
  if (options.posterTimeSeconds !== undefined
    && options.posterTimeSeconds !== null
    && (asset.durationSeconds === null || options.posterTimeSeconds > asset.durationSeconds)) throw new ClientMediaUnavailable();
  try {
    const now = options.now ?? Math.floor(Date.now() / 1000);
    return await options.adapter.signPlayback({
      providerAssetId: asset.providerAssetId,
      previewUrl: asset.previewUrl,
      expiresAt: now + CLIENT_DELIVERY_LIFETIME_SECONDS,
      posterTimeSeconds: options.posterTimeSeconds,
      autoplay: options.autoplay === true,
      // A video that talks the client through the move must not open silent;
      // one that does not can open muted, which is what lets a phone play it.
      muted: options.autoplay === true && !asset.containsSpokenInstruction,
    });
  } catch {
    throw new ClientMediaUnavailable();
  }
}

export async function signClientVisibleStreamThumbnail(options: {
  db: D1Database;
  clientEmail: string;
  mediaAssetStableId: string;
  adapter: CloudflareStreamManagementAdapter;
  timeSeconds: number;
  enabled?: boolean;
  now?: number;
}) {
  if (!await clientCanSeeMediaAsset(options.db, options.clientEmail, options.mediaAssetStableId)) {
    throw new ClientMediaNotFound();
  }
  if (options.enabled === false) throw new ClientMediaUnavailable();
  const asset = await visibleStreamAsset(options.db, options.mediaAssetStableId);
  if (asset.durationSeconds === null || options.timeSeconds > asset.durationSeconds) throw new ClientMediaUnavailable();
  try {
    const now = options.now ?? Math.floor(Date.now() / 1000);
    return await options.adapter.signThumbnail({
      providerAssetId: asset.providerAssetId,
      previewUrl: asset.previewUrl,
      timeSeconds: options.timeSeconds,
      expiresAt: now + CLIENT_DELIVERY_LIFETIME_SECONDS,
    });
  } catch {
    throw new ClientMediaUnavailable();
  }
}

async function visibleStreamAsset(db: D1Database, mediaAssetStableId: string) {
  const asset = await db.prepare(`
    SELECT provider, provider_asset_id AS providerAssetId, media_type AS mediaType,
           management_status AS managementStatus, access_policy AS accessPolicy,
           lifecycle_status AS lifecycleStatus, provider_status AS providerStatus,
           duration_seconds AS durationSeconds, contains_spoken_instruction AS containsSpokenInstruction,
           provider_metadata_json AS providerMetadataJson
    FROM media_assets WHERE stable_id = ? LIMIT 1
  `).bind(mediaAssetStableId).first<{
    provider: string;
    providerAssetId: string;
    mediaType: string;
    managementStatus: string;
    accessPolicy: string;
    lifecycleStatus: string;
    providerStatus: string | null;
    durationSeconds: number | null;
    containsSpokenInstruction: number | null;
    providerMetadataJson: string;
  }>();
  if (!asset
    || asset.provider !== 'cloudflare-stream'
    || asset.mediaType !== 'video'
    || asset.managementStatus !== 'managed'
    || asset.accessPolicy !== 'private'
    || asset.providerStatus !== 'ready') {
    throw new ClientMediaUnavailable();
  }
  const metadata = parseMetadata(asset.providerMetadataJson);
  if (metadata.requireSignedURLs !== true || typeof metadata.previewUrl !== 'string') throw new ClientMediaUnavailable();
  return {
    providerAssetId: asset.providerAssetId,
    durationSeconds: asset.durationSeconds,
    containsSpokenInstruction: asset.containsSpokenInstruction === 1,
    previewUrl: metadata.previewUrl,
  };
}

export const clientPlanMediaVisibilitySql = `
    SELECT 1 AS visible
    FROM client_plans
    JOIN json_tree(client_plans.data, '$.trainingPlan') AS node
    WHERE client_plans.email = ?
      AND node.key = 'mediaAssetStableId'
      AND node.value = ?
    LIMIT 1
  `;

/**
 * A plan may request the current demo attached to an Exercise identity it
 * contains. The parent JSON object must itself be a Prescription; matching an
 * arbitrary string elsewhere in the plan is never authorization.
 */
export const clientCurrentExerciseMediaVisibilitySql = `
    SELECT 1 AS visible
    FROM client_plans
    JOIN json_tree(client_plans.data, '$.trainingPlan') AS stable_id_node
    JOIN exercise_identities ON exercise_identities.stable_id = stable_id_node.value
    JOIN exercises ON exercises.id = exercise_identities.exercise_id
    JOIN exercise_media ON exercise_media.exercise_id = exercises.id
    JOIN exercise_media_details ON exercise_media_details.exercise_media_id = exercise_media.id
    LEFT JOIN media_assets ON media_assets.id = exercise_media_details.media_asset_id
    LEFT JOIN media_assets AS thumbnail_assets ON thumbnail_assets.id = exercise_media_details.thumbnail_media_asset_id
    WHERE client_plans.email = ?
      AND stable_id_node.key = 'exerciseStableId'
      AND json_extract(client_plans.data, stable_id_node.path || '.kind') = 'prescription'
      AND exercises.is_active = 1
      AND (
        (media_assets.stable_id = ?
          AND media_assets.management_status = 'managed'
          AND media_assets.access_policy = 'private'
          AND media_assets.lifecycle_status = 'active')
        OR (thumbnail_assets.stable_id = ?
          AND thumbnail_assets.management_status = 'managed'
          AND thumbnail_assets.access_policy = 'private'
          AND thumbnail_assets.lifecycle_status = 'active')
      )
    LIMIT 1
  `;

export const clientCurrentAnatomyPosterVisibilitySql = `
    SELECT 1 AS visible
    FROM client_plans
    JOIN json_tree(client_plans.data, '$.trainingPlan') AS stable_id_node
    JOIN exercise_identities ON exercise_identities.stable_id = stable_id_node.value
    JOIN exercises ON exercises.id = exercise_identities.exercise_id
    JOIN exercise_anatomy_demos ON exercise_anatomy_demos.exercise_id = exercises.id
    JOIN media_assets ON media_assets.id = exercise_anatomy_demos.poster_media_asset_id
    WHERE client_plans.email = ?
      AND stable_id_node.key = 'exerciseStableId'
      AND json_extract(client_plans.data, stable_id_node.path || '.kind') = 'prescription'
      AND exercises.is_active = 1
      AND media_assets.stable_id = ?
      AND media_assets.management_status = 'managed'
      AND media_assets.access_policy = 'private'
      AND media_assets.lifecycle_status = 'active'
    LIMIT 1
  `;

async function clientCanSeeMediaAsset(db: D1Database, clientEmail: string, stableId: string) {
  // A depth-agnostic key scan, not a walk of the plan's shape. A published
  // session is a recursive tree of Groups (#131), so fixed `json_each` levels
  // cannot reach a prescription — and getting this wrong is silent: every
  // signed-link request would 403 while every admin surface stayed green, which
  // is exactly #106's failure mode.
  //
  // Scanning for the key name also collapses the thumbnail case into the same
  // pass, because the key is identical at both depths. This is the same rule
  // `mediaAssetStableIdsInPlanData` applies in JS when deciding what a
  // publication shipped, which is what makes it safe: what a plan publishes and
  // what a client may request are found by one criterion.
  const prescription = await db.prepare(clientPlanMediaVisibilitySql).bind(clientEmail, stableId).first();
  if (prescription) return true;
  const currentExerciseMedia = await db.prepare(clientCurrentExerciseMediaVisibilitySql)
    .bind(clientEmail, stableId, stableId).first();
  if (currentExerciseMedia) return true;
  const currentAnatomyPoster = await db.prepare(clientCurrentAnatomyPosterVisibilitySql)
    .bind(clientEmail, stableId).first().catch((error) => {
      if (/no such table:\s*exercise_anatomy_demos\b/i.test(error instanceof Error ? error.message : String(error))) return null;
      throw error;
    });
  if (currentAnatomyPoster) return true;
  const assignment = await db.prepare(`
    SELECT 1 AS visible
    FROM client_exercises
    JOIN exercise_media ON exercise_media.exercise_id = client_exercises.exercise_id
    JOIN exercise_media_details ON exercise_media_details.exercise_media_id = exercise_media.id
    LEFT JOIN media_assets ON media_assets.id = exercise_media_details.media_asset_id
    LEFT JOIN media_assets AS thumbnail_assets ON thumbnail_assets.id = exercise_media_details.thumbnail_media_asset_id
    WHERE client_exercises.client_email = ?
      AND (media_assets.stable_id = ? OR thumbnail_assets.stable_id = ?)
    LIMIT 1
  `).bind(clientEmail, stableId, stableId).first();
  if (assignment) return true;
  const anatomyAssignment = await db.prepare(`
    SELECT 1 AS visible
    FROM client_exercises
    JOIN exercise_anatomy_demos ON exercise_anatomy_demos.exercise_id = client_exercises.exercise_id
    JOIN media_assets ON media_assets.id = exercise_anatomy_demos.poster_media_asset_id
    WHERE client_exercises.client_email = ?
      AND media_assets.stable_id = ?
      AND media_assets.management_status = 'managed'
      AND media_assets.access_policy = 'private'
      AND media_assets.lifecycle_status = 'active'
    LIMIT 1
  `).bind(clientEmail, stableId).first().catch((error) => {
    if (/no such table:\s*exercise_anatomy_demos\b/i.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  });
  return Boolean(anatomyAssignment);
}

function parseMetadata(value: string) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
