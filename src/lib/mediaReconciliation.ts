import type { D1Database } from "@cloudflare/workers-types";
import type { CloudflareImagesManagementAdapter } from "./cloudflareImagesManagement";
import type { CloudflareStreamManagementAdapter } from "./cloudflareStreamManagement";
import { MediaProviderRequestError } from "./cloudflareManagementTransport";
import { MediaWorkflowError, verifyImageUpload } from "./mediaImageWorkflow";
import { reconcileStreamUpload } from "./mediaStreamWorkflow";
import { ownershipDriftIsExpected, readMediaMetadataField, type MediaMetadataConfig } from "./mediaOwnership";
import type { HostedImageFactsReader, ObservedImageFacts } from "./mediaProviders";

export type MediaReconciliationTrigger = "manual" | "daily" | "asset-detail";

export interface MediaReconciliationRun {
  id: string;
  commandKey: string;
  trigger: MediaReconciliationTrigger;
  status: "running" | "succeeded" | "partial" | "failed";
  inspectedAssets: number;
  recoveredReservations: number;
  repairedAssets: number;
  abandonedReservations: number;
  purgedReservations: number;
  manualReviewAssets: number;
  mediaErrorAssets: number;
  failedItems: number;
  startedAt: number;
  completedAt: number | null;
  error: Record<string, unknown> | null;
  /** The cursor this run resumed after; null means it started at the beginning. */
  resumedAfterAssetId: number | null;
  /** Where the next run should resume; null means the catalogue was finished. */
  nextAssetId: number | null;
  /** Whether the sweep reached the end of the catalogue. */
  complete: boolean;
}

export interface MediaReconciliationSummary {
  latestRun: MediaReconciliationRun | null;
  lastSuccessfulAt: number | null;
  stale: boolean;
  staleAfterSeconds: number;
}

interface ReconciliationRunRow {
  id: string;
  commandKey: string;
  trigger: MediaReconciliationTrigger;
  status: MediaReconciliationRun["status"];
  inspectedAssets: number;
  recoveredReservations: number;
  repairedAssets: number;
  abandonedReservations: number;
  purgedReservations: number;
  manualReviewAssets: number;
  mediaErrorAssets: number;
  failedItems: number;
  startedAt: number;
  completedAt: number | null;
  errorJson: string | null;
  resumedAfterAssetId: number | null;
  nextAssetId: number | null;
}

interface ManagedAssetRow {
  id: number;
  stableId: string;
  adoptionReviewStatus: string;
  provider: "cloudflare-images" | "cloudflare-stream";
  providerAssetId: string;
  accessPolicy: "private" | "public";
  providerMetadataJson: string;
  catalogueVersion: number;
  width: number | null;
  height: number | null;
  sizeBytes: number | null;
}

export interface MediaReconciliationDifference {
  id:
    | "provider-more-private-than-policy"
    | "provider-scheduled-deletion"
    | "provider-stable-id-mismatch"
    | "provider-managed-marker-missing";
  label: string;
}

export interface ReconciledMediaError {
  id:
    | "hosted-content-missing"
    | "hosted-content-failed"
    | "hosted-content-not-ready"
    | "provider-scheduled-deletion";
  label: string;
}

/**
 * What one provider inspection observed.
 *
 * `undefined` means *not observed* and must leave the catalogue's value alone;
 * `null` means observed to be absent and must overwrite. The distinction is
 * load-bearing: this account cannot read image bytes (see `managedImageFacts`),
 * so a reconciliation that reported those facts as null would erase everything
 * the catalogue already knew about every image.
 */
interface ManagedProviderFacts {
  private: boolean;
  ready: boolean;
  failed: boolean;
  failureLabel: string | null;
  scheduledDeletionAt: string | null;
  originalFilename: string | null;
  contentType?: string | null;
  width?: number | null;
  height?: number | null;
  durationSeconds: number | null;
  sizeBytes?: number | null;
  createdAt: string | null;
  modifiedAt: string | null;
  contentFingerprint?: string | null;
  ownershipStableId: string | null;
  managedMarker: boolean | null;
  providerMetadata: Record<string, unknown>;
}

/** Details Cloudflare returns about an image without reading its bytes. */
export interface ManagedImageDetails {
  filename: string | null;
  uploadedAt: string | null;
  requireSignedUrls: boolean;
  draft: boolean;
  metadata: Record<string, unknown>;
  deliveryUrl: string;
}

/**
 * Reconciled facts for an image, from its details alone.
 *
 * Reconciliation used to inspect images only with what is now
 * `inspectWithBytes`, which downloads the original bytes via
 * `GET /images/v1/{id}/blob`. **This account returns 403
 * for that endpoint** — the same call that broke every image adoption until
 * `9560091` moved adoption to a details-only inspection. Reconciliation kept
 * making it, so every image reconciled to `hosted-content-failed:
 * "Authentication error"`, which is how 235 healthy assets came to read as
 * errored (#110).
 *
 * The bytes-derived facts are therefore not observed rather than absent, and
 * are left `undefined` so the catalogue keeps whatever it already knew.
 */
export function managedImageFacts(
  details: ManagedImageDetails,
  metadataConfig?: Partial<MediaMetadataConfig> | null,
): ManagedProviderFacts {
  return {
    private: details.requireSignedUrls,
    ready: !details.draft,
    failed: false,
    failureLabel: null,
    scheduledDeletionAt: null,
    originalFilename: details.filename,
    durationSeconds: null,
    createdAt: details.uploadedAt,
    modifiedAt: null,
    ownershipStableId: readMediaMetadataField(details.metadata, "StableId", metadataConfig),
    managedMarker: details.metadata.managed === true,
    providerMetadata: {
      metadata: details.metadata,
      requireSignedURLs: details.requireSignedUrls,
      deliveryUrl: details.deliveryUrl,
    },
  };
}

/**
 * Reconciled facts for an image whose bytes could be read.
 *
 * Where the account permits the blob download, the bytes-derived facts are real
 * observations and should be recorded — including as null, which is how a fact
 * that has genuinely gone away gets cleared.
 */
