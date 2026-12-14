import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { MediaWorkflowError } from './mediaImageWorkflow';

export type MediaReferenceClass =
  | 'published-exercise-media'
  | 'published-thumbnail'
  | 'published-anatomy-poster'
  | 'historical-prescription'
  | 'staged-exercise-media'
  | 'draft-exercise-media'
  | 'draft-prescription'
  | 'migration-evidence'
  | 'exercise-media-url'
  | 'plan-demo-url';

export interface MediaAssetReference {
  class: MediaReferenceClass;
  count: number;
  labels: string[];
}

export const localMediaAssetReferenceSchema = z.object({
  class: z.enum(['staged-exercise-media', 'draft-exercise-media', 'draft-prescription']),
  count: z.number().int().positive(),
  labels: z.array(z.string().trim().min(1)).max(100),
}).strict();

export interface MediaProviderLifecycleFacts {
  providerAssetId?: string;
  exists: boolean;
  private: boolean;
  ready: boolean;
  scheduledDeletionAt: string | null;
}

export interface MediaDeletionSafetyInput {
  managementStatus: string;
  everPublishedAt: number | null;
  references: MediaAssetReference[];
  provider: MediaProviderLifecycleFacts;
}

export const HISTORICAL_PUBLICATION_WARNING = 'Media Asset was previously published. No current plan or Exercise references it, but deleting it is irreversible for any copy of that history kept outside production.';

/**
 * Publication history alone no longer blocks deletion (ADR 0037). Production
 * keeps only each client's current plan, so once the `historical-prescription`
 * scan finds nothing there is no historical delivery left to preserve. The
 * history is surfaced as a warning that the delete command must acknowledge.
 */
export function deletionEligibility(input: MediaDeletionSafetyInput) {
  const blockers: string[] = [];
  const warnings: string[] = [];
  if (input.managementStatus !== 'managed') blockers.push('Only Managed Media Assets can be permanently deleted');
  if (input.everPublishedAt !== null) warnings.push(HISTORICAL_PUBLICATION_WARNING);
  for (const reference of input.references) {
    if (reference.count > 0) blockers.push(`${reference.class}: ${reference.count} known reference${reference.count === 1 ? '' : 's'}`);
  }
  if (!input.provider.exists) blockers.push('Provider asset could not be confirmed');
  if (input.provider.scheduledDeletionAt !== null) blockers.push('Provider-scheduled deletion is enabled');
  return {
    eligible: blockers.length === 0,
    blockers,
    warnings,
    requiresHistoricalPublicationAcknowledgement: input.everPublishedAt !== null,
  };
}

export function mediaAssetReferencesInJson(value: unknown, stableId: string): number {
  if (Array.isArray(value)) return value.reduce((total, item) => total + mediaAssetReferencesInJson(item, stableId), 0);
  if (!value || typeof value !== 'object') return 0;
  return Object.entries(value as Record<string, unknown>).reduce((total, [key, item]) => (
    total + (key === 'mediaAssetStableId' && item === stableId ? 1 : mediaAssetReferencesInJson(item, stableId))
  ), 0);
}

/**
 * Count string values anywhere in a plan that contain this provider asset id.
 * Clients render raw demo URLs, so a managed asset can be live by URL alone.
 * The deletion claim re-checks the same predicate in SQL with `instr`.
 */
export function providerAssetIdMentionsInJson(value: unknown, providerAssetId: string): number {
  if (typeof value === 'string') return value.includes(providerAssetId) ? 1 : 0;
  if (Array.isArray(value)) return value.reduce<number>((total, item) => total + providerAssetIdMentionsInJson(item, providerAssetId), 0);
  if (!value || typeof value !== 'object') return 0;
  return Object.values(value as Record<string, unknown>).reduce<number>((total, item) => total + providerAssetIdMentionsInJson(item, providerAssetId), 0);
}

export function replaceMediaIdentityInComposition<T extends {
  mediaAssetStableId: string | null;
  url: string;
  mediaType: string;
  thumbnail: { mediaAssetStableId: string | null; timeSeconds: number | null } | null;
}>(composition: T[], replacement: { oldStableId: string; newStableId: string; newUrl: string; newMediaType: string }): T[] {
  return composition.map((media) => {
    const replacesMedia = media.mediaAssetStableId === replacement.oldStableId;
    const replacesThumbnail = media.thumbnail?.mediaAssetStableId === replacement.oldStableId;
    return {
      ...media,
      ...(replacesMedia ? {
        mediaAssetStableId: replacement.newStableId,
        url: replacement.newUrl,
        mediaType: replacement.newMediaType,
      } : {}),
      ...(replacesThumbnail ? { thumbnail: { mediaAssetStableId: replacement.newStableId, timeSeconds: null } } : {}),
    };
  });
}

