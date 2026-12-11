import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { managedPrivateReadinessReasons } from './mediaAdoption';
import { MediaWorkflowError } from './mediaImageWorkflow';
import {
  AGENT_NOTES_MAX_LENGTH,
  AGENT_NOTES_ORIGINS,
  MEDIA_RECORDED_WITH,
  MEDIA_ROLES,
  type AgentNotesOrigin,
  type MediaRecordedWith,
  type MediaRole,
} from './mediaModel';

type MediaAccessPolicy = 'private' | 'public';
type MediaLifecycleStatus = 'active' | 'retired';
type MediaActionType = 'edit-media-information' | 'restore-media-information';

export interface ManagedMediaInformationAsset {
  stableId: string;
  provider: 'cloudflare-images' | 'cloudflare-stream';
  providerAssetId: string;
  mediaType: 'image' | 'animation' | 'video';
  managementStatus: 'managed';
  accessPolicy: MediaAccessPolicy;
  lifecycleStatus: MediaLifecycleStatus;
  title: string;
  description: string | null;
  sourceNote: string | null;
  originalFilename: string | null;
  contentType: string | null;
  width: number | null;
  height: number | null;
  sizeBytes: number | null;
  providerCreatedAt: string | null;
  providerStatus: string | null;
  containsSpokenInstruction: boolean;
  mediaRole: MediaRole | null;
  recordedWith: MediaRecordedWith | null;
  agentNotes: string | null;
  agentNotesOrigin: AgentNotesOrigin | null;
  catalogueVersion: number;
}

interface MediaInformation {
  title: string;
  description: string | null;
  sourceNote: string | null;
  containsSpokenInstruction: boolean;
  accessPolicy: MediaAccessPolicy;
  lifecycleStatus: MediaLifecycleStatus;
  mediaRole: MediaRole | null;
  recordedWith: MediaRecordedWith | null;
  agentNotes: string | null;
  agentNotesOrigin: AgentNotesOrigin | null;
}

interface AgentNotesInformation {
  agentNotes: string | null;
  agentNotesOrigin: AgentNotesOrigin | null;
}

interface ActionRow {
  id: string;
  commandKey: string;
  mediaAssetStableId: string | null;
  actionType: string;
  status: string;
  beforeJson: string;
  afterJson: string;
  errorJson: string | null;
  createdAt: number;
  completedAt: number | null;
}

interface HistoryActionRow extends ActionRow {
  actorIdentity: string;
}

interface AccessPolicyAdapter {
  setAccessPolicy(providerAssetId: string, accessPolicy: MediaAccessPolicy): Promise<{ requireSignedUrls: boolean }>;
}

type AccessPolicyAdapterFactory = (provider: ManagedMediaInformationAsset['provider']) => AccessPolicyAdapter;

/** What a switch to private needs: the same readiness private adoption checks. */
interface PrivateReadiness {
  signedDeliveryEnabled: boolean;
  providerSigningAvailable: (provider: ManagedMediaInformationAsset['provider']) => boolean;
}

interface CommandContext extends PrivateReadiness {
  db: D1Database;
  actorIdentity: string;
  commandKey: string;
  expectedCatalogueVersion: number;
  accessPolicyAdapter: AccessPolicyAdapterFactory;
  now: () => number;
  uuid: () => string;
}