export function managedImageFactsWithBytes(
  image: ManagedImageDetails & {
    contentType: string | null;
    width: number | null;
    height: number | null;
    sizeBytes: number | null;
    contentFingerprint: string | null;
  },
  metadataConfig?: Partial<MediaMetadataConfig> | null,
): ManagedProviderFacts {
  return {
    ...managedImageFacts(image, metadataConfig),
    contentType: image.contentType,
    width: image.width,
    height: image.height,
    sizeBytes: image.sizeBytes,
    contentFingerprint: image.contentFingerprint,
  };
}

/**
 * Whether the provider refused to *authorize* reading an image's bytes.
 *
 * `GET /images/v1/{id}/blob` is refused on this account — the call that marked
 * every image `hosted-content-failed: "Authentication error"` (#110). An
 * authorization refusal is a standing fact about what this token may do, not a
 * fault in the asset, so it is the one failure worth degrading past.
 *
 * Deliberately limited to 401 and 403. A 404, 422 or 5xx is a real fault and
 * must still surface, or reconciliation would report healthy for an asset it
 * could not actually inspect.
 */
export function providerRefusedImageBytes(cause: unknown): boolean {
  return cause instanceof MediaProviderRequestError
    && (cause.status === 401 || cause.status === 403);
}

/**
 * Remembers, for one run, that this account will not hand over image bytes.
 *
 * The refusal is a property of the token, not of an asset, so it is the same
 * answer for every image. Asking once and remembering turns a sweep from two
 * provider calls per image into one — the first full sweep after the degrade
 * landed cost 0.58s per asset against 0.35s before it, entirely in 401s nobody
 * needed. Scoped to a run so a re-issued token is picked up on the next one
 * rather than needing a deploy.
 */
export function imageBytesAvailability() {
  let refused = false;
  return {
    shouldAttempt: () => !refused,
    recordRefusal: () => { refused = true; },
  };
}

/**
 * A provider failure, stated so the next person does not have to guess.
 *
 * Cloudflare's own message is often just "Authentication error", which is what
 * made #110 take three wrong theories to diagnose — the message names a symptom
 * shared by unrelated causes, and the status that would have separated them was
 * thrown away here.
 */
export function providerFailureLabel(cause: MediaProviderRequestError): string {
  const message = cause.message || "Hosted content inspection failed";
  return cause.status ? `${message} (HTTP ${cause.status})` : message;
}

/**
 * Size and dimensions for an image the REST blob download would not give us.
 *
 * Read through the hosted Images binding — the same source the live Media
 * Catalogue measures from — and only for an image the catalogue is missing
 * them for, so a settled sweep costs no byte reads. This is enrichment, never a
 * verdict: a read that fails or sees nothing leaves the facts unobserved rather
 * than failing an asset whose details just inspected cleanly, and what comes
 * back carries only observed keys so it cannot blank an existing value.
 */
export async function observeHostedImageFacts(
  asset: Pick<ManagedAssetRow, "providerAssetId" | "width" | "height" | "sizeBytes">,
  read: HostedImageFactsReader | undefined,
): Promise<ObservedImageFacts> {
  if (!read) return {};
  if (asset.width !== null && asset.height !== null && asset.sizeBytes !== null) return {};
  try {
    return await read(asset.providerAssetId);
  } catch {
    return {};
  }
}

/** 1 when a fact was observed — including observed-as-null — and 0 when it was not. */
export function reconciledFactIsKnown(value: unknown): 0 | 1 {
  return value === undefined ? 0 : 1;
}

interface ManagedAssetReconciliationOutcome {
  repaired: boolean;
  manualReview: boolean;
  mediaError: boolean;
}

export interface ReconciliationReservation {
  id: string;
  stableId: string;
  provider: "cloudflare-images" | "cloudflare-stream";
  providerAssetId: string | null;
  status: string;
  abandonAfter: number;
  updatedAt: number;
}

type RecoverableReservationRow = ReconciliationReservation;

const EMPTY_RESERVATION_PURGE_SECONDS = 30 * 24 * 60 * 60;
export const MEDIA_RECONCILIATION_STALE_SECONDS = 24 * 60 * 60;

/**
 * How many managed Media Assets one reconciliation request may inspect.
 *
 * Each asset costs one provider call, sequential — network wall-clock, not CPU.
 * **Measured against production 2026-07-31 over the first full sweep the
 * catalogue has ever had: 250 assets in 5 pages, 87.3s, 0.35s per asset**, with
 * pages of 60 landing between 18.6s and 24.8s. Cloudflare's origin-response
 * budget is ~100s, so a page of 60 sits comfortably inside it.
 *
 * The sweep was previously unbounded, which was cheap while almost nothing was
 * managed. That same sweep unbounded is 87.3s today — under the budget, but with
 * no margin, and it grows with the catalogue. It would have begun timing out
 * intermittently rather than obviously. Whatever this number becomes, it must
 * stay a number someone has watched complete.
 */
export const MEDIA_RECONCILIATION_ASSET_LIMIT = 60;

/**
 * Where the next run should resume, or `null` once the catalogue is finished.
 *
 * A full page means there may be more; a short page means the sweep reached the
 * end. Reconciling one named asset is not a sweep and never leaves a cursor —
 * otherwise an asset-detail run would read as a half-covered catalogue.
 */
export function nextReconciliationCursor(
  assets: ReadonlyArray<{ id: number }>,
  limit: number,
  options: { single?: boolean } = {},
): number | null {
  if (options.single || assets.length < limit || assets.length === 0) return null;
  return assets[assets.length - 1].id;
}

/** What a run covered, stated so a partial sweep cannot read as a clean one. */
export function reconciliationCoverage(input: { resumedAfterAssetId: number | null; nextAssetId: number | null }) {
  return { ...input, complete: input.nextAssetId === null };
}

