import type { D1Database } from '@cloudflare/workers-types';
import { marked } from 'marked';
import type { AnatomyDemoSpec } from './anatomyDemo';
import { normalizePrescriptionName } from './prescriptionResolution';
import type { PrescriptionMediaSnapshot } from './prescriptionMedia';
import { prescriptionLeaves, type Prescription, type ProgramDay } from './programGroups';
import { loadAllActiveAnatomyDemos, loadCurrentAnatomyDemos, resolveCurrentAnatomyDemos } from './currentAnatomyDemo';
import { currentExerciseMediaByStableId, loadCurrentExerciseMedia, resolveCurrentExerciseMedia, type CurrentExerciseMediaRow } from './currentExerciseMedia';
import { loadExerciseGuideLinks, resolveExerciseGuideLinks } from './exerciseGuideDelivery';

type DashboardLibraryExercise = {
  id: number; stableId: string; name: string; tags: string | null; modality: string | null;
  default_demo_url: string | null; exerciseMedia?: PrescriptionMediaSnapshot[]; anatomyDemo?: AnatomyDemoSpec | null; isHistoricalSnapshot?: boolean;
};

export type ClientDashboardProfile = { name?: string; email?: string; coachNotes?: string; trainingPlan?: ProgramDay[] };
export type ClientDashboardTarget = { exists: boolean; paused?: boolean; archived: boolean; email: string; clientData: ClientDashboardProfile | null };

/**
 * Who the dashboard is showing, and their plan, from D1 alone (the legacy
 * content-collection seed was removed in #383). A D1 failure (or an unreadable
 * plan) throws, so a write route answers 5xx and the client keeps its queued
 * ticks and sets instead of dropping them on a 404 (issue #371).
 */
export async function resolveClientDashboardTarget(db: D1Database, email: string): Promise<ClientDashboardTarget> {
  const key = email.trim().toLowerCase();
  // Read together: one round trip instead of two, at the cost of an unused plan read for an archived client.
  const [profile, row] = await Promise.all([
    db.prepare('SELECT email, name, status FROM clients WHERE lower(email) = ?').bind(key).first<{email: string; name: string; status: string}>(),
    db.prepare('SELECT email, data FROM client_plans WHERE lower(email) = ?').bind(key).first<{email: string; data: string}>(),
  ]);
  if (profile?.status === 'archived') return { exists: true, archived: true, email: profile.email || key, clientData: null };

  const paused = profile?.status === 'paused';
  if (row?.data) {
    const clientData = JSON.parse(row.data) as ClientDashboardProfile;
    if (profile?.name) clientData.name = profile.name;
    return { exists: true, archived: false, paused, email: profile?.email || row.email || key, clientData };
  }

  if (paused) return { exists: true, archived: false, paused, email: profile.email || key, clientData: { name: profile.name, trainingPlan: [] } };
  return { exists: Boolean(profile), archived: false, email: profile?.email || key, clientData: null };
}

export async function loadClientWorkout(db: D1Database, target: ClientDashboardTarget, email: string, now = new Date()) {
  const clientData = target.clientData;
  if (target.archived || !clientData) return { available: false, clientName: '', notesHtml: '', plan: [] as ProgramDay[] };
  const before = new Date(now); before.setMonth(before.getMonth() - 3);
  const after = new Date(now); after.setMonth(after.getMonth() + 3);
  const filtered = (clientData.trainingPlan || []).filter(session => {
    const date = new Date(session.date);
    return date >= before && date <= after;
  });
  const withNotes = async (node: any): Promise<any> => {
    if (!node || node.kind !== 'group') return node;
    return { ...node, ...(node.notes ? { notesHtml: await marked.parse(node.notes, { breaks: true }) } : {}), children: await Promise.all((node.children || []).map(withNotes)) };
  };
  const plan = await Promise.all(filtered.map(async session => ({
    ...session,
    ...(session.notes?.trim() ? { notesHtml: await marked.parse(session.notes, { breaks: true }) } : {}),
    nodes: await Promise.all((session.nodes || []).map(withNotes)),
  })));
  let resolvedPlan = plan;
  try { resolvedPlan = resolveCurrentExerciseMedia(plan, await loadCurrentExerciseMedia(db, plan)); }
  catch (error) { console.error('Current exercise media lookup failed:', error); }
  try { resolvedPlan = resolveCurrentAnatomyDemos(resolvedPlan, await loadCurrentAnatomyDemos(db, resolvedPlan)); }
  catch (error) { console.error('Current anatomy demo lookup failed:', error); }
  // Guide Links are a live read, never snapshotted (ADR 0041): without them the workout still renders.
  try { resolvedPlan = resolveExerciseGuideLinks(resolvedPlan, await loadExerciseGuideLinks(db, resolvedPlan)); }
  catch (error) { console.error('Exercise Guide Link lookup failed:', error); }
  return {
    available: true,
    clientName: clientData.name || email,
    notesHtml: clientData.coachNotes ? await marked.parse(clientData.coachNotes, { breaks: true }) : '',
    plan: resolvedPlan,
  };
}