export async function editManagedMediaInformation(options: {
  db: D1Database;
  actorIdentity: string;
  stableId: string;
  commandKey: string;
  title: string;
  description?: string | null;
  sourceNote?: string | null;
  containsSpokenInstruction?: boolean;
  accessPolicy: MediaAccessPolicy;
  lifecycleStatus: MediaLifecycleStatus;
  /** Omitted keeps the current value; null clears it. */
  mediaRole?: MediaRole | null;
  recordedWith?: MediaRecordedWith | null;
  /** Markdown. Omitted keeps the current notes; null or blank clears them and their origin. */
  agentNotes?: string | null;
  /** Required whenever notes are present after the edit; omitted keeps the current origin. */
  agentNotesOrigin?: AgentNotesOrigin | null;
  expectedCatalogueVersion: number;
  accessPolicyAdapter: AccessPolicyAdapterFactory;
  now?: () => number;
  uuid?: () => string;
} & PrivateReadiness) {
  if (!options.title.trim()) throw new MediaWorkflowError(400, 'An internal title is required');
  const existingAction = await readActionByCommand(options.db, options.commandKey);
  if (existingAction) return replayMediaInformationCommand(options.db, existingAction, 'edit-media-information', options.stableId);
  const before = await requireManagedMediaAsset(options.db, options.stableId);
  assertExpectedVersion(before, options.expectedCatalogueVersion);
  if (options.lifecycleStatus !== before.lifecycleStatus) {
    throw new MediaWorkflowError(400, 'Use the dedicated Media Asset lifecycle action to change retirement state', false);
  }
  const after: MediaInformation = {
    title: options.title.trim(),
    description: optionalText(options.description),
    sourceNote: optionalText(options.sourceNote),
    containsSpokenInstruction: before.provider === 'cloudflare-stream' && before.mediaType === 'video'
      ? options.containsSpokenInstruction ?? before.containsSpokenInstruction
      : false,
    accessPolicy: options.accessPolicy,
    lifecycleStatus: options.lifecycleStatus,
    mediaRole: options.mediaRole === undefined ? before.mediaRole : options.mediaRole,
    recordedWith: options.recordedWith === undefined ? before.recordedWith : options.recordedWith,
    ...editedAgentNotes(before, options),
  };
  return applyMediaInformationCommand({
    ...commandContext(options),
    actionType: 'edit-media-information',
    before,
    after,
  });
}

export async function listManagedMediaActions(db: D1Database, stableId: string) {
  await requireManagedMediaAsset(db, stableId);
  const rows = await db.prepare(`
    SELECT id, command_key AS commandKey, media_asset_stable_id AS mediaAssetStableId,
           action_type AS actionType, actor_identity AS actorIdentity, status,
           before_json AS beforeJson, after_json AS afterJson, error_json AS errorJson,
           created_at AS createdAt, completed_at AS completedAt
    FROM media_action_records
    WHERE media_asset_stable_id = ?
    ORDER BY created_at DESC, id DESC
  `).bind(stableId).all<HistoryActionRow>();
  return {
    actions: (rows.results || []).map((row) => {
      const before = safeMediaInformation(row.beforeJson);
      return {
        id: row.id,
        actionType: row.actionType,
        actorIdentity: row.actorIdentity,
        status: row.status,
        before,
        after: safeMediaInformation(row.afterJson),
        error: safeActionError(row.errorJson),
        createdAt: row.createdAt,
        completedAt: row.completedAt,
        restorable: row.status === 'succeeded'
          && (row.actionType === 'edit-media-information' || row.actionType === 'restore-media-information')
          && typeof before.title === 'string',
      };
    }),
  };
}

export async function restoreManagedMediaInformation(options: {
  db: D1Database;
  actorIdentity: string;
  stableId: string;
  commandKey: string;
  sourceActionId: string;
  expectedCatalogueVersion: number;
  accessPolicyAdapter: AccessPolicyAdapterFactory;
  now?: () => number;
  uuid?: () => string;
} & PrivateReadiness) {
  const existingAction = await readActionByCommand(options.db, options.commandKey);
  if (existingAction) return replayMediaInformationCommand(options.db, existingAction, 'restore-media-information', options.stableId);
  const before = await requireManagedMediaAsset(options.db, options.stableId);
  assertExpectedVersion(before, options.expectedCatalogueVersion);
  const sourceAction = await readActionById(options.db, options.sourceActionId, options.stableId);
  if (!sourceAction
    || sourceAction.status !== 'succeeded'
    || (sourceAction.actionType !== 'edit-media-information' && sourceAction.actionType !== 'restore-media-information')) {
    throw new MediaWorkflowError(400, 'Media Action cannot be restored');
  }
  const earlier = safeMediaInformation(sourceAction.beforeJson);
  if (typeof earlier.title !== 'string' || !earlier.title.trim()) throw new MediaWorkflowError(400, 'Media Action has no restorable information');
  const after: MediaInformation = {
    title: earlier.title.trim(),
    description: typeof earlier.description === 'string' ? earlier.description : earlier.description === null ? null : before.description,
    sourceNote: typeof earlier.sourceNote === 'string' ? earlier.sourceNote : earlier.sourceNote === null ? null : before.sourceNote,
    containsSpokenInstruction: typeof earlier.containsSpokenInstruction === 'boolean' ? earlier.containsSpokenInstruction : before.containsSpokenInstruction,
    accessPolicy: earlier.accessPolicy === 'private' || earlier.accessPolicy === 'public' ? earlier.accessPolicy : before.accessPolicy,
    lifecycleStatus: earlier.lifecycleStatus === 'active' || earlier.lifecycleStatus === 'retired' ? earlier.lifecycleStatus : before.lifecycleStatus,
    mediaRole: isMediaRole(earlier.mediaRole) || earlier.mediaRole === null ? earlier.mediaRole : before.mediaRole,
    recordedWith: isMediaRecordedWith(earlier.recordedWith) || earlier.recordedWith === null ? earlier.recordedWith : before.recordedWith,
    ...restoredAgentNotes(earlier, before),
  };
  if (after.lifecycleStatus === 'active' && before.providerStatus !== 'ready') {
    throw new MediaWorkflowError(409, 'Media Asset provider state is not ready for restoration');
  }
  return applyMediaInformationCommand({
    ...commandContext(options),
    actionType: 'restore-media-information',
    before,
    after,
  });
}