export async function reconcileMediaCatalogue(options: {
  db: D1Database;
  imagesAdapter: CloudflareImagesManagementAdapter;
  streamAdapter: CloudflareStreamManagementAdapter;
  /**
   * Reads an image's size and dimensions through the hosted Images binding,
   * which works where the REST blob download is refused. Optional: without it
   * those facts stay unobserved and the catalogue keeps what it has.
   */
  imageFacts?: HostedImageFactsReader;
  /**
   * The configured Stream limits, so a sweep judges a video as the upload
   * routes and webhook do. A sweep rejection can delete a remote copy (#507).
   */
  streamLimits?: { maxSizeBytes: number; maxDurationSeconds: number };
  actorIdentity: string;
  commandKey: string;
  trigger: MediaReconciliationTrigger;
  stableId?: string;
  /** Resume a sweep after this asset id; omit to start from the beginning. */
  afterAssetId?: number | null;
  limit?: number;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now?: () => number;
  uuid?: () => string;
}): Promise<{ run: MediaReconciliationRun; recordedOutcome: boolean }> {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const existing = await readRunByCommand(options.db, options.commandKey);
  if (existing) return { run: serializeRun(existing), recordedOutcome: true };

  const runId = `media-reconciliation:${uuid()}`;
  const startedAt = now();
  try {
    await options.db
      .prepare(
        `
      INSERT INTO media_reconciliation_runs (
        id, command_key, trigger, actor_identity, status, started_at
      ) VALUES (?, ?, ?, ?, 'running', ?)
    `,
      )
      .bind(
        runId,
        options.commandKey,
        options.trigger,
        options.actorIdentity,
        startedAt,
      )
      .run();
  } catch {
    const raced = await readRunByCommand(options.db, options.commandKey);
    if (raced) return { run: serializeRun(raced), recordedOutcome: true };
    throw new MediaWorkflowError(
      500,
      "Could not record Media Reconciliation",
      false,
    );
  }

  try {
    // Reservations are not paged, so only the first page of a sweep handles
    // them; later pages would re-inspect and re-count the same ones (#353).
    const fullRun = !options.stableId && (options.afterAssetId ?? null) === null;
    const purgedReservations = fullRun
      ? await purgeExpiredEmptyReservations(options.db, startedAt)
      : 0;
    const reservations = fullRun
      ? await options.db
          .prepare(
            `
    SELECT id, intended_media_asset_stable_id AS stableId, provider,
           provider_asset_id AS providerAssetId, status,
           abandon_after AS abandonAfter, updated_at AS updatedAt
    FROM media_upload_reservations
    WHERE status IN ('awaiting-upload', 'uploading', 'processing', 'failed', 'indeterminate')
    ORDER BY created_at, id
  `,
          )
          .all<RecoverableReservationRow>()
      : { results: [] };
    let recoveredReservations = 0;
    let abandonedReservations = 0;
    let failedItems = 0;
    const errors: Array<{ itemId: string; message: string }> = [];

    for (const reservation of reservations.results || []) {
      if (!reservation.providerAssetId) {
        if (reservation.abandonAfter <= now()) {
          const abandoned = await abandonReservation(options.db, {
            reservation,
            actorIdentity: options.actorIdentity,
            commandKey: `${options.commandKey}:abandon:${reservation.id}`,
            completedAt: now(),
            actionId: `media-action:${uuid()}`,
          });
          if (abandoned) abandonedReservations += 1;
        }
        continue;
      }
      try {
        if (reservation.provider === "cloudflare-images") {
          const provider = await options.imagesAdapter.inspectAsset(
            reservation.providerAssetId,
          );
          if (!provider.ready) {
            if (reservation.abandonAfter <= now()) {
              const abandoned = await abandonReservation(options.db, {
                reservation,
                actorIdentity: options.actorIdentity,
                commandKey: `${options.commandKey}:abandon:${reservation.id}`,
                completedAt: now(),
                actionId: `media-action:${uuid()}`,
              });
              if (abandoned) abandonedReservations += 1;
            }
            continue;
          }
          await verifyImageUpload({
            db: options.db,
            adapter: options.imagesAdapter,
            actorIdentity: options.actorIdentity,
            reservationId: reservation.id,
            commandKey: `${options.commandKey}:recover:${reservation.id}`,
            imageFacts: options.imageFacts,
            metadataConfig: options.metadataConfig,
            now,
            uuid,
          });
          recoveredReservations += 1;
        } else {
          const provider = await options.streamAdapter.inspectAsset(
            reservation.providerAssetId,
          );
          // An expired attempt still gets one reconciliation first: a remote
          // copy Stream finished with an error is rejected, and so deleted,
          // there (#507). A rejection lands in the catch below, which abandons
          // it; one still pending is abandoned here.
          const result = await reconcileStreamUpload({
            db: options.db,
            adapter: options.streamAdapter,
            actorIdentity: options.actorIdentity,
            reservationId: reservation.id,
            commandKey: `${options.commandKey}:recover:${reservation.id}`,
            ...options.streamLimits,
            metadataConfig: options.metadataConfig,
            now,
            uuid,
          });
          if (result.processingState === "ready") recoveredReservations += 1;
          else if (!provider.ready && reservation.abandonAfter <= now()) {
            const abandoned = await abandonReservation(options.db, {
              reservation,
              actorIdentity: options.actorIdentity,
              commandKey: `${options.commandKey}:abandon:${reservation.id}`,
              completedAt: now(),
              actionId: `media-action:${uuid()}`,
            });
            if (abandoned) abandonedReservations += 1;
          }
        }
      } catch (cause) {
        if (
          reservation.abandonAfter <= now() &&
          isDefinitiveReservationFailure(cause)
        ) {
          const abandoned = await abandonReservation(options.db, {
            reservation,
            actorIdentity: options.actorIdentity,
            commandKey: `${options.commandKey}:abandon:${reservation.id}`,
            completedAt: now(),
            actionId: `media-action:${uuid()}`,
          });
          if (abandoned) abandonedReservations += 1;
        } else if (
          cause instanceof MediaProviderRequestError &&
          cause.status === 404
        ) {
          // A fresh direct-upload slot may exist before any provider content does.
          // It remains pending until its 24-hour abandonment deadline.
        } else {
          failedItems += 1;
          errors.push({
            itemId: reservation.id,
            message:
              cause instanceof Error
                ? cause.message
                : "Reservation reconciliation failed",
          });
        }
      }
    }

    // Bounded and resumable: a page of assets after the caller's cursor, in the
    // id order the cursor is expressed in. Reconciling one named asset ignores
    // both — it is a lookup, not a sweep.
    const assetLimit = options.limit && options.limit >= 1 ? Math.floor(options.limit) : MEDIA_RECONCILIATION_ASSET_LIMIT;
    const resumedAfterAssetId = options.stableId ? null : options.afterAssetId ?? null;
    const assets = await options.db
      .prepare(
        `
    SELECT id, stable_id AS stableId, provider, provider_asset_id AS providerAssetId,
           access_policy AS accessPolicy, provider_metadata_json AS providerMetadataJson,
           adoption_review_status AS adoptionReviewStatus, catalogue_version AS catalogueVersion,
           width, height, size_bytes AS sizeBytes
    FROM media_assets
    WHERE management_status = 'managed'
      AND (? IS NULL OR stable_id = ?)
      AND (? IS NULL OR id > ?)
    ORDER BY id
    LIMIT ?
  `,
      )
      .bind(
        options.stableId || null,
        options.stableId || null,
        resumedAfterAssetId,
        resumedAfterAssetId,
        options.stableId ? 1 : assetLimit,
      )
      .all<ManagedAssetRow>();
    const nextAssetId = nextReconciliationCursor(assets.results || [], assetLimit, { single: Boolean(options.stableId) });
    if (options.stableId && (assets.results || []).length === 0) {
      await options.db
        .prepare(
          `
      UPDATE media_reconciliation_runs
      SET status = 'failed', failed_items = 1,
          error_json = ?, completed_at = ?
      WHERE id = ?
    `,
        )
        .bind(
          JSON.stringify({ message: "Managed Media Asset not found" }),
          now(),
          runId,
        )
        .run();
      throw new MediaWorkflowError(404, "Managed Media Asset not found");
    }
    let repairedAssets = 0;
    let manualReviewAssets = 0;
    let mediaErrorAssets = 0;
    // Whether this account will hand over image bytes is one answer for the
    // whole run, so it is asked once rather than once per image.
    const imageBytes = imageBytesAvailability();
    for (const asset of assets.results || []) {
      try {
        const outcome = await reconcileManagedMediaAsset({
          db: options.db,
          imagesAdapter: options.imagesAdapter,
          streamAdapter: options.streamAdapter,
          imageFacts: options.imageFacts,
          actorIdentity: options.actorIdentity,
          commandKey: `${options.commandKey}:asset:${asset.stableId}`,
          asset,
          imageBytes,
          metadataConfig: options.metadataConfig,
          now,
          uuid,
        });
        if (outcome.repaired) repairedAssets += 1;
        if (outcome.manualReview) manualReviewAssets += 1;
        if (outcome.mediaError) mediaErrorAssets += 1;
      } catch (cause) {
        failedItems += 1;
        errors.push({
          itemId: asset.stableId,
          message:
            cause instanceof Error
              ? cause.message
              : "Media Asset reconciliation failed",
        });
      }
    }

    const completedAt = now();
    const status = failedItems > 0 ? "partial" : "succeeded";
    await options.db
      .prepare(
        `
    UPDATE media_reconciliation_runs
    SET status = ?, inspected_assets = ?, recovered_reservations = ?, repaired_assets = ?,
        abandoned_reservations = ?, purged_reservations = ?, manual_review_assets = ?,
        media_error_assets = ?, failed_items = ?, error_json = ?, completed_at = ?,
        resumed_after_asset_id = ?, next_asset_id = ?
    WHERE id = ?
  `,
      )
      .bind(
        status,
        (assets.results || []).length,
        recoveredReservations,
        repairedAssets,
        abandonedReservations,
        purgedReservations,
        manualReviewAssets,
        mediaErrorAssets,
        failedItems,
        errors.length ? JSON.stringify({ items: errors }) : null,
        completedAt,
        resumedAfterAssetId,
        nextAssetId,
        runId,
      )
      .run();
    const run = await readRunByCommand(options.db, options.commandKey);
    if (!run)
      throw new MediaWorkflowError(
        500,
        "Media Reconciliation result is unavailable",
        false,
      );
    return { run: serializeRun(run), recordedOutcome: false };
  } catch (cause) {
    const completedAt = now();
    await options.db
      .prepare(
        `
      UPDATE media_reconciliation_runs
      SET status = 'failed', failed_items = CASE WHEN failed_items > 0 THEN failed_items ELSE 1 END,
          error_json = ?, completed_at = ?
      WHERE id = ? AND status IN ('running', 'failed')
    `,
      )
      .bind(
        JSON.stringify({
          message:
            cause instanceof Error
              ? cause.message
              : "Media Reconciliation failed",
        }),
        completedAt,
        runId,
      )
      .run()
      .catch(() => undefined);
    throw cause;
  }
}

