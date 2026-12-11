import type { D1Database } from '@cloudflare/workers-types';
import type { CloudflareImagesManagementAdapter, InspectedCloudflareImage } from './cloudflareImagesManagement';
import type { HostedImageFactsReader, ObservedImageFacts } from './mediaProviders';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { isClosedReservationStatus, OPEN_ATTEMPT_SQL } from './mediaReservationStatus';
import { mediaMetadataKeys, readMediaMetadataField, type MediaMetadataConfig } from './mediaOwnership';

export const IMAGE_UPLOAD_URL_LIFETIME_SECONDS = 30 * 60;
export const IMAGE_RESERVATION_ABANDON_SECONDS = 24 * 60 * 60;
export const IMAGE_MAX_SIZE_BYTES = 10 * 1024 * 1024;
export const COACH_PREVIEW_LIFETIME_SECONDS = 4 * 60 * 60;

const supportedContentTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/avif',
  'image/heic',
]);

const extensionContentTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heic',
};

export interface ReserveImageUploadInput {
  commandKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  title: string;
  description?: string | null;
  sourceNote?: string | null;
  contentFingerprint?: string | null;
}

export interface ImageUploadReservation {
  id: string;
  stableId: string;
  provider: 'cloudflare-images';
  providerAssetId: string | null;
  status: string;
  commandKey: string;
  filename: string;
  expectedContentType: string;
  expectedSizeBytes: number;
  title: string;
  description: string | null;
  sourceNote: string | null;
  contentFingerprint: string | null;
  uploadUrlExpiresAt: number | null;
  abandonAfter: number;
}

export interface MediaActionSummary {
  id: string;
  commandKey: string;
  actionType: string;
  status: string;
  error: Record<string, unknown> | null;
  createdAt: number;
  completedAt: number | null;
}

export interface ReservationCommandResult {
  reservation: ImageUploadReservation;
  uploadUrl?: string;
  recordedOutcome: boolean;
  resumeRequired?: boolean;
}

export interface ManagedImageAsset {
  stableId: string;
  provider: 'cloudflare-images';
  providerAssetId: string;
  mediaType: 'image' | 'animation';
  managementStatus: 'managed';
  accessPolicy: 'private';
  lifecycleStatus: 'active';
  title: string;
  description: string | null;
  sourceNote: string | null;
  contentFingerprint: string | null;
  originalFilename: string | null;
  /** Byte facts are null until observed: verification reads image details only (#332, ADR 0049). */
  contentType: string | null;
  width: number | null;
  height: number | null;
  sizeBytes: number | null;
  providerCreatedAt: string | null;
  providerStatus: 'ready';
}

export interface VerifiedImageCommandResult {
  asset: ManagedImageAsset;
  preview: { url: string; expiresAt: number };
  recordedOutcome: boolean;
}

export class MediaWorkflowError extends Error {
  constructor(readonly status: number, message: string, readonly recordedOutcome = true, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'MediaWorkflowError';
  }
}

