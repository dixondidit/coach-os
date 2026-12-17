import type { D1Database } from '@cloudflare/workers-types';
import type { CloudflareStreamManagementAdapter, InspectedStreamVideo } from './cloudflareStreamManagement';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { COACH_PREVIEW_LIFETIME_SECONDS, MediaWorkflowError } from './mediaImageWorkflow';
import { isSupportedStreamContentType, streamContentTypeForFilename } from './mediaStreamPolicy';
import { isClosedReservationStatus, OPEN_ATTEMPT_SQL } from './mediaReservationStatus';
import {
  DEFAULT_MEDIA_METADATA_PREFIX,
  mediaMetadataKeys,
  readMediaMetadataField,
  type MediaMetadataConfig,
} from './mediaOwnership';

export const STREAM_UPLOAD_URL_LIFETIME_SECONDS = 2 * 60 * 60;
export const STREAM_RESERVATION_ABANDON_SECONDS = 24 * 60 * 60;
export const STREAM_MAX_SIZE_BYTES = 2 * 1024 * 1024 * 1024;
export const STREAM_MAX_DURATION_SECONDS = 10 * 60;
/** Default Stream metadata key a remote import's copy carries; see `deleteRejectedRemoteCopy`. */
export const REMOTE_COPY_METADATA_KEY = `${DEFAULT_MEDIA_METADATA_PREFIX}Source`;
export const REMOTE_COPY_METADATA_VALUE = 'remote-url';

export interface ReserveStreamUploadInput {
  commandKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  durationSeconds?: number | null;
  title: string;
  description?: string | null;
  sourceNote?: string | null;
  contentFingerprint?: string | null;
  containsSpokenInstruction?: boolean;
}

export interface StreamUploadReservation {
  id: string;
  stableId: string;
  provider: 'cloudflare-stream';
  providerAssetId: string | null;
  status: string;
  commandKey: string;
  filename: string;
  expectedContentType: string;
  expectedSizeBytes: number;
  expectedDurationSeconds: number | null;
  title: string;
  description: string | null;
  sourceNote: string | null;
  contentFingerprint: string | null;
  containsSpokenInstruction: boolean;
  uploadUrlExpiresAt: number | null;
  abandonAfter: number;
}

export interface StreamReservationCommandResult {
  reservation: StreamUploadReservation;
  uploadUrl?: string;
  recordedOutcome: boolean;
  resumeRequired?: boolean;
}

export interface ManagedStreamAsset {
  stableId: string;
  provider: 'cloudflare-stream';
  providerAssetId: string;
  mediaType: 'video';
  managementStatus: 'managed';
  accessPolicy: 'private';
  lifecycleStatus: 'active';
  title: string;
  description: string | null;
  sourceNote: string | null;
  originalFilename: string | null;
  contentType: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  providerCreatedAt: string | null;
  providerModifiedAt: string | null;
  providerStatus: string;
  contentFingerprint: string | null;
}

export interface StreamReconciliationResult {
  reservation: StreamUploadReservation;
  processingState: 'processing' | 'ready';
  progressPercent: number | null;
  asset?: ManagedStreamAsset;
  recordedOutcome: boolean;
}

interface ReservationRow {
  id: string;
  stableId: string;
  provider: 'cloudflare-stream';
  providerAssetId: string | null;
  status: string;
  commandKey: string;
  filename: string | null;
  expectedContentType: string | null;
  expectedSizeBytes: number | null;
  expectedDurationSeconds: number | null;
  title: string | null;
  description: string | null;
  sourceNote: string | null;
  contentFingerprint: string | null;
  containsSpokenInstruction: number;
  uploadUrlExpiresAt: number | null;
  abandonAfter: number;
}

interface ActionRow {
  id: string;
  commandKey: string;
  mediaAssetStableId: string | null;
  actionType: string;
  status: string;
  errorJson: string | null;
  createdAt: number;
  completedAt: number | null;
}