export async function readMediaReconciliationSummary(
  db: D1Database,
  now = Math.floor(Date.now() / 1000),
): Promise<MediaReconciliationSummary> {
  const [latest, success] = await Promise.all([
    db
      .prepare(
        `
      SELECT id, command_key AS commandKey, trigger, status,
             inspected_assets AS inspectedAssets, recovered_reservations AS recoveredReservations,
             repaired_assets AS repairedAssets, abandoned_reservations AS abandonedReservations,
             purged_reservations AS purgedReservations, manual_review_assets AS manualReviewAssets,
             media_error_assets AS mediaErrorAssets, failed_items AS failedItems,
             started_at AS startedAt, completed_at AS completedAt, error_json AS errorJson,
             resumed_after_asset_id AS resumedAfterAssetId, next_asset_id AS nextAssetId
      FROM media_reconciliation_runs
      WHERE completed_at IS NOT NULL AND trigger IN ('manual', 'daily')
      ORDER BY completed_at DESC, rowid DESC
      LIMIT 1
    `,
      )
      .first<ReconciliationRunRow>(),
    db
      .prepare(
        `
      SELECT MAX(completed_at) AS completedAt
      FROM media_reconciliation_runs
      WHERE status = 'succeeded' AND trigger IN ('manual', 'daily')
    `,
      )
      .first<{ completedAt: number | null }>(),
  ]);
  const lastSuccessfulAt = success?.completedAt ?? null;
  return {
    latestRun: latest ? serializeRun(latest) : null,
    lastSuccessfulAt,
    stale:
      lastSuccessfulAt === null ||
      now - lastSuccessfulAt >= MEDIA_RECONCILIATION_STALE_SECONDS,
    staleAfterSeconds: MEDIA_RECONCILIATION_STALE_SECONDS,
  };
}

