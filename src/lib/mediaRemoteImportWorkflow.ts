import type { D1Database } from '@cloudflare/workers-types';
import type { CloudflareImagesManagementAdapter } from './cloudflareImagesManagement';
import type { CloudflareStreamManagementAdapter } from './cloudflareStreamManagement';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import {
  IMAGE_MAX_SIZE_BYTES,
  IMAGE_RESERVATION_ABANDON_SECONDS,
  imageMediaType,
  MediaWorkflowError,
  observeVerifiedImageFacts,
  prepareManagedImageFinalization,
  unobservedImageFacts,
  validateInspectedImage,
} from './mediaImageWorkflow';
import type { HostedImageFactsReader } from './mediaProviders';
import { REMOTE_COPY_METADATA_VALUE, STREAM_MAX_DURATION_SECONDS, STREAM_MAX_SIZE_BYTES } from './mediaStreamWorkflow';
import { mediaMetadataKeys, type MediaMetadataConfig } from './mediaOwnership';
import { inspectRemoteMediaSource, MediaRemoteImportError, type InspectedRemoteMediaSource } from './mediaRemoteImport';
import { findMediaReuseCandidates } from './mediaReuse';
import { isClosedReservationStatus } from './mediaReservationStatus';

export interface ImportRemoteMediaInput {
  commandKey: string;
  sourceUrl: string;
  permissionConfirmed: boolean;
  confirmedSeparateCopy: boolean;
  title: string;
  description?: string | null;
  sourceNote?: string | null;
  containsSpokenInstruction?: boolean;
}

type ActionRow = {
  commandKey: string;
  mediaAssetStableId: string | null;
  status: string;
  errorJson: string | null;
};