export async function reserveStreamUpload(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  input: ReserveStreamUploadInput;
  maxSizeBytes?: number;
  maxDurationSeconds?: number;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}): Promise<StreamReservationCommandResult> {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const maxSizeBytes = options.maxSizeBytes || STREAM_MAX_SIZE_BYTES;
  const maxDurationSeconds = options.maxDurationSeconds || STREAM_MAX_DURATION_SECONDS;
  const existingAction = await readActionByCommand(options.db, options.input.commandKey);
  if (existingAction) return replayReservationCommand(options.db, existingAction);

  let contentType: string;
  try {
    contentType = preflightStreamUpload(options.input, { maxSizeBytes, maxDurationSeconds });
  } catch (cause) {
    const error = cause instanceof MediaWorkflowError ? cause : new MediaWorkflowError(400, 'Invalid video upload');
    await recordRejectedCommand(options.db, options.actorIdentity, options.input, error, now(), uuid());
    throw error;
  }

  const createdAt = now();
  const identity = uuid();
  const reservationId = `media-upload-reservation:${identity}`;
  const stableId = `media-asset:${identity}`;
  const actionId = `media-action:${uuid()}`;
  const expiresAt = createdAt + STREAM_UPLOAD_URL_LIFETIME_SECONDS;
  const abandonAfter = createdAt + STREAM_RESERVATION_ABANDON_SECONDS;
  try {
    await options.db.batch([
      options.db.prepare(`
        INSERT INTO media_upload_reservations (
          id, intended_media_asset_stable_id, provider, status, command_key,
          original_filename, expected_content_type, expected_size_bytes,
          expected_duration_seconds, title, description, source_note, content_fingerprint,
          contains_spoken_instruction, upload_url_expires_at, abandon_after, provider_metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, 'cloudflare-stream', 'awaiting-upload', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
      `).bind(
        reservationId, stableId, options.input.commandKey, options.input.filename,
        contentType, options.input.sizeBytes, options.input.durationSeconds ?? null,
        options.input.title.trim(), optionalText(options.input.description),
        optionalText(options.input.sourceNote), options.input.contentFingerprint || null,
        options.input.containsSpokenInstruction ? 1 : 0, expiresAt, abandonAfter, createdAt, createdAt,
      ),
      options.db.prepare(`
        INSERT INTO media_action_records (
          id, command_key, media_asset_stable_id, action_type, actor_identity,
          status, before_json, after_json, created_at
        ) VALUES (?, ?, ?, 'reserve-stream-upload', ?, 'requested', ?, '{}', ?)
      `).bind(actionId, options.input.commandKey, stableId, options.actorIdentity, JSON.stringify(options.input), createdAt),
    ]);
  } catch {
    const raced = await readActionByCommand(options.db, options.input.commandKey);
    if (raced) return replayReservationCommand(options.db, raced);
    throw new MediaWorkflowError(500, 'Could not reserve the Stream Media Asset', false);
  }

  try {
    const keys = mediaMetadataKeys(options.metadataConfig);
    const upload = await options.adapter.createTusUpload({
      filename: options.input.filename,
      sizeBytes: options.input.sizeBytes,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      maxDurationSeconds,
      metadata: {
        [keys.stableId]: stableId,
        [keys.reservationId]: reservationId,
        ...(options.input.durationSeconds === null || options.input.durationSeconds === undefined
          ? {}
          : { [keys.expectedDurationSeconds]: String(options.input.durationSeconds) }),
      },
    });
    const completedAt = now();
    const providerMetadata = JSON.stringify({ attempts: [upload.providerAssetId], progressPercent: 0 });
    await options.db.batch([
      options.db.prepare(`
        UPDATE media_upload_reservations
        SET provider_asset_id = ?, status = 'uploading', upload_url_expires_at = ?,
            provider_metadata_json = ?, updated_at = ?
        WHERE id = ?
      `).bind(upload.providerAssetId, expiresAt, providerMetadata, completedAt, reservationId),
      options.db.prepare(`
        UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?
      `).bind(JSON.stringify({ reservationId, stableId, providerAssetId: upload.providerAssetId, uploadUrlExpiresAt: expiresAt }), completedAt, actionId),
    ]);
    return { reservation: await requireReservation(options.db, reservationId), uploadUrl: upload.uploadUrl, recordedOutcome: false };
  } catch (cause) {
    const providerError = cause instanceof MediaProviderRequestError
      ? cause
      : new MediaProviderRequestError('Cloudflare Stream upload reservation is unavailable', 'indeterminate');
    const completedAt = now();
    const statusCode = providerError.outcome === 'failed' ? 502 : 503;
    const errorJson = JSON.stringify({ message: providerError.message, status: statusCode });
    await options.db.batch([
      options.db.prepare(`UPDATE media_upload_reservations SET status = ?, error_json = ?, updated_at = ? WHERE id = ?`)
        .bind(providerError.outcome, errorJson, completedAt, reservationId),
      options.db.prepare(`UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`)
        .bind(providerError.outcome, errorJson, completedAt, actionId),
    ]);
    throw new MediaWorkflowError(statusCode, providerError.message);
  }
}

