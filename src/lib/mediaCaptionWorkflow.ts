import type { D1Database } from '@cloudflare/workers-types';
import type { CloudflareStreamManagementAdapter } from './cloudflareStreamManagement';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { MediaWorkflowError } from './mediaImageWorkflow';
import { deriveMediaCaptionIssues, type MediaCaptionState, type MediaCaptionTrack } from './mediaModel';

interface CaptionAssetRow {
  id: number;
  stableId: string;
  providerAssetId: string;
  containsSpokenInstruction: number;
  providerStatus: string | null;
  lifecycleStatus: string;
  managementStatus: string;
}

interface CaptionTrackRow {
  language: string;
  label: string;
  origin: MediaCaptionTrack['origin'];
  status: MediaCaptionTrack['status'];
}

interface CaptionActionRow {
  actionType: string;
  status: string;
  afterJson: string;
  errorJson: string | null;
}

interface IndeterminateCaptionGenerationRow {
  id: string;
  commandKey: string;
  beforeJson: string;
}

export interface CaptionCommandReconciliation {
  commandKey: string;
  outcome: 'succeeded' | 'failed';
}

export async function readMediaCaptionState(db: D1Database, stableId: string): Promise<MediaCaptionState> {
  const asset = await requireStreamAsset(db, stableId);
  const result = await db.prepare(`
    SELECT language, label, origin, status
    FROM media_caption_tracks
    WHERE media_asset_id = ?
    ORDER BY language
  `).bind(asset.id).all<CaptionTrackRow>();
  const tracks = (result.results || []).map((track) => ({ ...track }));
  return captionState(asset, tracks);
}

export async function generateMediaCaptionTrack(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  stableId: string;
  commandKey: string;
  language: 'en';
  confirmedCostAndAccuracy: true;
  now?: () => number;
  uuid?: () => string;
}): Promise<{ track: MediaCaptionTrack; state: MediaCaptionState; recordedOutcome: boolean }> {
  const existing = await readAction(options.db, options.commandKey);
  if (existing) return replayCaptionCommand(options.db, options.stableId, existing, 'generate-stream-caption');

  const asset = await requireStreamAsset(options.db, options.stableId);
  if (asset.managementStatus !== 'managed' || asset.lifecycleStatus !== 'active' || asset.providerStatus !== 'ready') {
    throw new MediaWorkflowError(409, 'Only active, managed, ready Stream assets can generate captions', false);
  }
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const actionId = `media-action:${uuid()}`;
  const createdAt = now();
  try {
    await options.db.prepare(`
      INSERT INTO media_action_records (
        id, command_key, media_asset_stable_id, action_type, actor_identity,
        status, before_json, after_json, created_at
      ) VALUES (?, ?, ?, 'generate-stream-caption', ?, 'requested', ?, '{}', ?)
    `).bind(
      actionId,
      options.commandKey,
      options.stableId,
      options.actorIdentity,
      JSON.stringify({ language: options.language, confirmedCostAndAccuracy: true }),
      createdAt,
    ).run();
  } catch {
    const raced = await readAction(options.db, options.commandKey);
    if (raced) return replayCaptionCommand(options.db, options.stableId, raced, 'generate-stream-caption');
    throw new MediaWorkflowError(500, 'Could not record the Caption Track action', false);
  }

  try {
    const track = await options.adapter.generateCaptionTrack(asset.providerAssetId, options.language);
    const completedAt = now();
    await options.db.batch([
      upsertCaptionTrack(options.db, asset.id, track, completedAt),
      options.db.prepare(`
        UPDATE media_action_records
        SET status = 'succeeded', after_json = ?, completed_at = ?
        WHERE id = ?
      `).bind(JSON.stringify({ track }), completedAt, actionId),
    ]);
    return { track, state: await readMediaCaptionState(options.db, options.stableId), recordedOutcome: false };
  } catch (cause) {
    const providerError = cause instanceof MediaProviderRequestError
      ? cause
      : new MediaProviderRequestError('Cloudflare Stream caption generation is unavailable', 'indeterminate');
    const status = providerError.outcome === 'failed' ? 502 : 503;
    const completedAt = now();
    const errorJson = JSON.stringify({ message: providerError.message, status });
    await options.db.prepare(`
      UPDATE media_action_records
      SET status = ?, error_json = ?, completed_at = ?
      WHERE id = ?
    `).bind(providerError.outcome, errorJson, completedAt, actionId).run();
    throw new MediaWorkflowError(status, providerError.message);
  }
}