export const UNKNOWN_EXTERNAL_CONSUMER_WARNING = 'Unknown external consumers cannot be disproven. Permanent deletion may break links outside Coach OS.';

export interface MediaLifecycleProviderAdapter {
  inspectAsset(providerAssetId: string): Promise<MediaProviderLifecycleFacts>;
  deleteAsset(providerAssetId: string): Promise<void>;
}

export interface MediaDeletionInspection {
  asset: {
    stableId: string;
    provider: string;
    providerAssetId: string;
    managementStatus: string;
    lifecycleStatus: string;
    everPublishedAt: number | null;
    catalogueVersion: number;
  };
  references: MediaAssetReference[];
  provider: MediaProviderLifecycleFacts;
  eligibility: ReturnType<typeof deletionEligibility>;
  warning: typeof UNKNOWN_EXTERNAL_CONSUMER_WARNING;
  inspectedAt: number;
}

/**
 * Lists everything that still points at a Managed Media Asset: identity
 * references, raw delivery URLs in Exercise Media and plans, migration
 * evidence, and the provider's own facts. A provider 404 is a blocker, not a crash.
 */
export async function inspectMediaAssetDeletion(options: {
  db: D1Database;
  stableId: string;
  localReferences?: MediaAssetReference[];
  providerAdapter: (provider: string) => MediaLifecycleProviderAdapter;
  now?: number;
}): Promise<MediaDeletionInspection> {
  const asset = await requireLifecycleAsset(options.db, options.stableId);
  const [exercise, thumbnail, anatomyPoster, migration, rawExerciseMedia, plans, provider] = await Promise.all([
    referenceCount(options.db, `
      SELECT COUNT(*) AS count FROM exercise_media_details
      WHERE media_asset_id = ?
    `, asset.id, 'published-exercise-media'),
    referenceCount(options.db, `
      SELECT COUNT(*) AS count FROM exercise_media_details
      WHERE thumbnail_media_asset_id = ?
    `, asset.id, 'published-thumbnail'),
    referenceCount(options.db, `
      SELECT COUNT(*) AS count FROM exercise_anatomy_demos
      WHERE poster_media_asset_id = ?
    `, asset.id, 'published-anatomy-poster').catch((error) => {
      if (/no such table:\s*exercise_anatomy_demos\b/i.test(error instanceof Error ? error.message : String(error))) {
        return { class: 'published-anatomy-poster' as const, count: 0, labels: [] };
      }
      throw error;
    }),
    referenceCount(options.db, `
      SELECT COUNT(*) AS count FROM media_migration_evidence
      WHERE media_asset_id = ?
    `, asset.id, 'migration-evidence'),
    options.db.prepare(`
      SELECT e.name FROM exercise_media em JOIN exercises e ON e.id = em.exercise_id
      WHERE instr(em.url, ?) > 0
    `).bind(asset.providerAssetId).all<{ name: string }>(),
    options.db.prepare('SELECT email, data FROM client_plans').all<{ email: string; data: string }>(),
    inspectProviderSafely(options.providerAdapter(asset.provider), asset.providerAssetId),
  ]);
  const historicalLabels: string[] = [];
  let historicalCount = 0;
  const rawUrlLabels: string[] = [];
  let rawUrlCount = 0;
  for (const plan of plans.results) {
    try {
      const data = JSON.parse(plan.data);
      const count = mediaAssetReferencesInJson(data, asset.stableId);
      if (count) {
        historicalCount += count;
        historicalLabels.push(plan.email);
      }
      const mentions = providerAssetIdMentionsInJson(data, asset.providerAssetId);
      if (mentions) {
        rawUrlCount += mentions;
        rawUrlLabels.push(plan.email);
      }
    } catch {}
  }
  const exerciseMediaRows = rawExerciseMedia.results || [];
  const references = [
    exercise,
    thumbnail,
    anatomyPoster,
    { class: 'historical-prescription' as const, count: historicalCount, labels: historicalLabels },
    migration,
    { class: 'exercise-media-url' as const, count: exerciseMediaRows.length, labels: Array.from(new Set(exerciseMediaRows.map((row) => row.name))) },
    { class: 'plan-demo-url' as const, count: rawUrlCount, labels: rawUrlLabels },
    ...(options.localReferences || []),
  ].filter((reference) => reference.count > 0);
  const publicAsset = {
    stableId: asset.stableId,
    provider: asset.provider,
    providerAssetId: asset.providerAssetId,
    managementStatus: asset.managementStatus,
    lifecycleStatus: asset.lifecycleStatus,
    everPublishedAt: asset.everPublishedAt,
    catalogueVersion: asset.catalogueVersion,
  };
  return {
    asset: publicAsset,
    references,
    provider,
    eligibility: deletionEligibility({ managementStatus: asset.managementStatus, everPublishedAt: asset.everPublishedAt, references, provider }),
    warning: UNKNOWN_EXTERNAL_CONSUMER_WARNING,
    inspectedAt: options.now ?? Math.floor(Date.now() / 1000),
  };
}