export async function reconcileStreamUpload(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  reservationId: string;
  commandKey: string;
  maxSizeBytes?: number;
  maxDurationSeconds?: number;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}): Promise<StreamReconciliationResult> {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const existingAction = await readActionByCommand(options.db, options.commandKey);
  if (existingAction) return replayReconciliation(options.db, existingAction);
  const row = await readReservation(options.db, 'id = ?', options.reservationId);
  if (!row || row.provider !== 'cloudflare-stream') throw new MediaWorkflowError(404, 'Stream Upload Reservation not found');
  const reservation = serializeReservation(row);
  if (!reservation.providerAssetId) throw new MediaWorkflowError(409, 'Stream Upload Reservation has no provider upload attempt');
  if (reservation.status === 'verified') {
    return {
      reservation,
      processingState: 'ready',
      progressPercent: 100,
      asset: await requireManagedStreamAsset(options.db, reservation.stableId),
      recordedOutcome: true,
    };
  }
  // A dismissed or abandoned reservation's provider id is no longer guarded, so
  // ADR 0037 cleanup may be deleting it; finalizing it now would catalogue a
  // video on its way out (#507). An abandoned upload restarts through resume.
  if (isClosedReservationStatus(reservation.status)) throw new MediaWorkflowError(409, 'Stream Upload Reservation is closed');
  const actionId = `media-action:${uuid()}`;
  const requestedAt = now();
  try {
    await options.db.prepare(`
      INSERT INTO media_action_records (
        id, command_key, media_asset_stable_id, action_type, actor_identity,
        status, before_json, after_json, created_at
      ) VALUES (?, ?, ?, 'reconcile-stream-upload', ?, 'requested', ?, '{}', ?)
    `).bind(
      actionId,
      options.commandKey,
      reservation.stableId,
      options.actorIdentity,
      JSON.stringify({ reservationId: reservation.id, providerAssetId: reservation.providerAssetId }),
      requestedAt,
    ).run();
  } catch {
    const raced = await readActionByCommand(options.db, options.commandKey);
    if (raced) return replayReconciliation(options.db, raced);
    throw new MediaWorkflowError(500, 'Could not record Stream reconciliation', false);
  }

  // Set once Stream confirms the video is this reservation's own remote copy,
  // so a rejection after that point knows the copy is ours to delete.
  let ownedRemoteCopy = false;
  try {
    const inspected = await options.adapter.inspectVideo(reservation.providerAssetId);
    ownedRemoteCopy = isFinishedRemoteCopy(reservation, inspected, options.metadataConfig);
    validateInspectedVideo(
      reservation,
      inspected,
      options.maxSizeBytes || STREAM_MAX_SIZE_BYTES,
      options.maxDurationSeconds || STREAM_MAX_DURATION_SECONDS,
      options.metadataConfig,
    );
    if (inspected.state === 'error') {
      throw new MediaWorkflowError(422, inspected.errorMessage || 'Cloudflare Stream could not process the video');
    }
    if (inspected.state !== 'ready' || !inspected.readyToStream) {
      const completedAt = now();
      const providerMetadata = providerFacts(inspected);
      await options.db.batch([
        options.db.prepare(`
          UPDATE media_upload_reservations
          SET status = 'processing', provider_metadata_json = ?, error_json = NULL, updated_at = ?
          WHERE id = ? AND provider_asset_id = ? AND status NOT IN ('verified', 'abandoned', 'dismissed')
        `).bind(JSON.stringify(providerMetadata), completedAt, reservation.id, reservation.providerAssetId),
        options.db.prepare(`
          UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?
        `).bind(JSON.stringify({ reservationId: reservation.id, processingState: 'processing', progressPercent: inspected.progressPercent }), completedAt, actionId),
      ]);
      const current = await requireReservation(options.db, reservation.id);
      if (current.status === 'verified') return readyReconciliationResult(options.db, current, actionId);
      return { reservation: current, processingState: 'processing', progressPercent: inspected.progressPercent, recordedOutcome: false };
    }

    const completedAt = now();
    const providerMetadata = providerFacts(inspected);
    // Polls and webhooks can both inspect a ready video. Only the first batch
    // can transition this attempt to verified and write its provider metadata.
    const [, verification] = await options.db.batch([
      options.db.prepare(`
        INSERT OR IGNORE INTO media_assets (
          stable_id, provider, provider_asset_id, media_type, management_status,
          access_policy, lifecycle_status, title, description, source_note,
          original_filename, content_type, width, height, duration_seconds,
          size_bytes, provider_created_at, provider_modified_at, provider_status,
          contains_spoken_instruction, provider_metadata_json, content_fingerprint, created_at, updated_at
        ) SELECT ?, 'cloudflare-stream', ?, 'video', 'managed', 'private', 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?
        WHERE EXISTS (${OPEN_ATTEMPT_SQL} AND status <> 'verified')
      `).bind(
        reservation.stableId,
        inspected.providerAssetId,
        reservation.title,
        reservation.description,
        reservation.sourceNote,
        inspected.filename,
        inspected.contentType || reservation.expectedContentType,
        inspected.width,
        inspected.height,
        inspected.durationSeconds,
        inspected.sizeBytes,
        inspected.uploadedAt,
        inspected.modifiedAt,
        reservation.containsSpokenInstruction ? 1 : 0,
        JSON.stringify(providerMetadata),
        reservation.contentFingerprint,
        completedAt,
        completedAt,
        reservation.id,
        inspected.providerAssetId,
      ),
      options.db.prepare(`
        UPDATE media_upload_reservations
        SET status = 'verified', provider_metadata_json = ?, error_json = NULL, updated_at = ?
        WHERE id = ? AND provider_asset_id = ? AND status NOT IN ('verified', 'abandoned', 'dismissed')
      `).bind(JSON.stringify(providerMetadata), completedAt, reservation.id, inspected.providerAssetId),
      options.db.prepare(`
        UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?
      `).bind(JSON.stringify({ reservationId: reservation.id, processingState: 'ready', progressPercent: 100 }), completedAt, actionId),
    ]);
    // A dismissal, abandonment or newer attempt that won the race left the catalogue untouched.
    const settled = await requireReservation(options.db, reservation.id);
    if (isClosedReservationStatus(settled.status) || settled.providerAssetId !== inspected.providerAssetId) {
      throw new MediaWorkflowError(409, 'Stream Upload Reservation closed or changed while it was being verified');
    }
    return {
      reservation: settled,
      processingState: 'ready',
      progressPercent: 100,
      asset: await requireManagedStreamAsset(options.db, reservation.stableId),
      recordedOutcome: verification.meta.changes === 0,
    };
  } catch (cause) {
    const error = reconciliationError(cause);
    const outcome = error.status >= 500 ? 'indeterminate' : 'failed';
    const completedAt = now();
    const errorJson = JSON.stringify({ message: error.message, status: error.status });
    await options.db.batch([
      // Only this attempt's outcome: a newer resumed attempt keeps its own state.
      options.db.prepare(`UPDATE media_upload_reservations SET status = ?, error_json = ?, updated_at = ? WHERE id = ? AND provider_asset_id = ? AND status NOT IN ('verified', 'abandoned', 'dismissed')`)
        .bind(outcome, errorJson, completedAt, reservation.id, reservation.providerAssetId),
      options.db.prepare(`UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`)
        .bind(outcome, errorJson, completedAt, actionId),
    ]);
    const current = await requireReservation(options.db, reservation.id);
    if (current.status === 'verified') return readyReconciliationResult(options.db, current, actionId);
    if (outcome === 'failed' && ownedRemoteCopy
      && current.status === 'failed' && current.providerAssetId === reservation.providerAssetId) {
      await deleteRejectedRemoteCopy(options.db, options.adapter, reservation.id, reservation.providerAssetId, error, now());
    }
    throw error;
  }
}

