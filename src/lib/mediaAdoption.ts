import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { MediaProviderRequestError } from './cloudflareManagementTransport';
import { MediaWorkflowError } from './mediaImageWorkflow';
import { parseRecognizedCloudflareDeliveryUrl, providerIdentity } from './mediaMigration';
import { ownershipRepairMetadata, type MediaMetadataConfig } from './mediaOwnership';

export type MediaAdoptionDecision = 'private' | 'public' | 'leave-discovered';

export interface AdoptionAssetRow {
  id: number;
  stableId: string;
  provider: 'cloudflare-images' | 'cloudflare-stream';
  providerAssetId: string;
  mediaType: 'image' | 'animation' | 'video';
  managementStatus: 'discovered' | 'managed';
  accessPolicy: 'private' | 'public';
  adoptionReviewStatus: 'pending' | 'left-discovered' | 'adopted';
  title: string | null;
  catalogueVersion: number;
  providerStatus: string | null;
}

export interface EvidenceRow {
  mediaAssetId: number;
  originalUrl: string;
  exerciseName: string;
}

interface AssignmentRow {
  mediaAssetId: number;
  clientEmail: string;
  exerciseName: string;
}

interface ProviderFacts {
  ready: boolean;
  accessPolicy: 'private' | 'public';
  originalFilename: string | null;
  contentType: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  createdAt: string | null;
  modifiedAt: string | null;
  status: string;
  metadata: Record<string, unknown>;
  contentFingerprint: string | null;
}

/**
 * What a provider reports back after an access-policy change. Cloudflare Images
 * rotates the asset id — and therefore every delivery URL — when signing is
 * switched on, so the identity that comes back is not necessarily the one that
 * went in and must be recorded rather than assumed.
 */
export interface AdoptedProviderIdentity {
  providerAssetId: string;
  deliveryUrl?: string;
}

export interface AdoptionProviderAdapter {
  inspect(providerAssetId: string): Promise<ProviderFacts>;
  setAccessPolicy(providerAssetId: string, accessPolicy: 'private' | 'public'): Promise<AdoptedProviderIdentity>;
  setOwnershipMetadata(providerAssetId: string, metadata: Record<string, string | number | boolean>): Promise<AdoptedProviderIdentity>;
}

export async function readMediaAdoptionReview(options: {
  db: D1Database;
  signedDeliveryEnabled: boolean;
  providerSigningAvailable: (provider: AdoptionAssetRow['provider']) => boolean;
}) {
  const [assetResult, evidenceResult, assignmentResult, planResult] = await Promise.all([
    options.db.prepare(`
      SELECT id, stable_id AS stableId, provider, provider_asset_id AS providerAssetId,
             media_type AS mediaType, management_status AS managementStatus,
             access_policy AS accessPolicy, adoption_review_status AS adoptionReviewStatus,
             title, catalogue_version AS catalogueVersion, provider_status AS providerStatus
      FROM media_assets
      WHERE adoption_review_status != 'adopted'
        AND EXISTS (SELECT 1 FROM media_migration_evidence WHERE media_asset_id = media_assets.id)
      ORDER BY provider, provider_asset_id
    `).all<AdoptionAssetRow>(),
    readEvidence(options.db),
    readClientAssignments(options.db),
    options.db.prepare('SELECT email, data FROM client_plans').all<{ email: string; data: string }>(),
  ]);
  const evidenceByAsset = groupEvidence(evidenceResult.results || []);
  const assignmentsByAsset = groupAssignments(assignmentResult.results || []);
  // Every asset is asked the same question of the same handful of plans, so the
  // plans are parsed once for the whole review rather than once per asset. At
  // the scale migration evidence creates, re-parsing per asset is what exhausts
  // the Worker's CPU budget before the surface can answer.
  const reviewedStableIds = new Set((assetResult.results || []).map((asset) => asset.stableId));
  const planInspectors = (planResult.results || []).map((plan) => ({ ...plan, inspect: planConsumerInspector(plan.data, reviewedStableIds) }));
  return {
    assets: (assetResult.results || []).map((asset) => {
      const evidence = evidenceByAsset.get(asset.id) || [];
      const plans = planInspectors.map((plan) => ({ ...plan, match: plan.inspect(asset, evidence) }));
      const reasons = privateReadinessReasons({
        asset,
        evidence,
        plans,
        signedDeliveryEnabled: options.signedDeliveryEnabled,
        providerSigningAvailable: options.providerSigningAvailable(asset.provider),
      });
      const knownConsumers = [
        ...unique(evidence.map((item) => item.exerciseName)).map((exerciseName) => ({ type: 'exercise' as const, exerciseName })),
        ...(assignmentsByAsset.get(asset.id) || []).map((assignment) => ({
          type: 'client-assignment' as const,
          clientEmail: assignment.clientEmail,
          exerciseName: assignment.exerciseName,
        })),
        ...plans.filter((plan) => plan.match.referencesAsset).map((plan) => ({ type: 'client-plan' as const, clientEmail: plan.email })),
      ];
      return {
        ...asset,
        knownConsumers: uniqueObjects(knownConsumers),
        originalUrls: unique(evidence.map((item) => item.originalUrl)),
        unknownExternalConsumers: true,
        privateReadiness: { eligible: reasons.length === 0, reasons },
      };
    }),
  };
}