export async function retireManagedMediaAsset(options: {
  db: D1Database;
  stableId: string;
  commandKey: string;
  actorIdentity: string;
  expectedCatalogueVersion: number;
}) {
  const replay = await completedAction(options.db, options.commandKey, 'retire-media-asset', options.stableId);
  if (replay) return { asset: await requireLifecycleAssetPublic(options.db, options.stableId), recordedOutcome: true };
  const asset = await requireLifecycleAsset(options.db, options.stableId);
  if (asset.managementStatus !== 'managed') throw new MediaWorkflowError(409, 'Only Managed Media Assets can be retired', false);
  if (asset.catalogueVersion !== options.expectedCatalogueVersion) throw new MediaWorkflowError(409, 'Media Asset information changed. Refresh and retry.', false);
  const actionId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const after = { lifecycleStatus: 'retired', catalogueVersion: asset.catalogueVersion + (asset.lifecycleStatus === 'retired' ? 0 : 1) };
  await options.db.batch([
    options.db.prepare(`INSERT INTO media_action_records (id, command_key, media_asset_stable_id, action_type, actor_identity, status, before_json, after_json, created_at, completed_at) VALUES (?, ?, ?, 'retire-media-asset', ?, 'succeeded', ?, ?, ?, ?)`)
      .bind(actionId, options.commandKey, options.stableId, options.actorIdentity, JSON.stringify({ lifecycleStatus: asset.lifecycleStatus, catalogueVersion: asset.catalogueVersion }), JSON.stringify(after), now, now),
    options.db.prepare(`UPDATE media_assets SET lifecycle_status = 'retired', catalogue_version = catalogue_version + CASE WHEN lifecycle_status = 'retired' THEN 0 ELSE 1 END, updated_at = ? WHERE id = ?`).bind(now, asset.id),
  ]);
  return { asset: await requireLifecycleAssetPublic(options.db, options.stableId), recordedOutcome: false };
}

/**
 * Records that a newer Managed Media Asset replaces this one (ADR 0025). The
 * link lives on the asset being replaced, so re-uploads stay auditable and the
 * catalogue can hide superseded assets by default. Retirement is separate: the
 * replace flow supersedes first and retires only once no association still
 * points at the old asset.
 */
export async function supersedeManagedMediaAsset(options: {
  db: D1Database;
  stableId: string;
  commandKey: string;
  actorIdentity: string;
  expectedCatalogueVersion: number;
  supersededByStableId: string;
}) {
  const replay = await completedAction(options.db, options.commandKey, 'supersede-media-asset', options.stableId);
  if (replay) return { asset: await requireLifecycleAssetPublic(options.db, options.stableId), recordedOutcome: true };
  if (options.supersededByStableId === options.stableId) throw new MediaWorkflowError(400, 'A Media Asset cannot supersede itself', false);
  const asset = await requireLifecycleAsset(options.db, options.stableId);
  if (asset.managementStatus !== 'managed') throw new MediaWorkflowError(409, 'Only Managed Media Assets can be superseded', false);
  if (asset.catalogueVersion !== options.expectedCatalogueVersion) throw new MediaWorkflowError(409, 'Media Asset information changed. Refresh and retry.', false);
  const successor = await requireLifecycleAsset(options.db, options.supersededByStableId);
  if (successor.managementStatus !== 'managed') throw new MediaWorkflowError(409, 'Only a Managed Media Asset can supersede another', false);
  if (successor.supersededByStableId === asset.stableId) throw new MediaWorkflowError(400, 'Media Assets cannot supersede each other', false);
  const actionId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const before = { supersededByStableId: asset.supersededByStableId, catalogueVersion: asset.catalogueVersion };
  const after = { supersededByStableId: successor.stableId, catalogueVersion: asset.catalogueVersion + 1 };
  await options.db.batch([
    options.db.prepare(`INSERT INTO media_action_records (id, command_key, media_asset_stable_id, action_type, actor_identity, status, before_json, after_json, created_at, completed_at) VALUES (?, ?, ?, 'supersede-media-asset', ?, 'succeeded', ?, ?, ?, ?)`)
      .bind(actionId, options.commandKey, options.stableId, options.actorIdentity, JSON.stringify(before), JSON.stringify(after), now, now),
    options.db.prepare(`UPDATE media_assets SET superseded_by_media_asset_id = ?, catalogue_version = catalogue_version + 1, updated_at = ? WHERE id = ?`).bind(successor.id, now, asset.id),
  ]);
  return { asset: await requireLifecycleAssetPublic(options.db, options.stableId), recordedOutcome: false };
}