/**
 * A remote import that Cloudflare copied but this workflow then rejected (a
 * size that differs from the source's reported Content-Length, a video too
 * long, a Stream processing error) can never pass, and nothing else knows its
 * provider id, so delete it instead of leaving it hosted (#507). Only a video
 * Stream has finished with, carrying this reservation's identity and the
 * remote-copy marker, qualifies.
 * A copy whose id production already mentions anywhere, or that could not be
 * checked, is kept. The outcome
 * lands in the reservation's `error_json`. After a failed or skipped delete,
 * Media Reconciliation abandons the reservation once it expires, and ADR 0037
 * cleanup can then remove the copy.
 */
async function deleteRejectedRemoteCopy(
  db: D1Database,
  adapter: CloudflareStreamManagementAdapter,
  reservationId: string,
  providerAssetId: string,
  error: MediaWorkflowError,
  completedAt: number,
) {
  // The copy was never catalogued, but its URL could have been copied
  // somewhere already; any mention in production leaves it to ADR 0037 cleanup.
  let providerCopy: 'deleted' | 'delete-failed' | 'kept-referenced' | 'reference-check-failed' = 'deleted';
  try {
    const mentioned = await db.prepare(`
      SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM media_assets WHERE provider = 'cloudflare-stream' AND provider_asset_id = ?)
        OR EXISTS (SELECT 1 FROM exercise_media WHERE instr(url, ?) > 0)
        OR EXISTS (SELECT 1 FROM exercises WHERE instr(default_demo_url, ?) > 0)
        OR EXISTS (SELECT 1 FROM client_plans WHERE instr(data, ?) > 0)
    `).bind(providerAssetId, providerAssetId, providerAssetId, providerAssetId).first<{ found: number }>();
    if (mentioned) providerCopy = 'kept-referenced';
  } catch {
    providerCopy = 'reference-check-failed';
  }
  if (providerCopy === 'deleted') {
    try {
      await adapter.deleteAsset(providerAssetId);
    } catch (cause) {
      if ((cause as { status?: unknown } | null)?.status !== 404) providerCopy = 'delete-failed';
    }
  }
  // Best effort: the rejection is already recorded, and is what the caller sees.
  await db.prepare(`
    UPDATE media_upload_reservations SET error_json = ?, updated_at = ?
    WHERE id = ? AND status = 'failed' AND provider_asset_id = ?
  `).bind(JSON.stringify({ message: error.message, status: error.status, providerCopy }), completedAt, reservationId, providerAssetId).run().catch(() => undefined);
}

// Only a copy Stream has finished with is judged for good: while it downloads
// or encodes, its size and duration are not yet the copy's own.
function isFinishedRemoteCopy(
  reservation: StreamUploadReservation,
  video: InspectedStreamVideo,
  metadataConfig?: Partial<MediaMetadataConfig> | null,
) {
  const finished = video.state === 'error' || (video.state === 'ready' && video.readyToStream);
  return finished
    && video.providerAssetId === reservation.providerAssetId
    && readMediaMetadataField(video.metadata, 'StableId', metadataConfig) === reservation.stableId
    && readMediaMetadataField(video.metadata, 'ReservationId', metadataConfig) === reservation.id
    && readMediaMetadataField(video.metadata, 'Source', metadataConfig) === REMOTE_COPY_METADATA_VALUE;
}

export async function reconcileStreamWebhook(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  providerAssetId: string;
  eventKey: string;
  maxSizeBytes?: number;
  maxDurationSeconds?: number;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}) {
  const row = await readReservation(options.db, 'provider_asset_id = ?', options.providerAssetId);
  if (!row || row.provider !== 'cloudflare-stream') throw new MediaWorkflowError(404, 'Stream Upload Reservation not found');
  return reconcileStreamUpload({
    ...options,
    actorIdentity: 'cloudflare-stream-webhook',
    reservationId: row.id,
    commandKey: `stream-webhook:${options.providerAssetId}:${options.eventKey}`.slice(0, 200),
  });
}

export async function readStreamUploadReservation(db: D1Database, id: string) {
  const reservation = await requireReservation(db, id);
  if (reservation.provider !== 'cloudflare-stream') throw new MediaWorkflowError(404, 'Stream Upload Reservation not found');
  const result = await db.prepare(`
    SELECT id, command_key AS commandKey, media_asset_stable_id AS mediaAssetStableId,
           action_type AS actionType, status, error_json AS errorJson,
           created_at AS createdAt, completed_at AS completedAt
    FROM media_action_records
    WHERE media_asset_stable_id = ?
    ORDER BY created_at, id
  `).bind(reservation.stableId).all<ActionRow>();
  return {
    reservation,
    actions: (result.results || []).map((action) => ({
      id: action.id,
      commandKey: action.commandKey,
      actionType: action.actionType,
      status: action.status,
      error: parseObject(action.errorJson),
      createdAt: action.createdAt,
      completedAt: action.completedAt,
    })),
  };
}

export async function signManagedStreamThumbnail(
  db: D1Database,
  adapter: CloudflareStreamManagementAdapter,
  stableId: string,
  timeSeconds: number,
  now = Math.floor(Date.now() / 1000),
) {
  const asset = await requireStreamPreviewAsset(db, stableId, true);
  if (asset.durationSeconds === null || asset.accessPolicy !== 'private' || asset.requireSignedURLs !== true) {
    throw new MediaWorkflowError(503, 'Managed Stream thumbnail is unavailable', false);
  }
  if (!Number.isFinite(timeSeconds) || timeSeconds < 0 || timeSeconds > asset.durationSeconds) {
    throw new MediaWorkflowError(400, 'Thumbnail Selection must fall within the Stream video duration');
  }
  try {
    return await adapter.signThumbnail({
      providerAssetId: asset.providerAssetId,
      previewUrl: asset.previewUrl,
      timeSeconds,
      expiresAt: now + COACH_PREVIEW_LIFETIME_SECONDS,
    });
  } catch {
    throw new MediaWorkflowError(503, 'Managed Stream thumbnail is unavailable', false);
  }
}

