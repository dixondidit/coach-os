import { createHash } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { isCameraPreset } from 'anatomy-rig-viewer/registry';
import { parseAnatomyPlaybackConfigJson, type AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import { db } from '../db';
import { clientExercises, clientResources, exerciseAliases, exerciseAnatomyDemos, exerciseIdentities, exerciseMedia, exerciseMediaDetails, exercises, exerciseModalities, exerciseTags, feedback, history, libraryBaselines, libraryChangeFields, localDrafts, mediaAssets, modalities, tags } from '../db/schema';
import { fetchLibrarySnapshot } from './libraryApi';
import { productionD1 } from './productionD1';
import { parseLibraryBaselineSnapshot } from './libraryBaseline';
import { prescriptionMediaFromSnapshot } from './planMediaPublication';
import { prescriptionMediaType, type PrescriptionMediaSnapshot } from '../../../../src/lib/prescriptionMedia';
import { prescriptionLeaves, type ProgramDay } from '../../../../src/lib/programGroups';
import { sessionToDay } from './programGroups';
import { coachDay } from './dateKeys';
import { loadRecordedHistory } from './clientProgressLoader';

export function normalizeClientEmail(raw: string | undefined, encoded = false): string | null {
  if (!raw) return null;
  try { const email = (encoded ? decodeURIComponent(raw) : raw).trim().toLowerCase(); return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null; }
  catch { return null; }
}

/** The client's published plan, parsed, or null when the client has none. */
export async function loadPublishedClientData(email: string): Promise<any | null> {
  const data = await productionD1.loadPlan(email);
  return data ? JSON.parse(data) : null;
}

/**
 * The baseline Build publishes against: a hash of the raw plan string it
 * loaded, or null when the client had no plan. /api/publish refuses a
 * publication whose baseline no longer matches the published plan.
 */
export const publishedPlanHash = (data: string | null) => data === null ? null : createHash('sha256').update(data).digest('hex');

export async function loadClientWorkspace(email: string) {
  // These reads are independent. Only the Library can fall back to the mirror.
  const [publishedData, published] = await Promise.all([
    productionD1.loadPlan(email),
    process.env.COACH_OS_LIBRARY_API_URL ? fetchLibrarySnapshot().catch(error => {
      console.error('Failed to fetch current Library snapshot; using local baseline:', error);
      return null;
    }) : null,
  ]);
  let currentClientData = publishedData ? JSON.parse(publishedData) : null;
  // Coach's local date, not UTC's, so an evening load keeps today's workout out of the past (#374).
  const today = coachDay();
  // Dates the client's dashboard shows a workout on, read before the draft is
  // laid over the plan, so Build can tell a cleared published day (#350).
  const publishedDates = ((currentClientData?.trainingPlan || []) as ProgramDay[]).filter(workout => prescriptionLeaves(sessionToDay(workout)).length > 0).map(workout => workout.date);
  const publishedWorkouts = structuredClone(((currentClientData?.trainingPlan || []) as ProgramDay[]).filter(workout => workout.date < today && prescriptionLeaves(workout).length > 0));
  const [baseExercises, mediaRows, anatomyRows, tagRows, modalityRows, aliasRows, latestBaselines, changes] = await Promise.all([
    db.select({ id: exercises.id, stableId: exerciseIdentities.stableId, name: exercises.name, isActive: exercises.isActive }).from(exercises).innerJoin(exerciseIdentities, eq(exerciseIdentities.exerciseId, exercises.id)),
    db.select({ exerciseId: exerciseMedia.exerciseId, url: exerciseMedia.url, mediaType: exerciseMedia.mediaType, exerciseMediaStableId: exerciseMediaDetails.stableId, mediaAssetStableId: mediaAssets.stableId, containsSpokenInstruction: mediaAssets.containsSpokenInstruction, isPrimary: exerciseMedia.isPrimary, displayOrder: exerciseMedia.displayOrder, caption: exerciseMediaDetails.caption, accessibilityDescription: exerciseMediaDetails.accessibilityDescription, thumbnailTimeSeconds: exerciseMediaDetails.thumbnailTimeSeconds }).from(exerciseMedia).leftJoin(exerciseMediaDetails, eq(exerciseMediaDetails.exerciseMediaId, exerciseMedia.id)).leftJoin(mediaAssets, eq(mediaAssets.id, exerciseMediaDetails.mediaAssetId)).orderBy(exerciseMedia.displayOrder, exerciseMedia.id),
    db.select({ exerciseId: exerciseAnatomyDemos.exerciseId, motionId: exerciseAnatomyDemos.motionId, cameraPreset: exerciseAnatomyDemos.cameraPreset, defaultPhase: exerciseAnatomyDemos.defaultPhase, playbackConfigJson: exerciseAnatomyDemos.playbackConfigJson, posterMediaAssetStableId: mediaAssets.stableId }).from(exerciseAnatomyDemos).leftJoin(mediaAssets, eq(mediaAssets.id, exerciseAnatomyDemos.posterMediaAssetId)).catch(() => [] as Array<{ exerciseId: number; motionId: string; cameraPreset: string | null; defaultPhase: string | null; playbackConfigJson: string; posterMediaAssetStableId: string | null }>),
    db.select({ exerciseId: exerciseTags.exerciseId, name: tags.name, status: tags.governanceStatus }).from(exerciseTags).innerJoin(tags, eq(tags.id, exerciseTags.tagId)).orderBy(exerciseTags.displayOrder),
    db.select({ exerciseId: exerciseModalities.exerciseId, name: modalities.name, status: modalities.governanceStatus }).from(exerciseModalities).innerJoin(modalities, eq(modalities.id, exerciseModalities.modalityId)).orderBy(exerciseModalities.displayOrder),
    db.select({ exerciseId: exerciseAliases.exerciseId, alias: exerciseAliases.alias }).from(exerciseAliases), db.select().from(libraryBaselines).orderBy(desc(libraryBaselines.pulledAt)).limit(1), db.select({ stableId: libraryChangeFields.stableId, field: libraryChangeFields.field }).from(libraryChangeFields),
  ]);
  // Only a snapshot fetched now is authoritative. The stored baseline is merely
  // the last pull, so it supplies identities the mirror lacks and nothing more.
  const baseline = published ?? (latestBaselines[0] ? parseLibraryBaselineSnapshot(JSON.parse(latestBaselines[0].snapshotJson)) : null);
  const localIds = new Set(baseExercises.map(item => item.stableId));
  const sources = [...baseExercises, ...(baseline?.exercises.filter(item => !localIds.has(item.stableId)).map(item => ({ id: item.sourceId, stableId: item.stableId, name: item.canonicalName, isActive: item.isActive })) || [])];
  const drafts = new Set(changes.filter(item => item.field === 'newExercise').map(item => item.stableId));
  const terms = (items: Array<{ name: string; governanceStatus: string }>) => items.map(term => ({ name: term.name, governanceStatus: term.governanceStatus }));
  const localAnatomyByExercise = new Map<number, AnatomyDemoSpec>(anatomyRows.map((row) => [
    row.exerciseId,
    {
      motionId: row.motionId,
      cameraPreset: row.cameraPreset && isCameraPreset(row.cameraPreset) ? row.cameraPreset : null,
      defaultPhase: row.defaultPhase || null,
      playbackConfig: parseAnatomyPlaybackConfigJson(row.playbackConfigJson),
      poster: row.posterMediaAssetStableId ? { mediaAssetStableId: row.posterMediaAssetStableId } : null,
    },
  ]));
  const localSpokenMap = Object.fromEntries(mediaRows.filter((row) => row.mediaAssetStableId && row.containsSpokenInstruction).map((row) => [row.mediaAssetStableId!, true]));
  const initialExercises = sources.map(exercise => {
    const local = localIds.has(exercise.stableId), remote = baseline?.exercises.find(item => item.stableId === exercise.stableId), isDraft = drafts.has(exercise.stableId);
    // A mirrored identity takes every Library field from the published projection,
    // including known-empty media; only its local ID remains, for history and
    // assignments. Unpublished new exercises, and any load where the snapshot
    // is unavailable, keep the local mirror.
    const authoritative = published && (!local || !isDraft) ? published.exercises.find(item => item.stableId === exercise.stableId) : undefined;
    if (authoritative) {
      const media = authoritative.media.slice().sort((a, b) => a.displayOrder - b.displayOrder).map(item => prescriptionMediaFromSnapshot(item, published!.mediaAssetTypes, published!.mediaAssetSpokenInstruction));
      return { ...exercise, name: authoritative.canonicalName, isActive: authoritative.isActive, tagTerms: terms(authoritative.tags), aliases: authoritative.aliases, modalityTerms: terms(authoritative.modalities), default_demo_url: authoritative.primaryDemo?.url || null, exerciseMedia: media, anatomyDemo: authoritative.anatomyDemo ?? null, isDraft };
    }
    const localMedia = mediaRows.filter(row => row.exerciseId === exercise.id), primary = localMedia.find(row => row.isPrimary), snapshot = remote?.media.slice().sort((a, b) => a.displayOrder - b.displayOrder);
    const spokenMap = baseline?.mediaAssetSpokenInstruction ?? localSpokenMap;
    const media = snapshot?.length ? snapshot.map(item => prescriptionMediaFromSnapshot(item, baseline?.mediaAssetTypes, spokenMap)) : localMedia.map(item => toMedia({ ...item, exerciseMediaStableId: item.exerciseMediaStableId || `exercise-media:${exercise.stableId}:${item.displayOrder}`, thumbnail: item.thumbnailTimeSeconds === null ? null : { mediaAssetStableId: null, timeSeconds: item.thumbnailTimeSeconds }, containsSpokenInstruction: Boolean(item.containsSpokenInstruction) }));
    const anatomyDemo = local ? (localAnatomyByExercise.get(exercise.id) ?? remote?.anatomyDemo ?? null) : (remote?.anatomyDemo ?? null);
    // Published, not staged, yet absent from the Library: it no longer exists,
    // so it stays readable for existing prescriptions but is not offered.
    const retired = Boolean(published && local && !isDraft);
    return { ...exercise, name: local ? exercise.name : remote?.canonicalName || exercise.name, isActive: retired ? false : (local ? exercise.isActive : remote?.isActive ?? exercise.isActive) ?? true, tagTerms: local ? tagRows.filter(row => row.exerciseId === exercise.id).map(row => ({ name: row.name, governanceStatus: row.status })) : terms(remote?.tags || []), aliases: local ? aliasRows.filter(row => row.exerciseId === exercise.id).map(row => row.alias) : remote?.aliases || [], modalityTerms: local ? modalityRows.filter(row => row.exerciseId === exercise.id).map(row => ({ name: row.name, governanceStatus: row.status })) : terms(remote?.modalities || []), default_demo_url: local ? primary?.url || remote?.primaryDemo?.url || null : remote?.primaryDemo?.url || null, exerciseMedia: media.length ? media : undefined, anatomyDemo, isDraft };
  });
  const [clientHistory, assigned, initialResources, clientFeedback, draft] = await Promise.all([
    db.select().from(history).where(eq(history.client_email, email)).orderBy(desc(history.date)), db.select({ id: clientExercises.exerciseId }).from(clientExercises).where(eq(clientExercises.clientEmail, email)), db.select().from(clientResources).where(eq(clientResources.clientEmail, email)).orderBy(desc(clientResources.createdAt)), db.select().from(feedback).where(eq(feedback.clientEmail, email)).orderBy(desc(feedback.createdAt)), db.select().from(localDrafts).where(eq(localDrafts.clientEmail, email)).get(),
  ]);
  const publishedNotes = currentClientData?.coachNotes || '';
  const publishedPlan: ProgramDay[] = currentClientData?.trainingPlan || [];
  let draftSavedAt: number | null = null, initialWeekStart: string | null = null, draftDates: string[] = [];
  if (draft) { draftSavedAt = draft.savedAt ?? null; initialWeekStart = draft.weekStart; const sessions = JSON.parse(draft.weekPlan); const dates = new Set<string>(sessions.map((item: any) => item.date)); draftDates = [...dates]; currentClientData ||= { name: email.split('@')[0], email, trainingPlan: [] }; currentClientData.trainingPlan = [...(currentClientData.trainingPlan || []).filter((item: any) => !dates.has(item.date)), ...sessions].sort((a: any, b: any) => a.date.localeCompare(b.date));
    // The draft's coach notes override the published value. NULL means the draft
    // never owned them (a legacy row or an omitted field) and inherits; any string,
    // including an intentionally cleared '', is the draft's value.
    if (draft.coachNotes !== null) currentClientData.coachNotes = draft.coachNotes; }
  return { clientEmail: email, initialExercises, clientHistory, initialData: currentClientData, initialAssignedExercises: assigned.map(item => item.id), initialResources, draftSavedAt, initialWeekStart, draftDates, clientFeedback, libraryChangeCount: changes.length, publishedWorkouts, publishedDates, publishedNotes, draftOriginals: publishedPlan.filter(day => draftDates.includes(day.date)), publishedPlanHash: publishedPlanHash(publishedData), recordedHistory: loadRecordedHistory(email, today) };
}

function toMedia(media: { exerciseMediaStableId: string; mediaAssetStableId: string | null; mediaType: unknown; url: string; isPrimary: boolean; displayOrder: number; caption: string | null; accessibilityDescription: string | null; thumbnail: PrescriptionMediaSnapshot['thumbnail']; containsSpokenInstruction?: boolean }): PrescriptionMediaSnapshot {
  return { exerciseMediaStableId: media.exerciseMediaStableId, mediaAssetStableId: media.mediaAssetStableId, mediaType: prescriptionMediaType(media.mediaType), ...(media.mediaType === 'external' ? { url: media.url } : {}), isPrimary: media.isPrimary, displayOrder: media.displayOrder, caption: media.caption, accessibilityDescription: media.accessibilityDescription, thumbnail: media.thumbnail, ...(media.containsSpokenInstruction ? { containsSpokenInstruction: true } : {}) };
}