export async function uploadMediaCaptionTrack(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  stableId: string;
  commandKey: string;
  language: string;
  file: Blob;
  filename: string;
  now?: () => number;
  uuid?: () => string;
}): Promise<{ track: MediaCaptionTrack; state: MediaCaptionState; recordedOutcome: boolean }> {
  const existing = await readAction(options.db, options.commandKey);
  if (existing) return replayCaptionCommand(options.db, options.stableId, existing, 'upload-stream-caption');
  const asset = await requireMutableStreamAsset(options.db, options.stableId);
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const actionId = await startCaptionAction({
    db: options.db,
    actorIdentity: options.actorIdentity,
    stableId: options.stableId,
    commandKey: options.commandKey,
    actionType: 'upload-stream-caption',
    before: { language: options.language, filename: options.filename, sizeBytes: options.file.size },
    createdAt: now(),
    uuid: options.uuid,
  });
  try {
    const track = await options.adapter.uploadCaptionTrack(asset.providerAssetId, options.language, options.file, options.filename);
    const completedAt = now();
    await options.db.batch([
      upsertCaptionTrack(options.db, asset.id, track, completedAt),
      options.db.prepare(`UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?`)
        .bind(JSON.stringify({ track }), completedAt, actionId),
    ]);
    return { track, state: await readMediaCaptionState(options.db, options.stableId), recordedOutcome: false };
  } catch (cause) {
    throw await failCaptionAction(options.db, actionId, cause, now());
  }
}

export async function inspectMediaCaptionVtt(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  stableId: string;
  language: string;
}) {
  const asset = await requireStreamAsset(options.db, options.stableId);
  try {
    return await options.adapter.inspectCaptionVtt(asset.providerAssetId, options.language);
  } catch (cause) {
    const providerError = providerCaptionError(cause);
    throw new MediaWorkflowError(providerError.outcome === 'failed' ? 502 : 503, providerError.message, false);
  }
}

export async function deleteMediaCaptionTrack(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  stableId: string;
  commandKey: string;
  language: string;
  confirmedDelete: true;
  now?: () => number;
  uuid?: () => string;
}): Promise<{ deletedLanguage: string; state: MediaCaptionState; recordedOutcome: boolean }> {
  const existing = await readAction(options.db, options.commandKey);
  if (existing) return replayCaptionDeletion(options.db, options.stableId, existing);
  const asset = await requireMutableStreamAsset(options.db, options.stableId);
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const actionId = await startCaptionAction({
    db: options.db,
    actorIdentity: options.actorIdentity,
    stableId: options.stableId,
    commandKey: options.commandKey,
    actionType: 'delete-stream-caption',
    before: { language: options.language, confirmedDelete: true },
    createdAt: now(),
    uuid: options.uuid,
  });
  try {
    await options.adapter.deleteCaptionTrack(asset.providerAssetId, options.language);
    const completedAt = now();
    await options.db.batch([
      options.db.prepare(`DELETE FROM media_caption_tracks WHERE media_asset_id = ? AND language = ?`).bind(asset.id, options.language),
      options.db.prepare(`UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?`)
        .bind(JSON.stringify({ deletedLanguage: options.language }), completedAt, actionId),
    ]);
    return { deletedLanguage: options.language, state: await readMediaCaptionState(options.db, options.stableId), recordedOutcome: false };
  } catch (cause) {
    throw await failCaptionAction(options.db, actionId, cause, now());
  }
}