export async function signManagedStreamPlayback(
  db: D1Database,
  adapter: CloudflareStreamManagementAdapter,
  stableId: string,
  posterTimeSeconds?: number | null,
  now = Math.floor(Date.now() / 1000),
) {
  const asset = await requireStreamPreviewAsset(db, stableId, false);
  if (posterTimeSeconds !== undefined
    && posterTimeSeconds !== null
    && (!Number.isFinite(posterTimeSeconds) || posterTimeSeconds < 0 || asset.durationSeconds === null || posterTimeSeconds > asset.durationSeconds)) {
    throw new MediaWorkflowError(400, 'Poster time must fall within the Stream video duration');
  }
  try {
    if (asset.accessPolicy === 'private' && asset.requireSignedURLs === true) {
      return await adapter.signPlayback({
        providerAssetId: asset.providerAssetId,
        previewUrl: asset.previewUrl,
        expiresAt: now + COACH_PREVIEW_LIFETIME_SECONDS,
        posterTimeSeconds,
      });
    }
    if (asset.accessPolicy === 'public' && asset.requireSignedURLs === false) {
      return adapter.publicPlayback({
        providerAssetId: asset.providerAssetId,
        previewUrl: asset.previewUrl,
        posterTimeSeconds,
      });
    }
    throw new MediaWorkflowError(503, 'Managed Stream playback is unavailable', false);
  } catch {
    throw new MediaWorkflowError(503, 'Managed Stream playback is unavailable', false);
  }
}

async function requireStreamPreviewAsset(db: D1Database, stableId: string, activeOnly: boolean) {
  const asset = await db.prepare(`
    SELECT provider_asset_id AS providerAssetId, duration_seconds AS durationSeconds,
           access_policy AS accessPolicy, lifecycle_status AS lifecycleStatus,
           provider_metadata_json AS providerMetadataJson
    FROM media_assets
    WHERE stable_id = ? AND provider = 'cloudflare-stream' AND media_type = 'video'
      AND management_status = 'managed' AND provider_status = 'ready'
    LIMIT 1
  `).bind(stableId).first<{
    providerAssetId: string;
    durationSeconds: number | null;
    accessPolicy: 'private' | 'public';
    lifecycleStatus: string;
    providerMetadataJson: string;
  }>();
  const metadata = parseObject(asset?.providerMetadataJson || null);
  if (!asset || (activeOnly && asset.lifecycleStatus !== 'active') || !metadata || typeof metadata.previewUrl !== 'string') {
    throw new MediaWorkflowError(503, 'Managed Stream preview is unavailable', false);
  }
  return {
    providerAssetId: asset.providerAssetId,
    durationSeconds: asset.durationSeconds,
    accessPolicy: asset.accessPolicy,
    requireSignedURLs: typeof metadata.requireSignedURLs === 'boolean' ? metadata.requireSignedURLs : null,
    previewUrl: metadata.previewUrl,
  };
}