export async function applyMediaAdoption(options: {
  db: D1Database;
  actorIdentity: string;
  stableId: string;
  commandKey: string;
  decision: MediaAdoptionDecision;
  title?: string;
  signedDeliveryEnabled: boolean;
  providerSigningAvailable: (provider: AdoptionAssetRow['provider']) => boolean;
  providerAdapter: (provider: AdoptionAssetRow['provider']) => AdoptionProviderAdapter;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}) {
  const existing = await readAction(options.db, options.commandKey);
  const actionType = actionTypeFor(options.decision);
  if (existing) {
    if (existing.actionType !== actionType || existing.stableId !== options.stableId) {
      throw new MediaWorkflowError(409, 'Command key was already used for a different Media Adoption action');
    }
    if (existing.status === 'requested' || existing.status === 'indeterminate') {
      throw new MediaWorkflowError(503, 'Media Adoption outcome requires reconciliation');
    }
    if (existing.status === 'failed') throw new MediaWorkflowError(409, actionError(existing.errorJson));
    return { replayed: true, asset: JSON.parse(existing.afterJson) as Record<string, unknown> };
  }

  const asset = await requireAdoptionAsset(options.db, options.stableId);
  const evidence = (await readEvidence(options.db, asset.id)).results || [];
  if (evidence.length === 0) throw new MediaWorkflowError(409, 'Media Asset has no retained migration evidence');
  const now = (options.now || (() => Math.floor(Date.now() / 1000)))();
  const actionId = `media-action:${(options.uuid || (() => crypto.randomUUID()))()}`;
  const beforeJson = JSON.stringify(asset);

  if (options.decision === 'leave-discovered') {
    const after = { ...asset, adoptionReviewStatus: 'left-discovered' as const };
    await options.db.batch([
      insertAction(options.db, actionId, options.commandKey, options.stableId, actionType, options.actorIdentity, beforeJson, JSON.stringify(after), now, 'succeeded'),
      options.db.prepare(`
        UPDATE media_assets
        SET adoption_review_status = 'left-discovered', updated_at = ?, catalogue_version = catalogue_version + 1
        WHERE id = ?
      `).bind(now, asset.id),
    ]);
    return { replayed: false, asset: { ...after, catalogueVersion: asset.catalogueVersion + 1 } };
  }

  const title = options.title?.trim();
  if (!title) throw new MediaWorkflowError(400, 'An internal title is required');
  if (options.decision === 'private') {
    const plans = await options.db.prepare('SELECT email, data FROM client_plans').all<{ email: string; data: string }>();
    const reasons = privateReadinessReasons({
      asset,
      evidence,
      plans: (plans.results || []).map((plan) => ({ ...plan, match: inspectPlanConsumer(plan.data, asset, evidence) })),
      signedDeliveryEnabled: options.signedDeliveryEnabled,
      providerSigningAvailable: options.providerSigningAvailable(asset.provider),
    });
    if (reasons.length) throw new MediaWorkflowError(409, reasons.join('; '));
  }

  const adapter = options.providerAdapter(asset.provider);
  const facts = await inspectProvider(adapter, asset.providerAssetId);
  if (!facts.ready) throw new MediaWorkflowError(409, 'Cloudflare asset is not ready for adoption');
  const intended = {
    stableId: asset.stableId,
    managementStatus: 'managed' as const,
    accessPolicy: options.decision,
    adoptionReviewStatus: 'adopted' as const,
    title,
    catalogueVersion: asset.catalogueVersion + 1,
  };
  try {
    await insertAction(options.db, actionId, options.commandKey, options.stableId, actionType, options.actorIdentity, beforeJson, JSON.stringify(intended), now, 'requested').run();
  } catch {
    const raced = await readAction(options.db, options.commandKey);
    if (raced) return applyMediaAdoption(options);
    throw new MediaWorkflowError(500, 'Could not record Media Adoption command', false);
  }

  let adopted: AdoptedProviderIdentity;
  try {
    adopted = await adapter.setAccessPolicy(asset.providerAssetId, options.decision);
  } catch (cause) {
    const providerError = cause instanceof MediaProviderRequestError
      ? cause
      : new MediaProviderRequestError('Cloudflare access update is unavailable', 'indeterminate');
    await recordActionFailure(options.db, actionId, providerError.outcome, providerError.message, now);
    throw new MediaWorkflowError(providerError.outcome === 'failed' ? 502 : 503, providerError.message);
  }

  // Claim the asset at the provider now that we manage it. Adoption takes over
  // media that already existed there, so without this an adopted asset carries
  // no marker saying it is ours and reconciles as ownership drift forever —
  // which is how 243 of 250 assets came to sit in manual review (#110).
  //
  // Deliberately not fatal. The bytes are adopted and serving either way; a
  // provider that refuses the marker should not undo an adoption that already
  // succeeded, and reconciliation will still report the drift.
  try {
    const marked = await adapter.setOwnershipMetadata(
      adopted.providerAssetId,
      ownershipRepairMetadata(facts.metadata, asset.stableId, options.metadataConfig),
    );
    adopted = { ...adopted, ...marked };
  } catch {
    // Reported by reconciliation rather than raised here.
  }

  // The provider's post-change identity wins over the one we asked about, and
  // over the migration evidence URL, because a rotated id makes both stale the
  // instant the access policy changes.
  const recorded = { ...intended, providerAssetId: adopted.providerAssetId };
  const statements: D1PreparedStatement[] = [
    options.db.prepare(`
      UPDATE media_assets
      SET management_status = 'managed', access_policy = ?, adoption_review_status = 'adopted',
          provider_asset_id = ?,
          title = ?, original_filename = ?, content_type = ?, width = ?, height = ?,
          duration_seconds = ?, size_bytes = ?, provider_created_at = ?, provider_modified_at = ?,
          provider_status = ?, provider_metadata_json = ?, content_fingerprint = ?,
          catalogue_version = catalogue_version + 1, updated_at = ?
      WHERE id = ? AND catalogue_version = ?
    `).bind(
      options.decision, adopted.providerAssetId,
      title, facts.originalFilename, facts.contentType, facts.width, facts.height,
      facts.durationSeconds, facts.sizeBytes, facts.createdAt, facts.modifiedAt, facts.status,
      JSON.stringify({
        ...facts.metadata,
        // The delivery URL follows the rotated id, because that is what clients
        // are signed against; the migration evidence keeps the original.
        ...(asset.provider === 'cloudflare-images'
          ? { deliveryUrl: adopted.deliveryUrl || evidence[0].originalUrl }
          : { previewUrl: evidence[0].originalUrl }),
        requireSignedURLs: options.decision === 'private',
      }),
      facts.contentFingerprint, now, asset.id, asset.catalogueVersion,
    ),
  ];
  statements.push(options.db.prepare(`
    UPDATE media_action_records
    SET status = 'succeeded', after_json = ?, completed_at = ?
    WHERE id = ?
  `).bind(JSON.stringify(recorded), now, actionId));
  try {
    const results = await options.db.batch(statements);
    // The contract trigger synchronizes every linked Exercise Media projection,
    // and D1 includes those rows in the parent statement's change count.
    if (!results[0]?.meta?.changes) throw new Error('Concurrent Media Asset change');
  } catch {
    await recordActionFailure(options.db, actionId, 'indeterminate', 'Cloudflare access changed but local adoption requires reconciliation', now);
    throw new MediaWorkflowError(503, 'Media Adoption outcome requires reconciliation');
  }
  return { replayed: false, asset: recorded };
}