export async function refreshMediaCaptionTracks(options: {
  db: D1Database;
  adapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  stableId: string;
  commandKey: string;
  now?: () => number;
  uuid?: () => string;
}): Promise<{ state: MediaCaptionState; reconciledCommands: CaptionCommandReconciliation[]; recordedOutcome: boolean }> {
  const existing = await readAction(options.db, options.commandKey);
  if (existing) return replayCaptionRefresh(options.db, options.stableId, existing);
  const asset = await requireMutableStreamAsset(options.db, options.stableId);
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const actionId = await startCaptionAction({
    db: options.db,
    actorIdentity: options.actorIdentity,
    stableId: options.stableId,
    commandKey: options.commandKey,
    actionType: 'refresh-stream-captions',
    before: {},
    createdAt: now(),
    uuid: options.uuid,
  });
  try {
    const tracks = await options.adapter.listCaptionTracks(asset.providerAssetId);
    const pendingGenerations = await readIndeterminateCaptionGenerations(options.db, options.stableId);
    const reconciliations = pendingGenerations.map((action) => {
      const language = parseJson(action.beforeJson).language;
      const track = typeof language === 'string' ? tracks.find((candidate) => candidate.language === language) : undefined;
      return { action, track };
    });
    const reconciledCommands: CaptionCommandReconciliation[] = reconciliations.map(({ action, track }) => ({
      commandKey: action.commandKey,
      outcome: track ? 'succeeded' : 'failed',
    }));
    const completedAt = now();
    await options.db.batch([
      options.db.prepare(`DELETE FROM media_caption_tracks WHERE media_asset_id = ?`).bind(asset.id),
      ...tracks.map((track) => upsertCaptionTrack(options.db, asset.id, track, completedAt)),
      ...reconciliations.map(({ action, track }) => track
        ? options.db.prepare(`
            UPDATE media_action_records
            SET status = 'succeeded', after_json = ?, error_json = NULL, completed_at = ?
            WHERE id = ? AND status = 'indeterminate'
          `).bind(JSON.stringify({ track, reconciledByCommandKey: options.commandKey }), completedAt, action.id)
        : options.db.prepare(`
            UPDATE media_action_records
            SET status = 'failed', error_json = ?, completed_at = ?
            WHERE id = ? AND status = 'indeterminate'
          `).bind(JSON.stringify({ message: 'Caption generation was not present after provider reconciliation', status: 502 }), completedAt, action.id)),
      options.db.prepare(`UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?`)
        .bind(JSON.stringify({ tracks, reconciledCommands }), completedAt, actionId),
    ]);
    return { state: await readMediaCaptionState(options.db, options.stableId), reconciledCommands, recordedOutcome: false };
  } catch (cause) {
    throw await failCaptionAction(options.db, actionId, cause, now());
  }
}

function captionState(asset: CaptionAssetRow, tracks: MediaCaptionTrack[]): MediaCaptionState {
  const containsSpokenInstruction = asset.containsSpokenInstruction === 1;
  return {
    stableId: asset.stableId,
    containsSpokenInstruction,
    tracks,
    issues: deriveMediaCaptionIssues(containsSpokenInstruction, tracks),
  };
}

async function requireStreamAsset(db: D1Database, stableId: string) {
  const asset = await db.prepare(`
    SELECT id, stable_id AS stableId, provider_asset_id AS providerAssetId,
           contains_spoken_instruction AS containsSpokenInstruction,
           provider_status AS providerStatus, lifecycle_status AS lifecycleStatus,
           management_status AS managementStatus
    FROM media_assets
    WHERE stable_id = ? AND provider = 'cloudflare-stream' AND media_type = 'video'
    LIMIT 1
  `).bind(stableId).first<CaptionAssetRow>();
  if (!asset) throw new MediaWorkflowError(404, 'Stream Media Asset not found', false);
  return asset;
}

async function requireMutableStreamAsset(db: D1Database, stableId: string) {
  const asset = await requireStreamAsset(db, stableId);
  if (asset.managementStatus !== 'managed' || asset.lifecycleStatus !== 'active' || asset.providerStatus !== 'ready') {
    throw new MediaWorkflowError(409, 'Only active, managed, ready Stream assets can manage captions', false);
  }
  return asset;
}

function upsertCaptionTrack(db: D1Database, mediaAssetId: number, track: MediaCaptionTrack, updatedAt: number) {
  return db.prepare(`
    INSERT INTO media_caption_tracks (media_asset_id, language, label, origin, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(media_asset_id, language) DO UPDATE SET
      label = excluded.label,
      origin = excluded.origin,
      status = excluded.status,
      updated_at = excluded.updated_at
  `).bind(mediaAssetId, track.language, track.label, track.origin, track.status, updatedAt);
}

async function readAction(db: D1Database, commandKey: string) {
  return db.prepare(`
    SELECT action_type AS actionType, status, after_json AS afterJson, error_json AS errorJson
    FROM media_action_records WHERE command_key = ? LIMIT 1
  `).bind(commandKey).first<CaptionActionRow>();
}

async function readIndeterminateCaptionGenerations(db: D1Database, stableId: string) {
  const result = await db.prepare(`
    SELECT id, command_key AS commandKey, before_json AS beforeJson
    FROM media_action_records
    WHERE media_asset_stable_id = ?
      AND action_type = 'generate-stream-caption'
      AND status = 'indeterminate'
    ORDER BY created_at, id
  `).bind(stableId).all<IndeterminateCaptionGenerationRow>();
  return result.results || [];
}