export async function resumeStreamUpload(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  reservationId: string;
  commandKey: string;
  maxDurationSeconds?: number;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}): Promise<StreamReservationCommandResult> {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const existingAction = await readActionByCommand(options.db, options.commandKey);
  if (existingAction) return replayResumeCommand(options.db, existingAction);
  const row = await readReservation(options.db, 'id = ?', options.reservationId);
  if (!row || row.provider !== 'cloudflare-stream') throw new MediaWorkflowError(404, 'Stream Upload Reservation not found');
  const reservation = serializeReservation(row);
  if (reservation.status === 'verified' || reservation.status === 'dismissed') throw new MediaWorkflowError(409, 'Stream Upload Reservation cannot accept another upload');
  const requestedAt = now();
  const expiresAt = requestedAt + STREAM_UPLOAD_URL_LIFETIME_SECONDS;
  const actionId = `media-action:${uuid()}`;
  try {
    const [, claim] = await options.db.batch([
      options.db.prepare(`
        INSERT INTO media_action_records (
          id, command_key, media_asset_stable_id, action_type, actor_identity,
          status, before_json, after_json, created_at
        ) VALUES (?, ?, ?, 'resume-stream-upload', ?, 'requested', ?, '{}', ?)
      `).bind(actionId, options.commandKey, reservation.stableId, options.actorIdentity, JSON.stringify({ reservationId: reservation.id, previousProviderAssetId: reservation.providerAssetId }), requestedAt),
      options.db.prepare(`
        UPDATE media_upload_reservations
        SET abandon_after = ?, updated_at = ?
        WHERE id = ? AND status NOT IN ('verified', 'dismissed') AND provider_asset_id IS ?
      `).bind(
        requestedAt + STREAM_RESERVATION_ABANDON_SECONDS,
        requestedAt,
        reservation.id,
        reservation.providerAssetId,
      ),
    ]);
    if (!claim.meta.changes) return resolveSupersededResume(options.db, reservation, actionId, requestedAt);
  } catch {
    const raced = await readActionByCommand(options.db, options.commandKey);
    if (raced) return replayResumeCommand(options.db, raced);
    throw new MediaWorkflowError(500, 'Could not record Stream upload resumption', false);
  }
  try {
    const keys = mediaMetadataKeys(options.metadataConfig);
    const upload = await options.adapter.createTusUpload({
      filename: reservation.filename,
      sizeBytes: reservation.expectedSizeBytes,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      maxDurationSeconds: options.maxDurationSeconds || STREAM_MAX_DURATION_SECONDS,
      metadata: {
        [keys.stableId]: reservation.stableId,
        [keys.reservationId]: reservation.id,
        ...(reservation.expectedDurationSeconds === null ? {} : { [keys.expectedDurationSeconds]: String(reservation.expectedDurationSeconds) }),
      },
    });
    const completedAt = now();
    const attempts = [reservation.providerAssetId, upload.providerAssetId].filter((value): value is string => Boolean(value));
    const [transition] = await options.db.batch([
      options.db.prepare(`
        UPDATE media_upload_reservations
        SET provider_asset_id = ?, status = 'uploading', upload_url_expires_at = ?,
            abandon_after = ?, dismissed_at = NULL,
            provider_metadata_json = ?, error_json = NULL, updated_at = ?
        WHERE id = ? AND status NOT IN ('verified', 'dismissed') AND provider_asset_id IS ?
      `).bind(
        upload.providerAssetId,
        expiresAt,
        completedAt + STREAM_RESERVATION_ABANDON_SECONDS,
        JSON.stringify({ attempts, progressPercent: 0 }),
        completedAt,
        reservation.id,
        reservation.providerAssetId,
      ),
      options.db.prepare(`UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?`)
        .bind(JSON.stringify({ reservationId: reservation.id, providerAssetId: upload.providerAssetId, uploadUrlExpiresAt: expiresAt }), completedAt, actionId),
    ]);
    if (!transition.meta.changes) return resolveSupersededResume(options.db, reservation, actionId, completedAt);
    return { reservation: await requireReservation(options.db, reservation.id), uploadUrl: upload.uploadUrl, recordedOutcome: false };
  } catch (cause) {
    if (cause instanceof MediaWorkflowError) throw cause;
    const providerError = cause instanceof MediaProviderRequestError ? cause : new MediaProviderRequestError('Cloudflare Stream upload resumption is unavailable', 'indeterminate');
    const completedAt = now();
    const statusCode = providerError.outcome === 'failed' ? 502 : 503;
    const errorJson = JSON.stringify({ message: providerError.message, status: statusCode });
    const [transition] = await options.db.batch([
      options.db.prepare(`
        UPDATE media_upload_reservations SET status = ?, error_json = ?, updated_at = ?
        WHERE id = ? AND status NOT IN ('verified', 'dismissed') AND provider_asset_id IS ?
      `).bind(providerError.outcome, errorJson, completedAt, reservation.id, reservation.providerAssetId),
      options.db.prepare(`UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`)
        .bind(providerError.outcome, errorJson, completedAt, actionId),
    ]);
    if (!transition.meta.changes) return resolveSupersededResume(options.db, reservation, actionId, completedAt);
    throw new MediaWorkflowError(statusCode, providerError.message);
  }
}

export function preflightStreamUpload(
  input: Pick<ReserveStreamUploadInput, 'filename' | 'contentType' | 'sizeBytes' | 'durationSeconds' | 'title'>,
  limits: { maxSizeBytes?: number; maxDurationSeconds?: number } = {},
) {
  const maxSizeBytes = limits.maxSizeBytes || STREAM_MAX_SIZE_BYTES;
  const maxDurationSeconds = limits.maxDurationSeconds || STREAM_MAX_DURATION_SECONDS;
  if (!input.title.trim()) throw new MediaWorkflowError(400, 'An internal title is required');
  if (input.sizeBytes <= 0) throw new MediaWorkflowError(400, 'Video file is empty');
  if (input.sizeBytes > maxSizeBytes) throw new MediaWorkflowError(413, `Videos must be ${formatByteLimit(maxSizeBytes)} or smaller`);
  if (input.durationSeconds !== null && input.durationSeconds !== undefined && input.durationSeconds > maxDurationSeconds) {
    throw new MediaWorkflowError(422, `Videos must be ${formatDurationLimit(maxDurationSeconds)} or shorter`);
  }
  const contentType = input.contentType.toLocaleLowerCase().split(';', 1)[0].trim();
  const inferred = streamContentTypeForFilename(input.filename);
  if (!isSupportedStreamContentType(contentType) || !inferred) {
    throw new MediaWorkflowError(415, 'Choose a supported MP4, MOV, WebM, AVI, MKV, MPG, or MPEG video');
  }
  if (contentType !== inferred) throw new MediaWorkflowError(415, 'Filename and video content type do not match');
  return contentType;
}

async function replayReservationCommand(db: D1Database, action: ActionRow): Promise<StreamReservationCommandResult> {
  if (action.actionType !== 'reserve-stream-upload') throw new MediaWorkflowError(409, 'Command key is already used by another action');
  if (action.status === 'failed') throw recordedActionError(action, 400);
  if (action.status !== 'succeeded') throw new MediaWorkflowError(409, 'The recorded Stream upload outcome requires reconciliation');
  const row = await readReservation(db, 'command_key = ?', action.commandKey);
  if (!row) throw new MediaWorkflowError(500, 'Recorded Stream upload reservation is unavailable');
  return { reservation: serializeReservation(row), recordedOutcome: true, resumeRequired: true };
}