/**
 * The gate that orders the media-identity rollout: a private adoption is refused
 * while signed delivery is off, while the provider cannot sign, while Cloudflare
 * is not ready, or while any client plan still points at this asset by raw URL
 * with no identity beside it. Exported so the ordering is executable rather than
 * only documented.
 */
export function privateReadinessReasons(options: {
  asset: AdoptionAssetRow;
  evidence: EvidenceRow[];
  plans: Array<{ email: string; data: string; match: PlanConsumerMatch }>;
  signedDeliveryEnabled: boolean;
  providerSigningAvailable: boolean;
}) {
  const reasons: string[] = [];
  if (!options.signedDeliveryEnabled) reasons.push('Signed media delivery is disabled');
  if (!options.providerSigningAvailable) reasons.push('Signed delivery is not configured for this provider');
  if (options.asset.providerStatus !== 'ready') reasons.push('Cloudflare asset is not ready');
  if (options.plans.some((plan) => plan.match.unresolvedRawReference)) {
    reasons.push('A historical prescription still contains only the original URL');
  }
  return reasons;
}

/**
 * The same gate for an asset that is already managed. An edit or restore that
 * switches a public asset to private asks this first, so a client plan still
 * holding the raw URL does not start answering 403.
 */
export async function managedPrivateReadinessReasons(options: {
  db: D1Database;
  stableId: string;
  signedDeliveryEnabled: boolean;
  providerSigningAvailable: (provider: AdoptionAssetRow['provider']) => boolean;
}) {
  const asset = await requireAdoptionAsset(options.db, options.stableId);
  const [evidenceResult, plans] = await Promise.all([
    readEvidence(options.db, asset.id),
    options.db.prepare('SELECT email, data FROM client_plans').all<{ email: string; data: string }>(),
  ]);
  const evidence = evidenceResult.results || [];
  return privateReadinessReasons({
    asset,
    evidence,
    plans: (plans.results || []).map((plan) => ({ ...plan, match: inspectPlanConsumer(plan.data, asset, evidence) })),
    signedDeliveryEnabled: options.signedDeliveryEnabled,
    providerSigningAvailable: options.providerSigningAvailable(asset.provider),
  });
}