async function startCaptionAction(options: {
  db: D1Database;
  actorIdentity: string;
  stableId: string;
  commandKey: string;
  actionType: string;
  before: Record<string, unknown>;
  createdAt: number;
  uuid?: () => string;
}) {
  const actionId = `media-action:${(options.uuid || (() => crypto.randomUUID()))()}`;
  try {
    await options.db.prepare(`
      INSERT INTO media_action_records (
        id, command_key, media_asset_stable_id, action_type, actor_identity,
        status, before_json, after_json, created_at
      ) VALUES (?, ?, ?, ?, ?, 'requested', ?, '{}', ?)
    `).bind(actionId, options.commandKey, options.stableId, options.actionType, options.actorIdentity, JSON.stringify(options.before), options.createdAt).run();
  } catch {
    throw new MediaWorkflowError(409, 'Caption Track command is already being processed', true);
  }
  return actionId;
}

async function failCaptionAction(db: D1Database, actionId: string, cause: unknown, completedAt: number) {
  const providerError = providerCaptionError(cause);
  const status = providerError.outcome === 'failed' ? 502 : 503;
  await db.prepare(`UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?`)
    .bind(providerError.outcome, JSON.stringify({ message: providerError.message, status }), completedAt, actionId).run();
  return new MediaWorkflowError(status, providerError.message);
}

function providerCaptionError(cause: unknown) {
  return cause instanceof MediaProviderRequestError
    ? cause
    : new MediaProviderRequestError('Cloudflare Stream caption management is unavailable', 'indeterminate');
}

async function replayCaptionCommand(
  db: D1Database,
  stableId: string,
  action: CaptionActionRow,
  expectedActionType: string,
): Promise<{ track: MediaCaptionTrack; state: MediaCaptionState; recordedOutcome: boolean }> {
  if (action.actionType !== expectedActionType) throw new MediaWorkflowError(409, 'Command key is already used by another action', true);
  if (action.status !== 'succeeded') {
    const error = parseJson(action.errorJson);
    throw new MediaWorkflowError(typeof error.status === 'number' ? error.status : 409, typeof error.message === 'string' ? error.message : 'Caption Track action has not succeeded', true);
  }
  const after = parseJson(action.afterJson);
  if (!isCaptionTrack(after.track)) throw new MediaWorkflowError(409, 'Recorded Caption Track outcome is incomplete', true);
  return { track: after.track, state: await readMediaCaptionState(db, stableId), recordedOutcome: true };
}

async function replayCaptionDeletion(db: D1Database, stableId: string, action: CaptionActionRow) {
  if (action.actionType !== 'delete-stream-caption') throw new MediaWorkflowError(409, 'Command key is already used by another action', true);
  if (action.status !== 'succeeded') {
    const error = parseJson(action.errorJson);
    throw new MediaWorkflowError(typeof error.status === 'number' ? error.status : 409, typeof error.message === 'string' ? error.message : 'Caption Track deletion has not succeeded', true);
  }
  const after = parseJson(action.afterJson);
  if (typeof after.deletedLanguage !== 'string') throw new MediaWorkflowError(409, 'Recorded Caption Track deletion is incomplete', true);
  return { deletedLanguage: after.deletedLanguage, state: await readMediaCaptionState(db, stableId), recordedOutcome: true };
}

async function replayCaptionRefresh(db: D1Database, stableId: string, action: CaptionActionRow) {
  if (action.actionType !== 'refresh-stream-captions') throw new MediaWorkflowError(409, 'Command key is already used by another action', true);
  if (action.status !== 'succeeded') {
    const error = parseJson(action.errorJson);
    throw new MediaWorkflowError(typeof error.status === 'number' ? error.status : 409, typeof error.message === 'string' ? error.message : 'Caption Track refresh has not succeeded', true);
  }
  const after = parseJson(action.afterJson);
  const reconciledCommands = Array.isArray(after.reconciledCommands)
    ? after.reconciledCommands.filter(isCaptionCommandReconciliation)
    : [];
  return { state: await readMediaCaptionState(db, stableId), reconciledCommands, recordedOutcome: true };
}

function parseJson(value: string | null): Record<string, any> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isCaptionTrack(value: unknown): value is MediaCaptionTrack {
  if (!value || typeof value !== 'object') return false;
  const track = value as Partial<MediaCaptionTrack>;
  return typeof track.language === 'string'
    && typeof track.label === 'string'
    && (track.origin === 'generated' || track.origin === 'supplied')
    && (track.status === 'ready' || track.status === 'processing' || track.status === 'error');
}

function isCaptionCommandReconciliation(value: unknown): value is CaptionCommandReconciliation {
  if (!value || typeof value !== 'object') return false;
  const reconciliation = value as Partial<CaptionCommandReconciliation>;
  return typeof reconciliation.commandKey === 'string'
    && (reconciliation.outcome === 'succeeded' || reconciliation.outcome === 'failed');
}
