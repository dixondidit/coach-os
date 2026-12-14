import type { D1Database } from '@cloudflare/workers-types';
import { prescriptionMediaSnapshotSchema, prescriptionMediaType, type PrescriptionMediaSnapshot } from './prescriptionMedia';
import { mapPrescriptions, prescriptionLeaves, type ProgramDay } from './programGroups';

export type CurrentExerciseMediaRow = {
  exerciseStableId: string;
  exerciseMediaStableId: string;
  mediaAssetStableId: string | null;
  url: string;
  mediaType: string;
  isPrimary: number;
  displayOrder: number;
  caption: string | null;
  accessibilityDescription: string | null;
  thumbnailMediaAssetStableId: string | null;
  thumbnailTimeSeconds: number | null;
  mediaManagementStatus: string | null;
  mediaAccessPolicy: string | null;
  mediaLifecycleStatus: string | null;
  containsSpokenInstruction?: number | boolean | null;
  thumbnailManagementStatus: string | null;
  thumbnailAccessPolicy: string | null;
  thumbnailLifecycleStatus: string | null;
};

/**
 * Read the current, client-deliverable composition for only the Exercises named
 * by this plan. Retired assets and archived Exercises stay available through
 * the Prescription's saved snapshot, but cannot replace it at render time.
 */
export async function loadCurrentExerciseMedia(db: D1Database, days: readonly ProgramDay[]) {
  const stableIds = [...new Set(days.flatMap((day) => prescriptionLeaves(day)
    .map(({ prescription }) => prescription.exerciseStableId)
    .filter((stableId): stableId is string => Boolean(stableId))))];
  if (stableIds.length === 0) return new Map<string, PrescriptionMediaSnapshot[]>();

  const rows: CurrentExerciseMediaRow[] = [];
  for (let offset = 0; offset < stableIds.length; offset += 90) {
    const batch = stableIds.slice(offset, offset + 90);
    const placeholders = batch.map(() => '?').join(', ');
    const result = await db.prepare(`
    SELECT exercise_identities.stable_id AS exerciseStableId,
      exercise_media_details.stable_id AS exerciseMediaStableId,
      media_assets.stable_id AS mediaAssetStableId,
      exercise_media.url,
      exercise_media.media_type AS mediaType,
      exercise_media.is_primary AS isPrimary,
      exercise_media.display_order AS displayOrder,
      exercise_media_details.caption,
      exercise_media_details.accessibility_description AS accessibilityDescription,
      thumbnail_assets.stable_id AS thumbnailMediaAssetStableId,
      exercise_media_details.thumbnail_time_seconds AS thumbnailTimeSeconds,
      media_assets.management_status AS mediaManagementStatus,
      media_assets.access_policy AS mediaAccessPolicy,
      media_assets.lifecycle_status AS mediaLifecycleStatus,
      media_assets.contains_spoken_instruction AS containsSpokenInstruction,
      thumbnail_assets.management_status AS thumbnailManagementStatus,
      thumbnail_assets.access_policy AS thumbnailAccessPolicy,
      thumbnail_assets.lifecycle_status AS thumbnailLifecycleStatus
    FROM exercises
    JOIN exercise_identities ON exercise_identities.exercise_id = exercises.id
    JOIN exercise_media ON exercise_media.exercise_id = exercises.id
    LEFT JOIN exercise_media_details ON exercise_media_details.exercise_media_id = exercise_media.id
    LEFT JOIN media_assets ON media_assets.id = exercise_media_details.media_asset_id
    LEFT JOIN media_assets AS thumbnail_assets ON thumbnail_assets.id = exercise_media_details.thumbnail_media_asset_id
    WHERE exercises.is_active = 1
      AND exercise_identities.stable_id IN (${placeholders})
    ORDER BY exercise_identities.stable_id, exercise_media.display_order, exercise_media.id
  `).bind(...batch).all<CurrentExerciseMediaRow>();
    rows.push(...(result.results || []));
  }
  return currentExerciseMediaByStableId(rows);
}

export function currentExerciseMediaByStableId(rows: readonly CurrentExerciseMediaRow[]) {
  const resolved = new Map<string, PrescriptionMediaSnapshot[]>();
  const invalid = new Set<string>();
  for (const row of rows) {
    const managedAssetReady = row.mediaAssetStableId !== null
      && row.mediaManagementStatus === 'managed'
      && row.mediaAccessPolicy === 'private'
      && row.mediaLifecycleStatus === 'active';
    const externalReady = row.mediaType === 'external'
      && /^https?:\/\//i.test(row.url)
      && (row.mediaAssetStableId === null || (
        row.mediaManagementStatus === 'managed'
        && row.mediaAccessPolicy === 'public'
        && row.mediaLifecycleStatus === 'active'
      ));
    const thumbnailReady = row.thumbnailMediaAssetStableId === null || (
      row.thumbnailManagementStatus === 'managed'
      && row.thumbnailAccessPolicy === 'private'
      && row.thumbnailLifecycleStatus === 'active'
    );
    if ((!managedAssetReady && !externalReady) || !thumbnailReady) {
      invalid.add(row.exerciseStableId);
      continue;
    }
    const candidate = {
      exerciseMediaStableId: row.exerciseMediaStableId,
      mediaAssetStableId: row.mediaAssetStableId,
      mediaType: prescriptionMediaType(row.mediaType),
      ...(row.mediaType === 'external' ? { url: row.url } : {}),
      isPrimary: row.isPrimary === 1,
      displayOrder: row.displayOrder,
      caption: row.caption,
      accessibilityDescription: row.accessibilityDescription,
      thumbnail: row.thumbnailMediaAssetStableId || row.thumbnailTimeSeconds !== null
        ? { mediaAssetStableId: row.thumbnailMediaAssetStableId, timeSeconds: row.thumbnailTimeSeconds }
        : null,
      ...(row.containsSpokenInstruction === 1 || row.containsSpokenInstruction === true
        ? { containsSpokenInstruction: true }
        : {}),
    };
    const parsed = prescriptionMediaSnapshotSchema.safeParse(candidate);
    if (!parsed.success) {
      invalid.add(row.exerciseStableId);
      continue;
    }
    const media = resolved.get(row.exerciseStableId) || [];
    media.push(parsed.data);
    resolved.set(row.exerciseStableId, media);
  }
  for (const [stableId, media] of resolved) {
    const stableMediaIds = new Set(media.map((item) => item.exerciseMediaStableId));
    const displayOrders = new Set(media.map((item) => item.displayOrder));
    if (invalid.has(stableId)
      || media.filter((item) => item.isPrimary).length !== 1
      || !media[0]?.isPrimary
      || media.some((item, index) => item.displayOrder !== index)
      || stableMediaIds.size !== media.length
      || displayOrders.size !== media.length) resolved.delete(stableId);
  }
  return resolved;
}

/** A render projection only: authored Prescription and occurrence data survive byte-for-byte. */
export function resolveCurrentExerciseMedia(
  days: readonly ProgramDay[],
  current: ReadonlyMap<string, readonly PrescriptionMediaSnapshot[]>,
): ProgramDay[] {
  return days.map((day) => mapPrescriptions(day, ({ prescription }) => {
    const media = prescription.exerciseStableId ? current.get(prescription.exerciseStableId) : undefined;
    return media?.length ? { ...prescription, exerciseMedia: media.map((item) => ({ ...item })) } : prescription;
  }));
}