async function applyMediaInformationCommand(options: CommandContext & {
  actionType: MediaActionType;
  before: ManagedMediaInformationAsset;
  after: MediaInformation;
}) {
  const completedAt = options.now();
  const actionId = `media-action:${options.uuid()}`;
  const beforeJson = JSON.stringify(mediaInformationSnapshot(options.before));
  const afterJson = JSON.stringify(options.after);
  const changesProviderAccess = options.before.accessPolicy !== options.after.accessPolicy;

  if (changesProviderAccess && options.after.accessPolicy === 'private') {
    const reasons = await managedPrivateReadinessReasons({ ...options, stableId: options.before.stableId });
    if (reasons.length) throw new MediaWorkflowError(409, reasons.join('; '));
  }

  if (changesProviderAccess) {
    try {
      await insertRequestedAction(options.db, {
        id: actionId,
        commandKey: options.commandKey,
        stableId: options.before.stableId,
        actionType: options.actionType,
        actorIdentity: options.actorIdentity,
        beforeJson,
        afterJson,
        createdAt: completedAt,
      }).run();
    } catch {
      const racedAction = await readActionByCommand(options.db, options.commandKey);
      if (racedAction) return replayMediaInformationCommand(options.db, racedAction, options.actionType, options.before.stableId);
      throw new MediaWorkflowError(500, 'Could not record the Media Asset command', false);
    }
    try {
      await options.accessPolicyAdapter(options.before.provider).setAccessPolicy(options.before.providerAssetId, options.after.accessPolicy);
    } catch (cause) {
      const providerError = cause instanceof MediaProviderRequestError
        ? cause
        : new MediaProviderRequestError('Cloudflare access update is unavailable', 'indeterminate');
      const errorStatus = providerError.outcome === 'failed' ? 502 : 503;
      await recordActionError(options.db, actionId, providerError.outcome, providerError.message, errorStatus, options.now());
      throw new MediaWorkflowError(errorStatus, providerError.message);
    }
  }

  let results;
  try {
    const statements: D1PreparedStatement[] = [];
    if (!changesProviderAccess) {
      statements.push(insertRequestedAction(options.db, {
        id: actionId,
        commandKey: options.commandKey,
        stableId: options.before.stableId,
        actionType: options.actionType,
        actorIdentity: options.actorIdentity,
        beforeJson,
        afterJson,
        createdAt: completedAt,
      }));
    }
    statements.push(updateMediaInformation(options.db, options.before.stableId, options.expectedCatalogueVersion, options.after, completedAt, changesProviderAccess));
    statements.push(options.db.prepare(`
      UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?
    `).bind(afterJson, completedAt, actionId));
    results = await options.db.batch(statements);
  } catch (cause) {
    const racedAction = await readActionByCommand(options.db, options.commandKey);
    if (!changesProviderAccess && racedAction) return replayMediaInformationCommand(options.db, racedAction, options.actionType, options.before.stableId);
    if (changesProviderAccess) {
      await recordActionError(options.db, actionId, 'indeterminate', 'Could not record the confirmed Cloudflare access policy', 503, options.now());
      throw new MediaWorkflowError(503, 'Media Asset access requires reconciliation');
    }
    throw cause;
  }

  const updateIndex = changesProviderAccess ? 0 : 1;
  // D1 includes rows changed by the access-policy projection trigger. Zero
  // still means the uniquely keyed, version-guarded Media Asset update lost
  // its optimistic-lock race; one or more means the parent update succeeded.
  if (!results[updateIndex]?.meta?.changes) {
    const currentAsset = await requireManagedMediaAsset(options.db, options.before.stableId);
    if (changesProviderAccess) {
      await recordActionError(options.db, actionId, 'indeterminate', 'Media Asset changed while Cloudflare access was updating', 503, options.now());
      throw new MediaWorkflowError(503, 'Media Asset access requires reconciliation');
    }
    await recordActionError(options.db, actionId, 'failed', 'Media Asset information changed. Refresh and retry.', 409, options.now());
    throw new MediaWorkflowError(409, 'Media Asset information changed. Refresh and retry.', true, { currentAsset });
  }
  return { asset: await requireManagedMediaAsset(options.db, options.before.stableId), recordedOutcome: false };
}