export async function permanentlyDeleteManagedMediaAsset(options: {
  db: D1Database;
  stableId: string;
  commandKey: string;
  actorIdentity: string;
  confirmedStableId: string;
  acknowledgedExternalConsumers: boolean;
  acknowledgedHistoricalPublication?: boolean;
  localReferences?: MediaAssetReference[];
  providerAdapter: (provider: string) => MediaLifecycleProviderAdapter;
}) {
  const replay = await completedAction(options.db, options.commandKey, 'delete-media-asset', options.stableId);
  if (replay) return { deleted: true, stableId: options.stableId, recordedOutcome: true };
  if (options.confirmedStableId !== options.stableId || !options.acknowledgedExternalConsumers) {
    throw new MediaWorkflowError(400, 'Permanent deletion requires the exact Media Asset identity and external-consumer acknowledgement', false);
  }
  const inspection = await inspectMediaAssetDeletion(options);
  if (!inspection.eligibility.eligible) {
    throw new MediaWorkflowError(409, 'Media Asset is not eligible for permanent deletion', false, { inspection });
  }
  if (inspection.eligibility.requiresHistoricalPublicationAcknowledgement && options.acknowledgedHistoricalPublication !== true) {
    throw new MediaWorkflowError(400, 'Media Asset was previously published. Permanent deletion requires historical-publication acknowledgement.', false, { inspection });
  }
  const actionId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  // The inspection is advisory. This single write acquires the durable fence
  // against the authoritative references at commit time, before provider deletion.
  // Reading its fence view requires migration 0018 before destructive provider I/O;
  // a code rollout without the publication triggers must fail closed.
  const claim = await options.db.prepare(`
    INSERT INTO media_action_records (id, command_key, media_asset_stable_id, action_type, actor_identity, status, before_json, created_at)
    SELECT ?, ?, asset.stable_id, 'delete-media-asset', ?, 'requested', ?, ?
    FROM media_assets AS asset
    WHERE asset.stable_id = ?
      AND asset.management_status = 'managed'
      AND asset.catalogue_version = ?
      AND asset.provider = ? AND asset.provider_asset_id = ?
      AND (asset.ever_published_at IS NULL OR ? = 1)
      AND NOT EXISTS (
        SELECT 1 FROM media_asset_publication_fences AS fence
        WHERE fence.stable_id = asset.stable_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM exercise_media_details
        WHERE media_asset_id = asset.id OR thumbnail_media_asset_id = asset.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM exercise_anatomy_demos
        WHERE poster_media_asset_id = asset.id
      )
      AND NOT EXISTS (SELECT 1 FROM media_migration_evidence WHERE media_asset_id = asset.id)
      AND NOT EXISTS (SELECT 1 FROM client_plans WHERE NOT json_valid(data))
      AND NOT EXISTS (
        SELECT 1 FROM client_plans, json_tree(CASE WHEN json_valid(client_plans.data) THEN client_plans.data ELSE '{}' END) AS reference
        WHERE reference.key = 'mediaAssetStableId' AND reference.atom = asset.stable_id
      )
      AND NOT EXISTS (SELECT 1 FROM exercise_media WHERE instr(url, asset.provider_asset_id) > 0)
      AND NOT EXISTS (
        SELECT 1 FROM client_plans, json_tree(CASE WHEN json_valid(client_plans.data) THEN client_plans.data ELSE '{}' END) AS reference
        WHERE reference.type = 'text' AND instr(reference.atom, asset.provider_asset_id) > 0
      )
  `).bind(actionId, options.commandKey, options.actorIdentity, JSON.stringify(inspection), now,
    options.stableId, inspection.asset.catalogueVersion, inspection.asset.provider, inspection.asset.providerAssetId,
    options.acknowledgedHistoricalPublication === true ? 1 : 0).run();
  if (claim.meta.changes !== 1) {
    throw new MediaWorkflowError(409, 'Media Asset references or deletion state changed. Inspect before retrying.', true);
  }
  try {
    await options.providerAdapter(inspection.asset.provider).deleteAsset(inspection.asset.providerAssetId);
  } catch (cause) {
    // A 404 means the provider no longer has the asset, so cleanup goes ahead.
    // Any other 4xx is a definitive refusal: nothing was deleted and the claim is
    // released. 5xx and network errors stay fenced until inspected recovery.
    const definitive = cause instanceof MediaProviderRequestError && cause.outcome === 'failed';
    if (!definitive || cause.status !== 404) {
      if (definitive) {
        await recordFailedDeletion(options.db, actionId, cause);
        throw new MediaWorkflowError(502, `${cause.message}. Nothing was deleted.`, true);
      }
      await recordIndeterminateDeletion(options.db, actionId, cause, false);
      throw new MediaWorkflowError(503, 'Provider deletion outcome is unknown. Inspect before retrying.', true);
    }
  }
  try {
    await finishManagedDeletion(options.db, options.stableId, actionId, { deleted: true });
  } catch (cause) {
    await recordIndeterminateDeletion(options.db, actionId, cause, true);
    throw new MediaWorkflowError(503, 'Provider deletion completed but catalogue cleanup could not be confirmed. Inspect before retrying.', true);
  }
  return { deleted: true, stableId: options.stableId, recordedOutcome: false };
}