export interface PlanConsumerMatch {
  referencesAsset: boolean;
  unresolvedRawReference: boolean;
}

/**
 * Parse and prune one client plan once, then answer for as many Media Assets as
 * asked. A review asks the same handful of plans about every asset, and almost
 * none of a plan can match one — dates, titles, sets, reps and coach notes are
 * the bulk of it. Pruning to what could match keeps the walk proportional to the
 * media in a plan rather than to the plan, which is what lets the review answer
 * at all once migration evidence exists for the whole catalogue.
 *
 * Plan JSON that will not parse degrades to a substring check, as it always has.
 */
export function planConsumerInspector(data: string, stableIds: ReadonlySet<string>) {
  const present: PlanReferenceKeys = { stableIds: new Set(), providerKeys: new Set(), recognized: new Map() };
  let pruned: unknown;
  let parsable = true;
  try { pruned = prunePlanValue(JSON.parse(data), stableIds, present); } catch { parsable = false; }
  return (asset: AdoptionAssetRow, evidence: EvidenceRow[]): PlanConsumerMatch => {
    if (!parsable) {
      return {
        referencesAsset: data.includes(asset.stableId) || data.includes(asset.providerAssetId),
        unresolvedRawReference: !data.includes(asset.stableId) && data.includes(asset.providerAssetId),
      };
    }
    // Every rule that can match needs either this asset's identity or a delivery
    // URL naming its provider asset. A plan holding neither cannot match it, so
    // the walk is skipped outright — which is most asset-and-plan pairs, and
    // what keeps the review affordable now that plans carry identity.
    const assetKey = providerIdentity(asset.provider, asset.providerAssetId);
    if (!present.stableIds.has(asset.stableId) && !present.providerKeys.has(assetKey)) {
      return { referencesAsset: false, unresolvedRawReference: false };
    }
    // Recognition is settled once per distinct URL while pruning, and the
    // asset's own evidence keys once per asset, so the walk below compares keys
    // instead of re-parsing every URL for every asset.
    const evidenceKeys = new Set(evidence
      .map((item) => parseRecognizedCloudflareDeliveryUrl(item.originalUrl))
      .filter((item) => item?.provider === 'cloudflare-images')
      .map((item) => item!.accountDeliveryKey));
    const matchesDelivery = (value: string) => {
      const recognized = present.recognized.get(value);
      if (!recognized || recognized.providerKey !== assetKey) return false;
      return asset.provider !== 'cloudflare-images' || evidenceKeys.has(recognized.accountDeliveryKey);
    };
    return inspectConsumerValue(pruned, asset, matchesDelivery);
  };
}