interface ReservationRow {
  id: string;
  stableId: string;
  provider: 'cloudflare-images';
  providerAssetId: string | null;
  status: string;
  commandKey: string;
  filename: string | null;
  expectedContentType: string | null;
  expectedSizeBytes: number | null;
  title: string | null;
  description: string | null;
  sourceNote: string | null;
  contentFingerprint: string | null;
  /** Set only on a remote-import reservation. */
  remoteSourceUrl: string | null;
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

export async function reserveImageUpload(options: {
  db: D1Database;
  adapter: CloudflareImagesManagementAdapter;
  actorIdentity: string;
  input: ReserveImageUploadInput;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}): Promise<ReservationCommandResult> {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const existingAction = await readActionByCommand(options.db, options.input.commandKey);
  if (existingAction) return replayReservationCommand(options.db, existingAction);

  let contentType: string;
  try {
    contentType = preflightImageUpload(options.input);
  } catch (cause) {
    const error = cause instanceof MediaWorkflowError ? cause : new MediaWorkflowError(400, 'Invalid image upload');
    await recordRejectedCommand(options.db, options.actorIdentity, options.input.commandKey, options.input, error, now(), uuid());
    throw error;
  }

  const createdAt = now();
  const identity = uuid();
  const reservationId = `media-upload-reservation:${identity}`;
  const stableId = `media-asset:${identity}`;
  const actionId = `media-action:${uuid()}`;
  const expiresAt = createdAt + IMAGE_UPLOAD_URL_LIFETIME_SECONDS;
  const abandonAfter = createdAt + IMAGE_RESERVATION_ABANDON_SECONDS;
  const before = JSON.stringify({
    filename: options.input.filename,
    contentType,
    sizeBytes: options.input.sizeBytes,
    title: options.input.title.trim(),
    description: optionalText(options.input.description),
    sourceNote: optionalText(options.input.sourceNote),
    contentFingerprint: options.input.contentFingerprint || null,
  });

  try {
    await options.db.batch([
      options.db.prepare(`
        INSERT INTO media_upload_reservations (
          id, intended_media_asset_stable_id, provider, provider_asset_id, status,
          command_key, original_filename, expected_content_type, expected_size_bytes,
          title, description, source_note, content_fingerprint, upload_url_expires_at, abandon_after,
          provider_metadata_json, created_at, updated_at
        ) VALUES (?, ?, 'cloudflare-images', NULL, 'awaiting-upload', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)
      `).bind(
        reservationId, stableId, options.input.commandKey,
        options.input.filename, contentType, options.input.sizeBytes, options.input.title.trim(),
        optionalText(options.input.description), optionalText(options.input.sourceNote), options.input.contentFingerprint || null, expiresAt,
        abandonAfter, createdAt, createdAt,
      ),
      options.db.prepare(`
        INSERT INTO media_action_records (
          id, command_key, media_asset_stable_id, action_type, actor_identity,
          status, before_json, after_json, created_at
        ) VALUES (?, ?, ?, 'reserve-image-upload', ?, 'requested', ?, '{}', ?)
      `).bind(actionId, options.input.commandKey, stableId, options.actorIdentity, before, createdAt),
    ]);
  } catch {
    const racedAction = await readActionByCommand(options.db, options.input.commandKey);
    if (racedAction) return replayReservationCommand(options.db, racedAction);
    throw new MediaWorkflowError(500, 'Could not reserve the Media Asset', false);
  }

  try {
    // Cloudflare assigns the id; the reservation learns it from the response.
    const keys = mediaMetadataKeys(options.metadataConfig);
    const upload = await options.adapter.createDirectUpload({
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      metadata: { [keys.stableId]: stableId, managed: true, reservationId },
    });
    const completedAt = now();
    await options.db.batch([
      options.db.prepare(`
        UPDATE media_upload_reservations
        SET provider_asset_id = ?, status = 'uploading', upload_url_expires_at = ?,
            provider_metadata_json = ?, updated_at = ?
        WHERE id = ?
      `).bind(upload.providerAssetId, expiresAt, JSON.stringify({ attempts: [upload.providerAssetId] }), completedAt, reservationId),
      options.db.prepare(`
        UPDATE media_action_records
        SET status = 'succeeded', after_json = ?, completed_at = ?
        WHERE id = ?
      `).bind(JSON.stringify({ reservationId, stableId, providerAssetId: upload.providerAssetId, uploadUrlExpiresAt: expiresAt }), completedAt, actionId),
    ]);
    const reservation = await requireReservation(options.db, reservationId);
    return { reservation, uploadUrl: upload.uploadUrl, recordedOutcome: false };
  } catch (cause) {
    const providerError = cause instanceof MediaProviderRequestError
      ? cause
      : new MediaProviderRequestError('Cloudflare Images upload reservation is unavailable', 'indeterminate');
    const completedAt = now();
    const errorStatus = providerError.outcome === 'failed' ? 502 : 503;
    const errorJson = JSON.stringify({ message: providerError.message, status: errorStatus });
    await options.db.batch([
      options.db.prepare(`UPDATE media_upload_reservations SET status = ?, error_json = ?, updated_at = ? WHERE id = ?`)
        .bind(providerError.outcome, errorJson, completedAt, reservationId),
      options.db.prepare(`UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`)
        .bind(providerError.outcome, errorJson, completedAt, actionId),
    ]);
    throw new MediaWorkflowError(errorStatus, providerError.message);
  }
}

export async function readImageUploadReservation(db: D1Database, id: string) {
  const reservation = await requireReservation(db, id);
  const result = await db.prepare(`
    SELECT id, command_key AS commandKey, media_asset_stable_id AS mediaAssetStableId,
           action_type AS actionType, status, error_json AS errorJson,
           created_at AS createdAt, completed_at AS completedAt
    FROM media_action_records
    WHERE media_asset_stable_id = ?
    ORDER BY created_at, id
  `).bind(reservation.stableId).all<ActionRow>();
  return { reservation, actions: (result.results || []).map(serializeAction) };
}

export async function verifyImageUpload(options: {
  db: D1Database;
  adapter: CloudflareImagesManagementAdapter;
  actorIdentity: string;
  reservationId: string;
  commandKey: string;
  /** Optional enrichment through the hosted Images binding; never a verdict. */
  imageFacts?: HostedImageFactsReader;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}): Promise<VerifiedImageCommandResult> {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const existingAction = await readActionByCommand(options.db, options.commandKey);
  if (existingAction) return replayVerifiedImageCommand(options.db, options.adapter, existingAction, now());
  const reservationRow = await readReservation(options.db, 'id = ?', options.reservationId);
  if (!reservationRow) throw new MediaWorkflowError(404, 'Media Upload Reservation not found');
  const reservation = serializeReservation(reservationRow);
  if (!reservation.providerAssetId) throw new MediaWorkflowError(409, 'Media Upload Reservation has no provider upload attempt');
  if (reservation.status === 'verified') {
    const asset = await requireManagedImageAsset(options.db, reservation.stableId);
    return { asset, preview: await signAssetPreview(options.db, options.adapter, asset.stableId, now()), recordedOutcome: true };
  }
  // As for Stream: ADR 0037 cleanup may be deleting a closed reservation's image (#507).
  if (isClosedReservationStatus(reservation.status)) throw new MediaWorkflowError(409, 'Media Upload Reservation is closed');

  const actionId = `media-action:${uuid()}`;
  const requestedAt = now();
  try {
    await options.db.prepare(`
      INSERT INTO media_action_records (
        id, command_key, media_asset_stable_id, action_type, actor_identity,
        status, before_json, after_json, created_at
      ) VALUES (?, ?, ?, 'verify-image-upload', ?, 'requested', ?, '{}', ?)
    `).bind(actionId, options.commandKey, reservation.stableId, options.actorIdentity, JSON.stringify({ reservationId: reservation.id, providerAssetId: reservation.providerAssetId }), requestedAt).run();
  } catch {
    const racedAction = await readActionByCommand(options.db, options.commandKey);
    if (racedAction) return replayVerifiedImageCommand(options.db, options.adapter, racedAction, now());
    throw new MediaWorkflowError(500, 'Could not record image verification', false);
  }

  try {
    // Details only: this account refuses `GET /images/v1/{id}/blob` (403), so a
    // verification that read the bytes failed every upload (#332, ADR 0049).
    const inspected = await options.adapter.inspectDetails(reservation.providerAssetId);
    // Media Reconciliation recovers stuck remote-import reservations through
    // this function too. Their size and fingerprint are the Worker's own read
    // of the source bytes, so they are kept exactly as an inline import keeps
    // them. An upload reservation's type, size and fingerprint were declared by
    // the client; they are not observations of what Cloudflare holds and are
    // never recorded as the asset's facts.
    const importedSource = reservationRow.remoteSourceUrl
      ? { contentFingerprint: reservationRow.contentFingerprint, sizeBytes: reservationRow.expectedSizeBytes }
      : null;
    const subject = importedSource ? 'Imported' : 'Uploaded';
    validateInspectedImage(reservation.stableId, inspected, subject, options.metadataConfig);
    const facts = await observeVerifiedImageFacts({
      imageFacts: options.imageFacts,
      inspected,
      subject,
      importedSource,
    });
    const completedAt = now();
    const finalization = prepareManagedImageFinalization({
      db: options.db,
      reservationId: reservation.id,
      stableId: reservation.stableId,
      title: reservation.title,
      description: reservation.description,
      sourceNote: reservation.sourceNote,
      originalFilename: inspected.filename || (importedSource ? reservationRow.filename : null),
      inspected,
      // A classification, not an observed fact: from what the binding measured
      // when it could, otherwise from the reserved type (for an import, the
      // Content-Type its source served).
      mediaType: imageMediaType(facts.contentType ?? reservation.expectedContentType),
      facts,
      completedAt,
    });
    const after = JSON.stringify({
      stableId: reservation.stableId,
      providerAssetId: inspected.providerAssetId,
      managementStatus: 'managed',
      accessPolicy: 'private',
      lifecycleStatus: 'active',
      unobservedFacts: unobservedImageFacts(facts),
    });
    await options.db.batch([
      finalization.insert,
      options.db.prepare(`
        UPDATE media_upload_reservations
        SET status = 'verified', provider_metadata_json = ?, error_json = NULL, updated_at = ?
        WHERE id = ? AND provider_asset_id = ? AND status NOT IN ('abandoned', 'dismissed')
      `).bind(finalization.providerMetadata, completedAt, reservation.id, inspected.providerAssetId),
      options.db.prepare(`
        UPDATE media_action_records
        SET status = 'succeeded', after_json = ?, error_json = NULL, completed_at = ?
        WHERE id = ?
      `).bind(after, completedAt, actionId),
    ]);
    // A dismissal, abandonment or newer attempt that won the race left the catalogue untouched.
    const settled = await readReservation(options.db, 'id = ?', reservation.id);
    if (!settled || isClosedReservationStatus(settled.status) || settled.providerAssetId !== inspected.providerAssetId) {
      throw new MediaWorkflowError(409, 'Media Upload Reservation closed or changed while it was being verified');
    }
  } catch (cause) {
    const workflowError = verificationError(cause);
    const status = workflowError.status >= 500 ? 'indeterminate' : 'failed';
    const completedAt = now();
    await options.db.batch([
      // Only this attempt's outcome: a newer resumed attempt keeps its own state.
      options.db.prepare(`UPDATE media_upload_reservations SET status = ?, error_json = ?, updated_at = ? WHERE id = ? AND provider_asset_id = ? AND status NOT IN ('verified', 'abandoned', 'dismissed')`)
        .bind(status, JSON.stringify({ message: workflowError.message, status: workflowError.status }), completedAt, reservation.id, reservation.providerAssetId),
      options.db.prepare(`UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`)
        .bind(status, JSON.stringify({ message: workflowError.message, status: workflowError.status }), completedAt, actionId),
    ]);
    throw workflowError;
  }

  // The upload is durably verified before preview signing. A signing/configuration
  // failure must not roll the completed asset back into a failed upload state.
  const asset = await requireManagedImageAsset(options.db, reservation.stableId);
  return { asset, preview: await signAssetPreview(options.db, options.adapter, asset.stableId, now()), recordedOutcome: false };
}

export async function resumeImageUpload(options: {
  db: D1Database;
  adapter: CloudflareImagesManagementAdapter;
  actorIdentity: string;
  reservationId: string;
  commandKey: string;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}): Promise<ReservationCommandResult> {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const existingAction = await readActionByCommand(options.db, options.commandKey);
  if (existingAction) return replayResumeCommand(options.db, existingAction);
  const row = await readReservation(options.db, 'id = ?', options.reservationId);
  if (!row) throw new MediaWorkflowError(404, 'Media Upload Reservation not found');
  const reservation = serializeReservation(row);
  if (reservation.status === 'verified' || reservation.status === 'dismissed') {
    throw new MediaWorkflowError(409, 'Media Upload Reservation cannot accept another upload');
  }
  const requestedAt = now();
  const actionId = `media-action:${uuid()}`;
  const expiresAt = requestedAt + IMAGE_UPLOAD_URL_LIFETIME_SECONDS;
  try {
    const [, claim] = await options.db.batch([
      options.db.prepare(`
        INSERT INTO media_action_records (
          id, command_key, media_asset_stable_id, action_type, actor_identity,
          status, before_json, after_json, created_at
        ) VALUES (?, ?, ?, 'resume-image-upload', ?, 'requested', ?, '{}', ?)
      `).bind(actionId, options.commandKey, reservation.stableId, options.actorIdentity, JSON.stringify({ reservationId: reservation.id, previousProviderAssetId: reservation.providerAssetId }), requestedAt),
      options.db.prepare(`
        UPDATE media_upload_reservations
        SET abandon_after = ?, updated_at = ?
        WHERE id = ? AND status NOT IN ('verified', 'dismissed') AND provider_asset_id IS ?
      `).bind(
        requestedAt + IMAGE_RESERVATION_ABANDON_SECONDS,
        requestedAt,
        reservation.id,
        reservation.providerAssetId,
      ),
    ]);
    if (!claim.meta.changes) return resolveSupersededImageResume(options.db, reservation, actionId, requestedAt);
  } catch {
    const racedAction = await readActionByCommand(options.db, options.commandKey);
    if (racedAction) return replayResumeCommand(options.db, racedAction);
    throw new MediaWorkflowError(500, 'Could not record upload resumption', false);
  }
  try {
    const keys = mediaMetadataKeys(options.metadataConfig);
    const upload = await options.adapter.createDirectUpload({
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      metadata: { [keys.stableId]: reservation.stableId, managed: true, reservationId: reservation.id },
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
        completedAt + IMAGE_RESERVATION_ABANDON_SECONDS,
        JSON.stringify({ attempts }),
        completedAt,
        reservation.id,
        reservation.providerAssetId,
      ),
      options.db.prepare(`
        UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?
      `).bind(JSON.stringify({ reservationId: reservation.id, stableId: reservation.stableId, providerAssetId: upload.providerAssetId, uploadUrlExpiresAt: expiresAt }), completedAt, actionId),
    ]);
    if (!transition.meta.changes) return resolveSupersededImageResume(options.db, reservation, actionId, completedAt);
    return { reservation: await requireReservation(options.db, reservation.id), uploadUrl: upload.uploadUrl, recordedOutcome: false };
  } catch (cause) {
    if (cause instanceof MediaWorkflowError) throw cause;
    const providerError = cause instanceof MediaProviderRequestError
      ? cause
      : new MediaProviderRequestError('Cloudflare Images upload resumption is unavailable', 'indeterminate');
    const completedAt = now();
    const errorStatus = providerError.outcome === 'failed' ? 502 : 503;
    const errorJson = JSON.stringify({ message: providerError.message, status: errorStatus });
    const [transition] = await options.db.batch([
      options.db.prepare(`
        UPDATE media_upload_reservations SET status = ?, error_json = ?, updated_at = ?
        WHERE id = ? AND status NOT IN ('verified', 'dismissed') AND provider_asset_id IS ?
      `).bind(providerError.outcome, errorJson, completedAt, reservation.id, reservation.providerAssetId),
      options.db.prepare(`UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`)
        .bind(providerError.outcome, errorJson, completedAt, actionId),
    ]);
    if (!transition.meta.changes) return resolveSupersededImageResume(options.db, reservation, actionId, completedAt);
    throw new MediaWorkflowError(errorStatus, providerError.message);
  }
}