/**
 * Inspected recovery for a managed deletion left 'indeterminate' (migration
 * 0018 keeps it fenced until this runs). If the provider no longer has the
 * asset, catalogue cleanup finishes and the action succeeds. If the provider
 * still has it and never confirmed a deletion, the action becomes 'failed',
 * which releases the fence so the asset can be published or deleted again.
 * Served by POST /api/admin/media/assets/:stableId/deletion-recoveries.
 */
export async function recoverManagedMediaAssetDeletion(options: {
  db: D1Database;
  stableId: string;
  providerAdapter: (provider: string) => MediaLifecycleProviderAdapter;
}) {
  const action = await options.db.prepare(`
    SELECT id, after_json AS afterJson FROM media_action_records
    WHERE action_type = 'delete-media-asset' AND media_asset_stable_id = ? AND status = 'indeterminate'
    ORDER BY created_at DESC LIMIT 1
  `).bind(options.stableId).first<{ id: string; afterJson: string | null }>();
  if (!action) throw new MediaWorkflowError(404, 'No indeterminate deletion to recover for this Media Asset', false);
  const asset = await requireLifecycleAsset(options.db, options.stableId);
  const provider = await inspectProviderSafely(options.providerAdapter(asset.provider), asset.providerAssetId);
  if (!provider.exists) {
    await finishManagedDeletion(options.db, options.stableId, action.id, { deleted: true, recovered: true });
    return { stableId: options.stableId, outcome: 'succeeded' as const };
  }
  if ((JSON.parse(action.afterJson || '{}') as { providerDeletionConfirmed?: unknown }).providerDeletionConfirmed === true) {
    throw new MediaWorkflowError(409, 'Provider confirmed the deletion but still lists the asset. Retry recovery later.', false);
  }
  await options.db.prepare(`UPDATE media_action_records SET status = 'failed', after_json = ?, completed_at = ? WHERE id = ? AND status = 'indeterminate'`)
    .bind(JSON.stringify({ providerDeletionConfirmed: false, recovered: true }), Math.floor(Date.now() / 1000), action.id).run();
  return { stableId: options.stableId, outcome: 'failed' as const };
}

async function finishManagedDeletion(db: D1Database, stableId: string, actionId: string, after: Record<string, boolean>) {
  await db.batch([
    db.prepare('DELETE FROM media_caption_tracks WHERE media_asset_id = (SELECT id FROM media_assets WHERE stable_id = ?)').bind(stableId),
    db.prepare('DELETE FROM media_assets WHERE stable_id = ?').bind(stableId),
    db.prepare(`UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?`).bind(JSON.stringify(after), Math.floor(Date.now() / 1000), actionId),
  ]);
}

/** The provider refused the delete, so nothing was deleted and the claim can be released. */
async function recordFailedDeletion(db: D1Database, actionId: string, cause: Error) {
  try {
    await db.prepare(`UPDATE media_action_records SET status = 'failed', after_json = ?, error_json = ?, completed_at = ? WHERE id = ? AND status = 'requested'`)
      .bind(JSON.stringify({ providerDeletionConfirmed: false }), JSON.stringify({ message: cause.message }), Math.floor(Date.now() / 1000), actionId).run();
  } catch {
    // If D1 is unavailable the requested record keeps fencing publication, which is safe.
  }
}

async function recordIndeterminateDeletion(db: D1Database, actionId: string, cause: unknown, providerDeletionConfirmed: boolean) {
  try {
    await db.prepare(`UPDATE media_action_records SET status = 'indeterminate', after_json = ?, error_json = ?, completed_at = ? WHERE id = ? AND status != 'succeeded'`)
      .bind(JSON.stringify({ providerDeletionConfirmed, catalogueCleanupConfirmed: false }),
        JSON.stringify({ message: cause instanceof Error ? cause.message : 'Deletion outcome is unknown' }), Math.floor(Date.now() / 1000), actionId).run();
  } catch {
    // The durable requested record still fences publication if D1 is unavailable.
    // Never release a claim after provider I/O: only inspected recovery can do so.
  }
}

async function referenceCount(db: D1Database, sql: string, id: number, referenceClass: MediaReferenceClass): Promise<MediaAssetReference> {
  const row = await db.prepare(sql).bind(id).first<{ count: number }>();
  return { class: referenceClass, count: Number(row?.count || 0), labels: [] };
}