async function reconcileManagedMediaAsset(options: {
  db: D1Database;
  imagesAdapter: CloudflareImagesManagementAdapter;
  streamAdapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  commandKey: string;
  asset: ManagedAssetRow;
  imageBytes?: ReturnType<typeof imageBytesAvailability>;
  imageFacts?: HostedImageFactsReader;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
  now: () => number;
  uuid: () => string;
}): Promise<ManagedAssetReconciliationOutcome> {
  let provider: ManagedProviderFacts;
  try {
    provider = await inspectManagedProviderFacts(options);
  } catch (cause) {
    if (cause instanceof MediaProviderRequestError && cause.status === 404) {
      const completedAt = options.now();
      await updateReconciledAsset(options.db, {
        asset: options.asset,
        providerStatus: "missing",
        providerPrivate: null,
        differences: [],
        errors: [
          { id: "hosted-content-missing", label: "Hosted content is missing" },
        ],
        reconciliationStatus: "error",
        completedAt,
      });
      return { repaired: false, manualReview: false, mediaError: true };
    }
    if (isDefinitiveManagedProviderFailure(cause)) {
      const completedAt = options.now();
      await updateReconciledAsset(options.db, {
        asset: options.asset,
        providerStatus: "error",
        providerPrivate: null,
        differences: [],
        errors: [
          {
            id: "hosted-content-failed",
            label: providerFailureLabel(cause),
          },
        ],
        reconciliationStatus: "error",
        completedAt,
      });
      return { repaired: false, manualReview: false, mediaError: true };
    }
    throw cause;
  }

  let repaired = false;
  if (options.asset.accessPolicy === "private" && !provider.private) {
    // The page was read before a run of provider calls, so the coach may have
    // made this asset public since. Forcing it private then would leave it
    // public in D1 and private at Cloudflare, served nowhere. The next sweep
    // reconciles it from the current row.
    if (await changedSinceRead(options.db, options.asset)) {
      return { repaired: false, manualReview: false, mediaError: false };
    }
    await repairWeakenedPrivacy(options);
    provider = { ...provider, private: true };
    repaired = true;
  }
  const differences: MediaReconciliationDifference[] = [];
  const mediaErrors: ReconciledMediaError[] = [];
  if (options.asset.accessPolicy === "public" && provider.private) {
    differences.push({
      id: "provider-more-private-than-policy",
      label: "Provider access is more private than Media Access Policy",
    });
  }
  // An adopted asset that never carried our marker is not drift — it is how
  // adoption works. Reporting it put 243 of 250 assets into manual review and
  // buried the cases worth looking at (#110).
  const expectedOwnership = ownershipDriftIsExpected(
    {
      adoptionReviewStatus: options.asset.adoptionReviewStatus,
      ownershipStableId: provider.ownershipStableId,
      managedMarker: provider.managedMarker,
    },
    options.asset.stableId,
  );
  if (!expectedOwnership && provider.ownershipStableId !== options.asset.stableId) {
    differences.push({
      id: "provider-stable-id-mismatch",
      label: "Provider ownership identity does not match this Media Asset",
    });
  }
  if (!expectedOwnership && provider.managedMarker === false) {
    differences.push({
      id: "provider-managed-marker-missing",
      label: "Provider metadata no longer marks this as managed media",
    });
  }
  if (provider.scheduledDeletionAt) {
    differences.push({
      id: "provider-scheduled-deletion",
      label: "Provider-scheduled deletion requires review",
    });
    mediaErrors.push({
      id: "provider-scheduled-deletion",
      label: "Hosted content has provider-scheduled deletion enabled",
    });
  }
  if (provider.failed) {
    mediaErrors.push({
      id: "hosted-content-failed",
      label: provider.failureLabel || "Hosted content processing failed",
    });
  } else if (!provider.ready) {
    mediaErrors.push({
      id: "hosted-content-not-ready",
      label: "Hosted content is not ready",
    });
  }
  const completedAt = options.now();
  await updateReconciledAsset(options.db, {
    asset: options.asset,
    providerStatus: provider.scheduledDeletionAt
      ? "scheduled-deletion"
      : provider.failed
        ? "error"
        : provider.ready
          ? "ready"
          : "error",
    providerPrivate: provider.private,
    providerFacts: provider,
    differences,
    errors: mediaErrors,
    reconciliationStatus: mediaErrors.length
      ? "error"
      : differences.length
        ? "manual-review"
        : "current",
    completedAt,
  });
  return {
    repaired,
    manualReview: differences.length > 0,
    mediaError: mediaErrors.length > 0,
  };
}

async function inspectManagedProviderFacts(options: {
  imagesAdapter: CloudflareImagesManagementAdapter;
  streamAdapter: CloudflareStreamManagementAdapter;
  asset: ManagedAssetRow;
  imageBytes?: ReturnType<typeof imageBytesAvailability>;
  imageFacts?: HostedImageFactsReader;
  metadataConfig?: Partial<MediaMetadataConfig> | null;
}): Promise<ManagedProviderFacts> {
  if (options.asset.provider === "cloudflare-images") {
    // Reading the bytes is the richer inspection and the one that can fail:
    // `GET /images/v1/{id}/blob` is 403 on this account, which is what marked
    // every image `hosted-content-failed: "Authentication error"` (#110). So it
    // is attempted and allowed to degrade rather than assumed either way — an
    // account that permits it still gets dimensions and a fingerprint.
    //
    // The fallback is not a way of swallowing failures: an image that is
    // genuinely gone fails the details lookup too, and that error still raises.
    if (options.imageBytes?.shouldAttempt() !== false) {
      try {
        return managedImageFactsWithBytes(
          await options.imagesAdapter.inspectWithBytes(options.asset.providerAssetId),
          options.metadataConfig,
        );
      } catch (cause) {
        if (!providerRefusedImageBytes(cause)) throw cause;
        options.imageBytes?.recordRefusal();
      }
    }
    const details = managedImageFacts(
      await options.imagesAdapter.inspectDetails(
        options.asset.providerAssetId,
      ),
      options.metadataConfig,
    );
    return {
      ...details,
      ...(await observeHostedImageFacts(options.asset, options.imageFacts)),
    };
  }

  const video = await options.streamAdapter.inspectVideo(
    options.asset.providerAssetId,
  );
  return {
    private: video.requireSignedUrls,
    ready: video.readyToStream && video.state === "ready",
    failed: video.state === "error",
    failureLabel: video.errorMessage,
    scheduledDeletionAt: video.scheduledDeletionAt,
    originalFilename: video.filename,
    contentType: video.contentType,
    width: video.width,
    height: video.height,
    durationSeconds: video.durationSeconds,
    sizeBytes: video.sizeBytes,
    createdAt: video.uploadedAt,
    modifiedAt: video.modifiedAt,
    contentFingerprint: null,
    ownershipStableId: readMediaMetadataField(video.metadata, "StableId", options.metadataConfig),
    managedMarker: null,
    providerMetadata: {
      metadata: video.metadata,
      requireSignedURLs: video.requireSignedUrls,
      previewUrl: video.previewUrl,
      deliveryUrl: video.previewUrl,
      thumbnailUrl: video.thumbnailUrl,
      progressPercent: video.progressPercent,
      errorCode: video.errorCode,
      errorMessage: video.errorMessage,
    },
  };
}

