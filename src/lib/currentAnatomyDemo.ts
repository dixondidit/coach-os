import type { D1Database } from '@cloudflare/workers-types';
import { isCameraPreset } from 'anatomy-rig-viewer/registry';
import {
  anatomyDemoSchema,
  parseAnatomyPlaybackConfigJson,
  type AnatomyDemoSpec,
} from './anatomyDemo';
import { mapPrescriptions, prescriptionLeaves, type ProgramDay } from './programGroups';

export type CurrentAnatomyDemoRow = {
  exerciseStableId: string;
  motionId: string;
  cameraPreset: string | null;
  defaultPhase: string | null;
  playbackConfigJson: string | null;
  posterMediaAssetStableId: string | null;
  posterManagementStatus?: string | null;
  posterAccessPolicy?: string | null;
  posterLifecycleStatus?: string | null;
};

function isMissingAnatomyTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*exercise_anatomy_demos\b/i.test(message);
}

function normalizeRow(row: CurrentAnatomyDemoRow): AnatomyDemoSpec | null {
  const posterReady = row.posterMediaAssetStableId !== null
    && row.posterManagementStatus === 'managed'
    && row.posterAccessPolicy === 'private'
    && row.posterLifecycleStatus === 'active';
  const parsed = anatomyDemoSchema.safeParse({
    motionId: row.motionId,
    cameraPreset: row.cameraPreset && isCameraPreset(row.cameraPreset) ? row.cameraPreset : null,
    defaultPhase: typeof row.defaultPhase === 'string' && row.defaultPhase.trim() ? row.defaultPhase.trim() : null,
    playbackConfig: parseAnatomyPlaybackConfigJson(row.playbackConfigJson),
    poster: posterReady && row.posterMediaAssetStableId
      ? { mediaAssetStableId: row.posterMediaAssetStableId }
      : null,
  });
  return parsed.success ? parsed.data : null;
}

export function currentAnatomyDemoByStableId(rows: readonly CurrentAnatomyDemoRow[]): Map<string, AnatomyDemoSpec> {
  const resolved = new Map<string, AnatomyDemoSpec>();
  for (const row of rows) {
    const spec = normalizeRow(row);
    if (spec) resolved.set(row.exerciseStableId, spec);
  }
  return resolved;
}

const SELECT_ANATOMY_COLUMNS = `
  SELECT exercise_identities.stable_id AS exerciseStableId,
    exercise_anatomy_demos.motion_id AS motionId,
    exercise_anatomy_demos.camera_preset AS cameraPreset,
    exercise_anatomy_demos.default_phase AS defaultPhase,
    exercise_anatomy_demos.playback_config_json AS playbackConfigJson,
    media_assets.stable_id AS posterMediaAssetStableId,
    media_assets.management_status AS posterManagementStatus,
    media_assets.access_policy AS posterAccessPolicy,
    media_assets.lifecycle_status AS posterLifecycleStatus
  FROM exercises
  JOIN exercise_identities ON exercise_identities.exercise_id = exercises.id
  JOIN exercise_anatomy_demos ON exercise_anatomy_demos.exercise_id = exercises.id
  LEFT JOIN media_assets ON media_assets.id = exercise_anatomy_demos.poster_media_asset_id
`;

/**
 * Read the current active 3D anatomy demo mapping for only the Exercises named
 * by this plan. Archived Exercises stay readable through the Prescription's
 * saved snapshot, while active exercises override stale snapshots at render time.
 */
export async function loadCurrentAnatomyDemos(
  db: D1Database,
  days: readonly ProgramDay[],
): Promise<Map<string, AnatomyDemoSpec>> {
  const stableIds = [...new Set(days.flatMap((day) => prescriptionLeaves(day)
    .map(({ prescription }) => prescription.exerciseStableId)
    .filter((stableId): stableId is string => Boolean(stableId))))];
  if (stableIds.length === 0) return new Map();

  const rows: CurrentAnatomyDemoRow[] = [];
  for (let offset = 0; offset < stableIds.length; offset += 90) {
    const batch = stableIds.slice(offset, offset + 90);
    const placeholders = batch.map(() => '?').join(', ');
    try {
      const result = await db.prepare(`
        ${SELECT_ANATOMY_COLUMNS}
        WHERE exercises.is_active = 1
          AND exercise_identities.stable_id IN (${placeholders})
      `).bind(...batch).all<CurrentAnatomyDemoRow>();
      rows.push(...(result.results || []));
    } catch (error) {
      if (isMissingAnatomyTableError(error)) return new Map();
      throw error;
    }
  }
  return currentAnatomyDemoByStableId(rows);
}

/** Read all active Exercises' current 3D anatomy demos for Client Library views. */
export async function loadAllActiveAnatomyDemos(db: D1Database): Promise<Map<string, AnatomyDemoSpec>> {
  try {
    const result = await db.prepare(`
      ${SELECT_ANATOMY_COLUMNS}
      WHERE exercises.is_active = 1
    `).all<CurrentAnatomyDemoRow>();
    return currentAnatomyDemoByStableId(result.results || []);
  } catch (error) {
    if (isMissingAnatomyTableError(error)) return new Map();
    throw error;
  }
}

/** Render projection: live-override by `exerciseStableId`, falling back to saved snapshot. */
export function resolveCurrentAnatomyDemos(
  days: readonly ProgramDay[],
  current: ReadonlyMap<string, AnatomyDemoSpec>,
): ProgramDay[] {
  if (current.size === 0) return days as ProgramDay[];
  return days.map((day) => mapPrescriptions(day, ({ prescription }) => {
    const anatomyDemo = prescription.exerciseStableId ? current.get(prescription.exerciseStableId) : undefined;
    if (!anatomyDemo) return prescription;
    return {
      ...prescription,
      anatomyDemo: {
        ...anatomyDemo,
        playbackConfig: { ...anatomyDemo.playbackConfig },
        poster: anatomyDemo.poster ? { ...anatomyDemo.poster } : null,
      },
    };
  }));
}