export async function importRemoteMedia(options: {
  db: D1Database;
  imagesAdapter: CloudflareImagesManagementAdapter;
  streamAdapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  input: ImportRemoteMediaInput;
  fetch?: typeof fetch;
  /** Optional enrichment through the hosted Images binding; never a verdict. */
  imageFacts?: HostedImageFactsReader;
  now?: () => number;
  uuid?: () => string;
  maxStreamSizeBytes?: number;
  maxStreamDurationSeconds?: number;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
}) {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const existingAction = await readAction(options.db, options.input.commandKey);
  if (existingAction) return replayRemoteImport(options.db, existingAction);

  let source: InspectedRemoteMediaSource;
  let reuseCandidates: Awaited<ReturnType<typeof findMediaReuseCandidates>>;
  try {
    if (!options.input.permissionConfirmed) {
      throw new MediaWorkflowError(400, 'Confirm permission to copy this remote media', false);
    }
    try {
      source = await inspectRemoteMediaSource({ url: options.input.sourceUrl, fetch: options.fetch });
    } catch (cause) {
      if (cause instanceof MediaRemoteImportError) throw new MediaWorkflowError(cause.status, cause.message, false);
      throw cause;
    }
    const provider = source.mediaType === 'video' ? 'cloudflare-stream' : 'cloudflare-images';
    const maxStreamSizeBytes = options.maxStreamSizeBytes || STREAM_MAX_SIZE_BYTES;
    if (provider === 'cloudflare-stream' && source.sizeBytes === null) {
      throw new MediaWorkflowError(422, 'Remote videos must report their size before import', false);
    }
    if (provider === 'cloudflare-stream' && source.sizeBytes !== null && source.sizeBytes > maxStreamSizeBytes) {
      throw new MediaWorkflowError(413, 'Remote video exceeds the configured size limit', false);
    }
    if (provider === 'cloudflare-images' && source.sizeBytes !== null && source.sizeBytes > IMAGE_MAX_SIZE_BYTES) {
      throw new MediaWorkflowError(413, 'Remote images must be 10 MB or smaller', false);
    }

    reuseCandidates = await findMediaReuseCandidates(options.db, {
      provider,
      mediaType: source.mediaType,
      filename: source.filename,
      sizeBytes: source.sizeBytes,
      durationSeconds: null,
      contentFingerprint: source.contentFingerprint,
    });
    if (!options.input.confirmedSeparateCopy && reuseCandidates.exactMatches.length) {
      throw new MediaWorkflowError(409, 'An exact Managed Media Asset already contains this content', false, { reuseCandidates });
    }
    if (!options.input.confirmedSeparateCopy && reuseCandidates.possibleMatches.length) {
      throw new MediaWorkflowError(409, 'Possible Media Duplicates should be reviewed before importing', false, { reuseCandidates });
    }
  } catch (cause) {
    const error = remoteImportPreflightError(cause);
    const raced = await recordRejectedRemoteImport(options.db, options.actorIdentity, options.input, error, now(), uuid());
    if (raced) return replayRemoteImport(options.db, raced);
    throw error;
  }
  const provider = source.mediaType === 'video' ? 'cloudflare-stream' : 'cloudflare-images';
  const maxStreamDurationSeconds = options.maxStreamDurationSeconds || STREAM_MAX_DURATION_SECONDS;

  const createdAt = now();
  const identity = uuid();
  const reservationId = `media-upload-reservation:${identity}`;
  const stableId = `media-asset:${identity}`;
  const actionId = `media-action:${uuid()}`;
  const actionType = provider === 'cloudflare-images' ? 'import-remote-image' : 'import-remote-stream';
  const before = JSON.stringify({
    sourceUrl: source.url,
    permissionConfirmed: true,
    confirmedSeparateCopy: options.input.confirmedSeparateCopy,
    contentFingerprint: source.contentFingerprint,
    exactMatchCount: reuseCandidates.exactMatches.length,
    possibleMatchCount: reuseCandidates.possibleMatches.length,
  });
  try {
    await options.db.batch([
      options.db.prepare(`
        INSERT INTO media_upload_reservations (
          id, intended_media_asset_stable_id, provider, provider_asset_id, status,
          command_key, original_filename, expected_content_type, expected_size_bytes,
          expected_duration_seconds, title, description, source_note, remote_source_url,
          content_fingerprint, permission_confirmed, contains_spoken_instruction, abandon_after,
          provider_metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, 'awaiting-upload', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, ?, ?, '{}', ?, ?)
      `).bind(
        reservationId, stableId, provider, options.input.commandKey, source.filename,
        source.contentType, source.sizeBytes, options.input.title.trim(), optionalText(options.input.description),
        optionalText(options.input.sourceNote), source.url, source.contentFingerprint,
        provider === 'cloudflare-stream' && options.input.containsSpokenInstruction ? 1 : 0,
        createdAt + IMAGE_RESERVATION_ABANDON_SECONDS, createdAt, createdAt,
      ),
      options.db.prepare(`
        INSERT INTO media_action_records (
          id, command_key, media_asset_stable_id, action_type, actor_identity,
          status, before_json, after_json, created_at
        ) VALUES (?, ?, ?, ?, ?, 'requested', ?, '{}', ?)
      `).bind(actionId, options.input.commandKey, stableId, actionType, options.actorIdentity, before, createdAt),
    ]);
  } catch {
    const raced = await readAction(options.db, options.input.commandKey);
    if (raced) return replayRemoteImport(options.db, raced);
    throw new MediaWorkflowError(500, 'Could not reserve the remote Media Asset', false);
  }

  // The provider attempt this import owns once its copy is recorded; failure
  // writes touch the reservation only while it still holds this attempt.
  let attemptId: string | null = null;
  const keys = mediaMetadataKeys(options.metadataConfig);
  try {
    if (provider === 'cloudflare-stream') {
      const imported = await options.streamAdapter.importFromUrl({
        sourceUrl: source.url,
        maxDurationSeconds: maxStreamDurationSeconds,
        metadata: {
          name: source.filename,
          [keys.stableId]: stableId,
          [keys.reservationId]: reservationId,
          [keys.expectedDurationSeconds]: String(maxStreamDurationSeconds),
          // Marks this provider attempt as a remote copy, which reconciliation
          // deletes if it rejects it (#507). A resumed direct upload never has it.
          [keys.source]: REMOTE_COPY_METADATA_VALUE,
        },
      });
      const completedAt = now();
      const providerMetadata = JSON.stringify({ sourceKind: 'remote-url', processingState: 'processing' });
      await options.db.batch([
        options.db.prepare(`
          UPDATE media_upload_reservations
          SET provider_asset_id = ?, status = 'processing', provider_metadata_json = ?, updated_at = ?
          WHERE id = ? AND status NOT IN ('abandoned', 'dismissed')
        `).bind(imported.providerAssetId, providerMetadata, completedAt, reservationId),
        options.db.prepare(`
          UPDATE media_action_records
          SET status = 'succeeded', after_json = ?, completed_at = ?
          WHERE id = ?
        `).bind(JSON.stringify({ reservationId, stableId, providerAssetId: imported.providerAssetId, processingState: 'processing' }), completedAt, actionId),
      ]);
      const settled = await requireOpenImportAttempt(options.db, reservationId, imported.providerAssetId);
      attemptId = imported.providerAssetId;
      return {
        reservation: settled,
        processingState: 'processing' as const,
        progressPercent: null,
        recordedOutcome: false,
      };
    }

    // Cloudflare assigns the id, as for direct uploads: a custom-id image cannot be private.
    const imported = await options.imagesAdapter.importFromUrl({
      sourceUrl: source.url,
      metadata: { [keys.stableId]: stableId, managed: true, reservationId },
    });
    const importingAt = now();
    await options.db.prepare(`
      UPDATE media_upload_reservations
      SET provider_asset_id = ?, status = 'uploading', updated_at = ?
      WHERE id = ? AND status NOT IN ('abandoned', 'dismissed')
    `).bind(imported.providerAssetId, importingAt, reservationId).run();
    await requireOpenImportAttempt(options.db, reservationId, imported.providerAssetId);
    attemptId = imported.providerAssetId;
    // Details only, as for uploads: this account refuses
    // `GET /images/v1/{id}/blob` (403), which failed every image import (#332).
    const inspected = await options.imagesAdapter.inspectDetails(imported.providerAssetId);
    validateInspectedImage(stableId, inspected, 'Imported', options.metadataConfig);
    // Size and fingerprint are the Worker's own observation of the source bytes
    // (`inspectRemoteMediaSource`), recorded only when it actually read them.
    // Cloudflare fetched the URL separately, so they describe the source, not a
    // byte-for-byte proof of the hosted copy; the old "changed while importing"
    // comparison needed the hosted bytes and is gone (ADR 0049). Dimensions and
    // the hosted content type come only from the hosted Images binding. The same
    // rules apply when Media Reconciliation recovers this reservation instead.
    const facts = await observeVerifiedImageFacts({
      imageFacts: options.imageFacts,
      inspected,
      subject: 'Imported',
      importedSource: { contentFingerprint: source.contentFingerprint, sizeBytes: source.sizeBytes },
    });
    const completedAt = now();
    const finalization = prepareManagedImageFinalization({
      db: options.db,
      reservationId,
      stableId,
      title: options.input.title.trim(),
      description: optionalText(options.input.description),
      sourceNote: optionalText(options.input.sourceNote),
      originalFilename: inspected.filename || source.filename,
      inspected,
      // From what the binding measured when it could, otherwise from the
      // Content-Type the source served.
      mediaType: facts.contentType ? imageMediaType(facts.contentType) : source.mediaType === 'animation' ? 'animation' : 'image',
      facts,
      completedAt,
    });
    await options.db.batch([
      finalization.insert,
      options.db.prepare(`
        UPDATE media_upload_reservations
        SET status = 'verified', provider_metadata_json = ?, error_json = NULL, updated_at = ?
        WHERE id = ? AND provider_asset_id = ? AND status NOT IN ('abandoned', 'dismissed')
      `).bind(finalization.providerMetadata, completedAt, reservationId, inspected.providerAssetId),
      options.db.prepare(`
        UPDATE media_action_records
        SET status = 'succeeded', after_json = ?, completed_at = ?
        WHERE id = ?
      `).bind(JSON.stringify({ reservationId, stableId, providerAssetId: inspected.providerAssetId, unobservedFacts: unobservedImageFacts(facts) }), completedAt, actionId),
    ]);
    // A dismissal or newer attempt that won the race left the catalogue untouched (#507).
    const settled = await requireOpenImportAttempt(options.db, reservationId, imported.providerAssetId);
    return {
      reservation: settled,
      asset: await requireAsset(options.db, stableId),
      recordedOutcome: false,
    };
  } catch (cause) {
    const error = remoteImportError(cause);
    const outcome = error.status >= 500 ? 'indeterminate' : 'failed';
    const completedAt = now();
    const errorJson = JSON.stringify({ message: error.message, status: error.status });
    await options.db.batch([
      options.db.prepare(`UPDATE media_upload_reservations SET status = ?, error_json = ?, updated_at = ? WHERE id = ? AND provider_asset_id IS ? AND status NOT IN ('verified', 'abandoned', 'dismissed')`)
        .bind(outcome, errorJson, completedAt, reservationId, attemptId),
      options.db.prepare(`UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`)
        .bind(outcome, errorJson, completedAt, actionId),
    ]);
    throw error;
  }
}