async function replayReconciliation(db: D1Database, action: ActionRow): Promise<StreamReconciliationResult> {
  if (action.actionType !== 'reconcile-stream-upload') throw new MediaWorkflowError(409, 'Command key is already used by another action');
  if (action.status === 'failed') throw recordedActionError(action, 422);
  if (action.status !== 'succeeded') throw new MediaWorkflowError(409, 'The recorded Stream reconciliation requires another command');
  const row = await readReservation(db, 'intended_media_asset_stable_id = ?', action.mediaAssetStableId || '');
  if (!row) throw new MediaWorkflowError(500, 'Recorded Stream Upload Reservation is unavailable');
  const reservation = serializeReservation(row);
  if (reservation.status === 'verified') {
    return { reservation, processingState: 'ready', progressPercent: 100, asset: await requireManagedStreamAsset(db, reservation.stableId), recordedOutcome: true };
  }
  return { reservation, processingState: 'processing', progressPercent: providerProgress(db, reservation.id), recordedOutcome: true };
}

async function replayResumeCommand(db: D1Database, action: ActionRow): Promise<StreamReservationCommandResult> {
  if (action.actionType !== 'resume-stream-upload') throw new MediaWorkflowError(409, 'Command key is already used by another action');
  const row = await readReservation(db, 'intended_media_asset_stable_id = ?', action.mediaAssetStableId || '');
  if (!row) throw new MediaWorkflowError(500, 'Recorded Stream Upload Reservation is unavailable');
  const reservation = serializeReservation(row);
  if (reservation.status === 'verified') return { reservation, recordedOutcome: true, resumeRequired: false };
  if (action.status === 'failed') throw recordedActionError(action, 502);
  if (action.status !== 'succeeded') throw new MediaWorkflowError(409, 'The recorded Stream upload resumption requires reconciliation');
  return { reservation, recordedOutcome: true, resumeRequired: true };
}

async function recordRejectedCommand(db: D1Database, actorIdentity: string, input: ReserveStreamUploadInput, error: MediaWorkflowError, now: number, uuid: string) {
  try {
    await db.prepare(`
      INSERT INTO media_action_records (
        id, command_key, action_type, actor_identity, status, before_json,
        after_json, error_json, created_at, completed_at
      ) VALUES (?, ?, 'reserve-stream-upload', ?, 'failed', ?, '{}', ?, ?, ?)
    `).bind(`media-action:${uuid}`, input.commandKey, actorIdentity, JSON.stringify(input), JSON.stringify({ message: error.message, status: error.status }), now, now).run();
  } catch {
    const existing = await readActionByCommand(db, input.commandKey);
    if (!existing) throw new MediaWorkflowError(500, 'Could not record the rejected Stream command', false);
    throw recordedActionError(existing, error.status);
  }
}

async function requireReservation(db: D1Database, id: string) {
  const row = await readReservation(db, 'id = ?', id);
  if (!row) throw new MediaWorkflowError(404, 'Stream Upload Reservation not found');
  return serializeReservation(row);
}

async function readReservation(db: D1Database, where: string, value: string) {
  return db.prepare(`
    SELECT id, intended_media_asset_stable_id AS stableId, provider,
           provider_asset_id AS providerAssetId, status, command_key AS commandKey,
           original_filename AS filename, expected_content_type AS expectedContentType,
           expected_size_bytes AS expectedSizeBytes, expected_duration_seconds AS expectedDurationSeconds,
           title, description, source_note AS sourceNote, content_fingerprint AS contentFingerprint,
           contains_spoken_instruction AS containsSpokenInstruction,
           upload_url_expires_at AS uploadUrlExpiresAt, abandon_after AS abandonAfter
    FROM media_upload_reservations WHERE ${where} LIMIT 1
  `).bind(value).first<ReservationRow>();
}

async function readActionByCommand(db: D1Database, commandKey: string) {
  return db.prepare(`
    SELECT id, command_key AS commandKey, media_asset_stable_id AS mediaAssetStableId,
           action_type AS actionType, status, error_json AS errorJson,
           created_at AS createdAt, completed_at AS completedAt
    FROM media_action_records WHERE command_key = ? LIMIT 1
  `).bind(commandKey).first<ActionRow>();
}

async function requireManagedStreamAsset(db: D1Database, stableId: string) {
  const row = await db.prepare(`
    SELECT stable_id AS stableId, provider, provider_asset_id AS providerAssetId,
           media_type AS mediaType, management_status AS managementStatus,
           access_policy AS accessPolicy, lifecycle_status AS lifecycleStatus,
           title, description, source_note AS sourceNote, original_filename AS originalFilename,
           content_type AS contentType, width, height, duration_seconds AS durationSeconds,
           size_bytes AS sizeBytes, provider_created_at AS providerCreatedAt,
           provider_modified_at AS providerModifiedAt, provider_status AS providerStatus,
           content_fingerprint AS contentFingerprint
    FROM media_assets
    WHERE stable_id = ? AND provider = 'cloudflare-stream' AND management_status = 'managed'
    LIMIT 1
  `).bind(stableId).first<ManagedStreamAsset>();
  if (!row) throw new MediaWorkflowError(404, 'Managed Stream Media Asset not found');
  return row;
}

function serializeReservation(row: ReservationRow): StreamUploadReservation {
  return {
    id: row.id,
    stableId: row.stableId,
    provider: row.provider,
    providerAssetId: row.providerAssetId,
    status: row.status,
    commandKey: row.commandKey,
    filename: row.filename || '',
    expectedContentType: row.expectedContentType || '',
    expectedSizeBytes: row.expectedSizeBytes || 0,
    expectedDurationSeconds: row.expectedDurationSeconds,
    title: row.title || '',
    description: row.description,
    sourceNote: row.sourceNote,
    contentFingerprint: row.contentFingerprint,
    containsSpokenInstruction: row.containsSpokenInstruction === 1,
    uploadUrlExpiresAt: row.uploadUrlExpiresAt,
    abandonAfter: row.abandonAfter,
  };
}