interface PlanReferenceKeys {
  stableIds: Set<string>;
  providerKeys: Set<string>;
  recognized: Map<string, { providerKey: string; accountDeliveryKey: string | undefined }>;
}


/**
 * Drop everything no Media Asset in `stableIds` could match: a string survives
 * only if it is one of those identities or parses as a recognized provider
 * delivery URL, and a container survives only if something inside it did. The
 * media-type discriminator rides along on any surviving object, because that is
 * what decides whether a reference is signed or raw.
 *
 * The same pass records which identities and provider assets the plan mentions
 * at all, so an asset it never names can be answered without walking anything.
 */
function prunePlanValue(value: unknown, stableIds: ReadonlySet<string>, present: PlanReferenceKeys): unknown {
  if (typeof value === 'string') {
    if (stableIds.has(value)) {
      present.stableIds.add(value);
      return value;
    }
    const recognized = parseRecognizedCloudflareDeliveryUrl(value);
    if (!recognized) return undefined;
    const providerKey = providerIdentity(recognized.provider, recognized.providerAssetId);
    present.providerKeys.add(providerKey);
    present.recognized.set(value, { providerKey, accountDeliveryKey: recognized.accountDeliveryKey });
    return value;
  }
  if (Array.isArray(value)) {
    const kept = value.map((item) => prunePlanValue(item, stableIds, present)).filter((item) => item !== undefined);
    return kept.length ? kept : undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  let survives = false;
  for (const [key, item] of Object.entries(record)) {
    const prunedItem = prunePlanValue(item, stableIds, present);
    if (prunedItem !== undefined) {
      kept[key] = prunedItem;
      survives = true;
    }
  }
  if (!survives) return undefined;
  for (const key of ['mediaType', 'media_type']) {
    if (record[key] !== undefined) kept[key] = record[key];
  }
  return kept;
}

export function inspectPlanConsumer(data: string, asset: AdoptionAssetRow, evidence: EvidenceRow[]): PlanConsumerMatch {
  return planConsumerInspector(data, new Set([asset.stableId]))(asset, evidence);
}

function inspectConsumerValue(value: unknown, asset: AdoptionAssetRow, matchesDelivery: (value: string) => boolean): PlanConsumerMatch {
  if (typeof value === 'string') {
    if (value === asset.stableId) return { referencesAsset: true, unresolvedRawReference: false };
    const matches = matchesDelivery(value);
    return { referencesAsset: matches, unresolvedRawReference: matches };
  }
  if (Array.isArray(value)) return mergePlanMatches(value.map((item) => inspectConsumerValue(item, asset, matchesDelivery)));
  if (!value || typeof value !== 'object') return { referencesAsset: false, unresolvedRawReference: false };
  const record = value as Record<string, unknown>;
  const hasIdentity = Object.entries(record).some(([key, item]) =>
    ['mediaAssetStableId', 'media_asset_stable_id'].includes(key) && item === asset.stableId,
  );
  const nested = mergePlanMatches(Object.values(record).map((item) => inspectConsumerValue(item, asset, matchesDelivery)));
  const mediaType = record.mediaType ?? record.media_type;
  const usesSignedDelivery = mediaType === 'image' || mediaType === 'animation' || mediaType === 'video';
  if (hasIdentity) return { referencesAsset: true, unresolvedRawReference: !usesSignedDelivery };

  // An Exercise Prescription that resolves this asset through its ordered
  // Exercise Media has resolved it. The legacy `demo` URL beside it is a
  // fallback for a client on a stale page, not an unresolved reference — which
  // is what "still contains only the original URL" has always meant. Scoped to
  // the one Prescription, so a sibling Prescription holding only the raw URL
  // still refuses.
  if (Array.isArray(record.exerciseMedia)) {
    const ordered = mergePlanMatches(record.exerciseMedia.map((item) => inspectConsumerValue(item, asset, matchesDelivery)));
    if (ordered.referencesAsset && !ordered.unresolvedRawReference) return ordered;
  }
  return nested;
}

function mergePlanMatches(matches: PlanConsumerMatch[]): PlanConsumerMatch {
  return {
    referencesAsset: matches.some((match) => match.referencesAsset),
    unresolvedRawReference: matches.some((match) => match.unresolvedRawReference),
  };
}

async function requireAdoptionAsset(db: D1Database, stableId: string) {
  const asset = await db.prepare(`
    SELECT id, stable_id AS stableId, provider, provider_asset_id AS providerAssetId,
           media_type AS mediaType, management_status AS managementStatus,
           access_policy AS accessPolicy, adoption_review_status AS adoptionReviewStatus,
           title, catalogue_version AS catalogueVersion, provider_status AS providerStatus
    FROM media_assets WHERE stable_id = ? LIMIT 1
  `).bind(stableId).first<AdoptionAssetRow>();
  if (!asset) throw new MediaWorkflowError(404, 'Media Asset not found');
  return asset;
}

function readEvidence(db: D1Database, mediaAssetId?: number) {
  const statement = db.prepare(`
    SELECT media_migration_evidence.media_asset_id AS mediaAssetId,
           media_migration_evidence.original_url AS originalUrl,
           exercises.name AS exerciseName
    FROM media_migration_evidence
    JOIN exercises ON exercises.id = media_migration_evidence.exercise_id
    ${mediaAssetId === undefined ? '' : 'WHERE media_migration_evidence.media_asset_id = ?'}
    ORDER BY media_migration_evidence.media_asset_id, media_migration_evidence.id
  `);
  return (mediaAssetId === undefined ? statement : statement.bind(mediaAssetId)).all<EvidenceRow>();
}

function groupEvidence(rows: EvidenceRow[]) {
  const grouped = new Map<number, EvidenceRow[]>();
  for (const row of rows) grouped.set(row.mediaAssetId, [...(grouped.get(row.mediaAssetId) || []), row]);
  return grouped;
}

function readClientAssignments(db: D1Database) {
  return db.prepare(`
    SELECT media_migration_evidence.media_asset_id AS mediaAssetId,
           client_exercises.client_email AS clientEmail,
           exercises.name AS exerciseName
    FROM media_migration_evidence
    JOIN exercises ON exercises.id = media_migration_evidence.exercise_id
    JOIN client_exercises ON client_exercises.exercise_id = exercises.id
    ORDER BY media_migration_evidence.media_asset_id, client_exercises.client_email, exercises.name
  `).all<AssignmentRow>();
}

function groupAssignments(rows: AssignmentRow[]) {
  const grouped = new Map<number, AssignmentRow[]>();
  for (const row of rows) grouped.set(row.mediaAssetId, [...(grouped.get(row.mediaAssetId) || []), row]);
  return grouped;
}

export async function bindMediaAdoptionBatch(options: {
  db: D1Database;
  actorIdentity: string;
  commandKey: string;
  decision: 'private' | 'public';
  items: Array<{ stableId: string; title: string }>;
  now?: () => number;
  uuid?: () => string;
}) {
  const canonicalRequest = JSON.stringify({
    decision: options.decision,
    items: [...options.items].sort((a, b) => a.stableId.localeCompare(b.stableId)),
  });
  const existing = await readAction(options.db, options.commandKey);
  if (existing) {
    if (existing.actionType !== 'adopt-media-batch' || existing.beforeJson !== canonicalRequest) {
      throw new MediaWorkflowError(409, 'Batch command key was already bound to different previewed contents');
    }
    return { actionId: existing.id, replayed: true };
  }
  const now = (options.now || (() => Math.floor(Date.now() / 1000)))();
  const actionId = `media-action:${(options.uuid || (() => crypto.randomUUID()))()}`;
  try {
    await insertAction(
      options.db, actionId, options.commandKey, null, 'adopt-media-batch', options.actorIdentity,
      canonicalRequest, '{}', now, 'requested',
    ).run();
  } catch {
    const raced = await readAction(options.db, options.commandKey);
    if (raced) return bindMediaAdoptionBatch(options);
    throw new MediaWorkflowError(500, 'Could not record Media Adoption batch', false);
  }
  return { actionId, replayed: false };
}

export async function completeMediaAdoptionBatch(db: D1Database, actionId: string, outcomes: unknown) {
  await db.prepare(`
    UPDATE media_action_records
    SET status = 'succeeded', after_json = ?, completed_at = unixepoch()
    WHERE id = ?
  `).bind(JSON.stringify({ outcomes }), actionId).run();
}

async function inspectProvider(adapter: AdoptionProviderAdapter, providerAssetId: string) {
  try { return await adapter.inspect(providerAssetId); }
  catch (cause) {
    const error = cause instanceof MediaProviderRequestError ? cause : new MediaProviderRequestError('Cloudflare inspection is unavailable', 'indeterminate');
    throw new MediaWorkflowError(error.outcome === 'failed' ? 422 : 503, error.message);
  }
}

function insertAction(db: D1Database, id: string, commandKey: string, stableId: string | null, actionType: string, actor: string, before: string, after: string, now: number, status: 'requested' | 'succeeded') {
  return db.prepare(`
    INSERT INTO media_action_records (
      id, command_key, media_asset_stable_id, action_type, actor_identity,
      status, before_json, after_json, created_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, commandKey, stableId, actionType, actor, status, before, after, now, status === 'succeeded' ? now : null);
}

async function readAction(db: D1Database, commandKey: string) {
  return db.prepare(`
    SELECT id, media_asset_stable_id AS stableId, action_type AS actionType, status,
           before_json AS beforeJson, after_json AS afterJson, error_json AS errorJson
    FROM media_action_records WHERE command_key = ? LIMIT 1
  `).bind(commandKey).first<{ id: string; stableId: string | null; actionType: string; status: string; beforeJson: string; afterJson: string; errorJson: string | null }>();
}

async function recordActionFailure(db: D1Database, id: string, status: 'failed' | 'indeterminate', message: string, now: number) {
  await db.prepare(`
    UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?
  `).bind(status, JSON.stringify({ message }), now, id).run();
}

function actionTypeFor(decision: MediaAdoptionDecision) {
  return decision === 'leave-discovered' ? 'leave-media-discovered' : `adopt-media-${decision}`;
}

function actionError(value: string | null) {
  try { return (JSON.parse(value || '{}') as { message?: string }).message || 'Media Adoption failed'; }
  catch { return 'Media Adoption failed'; }
}

function unique(values: string[]) { return [...new Set(values)]; }

function uniqueObjects<T>(values: T[]) {
  return [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];
}