async function completedAction(db: D1Database, commandKey: string, actionType: string, stableId: string) {
  const action = await db.prepare(`SELECT action_type AS actionType, media_asset_stable_id AS stableId, status FROM media_action_records WHERE command_key = ? LIMIT 1`)
    .bind(commandKey).first<{ actionType: string; stableId: string | null; status: string }>();
  if (!action) return false;
  if (action.actionType !== actionType || action.stableId !== stableId) throw new MediaWorkflowError(409, 'Command key is already used by another action', true);
  if (action.status !== 'succeeded') throw new MediaWorkflowError(409, 'Prior command outcome requires inspection before retrying', true);
  return true;
}

async function requireLifecycleAsset(db: D1Database, stableId: string) {
  const asset = await db.prepare(`
    SELECT id, stable_id AS stableId, provider, provider_asset_id AS providerAssetId,
           management_status AS managementStatus, lifecycle_status AS lifecycleStatus,
           ever_published_at AS everPublishedAt, catalogue_version AS catalogueVersion,
           (SELECT successor.stable_id FROM media_assets AS successor WHERE successor.id = media_assets.superseded_by_media_asset_id) AS supersededByStableId
    FROM media_assets WHERE stable_id = ? LIMIT 1
  `).bind(stableId).first<{
    id: number; stableId: string; provider: string; providerAssetId: string;
    managementStatus: string; lifecycleStatus: string; everPublishedAt: number | null; catalogueVersion: number;
    supersededByStableId: string | null;
  }>();
  if (!asset) throw new MediaWorkflowError(404, 'Managed Media Asset not found', false);
  return asset;
}

async function requireLifecycleAssetPublic(db: D1Database, stableId: string) {
  const { id: _id, ...asset } = await requireLifecycleAsset(db, stableId);
  return asset;
}

// ---------------------------------------------------------------------------
// Discovered provider assets (ADR 0037)
//
// A Discovered Media Asset that was never adopted has no `media_assets` row, so
// nothing above can reach it, yet it still costs storage and clutters the
// catalogue. Production may delete it only after a fresh scan proves nothing
// still points at the provider id: no catalogue row, no Exercise Media URL, no
// legacy demo projection, no migration evidence, no pending reservation, and no
// raw delivery URL inside any current client plan.
// ---------------------------------------------------------------------------

/**
 * Reservations in these states never claim their provider id again: a verified
 * one became a catalogue row (checked on its own), and an abandoned or
 * dismissed one is closed (#507). `failed` and `indeterminate` still block:
 * Media Reconciliation retries both and can still finalize them, until it
 * abandons them after `abandon_after`. Listing the finished states, rather
 * than the live ones, keeps any future state blocking until someone decides.
 */
const FINISHED_RESERVATION_STATUSES = "'verified', 'abandoned', 'dismissed'";

export type MediaProviderName = 'cloudflare-images' | 'cloudflare-stream';

export type DiscoveredReferenceClass =
  | 'catalogue-row'
  | 'exercise-media-url'
  | 'exercise-default-demo'
  | 'migration-evidence'
  | 'upload-reservation'
  | 'plan-demo-url'
  | 'client-submission'
  | 'coach-reply'
  | MediaReferenceClass;

export interface DiscoveredAssetReference {
  class: DiscoveredReferenceClass;
  count: number;
  labels: string[];
}

export type DeliveryUrlParser = (value: string) => { provider: string; providerAssetId: string } | null;

export function discoveredAssetStableId(provider: MediaProviderName, providerAssetId: string) {
  return `media-asset:${provider}:${providerAssetId}`;
}

export function discoveredDeletionEligibility(input: { references: DiscoveredAssetReference[]; provider: MediaProviderLifecycleFacts }) {
  const blockers: string[] = [];
  for (const reference of input.references) {
    if (reference.count > 0) blockers.push(`${reference.class}: ${reference.count} known reference${reference.count === 1 ? '' : 's'}`);
  }
  if (!input.provider.exists) blockers.push('Provider asset could not be confirmed');
  if (input.provider.scheduledDeletionAt !== null) blockers.push('Provider-scheduled deletion is enabled');
  return { eligible: blockers.length === 0, blockers };
}

/**
 * Count strings anywhere in a plan that are a recognized Cloudflare delivery
 * URL for exactly this provider asset. Legacy `demo.gif`, `demo.video`,
 * `demo.images[]` and snapshot `url` fields all land here; identity references
 * are impossible for an asset that was never catalogued.
 */
export function providerAssetUrlReferencesInJson(
  value: unknown,
  target: { provider: MediaProviderName; providerAssetId: string },
  parse: DeliveryUrlParser,
): number {
  if (typeof value === 'string') {
    const recognized = parse(value);
    return recognized && recognized.provider === target.provider && recognized.providerAssetId === target.providerAssetId ? 1 : 0;
  }
  if (Array.isArray(value)) return value.reduce<number>((total, item) => total + providerAssetUrlReferencesInJson(item, target, parse), 0);
  if (!value || typeof value !== 'object') return 0;
  return Object.values(value as Record<string, unknown>).reduce<number>((total, item) => total + providerAssetUrlReferencesInJson(item, target, parse), 0);
}