async function repairWeakenedPrivacy(options: {
  db: D1Database;
  imagesAdapter: CloudflareImagesManagementAdapter;
  streamAdapter: CloudflareStreamManagementAdapter;
  actorIdentity: string;
  commandKey: string;
  asset: ManagedAssetRow;
  now: () => number;
  uuid: () => string;
}) {
  const requestedAt = options.now();
  const actionId = `media-action:${options.uuid()}`;
  await options.db
    .prepare(
      `
    INSERT INTO media_action_records (
      id, command_key, media_asset_stable_id, action_type, actor_identity,
      status, before_json, after_json, created_at
    ) VALUES (?, ?, ?, 'repair-media-privacy', ?, 'requested', ?, ?, ?)
  `,
    )
    .bind(
      actionId,
      options.commandKey,
      options.asset.stableId,
      options.actorIdentity,
      JSON.stringify({
        providerPrivate: false,
        accessPolicy: options.asset.accessPolicy,
      }),
      JSON.stringify({
        providerPrivate: true,
        accessPolicy: options.asset.accessPolicy,
      }),
      requestedAt,
    )
    .run();
  try {
    const adapter =
      options.asset.provider === "cloudflare-images"
        ? options.imagesAdapter
        : options.streamAdapter;
    await adapter.setAccessPolicy(options.asset.providerAssetId, "private");
    await options.db
      .prepare(
        `
      UPDATE media_action_records SET status = 'succeeded', completed_at = ? WHERE id = ?
    `,
      )
      .bind(options.now(), actionId)
      .run();
  } catch (cause) {
    const providerError =
      cause instanceof MediaProviderRequestError
        ? cause
        : new MediaProviderRequestError(
            "Cloudflare privacy repair is unavailable",
            "indeterminate",
          );
    await options.db
      .prepare(
        `
      UPDATE media_action_records SET status = ?, error_json = ?, completed_at = ? WHERE id = ?
    `,
      )
      .bind(
        providerError.outcome,
        JSON.stringify({
          message: providerError.message,
          status: providerError.status || 503,
        }),
        options.now(),
        actionId,
      )
      .run();
    throw providerError;
  }
}

/** Whether an edit has moved the row past the catalogue version the sweep read. */
async function changedSinceRead(db: D1Database, asset: ManagedAssetRow) {
  const current = await db
    .prepare("SELECT catalogue_version AS catalogueVersion FROM media_assets WHERE id = ?")
    .bind(asset.id)
    .first<{ catalogueVersion: number }>();
  return current?.catalogueVersion !== asset.catalogueVersion;
}

/**
 * Records what the inspection saw. Written only while the row is still at the
 * catalogue version the sweep read, so an edit that landed mid-sweep is not
 * overwritten with stale provider metadata.
 */
async function updateReconciledAsset(
  db: D1Database,
  input: {
    asset: ManagedAssetRow;
    providerStatus: string;
    providerPrivate: boolean | null;
    providerFacts?: ManagedProviderFacts;
    differences: MediaReconciliationDifference[];
    errors: ReconciledMediaError[];
    reconciliationStatus: "current" | "manual-review" | "error";
    completedAt: number;
  },
) {
  const metadata = safeRecord(input.asset.providerMetadataJson);
  if (input.providerFacts)
    Object.assign(metadata, input.providerFacts.providerMetadata);
  if (input.providerPrivate !== null)
    metadata.requireSignedURLs = input.providerPrivate;
  const providerFacts = input.providerFacts;
  await db
    .prepare(
      `
    UPDATE media_assets
    SET original_filename = CASE WHEN ? = 1 THEN ? ELSE original_filename END,
        content_type = CASE WHEN ? = 1 THEN ? ELSE content_type END,
        width = CASE WHEN ? = 1 THEN ? ELSE width END,
        height = CASE WHEN ? = 1 THEN ? ELSE height END,
        duration_seconds = CASE WHEN ? = 1 THEN ? ELSE duration_seconds END,
        size_bytes = CASE WHEN ? = 1 THEN ? ELSE size_bytes END,
        provider_created_at = CASE WHEN ? = 1 THEN ? ELSE provider_created_at END,
        provider_modified_at = CASE WHEN ? = 1 THEN ? ELSE provider_modified_at END,
        content_fingerprint = CASE WHEN ? = 1 AND ? IS NOT NULL THEN ? ELSE content_fingerprint END,
        provider_status = ?, provider_metadata_json = ?, provider_reconciled_at = ?,
        reconciliation_status = ?, reconciliation_differences_json = ?, media_errors_json = ?,
        updated_at = ?
    WHERE id = ? AND catalogue_version = ?
  `,
    )
    .bind(
      // A fact is written only when it was observed. `undefined` means the
      // inspection never saw it — writing null there would erase what the
      // catalogue already knows, which is exactly what a details-only image
      // inspection would otherwise do to every image (#110).
      providerFacts ? reconciledFactIsKnown(providerFacts.originalFilename) : 0,
      providerFacts?.originalFilename ?? null,
      providerFacts ? reconciledFactIsKnown(providerFacts.contentType) : 0,
      providerFacts?.contentType ?? null,
      providerFacts ? reconciledFactIsKnown(providerFacts.width) : 0,
      providerFacts?.width ?? null,
      providerFacts ? reconciledFactIsKnown(providerFacts.height) : 0,
      providerFacts?.height ?? null,
      providerFacts ? reconciledFactIsKnown(providerFacts.durationSeconds) : 0,
      providerFacts?.durationSeconds ?? null,
      providerFacts ? reconciledFactIsKnown(providerFacts.sizeBytes) : 0,
      providerFacts?.sizeBytes ?? null,
      providerFacts ? reconciledFactIsKnown(providerFacts.createdAt) : 0,
      providerFacts?.createdAt ?? null,
      providerFacts ? reconciledFactIsKnown(providerFacts.modifiedAt) : 0,
      providerFacts?.modifiedAt ?? null,
      providerFacts ? reconciledFactIsKnown(providerFacts.contentFingerprint) : 0,
      providerFacts?.contentFingerprint ?? null,
      providerFacts?.contentFingerprint ?? null,
      input.providerStatus,
      JSON.stringify(metadata),
      input.completedAt,
      input.reconciliationStatus,
      JSON.stringify(input.differences),
      JSON.stringify(input.errors),
      input.completedAt,
      input.asset.id,
      input.asset.catalogueVersion,
    )
    .run();
}

