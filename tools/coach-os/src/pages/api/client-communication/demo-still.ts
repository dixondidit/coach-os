export const prerender = false;

import type { APIRoute } from 'astro';
import { and, eq, sql } from 'drizzle-orm';
import { currentAnatomyDemoByStableId } from '../../../../../../src/lib/currentAnatomyDemo';
import { normalizePrescriptionName } from '../../../../../../src/lib/prescriptionResolution';
import { db } from '../../../db';
import { exerciseAliases, exerciseAnatomyDemos, exerciseIdentities, exerciseMedia, exerciseMediaDetails, exercises, mediaAssets } from '../../../db/schema';
import { loadDemoStill, type DemoStillTopic, type LibraryDemoFallback } from '../../../lib/demoStill';

function lookupLocalLibraryDemo(topic: DemoStillTopic): LibraryDemoFallback | null {
  try {
    let exerciseId: number | null = null;
    let stableId: string | null = null;
    if (topic.exerciseStableId) {
      const matched = db.select({ id: exercises.id, stableId: exerciseIdentities.stableId })
        .from(exercises)
        .innerJoin(exerciseIdentities, eq(exerciseIdentities.exerciseId, exercises.id))
        .where(and(eq(exercises.isActive, true), eq(exerciseIdentities.stableId, topic.exerciseStableId)))
        .get();
      if (matched) {
        exerciseId = matched.id;
        stableId = matched.stableId;
      }
    }
    if (exerciseId === null && topic.exerciseName) {
      const normalized = normalizePrescriptionName(topic.exerciseName);
      if (normalized) {
        const allActive = db.select({ id: exercises.id, name: exercises.name, stableId: exerciseIdentities.stableId })
          .from(exercises)
          .leftJoin(exerciseIdentities, eq(exerciseIdentities.exerciseId, exercises.id))
          .where(eq(exercises.isActive, true))
          .all();
        const byName = allActive.find((item) => normalizePrescriptionName(item.name) === normalized);
        if (byName) {
          exerciseId = byName.id;
          stableId = byName.stableId ?? null;
        } else {
          const byAlias = db.select({ id: exercises.id, stableId: exerciseIdentities.stableId })
            .from(exerciseAliases)
            .innerJoin(exercises, eq(exercises.id, exerciseAliases.exerciseId))
            .leftJoin(exerciseIdentities, eq(exerciseIdentities.exerciseId, exercises.id))
            .where(and(eq(exercises.isActive, true), eq(exerciseAliases.normalizedAlias, normalized)))
            .get();
          if (byAlias) {
            exerciseId = byAlias.id;
            stableId = byAlias.stableId ?? null;
          }
        }
      }
    }
    if (exerciseId === null) return null;

    const mediaRows = db.select({
      mediaAssetStableId: mediaAssets.stableId,
      mediaType: exerciseMedia.mediaType,
      isPrimary: exerciseMedia.isPrimary,
      displayOrder: exerciseMedia.displayOrder,
      thumbnailMediaAssetStableId: sql<string | null>`(SELECT ta.stable_id FROM media_assets AS ta WHERE ta.id = ${exerciseMediaDetails.thumbnailMediaAssetId})`,
      thumbnailTimeSeconds: exerciseMediaDetails.thumbnailTimeSeconds,
      managementStatus: mediaAssets.managementStatus,
      lifecycleStatus: mediaAssets.lifecycleStatus,
    })
      .from(exerciseMedia)
      .leftJoin(exerciseMediaDetails, eq(exerciseMediaDetails.exerciseMediaId, exerciseMedia.id))
      .leftJoin(mediaAssets, eq(mediaAssets.id, exerciseMediaDetails.mediaAssetId))
      .where(eq(exerciseMedia.exerciseId, exerciseId))
      .orderBy(sql`CASE WHEN ${exerciseMedia.isPrimary} THEN 0 ELSE 1 END`, exerciseMedia.displayOrder, exerciseMedia.id)
      .all();

    const usable = mediaRows.find((row) =>
      row.mediaAssetStableId
      && row.managementStatus === 'managed'
      && row.lifecycleStatus === 'active'
      && (row.mediaType === 'image' || row.mediaType === 'animation' || row.mediaType === 'video'));

    const anatomyRow = db.select({
      motionId: exerciseAnatomyDemos.motionId,
      cameraPreset: exerciseAnatomyDemos.cameraPreset,
      defaultPhase: exerciseAnatomyDemos.defaultPhase,
      playbackConfigJson: exerciseAnatomyDemos.playbackConfigJson,
      posterMediaAssetStableId: mediaAssets.stableId,
      posterManagementStatus: mediaAssets.managementStatus,
      posterAccessPolicy: mediaAssets.accessPolicy,
      posterLifecycleStatus: mediaAssets.lifecycleStatus,
    })
      .from(exerciseAnatomyDemos)
      .leftJoin(mediaAssets, eq(mediaAssets.id, exerciseAnatomyDemos.posterMediaAssetId))
      .where(eq(exerciseAnatomyDemos.exerciseId, exerciseId))
      .get();

    const anatomyDemo = anatomyRow && stableId
      ? currentAnatomyDemoByStableId([{ exerciseStableId: stableId, ...anatomyRow }]).get(stableId) ?? null
      : null;

    if (!usable && !anatomyDemo) return null;
    if (usable?.mediaType === 'video' && usable.thumbnailMediaAssetStableId) {
      return {
        mediaAssetStableId: usable.thumbnailMediaAssetStableId,
        mediaType: 'image',
        timeSeconds: null,
        anatomyDemo,
      };
    }
    return {
      mediaAssetStableId: usable?.mediaAssetStableId ?? null,
      mediaType: (usable?.mediaType as 'image' | 'animation' | 'video' | undefined) ?? null,
      timeSeconds: usable?.thumbnailTimeSeconds ?? null,
      anatomyDemo,
    };
  } catch {
    return null;
  }
}

/**
 * The library demo still of a video's or conversation's Exercise, same-origin for
 * frame markup's compare still (issue #293). Prefers the client's workout still
 * and falls back to the local Exercise Library for unscheduled exercises.
 */
export const GET: APIRoute = async ({ url }) => {
  const email = url.searchParams.get('email')?.trim().toLowerCase() || '';
  if (email.length > 254 || !/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(email)) {
    return Response.json({ error: 'Invalid client email' }, { status: 400, headers: { 'Cache-Control': 'private, no-store' } });
  }
  const read = (key: string) => url.searchParams.get(key)?.trim().slice(0, 200) || null;
  return loadDemoStill(
    email,
    {
      workoutDate: read('workoutDate'),
      occurrenceId: read('occurrenceId'),
      exerciseName: read('exercise'),
      exerciseStableId: read('exerciseStableId'),
    },
    { lookupLibraryExercise: lookupLocalLibraryDemo },
  );
};