function remoteImportError(cause: unknown) {
  if (cause instanceof MediaWorkflowError) return cause;
  if (cause instanceof MediaProviderRequestError) {
    return new MediaWorkflowError(cause.outcome === 'failed' ? cause.status || 502 : 503, cause.message);
  }
  return new MediaWorkflowError(503, 'Remote media import outcome is unknown');
}

async function replayRemoteImport(db: D1Database, action: ActionRow) {
  if (action.status === 'succeeded' && action.mediaAssetStableId) {
    const reservation = await readReservationByCommand(db, action.commandKey);
    if (reservation.provider === 'cloudflare-stream') {
      const ready = reservation.status === 'verified';
      return {
        reservation,
        processingState: ready ? 'ready' as const : 'processing' as const,
        progressPercent: ready ? 100 : null,
        ...(ready ? { asset: await requireAsset(db, action.mediaAssetStableId) } : {}),
        recordedOutcome: true,
      };
    }
    return { reservation, asset: await requireAsset(db, action.mediaAssetStableId), recordedOutcome: true };
  }
  const error = parseObject(action.errorJson);
  throw new MediaWorkflowError(
    typeof error.status === 'number' ? error.status : 503,
    typeof error.message === 'string' ? error.message : 'Remote media import is incomplete',
    true,
    isObject(error.details) ? error.details : undefined,
  );
}