export async function loadClientLibrary(db: D1Database, email: string) {
  const planResult = await db.prepare('SELECT data FROM client_plans WHERE email = ?').bind(email).first<{data: string}>();
  const prescriptions: Prescription[] = [];
  if (planResult?.data) {
    const plan = JSON.parse(planResult.data) as { trainingPlan?: ProgramDay[] };
    for (const day of plan.trainingPlan || []) for (const { prescription } of prescriptionLeaves(day)) if (prescription.name) prescriptions.push(prescription);
  }
  const assignedResult = await db.prepare('SELECT exercise_id FROM client_exercises WHERE client_email = ?').bind(email).all<{exercise_id: number}>();
  const assignedIds = (assignedResult.results || []).map(row => row.exercise_id);
  const normalized = await db.prepare(`
    SELECT exercises.id, exercise_identities.stable_id AS stableId, exercises.name, exercises.is_active AS isActive,
      COALESCE((SELECT json_group_array(tags.name) FROM exercise_tags JOIN tags ON tags.id = exercise_tags.tag_id WHERE exercise_tags.exercise_id = exercises.id AND tags.governance_status NOT IN ('archived', 'merged')), '[]') AS tags,
      (SELECT modalities.name FROM exercise_modalities JOIN modalities ON modalities.id = exercise_modalities.modality_id WHERE exercise_modalities.exercise_id = exercises.id AND modalities.governance_status NOT IN ('archived', 'merged') ORDER BY exercise_modalities.display_order LIMIT 1) AS modality,
      (SELECT url FROM exercise_media WHERE exercise_media.exercise_id = exercises.id AND is_primary = 1 ORDER BY display_order LIMIT 1) AS default_demo_url,
      COALESCE((SELECT json_group_array(exercise_aliases.normalized_alias) FROM exercise_aliases WHERE exercise_aliases.exercise_id = exercises.id), '[]') AS aliases
    FROM exercises JOIN exercise_identities ON exercise_identities.exercise_id = exercises.id
  `).all<DashboardLibraryExercise & {isActive: number; aliases: string}>();
  const normalizedMedia = await db.prepare(`
    SELECT exercise_media.exercise_id AS exerciseId, exercise_identities.stable_id AS exerciseStableId,
      exercise_media_details.stable_id AS exerciseMediaStableId, media_assets.stable_id AS mediaAssetStableId,
      exercise_media.url, exercise_media.media_type AS mediaType, exercise_media.is_primary AS isPrimary,
      exercise_media.display_order AS displayOrder, exercise_media_details.caption,
      exercise_media_details.accessibility_description AS accessibilityDescription,
      thumbnail_assets.stable_id AS thumbnailMediaAssetStableId,
      exercise_media_details.thumbnail_time_seconds AS thumbnailTimeSeconds,
      media_assets.management_status AS mediaManagementStatus, media_assets.access_policy AS mediaAccessPolicy,
      media_assets.lifecycle_status AS mediaLifecycleStatus,
      media_assets.contains_spoken_instruction AS containsSpokenInstruction,
      thumbnail_assets.management_status AS thumbnailManagementStatus,
      thumbnail_assets.access_policy AS thumbnailAccessPolicy, thumbnail_assets.lifecycle_status AS thumbnailLifecycleStatus
    FROM exercise_media JOIN exercise_identities ON exercise_identities.exercise_id = exercise_media.exercise_id
    LEFT JOIN exercise_media_details ON exercise_media_details.exercise_media_id = exercise_media.id
    LEFT JOIN media_assets ON media_assets.id = exercise_media_details.media_asset_id
    LEFT JOIN media_assets AS thumbnail_assets ON thumbnail_assets.id = exercise_media_details.thumbnail_media_asset_id
    ORDER BY exercise_media.exercise_id, exercise_media.display_order, exercise_media.id
  `).all<CurrentExerciseMediaRow & {exerciseId: number}>();
  const currentMedia = currentExerciseMediaByStableId(normalizedMedia.results || []);
  const currentAnatomy = await loadAllActiveAnatomyDemos(db);
  const rows = (normalized.results || []).map(row => ({
    ...row, exerciseMedia: currentMedia.get(row.stableId), anatomyDemo: currentAnatomy.get(row.stableId) ?? null, normalizedName: normalizePrescriptionName(row.name),
    normalizedAliases: JSON.parse(row.aliases) as string[],
  }));
  const historicalStableIds = new Set(prescriptions.map(item => item.exerciseStableId).filter(Boolean));
  const historicalNames = new Set(prescriptions.filter(item => !item.exerciseStableId).map(item => normalizePrescriptionName(item.name)));
  const resolvedHistoricalNames = new Set<string>();
  const exercises: DashboardLibraryExercise[] = rows.filter(row => {
    const historical = historicalStableIds.has(row.stableId) || historicalNames.has(row.normalizedName) || row.normalizedAliases.some(alias => historicalNames.has(alias));
    if (historical) { resolvedHistoricalNames.add(row.normalizedName); row.normalizedAliases.forEach(alias => resolvedHistoricalNames.add(alias)); }
    return row.isActive === 1 && (assignedIds.includes(row.id) || historical);
  }).map(({ isActive: _active, aliases: _aliases, normalizedName: _name, normalizedAliases: _aliasesNorm, ...row }) => {
    const snapshot = prescriptions.find(item => item.exerciseStableId === row.stableId && item.exerciseMedia?.length)?.exerciseMedia;
    const snapshotAnatomy = prescriptions.find(item => item.exerciseStableId === row.stableId && item.anatomyDemo)?.anatomyDemo ?? null;
    const anatomyDemo = row.anatomyDemo ?? snapshotAnatomy;
    return { ...row, exerciseMedia: row.exerciseMedia?.length ? row.exerciseMedia : snapshot, ...(anatomyDemo ? { anatomyDemo } : {}) };
  });
  for (const [index, prescription] of prescriptions.entries()) {
    const normalizedName = normalizePrescriptionName(prescription.name);
    const resolved = prescription.exerciseStableId ? rows.find(row => row.stableId === prescription.exerciseStableId)
      : rows.find(row => row.normalizedName === normalizedName || row.normalizedAliases.includes(normalizedName));
    if (resolved?.isActive === 1 || (!prescription.exerciseStableId && resolvedHistoricalNames.has(normalizedName))) continue;
    const demo = prescription.demo?.images?.[0] || prescription.demo?.gif || prescription.demo?.video || null;
    exercises.push({ id: -(index + 1), stableId: prescription.exerciseStableId || `historical:${index}`, name: prescription.name, tags: '[]', modality: null, default_demo_url: demo, exerciseMedia: prescription.exerciseMedia, ...(prescription.anatomyDemo ? { anatomyDemo: prescription.anatomyDemo } : {}), isHistoricalSnapshot: true });
  }
  return { exercises, assignedIds };
}

export async function loadClientResources(db: D1Database, email: string) {
  const result = await db.prepare('SELECT * FROM client_resources WHERE client_email = ? ORDER BY created_at DESC').bind(email).all();
  return { resources: result.results || [] };
}

/**
 * Every dashboard visit the client has made, newest first (issue #343).
 * `trackVisit` writes one row per server-rendered dashboard page load and
 * skips the coach's own account, so this is a page-load record, not live
 * presence. Times are unix seconds.
 */
export async function loadClientActivity(db: D1Database, email: string) {
  const rows = await db.prepare('SELECT id, path, created_at FROM client_activity WHERE lower(client_email) = lower(?) ORDER BY created_at DESC, id DESC').bind(email).all<{ id: number; path: string; created_at: number | null }>();
  const visits = (rows.results || []).map(row => ({ id: row.id, path: row.path, createdAt: row.created_at }));
  return { latestVisitAt: visits.reduce<number | null>((latest, visit) => visit.createdAt !== null && (latest === null || visit.createdAt > latest) ? visit.createdAt : latest, null), visits };
}