function commandContext(options: {
  db: D1Database;
  actorIdentity: string;
  commandKey: string;
  expectedCatalogueVersion: number;
  accessPolicyAdapter: AccessPolicyAdapterFactory;
  now?: () => number;
  uuid?: () => string;
} & PrivateReadiness): CommandContext {
  return {
    db: options.db,
    actorIdentity: options.actorIdentity,
    commandKey: options.commandKey,
    expectedCatalogueVersion: options.expectedCatalogueVersion,
    accessPolicyAdapter: options.accessPolicyAdapter,
    signedDeliveryEnabled: options.signedDeliveryEnabled,
    providerSigningAvailable: options.providerSigningAvailable,
    now: options.now || (() => Math.floor(Date.now() / 1000)),
    uuid: options.uuid || (() => crypto.randomUUID()),
  };
}

function insertRequestedAction(db: D1Database, action: {
  id: string;
  commandKey: string;
  stableId: string;
  actionType: MediaActionType;
  actorIdentity: string;
  beforeJson: string;
  afterJson: string;
  createdAt: number;
}) {
  return db.prepare(`
    INSERT INTO media_action_records (
      id, command_key, media_asset_stable_id, action_type, actor_identity,
      status, before_json, after_json, created_at
    ) VALUES (?, ?, ?, ?, ?, 'requested', ?, ?, ?)
  `).bind(action.id, action.commandKey, action.stableId, action.actionType, action.actorIdentity, action.beforeJson, action.afterJson, action.createdAt);
}

function updateMediaInformation(
  db: D1Database,
  stableId: string,
  expectedCatalogueVersion: number,
  information: MediaInformation,
  completedAt: number,
  confirmedProviderAccess: boolean,
) {
  const providerMetadataUpdate = confirmedProviderAccess
    ? `provider_metadata_json = json_set(provider_metadata_json, '$.requireSignedURLs', ?),`
    : '';
  const values = [
    information.title,
    information.description,
    information.sourceNote,
    information.containsSpokenInstruction ? 1 : 0,
    information.accessPolicy,
    information.lifecycleStatus,
    information.mediaRole,
    information.recordedWith,
    information.agentNotes,
    information.agentNotesOrigin,
    ...(confirmedProviderAccess ? [information.accessPolicy === 'private' ? 1 : 0] : []),
    completedAt,
    stableId,
    expectedCatalogueVersion,
  ];
  return db.prepare(`
    UPDATE media_assets
    SET title = ?, description = ?, source_note = ?, contains_spoken_instruction = ?,
        access_policy = ?, lifecycle_status = ?,
        media_role = ?, recorded_with = ?, agent_notes = ?, agent_notes_origin = ?, ${providerMetadataUpdate}
        catalogue_version = catalogue_version + 1, updated_at = ?
    WHERE stable_id = ? AND management_status = 'managed' AND catalogue_version = ?
  `).bind(...values);
}