async function resolveSupersededImageResume(
  db: D1Database,
  observed: ImageUploadReservation,
  actionId: string,
  completedAt: number,
): Promise<ReservationCommandResult> {
  const currentRow = await readReservation(db, 'id = ?', observed.id);
  if (!currentRow) {
    const error = new MediaWorkflowError(409, 'Media Upload Reservation is no longer available');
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
  const error = new MediaWorkflowError(409, 'Media Upload Reservation changed while the upload attempt was being created');
  await db.prepare(`
    UPDATE media_action_records SET status = 'failed', error_json = ?, completed_at = ? WHERE id = ?
  `).bind(JSON.stringify({ message: error.message, status: error.status }), completedAt, actionId).run();
  throw error;
}

/** Ask for the bounded still rather than the full upload; `transformOrigin` is the zone that produces it. */
export type StillPreview = { transformOrigin?: string };

export async function signManagedImagePreview(db: D1Database, adapter: CloudflareImagesManagementAdapter, stableId: string, now = Math.floor(Date.now() / 1000), still?: StillPreview) {
  await requireManagedImageAsset(db, stableId);
  return signAssetPreview(db, adapter, stableId, now, still);
}

export function preflightImageUpload(input: Pick<ReserveImageUploadInput, 'filename' | 'contentType' | 'sizeBytes' | 'title'>) {
  if (!input.title.trim()) throw new MediaWorkflowError(400, 'An internal title is required');
  if (input.sizeBytes > IMAGE_MAX_SIZE_BYTES) throw new MediaWorkflowError(413, 'Images must be 10 MB or smaller');
  if (input.sizeBytes <= 0) throw new MediaWorkflowError(400, 'Image file is empty');
  const declared = normalizeContentType(input.contentType);
  const extension = input.filename.toLocaleLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const inferred = extension ? extensionContentTypes[extension] : undefined;
  if (!declared || !supportedContentTypes.has(declared) || !inferred) {
    throw new MediaWorkflowError(415, 'Choose a supported PNG, JPEG, GIF, WebP, SVG, AVIF, or HEIC image');
  }
  if (declared !== inferred) throw new MediaWorkflowError(415, 'Filename and image content type do not match');
  return declared;
}

async function replayReservationCommand(db: D1Database, action: ActionRow): Promise<ReservationCommandResult> {
  if (action.actionType !== 'reserve-image-upload') throw new MediaWorkflowError(409, 'Command key is already used by another action');
  if (action.status === 'failed') throw recordedActionError(action, 400);
  if (action.status === 'indeterminate' || action.status === 'requested') {
    throw new MediaWorkflowError(409, 'The recorded upload outcome requires reconciliation');
  }
  const reservation = await readReservationByCommand(db, action.commandKey);
  if (!reservation) throw new MediaWorkflowError(500, 'Recorded upload reservation is unavailable');
  return { reservation: serializeReservation(reservation), recordedOutcome: true, resumeRequired: true };
}

async function recordRejectedCommand(db: D1Database, actorIdentity: string, commandKey: string, input: ReserveImageUploadInput, error: MediaWorkflowError, now: number, uuid: string) {
  try {
    await db.prepare(`
      INSERT INTO media_action_records (
        id, command_key, action_type, actor_identity, status, before_json,
        after_json, error_json, created_at, completed_at
      ) VALUES (?, ?, 'reserve-image-upload', ?, 'failed', ?, '{}', ?, ?, ?)
    `).bind(`media-action:${uuid}`, commandKey, actorIdentity, JSON.stringify(input), JSON.stringify({ message: error.message, status: error.status }), now, now).run();
  } catch {
    const existing = await readActionByCommand(db, commandKey);
    if (!existing) throw new MediaWorkflowError(500, 'Could not record the rejected media command', false);
    throw recordedActionError(existing, error.status);
  }
}

async function requireReservation(db: D1Database, id: string) {
  const row = await readReservation(db, 'id = ?', id);
  if (!row) throw new MediaWorkflowError(404, 'Media Upload Reservation not found');
  return serializeReservation(row);
}

async function readReservationByCommand(db: D1Database, commandKey: string) {
  return readReservation(db, 'command_key = ?', commandKey);
}

async function readReservation(db: D1Database, where: string, value: string) {
  return db.prepare(`
    SELECT id, intended_media_asset_stable_id AS stableId, provider,
           provider_asset_id AS providerAssetId, status, command_key AS commandKey,
           original_filename AS filename, expected_content_type AS expectedContentType,
           expected_size_bytes AS expectedSizeBytes, title, description,
           source_note AS sourceNote, content_fingerprint AS contentFingerprint, remote_source_url AS remoteSourceUrl,
           upload_url_expires_at AS uploadUrlExpiresAt,
           abandon_after AS abandonAfter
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

function serializeReservation(row: ReservationRow): ImageUploadReservation {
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
    title: row.title || '',
    description: row.description,
    sourceNote: row.sourceNote,
    contentFingerprint: row.contentFingerprint,
    uploadUrlExpiresAt: row.uploadUrlExpiresAt,
    abandonAfter: row.abandonAfter,
  };
}

function serializeAction(row: ActionRow): MediaActionSummary {
  return {
    id: row.id,
    commandKey: row.commandKey,
    actionType: row.actionType,
    status: row.status,
    error: parseObject(row.errorJson),
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  };
}

async function replayVerifiedImageCommand(db: D1Database, adapter: CloudflareImagesManagementAdapter, action: ActionRow, now: number): Promise<VerifiedImageCommandResult> {
  if (action.actionType !== 'verify-image-upload') throw new MediaWorkflowError(409, 'Command key is already used by another action');
  if (action.status === 'failed') throw recordedActionError(action, 422);
  if (action.status !== 'succeeded') throw new MediaWorkflowError(409, 'The recorded image verification requires reconciliation');
  const asset = await requireManagedImageAsset(db, action.mediaAssetStableId || '');
  return { asset, preview: await signAssetPreview(db, adapter, asset.stableId, now), recordedOutcome: true };
}

async function replayResumeCommand(db: D1Database, action: ActionRow): Promise<ReservationCommandResult> {
  if (action.actionType !== 'resume-image-upload') throw new MediaWorkflowError(409, 'Command key is already used by another action');
  if (action.status === 'failed') throw recordedActionError(action, 502);
  if (action.status !== 'succeeded') throw new MediaWorkflowError(409, 'The recorded upload resumption requires reconciliation');
  const row = await readReservation(db, 'intended_media_asset_stable_id = ?', action.mediaAssetStableId || '');
  if (!row) throw new MediaWorkflowError(500, 'Recorded upload reservation is unavailable');
  const reservation = serializeReservation(row);
  return {
    reservation,
    recordedOutcome: true,
    resumeRequired: reservation.status !== 'verified' && reservation.status !== 'dismissed',
  };
}

async function requireManagedImageAsset(db: D1Database, stableId: string): Promise<ManagedImageAsset> {
  const row = await db.prepare(`
    SELECT stable_id AS stableId, provider, provider_asset_id AS providerAssetId,
           media_type AS mediaType, management_status AS managementStatus,
           access_policy AS accessPolicy, lifecycle_status AS lifecycleStatus,
           title, description, source_note AS sourceNote, original_filename AS originalFilename,
           content_type AS contentType, width, height, size_bytes AS sizeBytes,
           provider_created_at AS providerCreatedAt, provider_status AS providerStatus,
           contains_spoken_instruction AS containsSpokenInstruction,
           content_fingerprint AS contentFingerprint
    FROM media_assets WHERE stable_id = ? AND management_status = 'managed' LIMIT 1
  `).bind(stableId).first<ManagedImageAsset>();
  if (!row) throw new MediaWorkflowError(404, 'Managed Media Asset not found');
  return row;
}

async function signAssetPreview(db: D1Database, adapter: CloudflareImagesManagementAdapter, stableId: string, now: number, still?: StillPreview) {
  const row = await db.prepare(`SELECT provider_metadata_json AS providerMetadataJson FROM media_assets WHERE stable_id = ? LIMIT 1`)
    .bind(stableId).first<{ providerMetadataJson: string }>();
  const metadata = parseObject(row?.providerMetadataJson || null);
  if (!metadata || typeof metadata.deliveryUrl !== 'string') throw new MediaWorkflowError(503, 'Managed image preview is unavailable', false);
  return still
    ? adapter.signStill(metadata.deliveryUrl, now, still.transformOrigin)
    : adapter.signPreview(metadata.deliveryUrl, now + COACH_PREVIEW_LIFETIME_SECONDS);
}

/**
 * What upload and remote-import verification can establish from image details
 * (ADR 0049): the image is complete, private, and carries this reservation's
 * ownership metadata. The delivery variant is required by `inspectDetails`.
 *
 * The type, size and fingerprint checks that used to live here compared the
 * reservation with the uploaded bytes. Without the bytes they cannot be made.
 * The size and dimension limits are applied by `observeVerifiedImageFacts` to
 * whatever was actually observed; otherwise, for uploads, they are only what
 * `preflightImageUpload` enforces on the values the client declared.
 */
export function validateInspectedImage(
  stableId: string,
  inspected: InspectedCloudflareImage,
  subject: 'Uploaded' | 'Imported',
  metadataConfig?: Partial<MediaMetadataConfig> | null,
) {
  if (inspected.draft) {
    throw subject === 'Uploaded'
      ? new MediaWorkflowError(409, 'Cloudflare Images upload is not complete')
      : new MediaWorkflowError(422, 'Cloudflare Images has not finished importing the remote image');
  }
  validateVerifiedImagePolicy(inspected, subject);
  if (readMediaMetadataField(inspected.metadata, 'StableId', metadataConfig) !== stableId || inspected.metadata.managed !== true) {
    throw new MediaWorkflowError(422, `${subject} image identity does not match its reservation`);
  }
}

/**
 * The image policy, applied to whatever facts are known. Privacy is always
 * known; size and dimensions are checked only when they were observed, because
 * a fact nobody measured is unknown, not zero (#110).
 */
export function validateVerifiedImagePolicy(
  verified: {
    requireSignedUrls: boolean;
    contentType?: string | null;
    width?: number | null;
    height?: number | null;
    sizeBytes?: number | null;
  },
  subject: 'Uploaded' | 'Imported',
) {
  if (!verified.requireSignedUrls) throw new MediaWorkflowError(422, `${subject} image is not private`);
  if (typeof verified.sizeBytes === 'number' && verified.sizeBytes <= 0) throw new MediaWorkflowError(422, `${subject} image is empty`);
  if (typeof verified.sizeBytes === 'number' && verified.sizeBytes > IMAGE_MAX_SIZE_BYTES) throw new MediaWorkflowError(413, 'Images must be 10 MB or smaller');
  if (verified.width && verified.height && verified.width * verified.height > 100_000_000) {
    throw new MediaWorkflowError(422, `${subject} image exceeds the 100 megapixel limit`);
  }
  if (verified.contentType === 'image/avif' && ((verified.width || 0) > 1200 || (verified.height || 0) > 1200)) {
    throw new MediaWorkflowError(422, `${subject} AVIF exceeds the 1,200 pixel dimension limit`);
  }
  if (verified.contentType !== 'image/webp' && verified.contentType !== 'image/avif' && ((verified.width || 0) > 12_000 || (verified.height || 0) > 12_000)) {
    throw new MediaWorkflowError(422, `${subject} image exceeds the 12,000 pixel dimension limit`);
  }
}

/**
 * An image's content facts as recorded on a new Managed Media Asset. On insert
 * a null can only mean *not observed*: there is no earlier value to keep, and
 * Media Reconciliation fills what it later observes without ever blanking one
 * (#110). Verification itself observes none of these from Cloudflare (#332).
 */
export interface ImageContentFacts {
  contentType: string | null;
  width: number | null;
  height: number | null;
  sizeBytes: number | null;
  contentFingerprint: string | null;
}

/** Which content facts a verification left unobserved, for the action record. */
export function unobservedImageFacts(facts: ImageContentFacts) {
  return (Object.keys(facts) as Array<keyof ImageContentFacts>).filter((key) => facts[key] === null);
}

/** Image or animation, from a content type; a classification, not a measurement. */
export function imageMediaType(contentType: string | null): 'image' | 'animation' {
  return contentType === 'image/gif' ? 'animation' : 'image';
}

/**
 * The Worker's own read of a remote import's source bytes
 * (`inspectRemoteMediaSource`). The fingerprint is present only when it read
 * them, and the size counts as observed only then too.
 */
export interface ImportedSourceFacts {
  contentFingerprint: string | null;
  sizeBytes: number | null;
}

/**
 * The content facts a newly verified image is recorded with, and the image
 * policy applied to them (ADR 0049). Upload verification, remote-import
 * verification and reconciliation's recovery of either share it, so the same
 * image ends up with the same facts whichever path finished it.
 *
 * - The hosted Images binding's measurement is recorded where it succeeds.
 * - An import's source size and fingerprint are recorded when the Worker read
 *   the source bytes. They describe the source, not the hosted copy.
 * - Nothing else is: an upload reservation's declared facts stay on the
 *   reservation.
 *
 * The size and dimension limits then apply to whatever was observed. A fact
 * nobody observed is unknown, not zero, so it cannot fail the policy.
 */
export async function observeVerifiedImageFacts(options: {
  imageFacts: HostedImageFactsReader | undefined;
  inspected: InspectedCloudflareImage;
  subject: 'Uploaded' | 'Imported';
  importedSource?: ImportedSourceFacts | null;
}): Promise<ImageContentFacts> {
  const observed = await observeNewImageFacts(options.imageFacts, options.inspected.providerAssetId);
  const source = options.importedSource;
  const sourceBytesRead = Boolean(source && source.contentFingerprint !== null);
  const facts: ImageContentFacts = {
    contentType: observed.contentType ?? null,
    width: observed.width ?? null,
    height: observed.height ?? null,
    sizeBytes: observed.sizeBytes ?? (sourceBytesRead ? source!.sizeBytes : null),
    contentFingerprint: sourceBytesRead ? source!.contentFingerprint : null,
  };
  validateVerifiedImagePolicy({ requireSignedUrls: options.inspected.requireSignedUrls, ...facts }, options.subject);
  return facts;
}

/**
 * Size, dimensions and type through the hosted Images binding, where there is
 * one. A read that fails or sees nothing leaves the facts unobserved and never
 * fails a verification whose details checked out; what it does measure is
 * held to the image policy by `observeVerifiedImageFacts`.
 */
export async function observeNewImageFacts(read: HostedImageFactsReader | undefined, providerAssetId: string): Promise<ObservedImageFacts> {
  if (!read) return {};
  try {
    return await read(providerAssetId);
  } catch {
    return {};
  }
}

export function prepareManagedImageFinalization(options: {
  db: D1Database;
  /**
   * The insert does nothing once this reservation is dismissed or abandoned,
   * or has moved on from `inspected`'s provider attempt (#507).
   */
  reservationId: string;
  stableId: string;
  title: string;
  description: string | null;
  sourceNote: string | null;
  originalFilename: string | null;
  inspected: InspectedCloudflareImage;
  mediaType: 'image' | 'animation';
  facts: ImageContentFacts;
  completedAt: number;
}) {
  // deliveryUrl and requireSignedURLs are what the signed preview, Association
  // Readiness, client delivery and Library publication all read.
  const providerMetadata = JSON.stringify({
    metadata: options.inspected.metadata,
    requireSignedURLs: options.inspected.requireSignedUrls,
    deliveryUrl: options.inspected.deliveryUrl,
  });
  const insert = options.db.prepare(`
    INSERT INTO media_assets (
      stable_id, provider, provider_asset_id, media_type, management_status,
      access_policy, lifecycle_status, title, description, source_note,
      original_filename, content_type, width, height, size_bytes,
      provider_created_at, provider_status, provider_metadata_json, content_fingerprint,
      created_at, updated_at
    ) SELECT ?, 'cloudflare-images', ?, ?, 'managed', 'private', 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?
    WHERE EXISTS (${OPEN_ATTEMPT_SQL})
  `).bind(
    options.stableId, options.inspected.providerAssetId, options.mediaType, options.title,
    options.description, options.sourceNote, options.originalFilename, options.facts.contentType,
    options.facts.width, options.facts.height, options.facts.sizeBytes, options.inspected.uploadedAt,
    providerMetadata, options.facts.contentFingerprint, options.completedAt, options.completedAt,
    options.reservationId, options.inspected.providerAssetId,
  );
  return { insert, providerMetadata };
}

function verificationError(cause: unknown) {
  if (cause instanceof MediaWorkflowError) return cause;
  if (cause instanceof MediaProviderRequestError) {
    return new MediaWorkflowError(cause.outcome === 'indeterminate' ? 503 : 422, cause.message);
  }
  return new MediaWorkflowError(503, 'Image verification outcome is indeterminate');
}

function recordedActionError(action: ActionRow, fallbackStatus: number) {
  const error = parseObject(action.errorJson);
  return new MediaWorkflowError(typeof error?.status === 'number' ? error.status : fallbackStatus, typeof error?.message === 'string' ? error.message : 'Recorded media command failed');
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

function normalizeContentType(value: string) {
  const normalized = value.toLocaleLowerCase().split(';', 1)[0].trim();
  return normalized === 'image/jpg' ? 'image/jpeg' : normalized;
}