function safeRecord(value: string) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function isDefinitiveReservationFailure(cause: unknown) {
  if (cause instanceof MediaProviderRequestError) {
    return (
      cause.status === 404 ||
      (cause.outcome === "failed" && (cause.status || 500) < 500)
    );
  }
  return cause instanceof MediaWorkflowError && cause.status < 500;
}

function isDefinitiveManagedProviderFailure(
  cause: unknown,
): cause is MediaProviderRequestError {
  return (
    cause instanceof MediaProviderRequestError &&
    cause.outcome === "failed" &&
    (cause.status || 500) < 500
  );
}

export async function dismissMediaUploadReservation(options: {
  db: D1Database;
  reservationId: string;
  actorIdentity: string;
  commandKey: string;
  now?: () => number;
  uuid?: () => string;
}): Promise<{
  reservation: ReconciliationReservation;
  recordedOutcome: boolean;
}> {
  const now = options.now || (() => Math.floor(Date.now() / 1000));
  const uuid = options.uuid || (() => crypto.randomUUID());
  const existingAction = await options.db
    .prepare(
      `
    SELECT command_key AS commandKey, media_asset_stable_id AS stableId, action_type AS actionType, status
    FROM media_action_records WHERE command_key = ? LIMIT 1
  `,
    )
    .bind(options.commandKey)
    .first<{
      commandKey: string;
      stableId: string;
      actionType: string;
      status: string;
    }>();
  if (existingAction) {
    return replayDismissalAction(
      options.db,
      options.reservationId,
      existingAction,
      now(),
    );
  }
  const reservation = await requireReservation(
    options.db,
    options.reservationId,
  );
  if (reservation.status === "verified" || reservation.status === "dismissed")
    throw new MediaWorkflowError(
      409,
      reservation.status === "verified"
        ? "A verified Media Upload Reservation cannot be dismissed"
        : "Media Upload Reservation is already dismissed",
    );
  const completedAt = now();
  try {
    await options.db
      .prepare(
        `
      INSERT INTO media_action_records (
        id, command_key, media_asset_stable_id, action_type, actor_identity,
        status, before_json, after_json, created_at
      ) VALUES (?, ?, ?, 'dismiss-upload-reservation', ?, 'requested', ?, ?, ?)
    `,
      )
      .bind(
        `media-action:${uuid()}`,
        options.commandKey,
        reservation.stableId,
        options.actorIdentity,
        JSON.stringify({
          reservationId: reservation.id,
          status: reservation.status,
        }),
        JSON.stringify({ reservationId: reservation.id, status: "dismissed" }),
        completedAt,
      )
      .run();
  } catch {
    const raced = await options.db
      .prepare(
        `
        SELECT command_key AS commandKey, media_asset_stable_id AS stableId, action_type AS actionType, status
        FROM media_action_records WHERE command_key = ? LIMIT 1
      `,
      )
      .bind(options.commandKey)
      .first<{
        commandKey: string;
        stableId: string;
        actionType: string;
        status: string;
      }>();
    if (raced)
      return replayDismissalAction(
        options.db,
        options.reservationId,
        raced,
        now(),
      );
    throw new MediaWorkflowError(
      500,
      "Could not record upload dismissal",
      false,
    );
  }
  const transition = await options.db
    .prepare(
      `
      UPDATE media_upload_reservations
      SET status = 'dismissed', dismissed_at = ?, error_json = NULL, updated_at = ?
      WHERE id = ? AND status NOT IN ('verified', 'dismissed')
    `,
    )
    .bind(completedAt, completedAt, reservation.id)
    .run();
  if (!transition.meta.changes) {
    const current = await requireReservation(options.db, reservation.id);
    if (current.status === "dismissed") {
      await markDismissalSucceeded(options.db, options.commandKey, completedAt);
      return { reservation: current, recordedOutcome: false };
    }
    const message =
      current.status === "verified"
        ? "A verified Media Upload Reservation cannot be dismissed"
        : "Media Upload Reservation is already dismissed";
    await options.db
      .prepare(
        `UPDATE media_action_records SET status = 'failed', error_json = ?, completed_at = ? WHERE command_key = ?`,
      )
      .bind(
        JSON.stringify({ message, status: 409 }),
        completedAt,
        options.commandKey,
      )
      .run();
    throw new MediaWorkflowError(409, message);
  }
  await markDismissalSucceeded(options.db, options.commandKey, completedAt);
  return {
    reservation: await requireReservation(options.db, reservation.id),
    recordedOutcome: false,
  };
}

async function purgeExpiredEmptyReservations(db: D1Database, now: number) {
  const expired = await db
    .prepare(
      `
    SELECT id
    FROM media_upload_reservations
    WHERE status IN ('abandoned', 'dismissed')
      AND updated_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM media_assets
        WHERE media_assets.stable_id = media_upload_reservations.intended_media_asset_stable_id
      )
  `,
    )
    .bind(now - EMPTY_RESERVATION_PURGE_SECONDS)
    .all<{ id: string }>();
  let purged = 0;
  for (const reservation of expired.results || []) {
    const result = await db
      .prepare(
        `
        DELETE FROM media_upload_reservations
        WHERE id = ?
          AND status IN ('abandoned', 'dismissed')
          AND updated_at <= ?
          AND NOT EXISTS (
            SELECT 1 FROM media_assets
            WHERE media_assets.stable_id = media_upload_reservations.intended_media_asset_stable_id
          )
      `,
      )
      .bind(reservation.id, now - EMPTY_RESERVATION_PURGE_SECONDS)
      .run();
    purged += result.meta.changes || 0;
  }
  return purged;
}