async function recordActionError(
  db: D1Database,
  actionId: string,
  status: 'failed' | 'indeterminate',
  message: string,
  errorStatus: number,
  completedAt: number,
) {
  await db.prepare(`
    UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?
  `).bind(status, JSON.stringify({ message, status: errorStatus }), completedAt, actionId).run();
}

function assertExpectedVersion(asset: ManagedMediaInformationAsset, expectedCatalogueVersion: number) {
  if (asset.catalogueVersion !== expectedCatalogueVersion) {
    throw new MediaWorkflowError(409, 'Media Asset information changed. Refresh and retry.', true, { currentAsset: asset });
  }
}

async function requireManagedMediaAsset(db: D1Database, stableId: string): Promise<ManagedMediaInformationAsset> {
  const row = await db.prepare(`
    SELECT stable_id AS stableId, provider, provider_asset_id AS providerAssetId,
           media_type AS mediaType, management_status AS managementStatus,
           access_policy AS accessPolicy, lifecycle_status AS lifecycleStatus,
           title, description, source_note AS sourceNote, original_filename AS originalFilename,
           content_type AS contentType, width, height, size_bytes AS sizeBytes,
           provider_created_at AS providerCreatedAt, provider_status AS providerStatus,
           contains_spoken_instruction AS containsSpokenInstruction,
           media_role AS mediaRole, recorded_with AS recordedWith,
           agent_notes AS agentNotes, agent_notes_origin AS agentNotesOrigin,
           catalogue_version AS catalogueVersion
    FROM media_assets WHERE stable_id = ? AND management_status = 'managed' LIMIT 1
  `).bind(stableId).first<Omit<ManagedMediaInformationAsset, 'containsSpokenInstruction'> & { containsSpokenInstruction: number }>();
  if (!row) throw new MediaWorkflowError(404, 'Managed Media Asset not found');
  return { ...row, containsSpokenInstruction: row.containsSpokenInstruction === 1 };
}

async function readActionByCommand(db: D1Database, commandKey: string) {
  return db.prepare(`
    SELECT id, command_key AS commandKey, media_asset_stable_id AS mediaAssetStableId,
           action_type AS actionType, status, before_json AS beforeJson,
           after_json AS afterJson, error_json AS errorJson,
           created_at AS createdAt, completed_at AS completedAt
    FROM media_action_records WHERE command_key = ? LIMIT 1
  `).bind(commandKey).first<ActionRow>();
}

async function readActionById(db: D1Database, id: string, stableId: string) {
  return db.prepare(`
    SELECT id, command_key AS commandKey, media_asset_stable_id AS mediaAssetStableId,
           action_type AS actionType, status, before_json AS beforeJson,
           after_json AS afterJson, error_json AS errorJson,
           created_at AS createdAt, completed_at AS completedAt
    FROM media_action_records WHERE id = ? AND media_asset_stable_id = ? LIMIT 1
  `).bind(id, stableId).first<ActionRow>();
}

async function replayMediaInformationCommand(db: D1Database, action: ActionRow, expectedActionType: MediaActionType, expectedStableId: string) {
  if (action.actionType !== expectedActionType || action.mediaAssetStableId !== expectedStableId) {
    throw new MediaWorkflowError(409, 'Command key is already used by another action');
  }
  if (action.status === 'failed') throw recordedActionError(action, 400);
  if (action.status !== 'succeeded') throw new MediaWorkflowError(409, 'The recorded media command requires reconciliation');
  return { asset: await requireManagedMediaAsset(db, action.mediaAssetStableId || ''), recordedOutcome: true };
}

function mediaInformationSnapshot(asset: ManagedMediaInformationAsset): MediaInformation {
  return {
    title: asset.title,
    description: asset.description,
    sourceNote: asset.sourceNote,
    containsSpokenInstruction: asset.containsSpokenInstruction,
    accessPolicy: asset.accessPolicy,
    lifecycleStatus: asset.lifecycleStatus,
    mediaRole: asset.mediaRole,
    recordedWith: asset.recordedWith,
    agentNotes: asset.agentNotes,
    agentNotesOrigin: asset.agentNotesOrigin,
  };
}