async function recordRejectedRemoteImport(
  db: D1Database,
  actorIdentity: string,
  input: ImportRemoteMediaInput,
  error: MediaWorkflowError,
  now: number,
  uuid: string,
) {
  const before = JSON.stringify({
    sourceHost: remoteSourceHost(input.sourceUrl),
    permissionConfirmed: input.permissionConfirmed,
    confirmedSeparateCopy: input.confirmedSeparateCopy,
    title: input.title.trim(),
    description: optionalText(input.description),
    sourceNote: optionalText(input.sourceNote),
  });
  const errorJson = JSON.stringify({
    message: error.message,
    status: error.status,
    ...(error.details ? { details: error.details } : {}),
  });
  try {
    await db.prepare(`
      INSERT INTO media_action_records (
        id, command_key, media_asset_stable_id, action_type, actor_identity,
        status, before_json, after_json, error_json, created_at, completed_at
      ) VALUES (?, ?, NULL, 'import-remote-media', ?, 'failed', ?, '{}', ?, ?, ?)
    `).bind(`media-action:${uuid}`, input.commandKey, actorIdentity, before, errorJson, now, now).run();
    return null;
  } catch {
    const raced = await readAction(db, input.commandKey);
    if (raced) return raced;
    throw new MediaWorkflowError(500, 'Could not record the rejected remote media command', false);
  }
}

function remoteImportPreflightError(cause: unknown) {
  if (cause instanceof MediaWorkflowError) {
    return new MediaWorkflowError(cause.status, cause.message, false, cause.details);
  }
  return new MediaWorkflowError(503, 'Remote media could not be inspected', false);
}

function remoteSourceHost(value: string) {
  try {
    return new URL(value).hostname || null;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function readAction(db: D1Database, commandKey: string) {
  return db.prepare(`
    SELECT command_key AS commandKey, media_asset_stable_id AS mediaAssetStableId,
           status, error_json AS errorJson
    FROM media_action_records WHERE command_key = ? LIMIT 1
  `).bind(commandKey).first<ActionRow>();
}

async function readReservationByCommand(db: D1Database, commandKey: string) {
  const row = await db.prepare(`
    SELECT id, intended_media_asset_stable_id AS stableId, provider, provider_asset_id AS providerAssetId, status
    FROM media_upload_reservations WHERE command_key = ? LIMIT 1
  `).bind(commandKey).first<{ id: string; stableId: string; provider: string; providerAssetId: string | null; status: string }>();
  if (!row) throw new MediaWorkflowError(500, 'Recorded remote import has no reservation', false);
  return row;
}

/**
 * The reservation, provided it is still open on this import's provider attempt.
 * A coach can dismiss an import while Cloudflare copies it (#507): that
 * dismissal wins, and the import answers 409 instead of reopening it.
 */
async function requireOpenImportAttempt(db: D1Database, id: string, providerAssetId: string) {
  const settled = await requireReservation(db, id);
  if (isClosedReservationStatus(settled.status) || settled.providerAssetId !== providerAssetId) {
    throw new MediaWorkflowError(409, 'Remote Media Upload Reservation was closed or changed while it was being imported');
  }
  return settled;
}

async function requireReservation(db: D1Database, id: string) {
  const row = await db.prepare(`
    SELECT id, intended_media_asset_stable_id AS stableId, provider, provider_asset_id AS providerAssetId, status
    FROM media_upload_reservations WHERE id = ? LIMIT 1
  `).bind(id).first<{ id: string; stableId: string; provider: string; providerAssetId: string | null; status: string }>();
  if (!row) throw new MediaWorkflowError(500, 'Remote Media Upload Reservation was not recorded', false);
  return row;
}

async function requireAsset(db: D1Database, stableId: string) {
  const row = await db.prepare(`
    SELECT stable_id AS stableId, provider, provider_asset_id AS providerAssetId, media_type AS mediaType,
           management_status AS managementStatus, access_policy AS accessPolicy, lifecycle_status AS lifecycleStatus,
           title, description, source_note AS sourceNote, original_filename AS originalFilename,
           content_type AS contentType, width, height, duration_seconds AS durationSeconds,
           size_bytes AS sizeBytes, provider_status AS providerStatus, content_fingerprint AS contentFingerprint
    FROM media_assets WHERE stable_id = ? LIMIT 1
  `).bind(stableId).first<Record<string, unknown>>();
  if (!row) throw new MediaWorkflowError(500, 'Imported Media Asset was not recorded', false);
  return row;
}

function parseObject(value: string | null) {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function optionalText(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}