export interface DiscoveredDeletionInspection {
  asset: { stableId: string; provider: MediaProviderName; providerAssetId: string; managementStatus: 'discovered' };
  references: DiscoveredAssetReference[];
  provider: MediaProviderLifecycleFacts;
  eligibility: ReturnType<typeof discoveredDeletionEligibility>;
  warning: typeof UNKNOWN_EXTERNAL_CONSUMER_WARNING;
  inspectedAt: number;
}

export async function inspectDiscoveredAssetDeletion(options: {
  db: D1Database;
  provider: MediaProviderName;
  providerAssetId: string;
  localReferences?: MediaAssetReference[];
  providerAdapter: (provider: MediaProviderName) => MediaLifecycleProviderAdapter;
  parseDeliveryUrl: DeliveryUrlParser;
  now?: number;
}): Promise<DiscoveredDeletionInspection> {
  const { provider, providerAssetId } = options;
  const like = `%${providerAssetId}%`;
  const [catalogueRow, exerciseMedia, defaultDemo, migration, reservation, plans, attachment, providerFacts] = await Promise.all([
    options.db.prepare('SELECT stable_id AS stableId FROM media_assets WHERE provider = ? AND provider_asset_id = ? LIMIT 1')
      .bind(provider, providerAssetId).first<{ stableId: string }>(),
    options.db.prepare(`
      SELECT e.name FROM exercise_media em JOIN exercises e ON e.id = em.exercise_id
      WHERE em.url LIKE ?
    `).bind(like).all<{ name: string }>(),
    options.db.prepare('SELECT name FROM exercises WHERE default_demo_url LIKE ?').bind(like).all<{ name: string }>(),
    options.db.prepare(`
      SELECT e.name FROM media_migration_evidence mme JOIN exercises e ON e.id = mme.exercise_id
      WHERE mme.provider = ? AND mme.provider_asset_id = ?
    `).bind(provider, providerAssetId).all<{ name: string }>(),
    options.db.prepare(`SELECT id FROM media_upload_reservations WHERE provider = ? AND provider_asset_id = ? AND status NOT IN (${FINISHED_RESERVATION_STATUSES})`)
      .bind(provider, providerAssetId).all<{ id: string }>(),
    // The LIKE is only a prefilter; the walk below decides what counts.
    options.db.prepare('SELECT email, data FROM client_plans WHERE data LIKE ?').bind(like).all<{ email: string; data: string }>(),
    // A message attachment, a client's video (ADR 0042) or a coach reply's video
    // or image (ADR 0043), is never cleanup's to delete.
    provider === 'cloudflare-stream'
      ? options.db.prepare('SELECT v.client_email AS clientEmail, m.sender FROM client_message_videos v JOIN client_messages m ON m.id = v.message_id WHERE v.stream_uid = ? LIMIT 1').bind(providerAssetId).first<{ clientEmail: string; sender: string }>()
      : options.db.prepare("SELECT client_email AS clientEmail, 'coach' AS sender FROM client_message_images WHERE image_id = ? LIMIT 1").bind(providerAssetId).first<{ clientEmail: string; sender: string }>(),
    inspectProviderSafely(options.providerAdapter(provider), providerAssetId),
  ]);
  const planLabels: string[] = [];
  let planCount = 0;
  for (const plan of plans.results || []) {
    try {
      const count = providerAssetUrlReferencesInJson(JSON.parse(plan.data), { provider, providerAssetId }, options.parseDeliveryUrl);
      if (count) { planCount += count; planLabels.push(plan.email); }
    } catch {}
  }
  const labelsOf = (rows: { results?: Array<{ name: string }> }) => Array.from(new Set((rows.results || []).map((row) => row.name)));
  const candidates: DiscoveredAssetReference[] = [
    { class: 'catalogue-row', count: catalogueRow ? 1 : 0, labels: catalogueRow ? [catalogueRow.stableId] : [] },
    { class: 'exercise-media-url', count: (exerciseMedia.results || []).length, labels: labelsOf(exerciseMedia) },
    { class: 'exercise-default-demo', count: (defaultDemo.results || []).length, labels: labelsOf(defaultDemo) },
    { class: 'migration-evidence', count: (migration.results || []).length, labels: labelsOf(migration) },
    { class: 'upload-reservation', count: (reservation.results || []).length, labels: [] },
    { class: 'plan-demo-url', count: planCount, labels: planLabels },
    { class: attachment?.sender === 'coach' ? 'coach-reply' : 'client-submission', count: attachment ? 1 : 0, labels: attachment ? [attachment.clientEmail] : [] },
    ...(options.localReferences || []),
  ];
  const references = candidates.filter((reference) => reference.count > 0);
  return {
    asset: { stableId: discoveredAssetStableId(provider, providerAssetId), provider, providerAssetId, managementStatus: 'discovered' },
    references,
    provider: providerFacts,
    eligibility: discoveredDeletionEligibility({ references, provider: providerFacts }),
    warning: UNKNOWN_EXTERNAL_CONSUMER_WARNING,
    inspectedAt: options.now ?? Math.floor(Date.now() / 1000),
  };
}