async function abandonReservation(
  db: D1Database,
  input: {
    reservation: RecoverableReservationRow;
    actorIdentity: string;
    commandKey: string;
    completedAt: number;
    actionId: string;
  },
) {
  const [, transition] = await db.batch([
    db
      .prepare(
        `
      INSERT OR IGNORE INTO media_action_records (
        id, command_key, media_asset_stable_id, action_type, actor_identity,
        status, before_json, after_json, created_at, completed_at
      ) SELECT ?, ?, ?, 'abandon-upload-reservation', ?, 'succeeded', ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM media_upload_reservations
          WHERE id = ?
            AND status IN ('awaiting-upload', 'uploading', 'processing', 'failed', 'indeterminate')
            AND abandon_after <= ?
        )
    `,
      )
      .bind(
        input.actionId,
        input.commandKey,
        input.reservation.stableId,
        input.actorIdentity,
        JSON.stringify({
          reservationId: input.reservation.id,
          status: input.reservation.status,
        }),
        JSON.stringify({
          reservationId: input.reservation.id,
          status: "abandoned",
        }),
        input.completedAt,
        input.completedAt,
        input.reservation.id,
        input.completedAt,
      ),
    db
      .prepare(
        `
      UPDATE media_upload_reservations
      SET status = 'abandoned', error_json = NULL, updated_at = ?
      WHERE id = ?
        AND status IN ('awaiting-upload', 'uploading', 'processing', 'failed', 'indeterminate')
        AND abandon_after <= ?
    `,
      )
      .bind(input.completedAt, input.reservation.id, input.completedAt),
  ]);
  return (transition.meta.changes || 0) > 0;
}

async function replayDismissalAction(
  db: D1Database,
  reservationId: string,
  action: {
    commandKey: string;
    stableId: string;
    actionType: string;
    status: string;
  },
  completedAt: number,
) {
  if (action.actionType !== "dismiss-upload-reservation")
    throw new MediaWorkflowError(
      409,
      "Command key is already used by another Media Action",
    );
  const reservation = await requireReservation(db, reservationId);
  if (reservation.stableId !== action.stableId)
    throw new MediaWorkflowError(
      409,
      "Command key belongs to another Media Upload Reservation",
    );
  if (action.status === "requested") {
    if (reservation.status !== "dismissed") {
      const transition = await db
        .prepare(
          `
        UPDATE media_upload_reservations
        SET status = 'dismissed', dismissed_at = ?, error_json = NULL, updated_at = ?
        WHERE id = ? AND status NOT IN ('verified', 'dismissed')
      `,
        )
        .bind(completedAt, completedAt, reservation.id)
        .run();
      if (!transition.meta.changes) {
        const current = await requireReservation(db, reservation.id);
        if (current.status !== "dismissed") {
          const message =
            current.status === "verified"
              ? "A verified Media Upload Reservation cannot be dismissed"
              : "Media Upload Reservation could not be dismissed";
          await markDismissalFailed(
            db,
            action.commandKey,
            completedAt,
            message,
          );
          throw new MediaWorkflowError(409, message);
        }
      }
    }
    await markDismissalSucceeded(db, action.commandKey, completedAt);
    return {
      reservation: await requireReservation(db, reservation.id),
      recordedOutcome: true,
    };
  }
  if (action.status !== "succeeded")
    throw new MediaWorkflowError(
      409,
      "The recorded dismissal outcome requires reconciliation",
    );
  return { reservation, recordedOutcome: true };
}

async function markDismissalSucceeded(
  db: D1Database,
  commandKey: string,
  completedAt: number,
) {
  await db
    .prepare(
      `UPDATE media_action_records SET status = 'succeeded', completed_at = ? WHERE command_key = ?`,
    )
    .bind(completedAt, commandKey)
    .run();
}

async function markDismissalFailed(
  db: D1Database,
  commandKey: string,
  completedAt: number,
  message: string,
) {
  await db
    .prepare(
      `UPDATE media_action_records SET status = 'failed', error_json = ?, completed_at = ? WHERE command_key = ?`,
    )
    .bind(JSON.stringify({ message, status: 409 }), completedAt, commandKey)
    .run();
}

async function requireReservation(db: D1Database, id: string) {
  const reservation = await db
    .prepare(
      `
    SELECT id, intended_media_asset_stable_id AS stableId, provider,
           provider_asset_id AS providerAssetId, status,
           abandon_after AS abandonAfter, updated_at AS updatedAt
    FROM media_upload_reservations WHERE id = ? LIMIT 1
  `,
    )
    .bind(id)
    .first<ReconciliationReservation>();
  if (!reservation)
    throw new MediaWorkflowError(404, "Media Upload Reservation not found");
  return reservation;
}

async function readRunByCommand(db: D1Database, commandKey: string) {
  return db
    .prepare(
      `
    SELECT id, command_key AS commandKey, trigger, status,
           inspected_assets AS inspectedAssets, recovered_reservations AS recoveredReservations,
           repaired_assets AS repairedAssets, abandoned_reservations AS abandonedReservations,
           purged_reservations AS purgedReservations, manual_review_assets AS manualReviewAssets,
           media_error_assets AS mediaErrorAssets, failed_items AS failedItems,
           started_at AS startedAt, completed_at AS completedAt, error_json AS errorJson,
           resumed_after_asset_id AS resumedAfterAssetId, next_asset_id AS nextAssetId
    FROM media_reconciliation_runs WHERE command_key = ? LIMIT 1
  `,
    )
    .bind(commandKey)
    .first<ReconciliationRunRow>();
}

function serializeRun(row: ReconciliationRunRow): MediaReconciliationRun {
  return {
    id: row.id,
    commandKey: row.commandKey,
    trigger: row.trigger,
    status: row.status,
    inspectedAssets: row.inspectedAssets,
    recoveredReservations: row.recoveredReservations,
    repairedAssets: row.repairedAssets,
    abandonedReservations: row.abandonedReservations,
    purgedReservations: row.purgedReservations,
    manualReviewAssets: row.manualReviewAssets,
    mediaErrorAssets: row.mediaErrorAssets,
    failedItems: row.failedItems,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    error: safeJson(row.errorJson),
    ...reconciliationCoverage({
      resumedAfterAssetId: row.resumedAfterAssetId ?? null,
      nextAssetId: row.nextAssetId ?? null,
    }),
  };
}

function safeJson(value: string | null) {
  if (!value) return null;
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return null;
  }
}