function safeMediaInformation(value: string) {
  const parsed = parseObject(value);
  if (!parsed) return {};
  const safe: Record<string, string | boolean | null> = {};
  if (typeof parsed.title === 'string') safe.title = parsed.title;
  if (typeof parsed.description === 'string' || parsed.description === null) safe.description = parsed.description;
  if (typeof parsed.sourceNote === 'string' || parsed.sourceNote === null) safe.sourceNote = parsed.sourceNote;
  if (typeof parsed.containsSpokenInstruction === 'boolean') safe.containsSpokenInstruction = parsed.containsSpokenInstruction;
  if (parsed.accessPolicy === 'private' || parsed.accessPolicy === 'public') safe.accessPolicy = parsed.accessPolicy;
  if (parsed.lifecycleStatus === 'active' || parsed.lifecycleStatus === 'retired') safe.lifecycleStatus = parsed.lifecycleStatus;
  if (isMediaRole(parsed.mediaRole) || parsed.mediaRole === null) safe.mediaRole = parsed.mediaRole;
  if (isMediaRecordedWith(parsed.recordedWith) || parsed.recordedWith === null) safe.recordedWith = parsed.recordedWith;
  if (typeof parsed.agentNotes === 'string' || parsed.agentNotes === null) safe.agentNotes = parsed.agentNotes;
  if (isAgentNotesOrigin(parsed.agentNotesOrigin) || parsed.agentNotesOrigin === null) safe.agentNotesOrigin = parsed.agentNotesOrigin;
  // Written by supersede actions (mediaLifecycle), never by an edit; shown in history, never restored.
  if (typeof parsed.supersededByStableId === 'string' || parsed.supersededByStableId === null) safe.supersededByStableId = parsed.supersededByStableId;
  return safe;
}

/**
 * Notes and their origin move together: clearing the notes clears the origin,
 * and notes can never be stored without saying whether a person reviewed them.
 */
function editedAgentNotes(
  before: AgentNotesInformation,
  options: { agentNotes?: string | null; agentNotesOrigin?: AgentNotesOrigin | null },
): AgentNotesInformation {
  const agentNotes = options.agentNotes === undefined ? before.agentNotes : optionalText(options.agentNotes);
  if (agentNotes === null) return { agentNotes: null, agentNotesOrigin: null };
  if (agentNotes.length > AGENT_NOTES_MAX_LENGTH) throw new MediaWorkflowError(400, 'Agent notes are too long');
  const agentNotesOrigin = options.agentNotesOrigin === undefined ? before.agentNotesOrigin : options.agentNotesOrigin;
  if (!agentNotesOrigin) throw new MediaWorkflowError(400, 'Agent notes need an origin: generated or reviewed');
  return { agentNotes, agentNotesOrigin };
}

function restoredAgentNotes(earlier: Record<string, unknown>, before: AgentNotesInformation): AgentNotesInformation {
  if (earlier.agentNotes === null) return { agentNotes: null, agentNotesOrigin: null };
  if (typeof earlier.agentNotes !== 'string' || !earlier.agentNotes.trim()) return { agentNotes: before.agentNotes, agentNotesOrigin: before.agentNotesOrigin };
  // A snapshot that carries notes without a usable origin is treated as unreviewed.
  const agentNotesOrigin = isAgentNotesOrigin(earlier.agentNotesOrigin) ? earlier.agentNotesOrigin : 'generated';
  return { agentNotes: earlier.agentNotes.trim(), agentNotesOrigin };
}

function isMediaRole(value: unknown): value is MediaRole {
  return typeof value === 'string' && (MEDIA_ROLES as readonly string[]).includes(value);
}

function isMediaRecordedWith(value: unknown): value is MediaRecordedWith {
  return typeof value === 'string' && (MEDIA_RECORDED_WITH as readonly string[]).includes(value);
}

function isAgentNotesOrigin(value: unknown): value is AgentNotesOrigin {
  return typeof value === 'string' && (AGENT_NOTES_ORIGINS as readonly string[]).includes(value);
}

function safeActionError(value: string | null) {
  const parsed = parseObject(value);
  if (!parsed) return null;
  return {
    message: typeof parsed.message === 'string' ? parsed.message : 'Media Action failed',
    status: typeof parsed.status === 'number' ? parsed.status : undefined,
  };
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