function recordedActionError(action: ActionRow, fallbackStatus: number) {
  const error = parseObject(action.errorJson);
  return new MediaWorkflowError(
    typeof error?.status === 'number' ? error.status : fallbackStatus,
    typeof error?.message === 'string' ? error.message : 'Recorded Stream command failed',
  );
}

function validateInspectedVideo(
  reservation: StreamUploadReservation,
  video: InspectedStreamVideo,
  maxSizeBytes: number,
  maxDurationSeconds: number,
  metadataConfig?: Partial<MediaMetadataConfig> | null,
) {
  if (video.providerAssetId !== reservation.providerAssetId) throw new MediaWorkflowError(422, 'Stream video identity does not match its reservation');
  if (!video.requireSignedUrls) throw new MediaWorkflowError(422, 'Uploaded Stream video is not private');
  if (readMediaMetadataField(video.metadata, 'StableId', metadataConfig) !== reservation.stableId
    || readMediaMetadataField(video.metadata, 'ReservationId', metadataConfig) !== reservation.id) {
    throw new MediaWorkflowError(422, 'Stream video identity metadata does not match its reservation');
  }
  if (video.sizeBytes !== null && video.sizeBytes > maxSizeBytes) throw new MediaWorkflowError(413, `Videos must be ${formatByteLimit(maxSizeBytes)} or smaller`);
  if (video.durationSeconds !== null && video.durationSeconds > maxDurationSeconds) throw new MediaWorkflowError(422, `Videos must be ${formatDurationLimit(maxDurationSeconds)} or shorter`);
  if (video.contentType !== null && video.contentType !== reservation.expectedContentType) throw new MediaWorkflowError(422, 'Uploaded Stream video type does not match the reservation');

  const ready = video.state === 'ready' && video.readyToStream;
  if (!ready) return;
  if (video.sizeBytes === null || video.durationSeconds === null) throw new MediaWorkflowError(422, 'Cloudflare Stream did not return required size and duration facts');
  // Only now: while Stream still downloads or receives the file, its size is partial.
  if (video.sizeBytes !== reservation.expectedSizeBytes) throw new MediaWorkflowError(422, 'Uploaded Stream video size does not match the reservation');
  if (video.contentType === null) throw new MediaWorkflowError(422, 'Cloudflare Stream did not return the required video type fact');
}

function providerFacts(video: InspectedStreamVideo) {
  return {
    metadata: video.metadata,
    requireSignedURLs: video.requireSignedUrls,
    previewUrl: video.previewUrl,
    deliveryUrl: video.previewUrl,
    thumbnailUrl: video.thumbnailUrl,
    progressPercent: video.progressPercent,
    errorCode: video.errorCode,
    errorMessage: video.errorMessage,
  };
}

function reconciliationError(cause: unknown) {
  if (cause instanceof MediaWorkflowError) return cause;
  if (cause instanceof MediaProviderRequestError) {
    return new MediaWorkflowError(cause.outcome === 'indeterminate' ? 503 : 422, cause.message);
  }
  return new MediaWorkflowError(503, 'Stream processing outcome is indeterminate');
}

function providerProgress(_db: D1Database, _reservationId: string) {
  // Replays do not contact the provider. The reservation status is authoritative;
  // callers will issue a fresh command for the next observation.
  return null;
}

async function readyReconciliationResult(db: D1Database, reservation: StreamUploadReservation, actionId: string): Promise<StreamReconciliationResult> {
  await db.prepare(`
    UPDATE media_action_records
    SET status = 'succeeded', after_json = ?, error_json = NULL, completed_at = COALESCE(completed_at, unixepoch())
    WHERE id = ?
  `).bind(JSON.stringify({ reservationId: reservation.id, processingState: 'ready', progressPercent: 100 }), actionId).run();
  return {
    reservation,
    processingState: 'ready',
    progressPercent: 100,
    asset: await requireManagedStreamAsset(db, reservation.stableId),
    recordedOutcome: true,
  };
}

async function resolveSupersededResume(
  db: D1Database,
  observed: StreamUploadReservation,
  actionId: string,
  completedAt: number,
): Promise<StreamReservationCommandResult> {
  const currentRow = await readReservation(db, 'id = ?', observed.id);
  if (!currentRow) {
    const error = new MediaWorkflowError(409, 'Stream Upload Reservation is no longer available');
    await db.prepare(`
      UPDATE media_action_records SET status = 'failed', error_json = ?, completed_at = ? WHERE id = ?
    `).bind(JSON.stringify({ message: error.message, status: error.status }), completedAt, actionId).run();
    throw error;
  }
  const current = serializeReservation(currentRow);
  if (current.status === 'verified') {
    await db.prepare(`
      UPDATE media_action_records
      SET status = 'succeeded', after_json = ?, error_json = NULL, completed_at = ?
      WHERE id = ?
    `).bind(JSON.stringify({ reservationId: current.id, processingState: 'ready' }), completedAt, actionId).run();
    return { reservation: current, recordedOutcome: false, resumeRequired: false };
  }
  const error = new MediaWorkflowError(409, 'Stream Upload Reservation changed while the upload attempt was being created');
  await db.prepare(`
    UPDATE media_action_records SET status = 'failed', error_json = ?, completed_at = ? WHERE id = ?
  `).bind(JSON.stringify({ message: error.message, status: error.status }), completedAt, actionId).run();
  throw error;
}

function parseObject(value: string | null) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function optionalText(value: string | null | undefined) {
  const normalized = value?.trim();
  return normalized || null;
}

function formatByteLimit(value: number) {
  return value === 2 * 1024 * 1024 * 1024 ? '2 GB' : `${value} bytes`;
}

function formatDurationLimit(value: number) {
  return value === 10 * 60 ? '10 minutes' : `${value} seconds`;
}