export async function permanentlyDeleteDiscoveredAsset(options: {
  db: D1Database;
  provider: MediaProviderName;
  providerAssetId: string;
  commandKey: string;
  actorIdentity: string;
  confirmedProviderAssetId: string;
  acknowledgedExternalConsumers: boolean;
  localReferences?: MediaAssetReference[];
  providerAdapter: (provider: MediaProviderName) => MediaLifecycleProviderAdapter;
  parseDeliveryUrl: DeliveryUrlParser;
}) {
  const stableId = discoveredAssetStableId(options.provider, options.providerAssetId);
  const replay = await completedAction(options.db, options.commandKey, 'delete-discovered-asset', stableId);
  if (replay) return { deleted: true, stableId, provider: options.provider, providerAssetId: options.providerAssetId, recordedOutcome: true };
  if (options.confirmedProviderAssetId !== options.providerAssetId || !options.acknowledgedExternalConsumers) {
    throw new MediaWorkflowError(400, 'Permanent deletion requires the exact provider asset id and external-consumer acknowledgement', false);
  }
  const inspection = await inspectDiscoveredAssetDeletion(options);
  if (!inspection.eligibility.eligible) {
    throw new MediaWorkflowError(409, 'Discovered Media Asset is not eligible for permanent deletion', false, { inspection });
  }
  const actionId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  // The inspection includes a provider round trip, so re-check its references
  // in the same write that records the claim. The plan check is broader than
  // the inspection's URL walk: any plan text naming the id blocks.
  const id = options.providerAssetId;
  const claim = await options.db.prepare(`
    INSERT INTO media_action_records (id, command_key, media_asset_stable_id, action_type, actor_identity, status, before_json, created_at)
    SELECT ?, ?, ?, 'delete-discovered-asset', ?, 'requested', ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM media_assets WHERE provider = ? AND provider_asset_id = ?)
      AND NOT EXISTS (SELECT 1 FROM exercise_media WHERE instr(url, ?) > 0)
      AND NOT EXISTS (SELECT 1 FROM exercises WHERE instr(default_demo_url, ?) > 0)
      AND NOT EXISTS (SELECT 1 FROM media_migration_evidence WHERE provider = ? AND provider_asset_id = ?)
      AND NOT EXISTS (SELECT 1 FROM media_upload_reservations WHERE provider = ? AND provider_asset_id = ? AND status NOT IN (${FINISHED_RESERVATION_STATUSES}))
      AND NOT EXISTS (SELECT 1 FROM client_plans WHERE instr(data, ?) > 0)
      AND NOT EXISTS (SELECT 1 FROM client_message_videos WHERE stream_uid = ?)
      AND NOT EXISTS (SELECT 1 FROM client_message_images WHERE image_id = ?)
  `).bind(actionId, options.commandKey, stableId, options.actorIdentity, JSON.stringify(inspection), now,
    options.provider, id, id, id, options.provider, id, options.provider, id, id, id, id).run();
  if (claim.meta.changes !== 1) {
    throw new MediaWorkflowError(409, 'Provider asset references changed. Inspect before retrying.', false);
  }
  try {
    await options.providerAdapter(options.provider).deleteAsset(options.providerAssetId);
  } catch (cause) {
    await options.db.prepare(`UPDATE media_action_records SET status = 'indeterminate', error_json = ?, completed_at = ? WHERE id = ?`)
      .bind(JSON.stringify({ message: cause instanceof Error ? cause.message : 'Provider deletion outcome is unknown' }), Math.floor(Date.now() / 1000), actionId).run();
    throw new MediaWorkflowError(503, 'Provider deletion outcome is unknown. Inspect before retrying.', true);
  }
  await options.db.prepare(`UPDATE media_action_records SET status = 'succeeded', after_json = ?, completed_at = ? WHERE id = ?`)
    .bind(JSON.stringify({ deleted: true }), Math.floor(Date.now() / 1000), actionId).run();
  return { deleted: true, stableId, provider: options.provider, providerAssetId: options.providerAssetId, recordedOutcome: false };
}

/** A provider 404 means "already gone", which is a blocker, not a crash. */
async function inspectProviderSafely(adapter: MediaLifecycleProviderAdapter, providerAssetId: string): Promise<MediaProviderLifecycleFacts> {
  try {
    return await adapter.inspectAsset(providerAssetId);
  } catch (cause) {
    const status = (cause as { status?: unknown } | null)?.status;
    if (status === 404) return { providerAssetId, exists: false, private: false, ready: false, scheduledDeletionAt: null };
    throw cause;
  }
}
