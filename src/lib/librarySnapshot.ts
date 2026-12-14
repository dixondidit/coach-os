import type { D1Database } from '@cloudflare/workers-types';
import {
  parseAnatomyPlaybackConfigJson,
  type AnatomyDemoSpec,
} from './anatomyDemo';
import { isCameraPreset } from 'anatomy-rig-viewer/registry';
import type { GovernedTerm } from './libraryVocabularyModel';
import type { ExerciseMediaSnapshot, MediaType } from './mediaModel';
import { parseRecognizedCloudflareDeliveryUrl, providerIdentity } from './mediaMigration';
import { prescriptionLeaves, type ProgramDay } from './programGroups';

export interface LibrarySnapshot {
  version: string;
  exercises: LibrarySnapshotExercise[];
  vocabulary: LibraryTerm[];
  resolutions: LibraryResolution[];
  unresolvedPrescriptions: UnresolvedPrescription[];
  /**
   * What each linked Media Asset actually is, keyed by its stable identity —
   * independent of how today's Media Access Policy makes it serve. A public
   * Managed Media Asset projects into `media` as an External Media Reference,
   * so this is the only place the asset's own type survives. It sits beside the
   * Exercises rather than inside an Exercise Media item because a composition
   * item is validated strictly: its fields are what a coach composes.
   */
  mediaAssetTypes: Record<string, MediaType>;
  /**
   * Whether each linked Stream Media Asset is flagged `contains_spoken_instruction`.
   * Sits beside `mediaAssetTypes` outside the version hash so toggling caption/spoken
   * metadata does not churn every Library Baseline version.
   */
  mediaAssetSpokenInstruction?: Record<string, boolean>;
}

/**
 * A Prescription name in a client plan that resolves to no Exercise.
 *
 * A `historical-only` resolution says the name is not worth pestering the Coach
 * about, and it is normally taken at its word. It stops being taken at its word
 * once the name has media consequences: a Prescription with no Exercise carries
 * no Media Asset identity, so whatever provider URL it holds is a raw reference,
 * and a raw reference is what refuses a private adoption. Such a name is still a
 * live decision no matter what was once decided about it, so it comes back.
 */
export interface UnresolvedPrescription {
  name: string;
  count: number;
  occurrences: PrescriptionOccurrence[];
  /** Carries a `historical-only` resolution, and is here anyway. */
  historicalOnly: boolean;
  /** Distinct catalogued Media Assets these Prescriptions still name by raw provider URL. */
  rawMediaAssetCount: number;
  /** Of those, the ones this name still keeps out of a private adoption. */
  blockedMediaAssetCount: number;
}

export interface LibrarySnapshotExercise {
  sourceId: number;
  stableId: string;
  canonicalName: string;
  isActive: boolean;
  primaryDemo: ExerciseMediaSnapshot | null;
  media: ExerciseMediaSnapshot[];
  tags: LibraryTerm[];
  modalities: LibraryTerm[];
  /** Guide Links: slugs of the Guides this Exercise carries, in display order (ADR 0041). */
  guides: string[];
  /** Dedicated 3D anatomy demo sidecar mapping (#632), or null when unmapped. */
  anatomyDemo?: AnatomyDemoSpec | null;
  aliases: string[];
  historicalPrescriptionCount: number;
  directAssignmentCount: number;
  malformedLegacyFields: Array<'tags' | 'modalities'>;
}

export type LibraryTerm = GovernedTerm;

export interface LibraryResolution {
  id: string;
  resolutionType: string;
  subjectType: string;
  subjectStableId: string;
  detailsJson: string;
}

interface ExerciseRow {
  sourceId: number;
  stableId: string;
  canonicalName: string;
  isActive: number;
  legacyTags: string | null;
  legacyModality: string | null;
}

interface TermRow extends LibraryTerm {
  sourceId: number;
}

interface VocabularyRow {
  stableId: string;
  name: string;
  governanceStatus: LibraryTerm['governanceStatus'];
}

interface MediaRow {
  sourceId: number;
  stableId: string;
  mediaAssetStableId: string | null;
  url: string;
  mediaType: string;
  mediaAssetMediaType: MediaType | null;
  containsSpokenInstruction: number | null;
  isPrimary: number;
  displayOrder: number;
  caption: string | null;
  accessibilityDescription: string | null;
  thumbnailMediaAssetStableId: string | null;
  thumbnailTimeSeconds: number | null;
}

interface AliasRow {
  sourceId: number;
  alias: string;
}

interface GuideRow {
  sourceId: number;
  guideSlug: string;
}

interface AnatomyDemoRow {
  sourceId: number;
  motionId: string;
  cameraPreset: string | null;
  defaultPhase: string | null;
  playbackConfigJson: string;
  posterMediaAssetStableId: string | null;
  posterMediaType: MediaType | null;
}

interface CountRow { sourceId: number; count: number }
interface PlanRow { email: string; data: string }
export interface PrescriptionOccurrence { clientEmail: string; date: string; sectionTitle: string }
/**
 * `value` is the published Prescription itself, kept unparsed and uncopied so
 * the media it names is only ever read for the Prescriptions that turn out to
 * have no Exercise. Reading every Prescription would walk the whole of every
 * plan, which is the cost this snapshot has already been taught to avoid.
 */
interface PrescriptionReference { name: string; exerciseStableId?: string; occurrence: PrescriptionOccurrence; value: unknown }

/** A Media Asset a raw provider URL in a plan could be naming. */
export interface CataloguedMediaAsset { stableId: string; provider: string; providerAssetId: string }

interface MediaAssetRow extends CataloguedMediaAsset { adoptable: number }

/** A Media Asset the adoption review would still consider — see the query below. */
const ADOPTABLE_MEDIA_ASSET = `CASE WHEN media_assets.adoption_review_status != 'adopted'
        AND EXISTS (SELECT 1 FROM media_migration_evidence WHERE media_asset_id = media_assets.id)
       THEN 1 ELSE 0 END`;

export async function readLibrarySnapshot(db: D1Database): Promise<LibrarySnapshot> {
  const [exerciseResult, tagResult, modalityResult, allTagsResult, allModalitiesResult, mediaResult, aliasResult, resolutionResult, assignmentResult, planResult, mediaAssetResult, guideResult, anatomyResult] = await Promise.all([
    db.prepare(`
      SELECT
        exercises.id AS sourceId,
        exercise_identities.stable_id AS stableId,
        exercises.name AS canonicalName,
        exercises.is_active AS isActive
        , exercises.tags AS legacyTags
        , exercises.modality AS legacyModality
      FROM exercises
      JOIN exercise_identities ON exercise_identities.exercise_id = exercises.id
      ORDER BY exercises.name
    `).all<ExerciseRow>(),
    db.prepare(`
      SELECT
        exercise_tags.exercise_id AS sourceId,
        COALESCE(tags.stable_id, 'tag:' || tags.id) AS stableId,
        'tag' AS type,
        tags.name,
        tags.governance_status AS governanceStatus
      FROM exercise_tags
      JOIN tags ON tags.id = exercise_tags.tag_id
      ORDER BY exercise_tags.exercise_id, exercise_tags.display_order, tags.name
    `).all<TermRow>(),
    db.prepare(`
      SELECT
        exercise_modalities.exercise_id AS sourceId,
        COALESCE(modalities.stable_id, 'modality:' || modalities.id) AS stableId,
        'modality' AS type,
        modalities.name,
        modalities.governance_status AS governanceStatus
      FROM exercise_modalities
      JOIN modalities ON modalities.id = exercise_modalities.modality_id
      ORDER BY exercise_modalities.exercise_id, exercise_modalities.display_order, modalities.name
    `).all<TermRow>(),
    db.prepare(`SELECT COALESCE(stable_id, 'tag:' || id) AS stableId, name, governance_status AS governanceStatus FROM tags ORDER BY name`).all<VocabularyRow>(),
    db.prepare(`SELECT COALESCE(stable_id, 'modality:' || id) AS stableId, name, governance_status AS governanceStatus FROM modalities ORDER BY name`).all<VocabularyRow>(),
    db.prepare(`
      SELECT
        exercise_media.exercise_id AS sourceId,
        COALESCE(exercise_media_details.stable_id, 'exercise-media:' || exercise_media.id) AS stableId,
        media_assets.stable_id AS mediaAssetStableId,
        CASE
          WHEN media_assets.id IS NULL THEN exercise_media.url
          WHEN media_assets.provider = 'cloudflare-images'
            THEN COALESCE(json_extract(media_assets.provider_metadata_json, '$.deliveryUrl'), exercise_media.url)
          ELSE COALESCE(json_extract(media_assets.provider_metadata_json, '$.previewUrl'), exercise_media.url)
        END AS url,
        exercise_media.media_type AS mediaType,
        media_assets.media_type AS mediaAssetMediaType,
        media_assets.contains_spoken_instruction AS containsSpokenInstruction,
        exercise_media.is_primary AS isPrimary,
        exercise_media.display_order AS displayOrder,
        exercise_media_details.caption,
        exercise_media_details.accessibility_description AS accessibilityDescription,
        thumbnail_assets.stable_id AS thumbnailMediaAssetStableId,
        exercise_media_details.thumbnail_time_seconds AS thumbnailTimeSeconds
      FROM exercise_media
      LEFT JOIN exercise_media_details ON exercise_media_details.exercise_media_id = exercise_media.id
      LEFT JOIN media_assets ON media_assets.id = exercise_media_details.media_asset_id
      LEFT JOIN media_assets AS thumbnail_assets ON thumbnail_assets.id = exercise_media_details.thumbnail_media_asset_id
      ORDER BY exercise_media.exercise_id, exercise_media.display_order, exercise_media.id
    `).all<MediaRow>(),
    db.prepare(`
      SELECT exercise_id AS sourceId, alias
      FROM exercise_aliases
      ORDER BY exercise_id, alias
    `).all<AliasRow>(),
    db.prepare(`
      SELECT
        id,
        resolution_type AS resolutionType,
        subject_type AS subjectType,
        subject_stable_id AS subjectStableId,
        details_json AS detailsJson
      FROM library_resolutions
      ORDER BY resolved_at, id
    `).all<LibraryResolution>(),
    db.prepare(`SELECT exercise_id AS sourceId, COUNT(*) AS count FROM client_exercises GROUP BY exercise_id`).all<CountRow>(),
    db.prepare(`SELECT email, data FROM client_plans`).all<PlanRow>(),
    // Every provider asset id a plan's raw URL could still be naming. The
    // migration evidence is unioned in because Cloudflare Images rotates an
    // image's id when its Access Policy changes: a plan frozen before adoption
    // holds the id the evidence recorded, which the asset itself no longer has.
    //
    // `adoptable` mirrors the adoption review's own population — an asset it
    // would still consider, which is what a raw reference can hold back. The
    // rest are still worth counting: a name naming an adopted asset by raw URL
    // is serving a client the pre-adoption URL until the plan is republished.
    db.prepare(`
      SELECT
        media_assets.stable_id AS stableId,
        media_assets.provider AS provider,
        media_assets.provider_asset_id AS providerAssetId,
        ${ADOPTABLE_MEDIA_ASSET} AS adoptable
      FROM media_assets
      UNION
      SELECT
        media_assets.stable_id,
        media_migration_evidence.provider,
        media_migration_evidence.provider_asset_id,
        ${ADOPTABLE_MEDIA_ASSET}
      FROM media_migration_evidence
      JOIN media_assets ON media_assets.id = media_migration_evidence.media_asset_id
    `).all<MediaAssetRow>(),
    db.prepare(`
      SELECT exercise_id AS sourceId, guide_slug AS guideSlug
      FROM exercise_guides
      ORDER BY exercise_id, display_order, guide_slug
    `).all<GuideRow>(),
    db.prepare(`
      SELECT
        exercise_anatomy_demos.exercise_id AS sourceId,
        exercise_anatomy_demos.motion_id AS motionId,
        exercise_anatomy_demos.camera_preset AS cameraPreset,
        exercise_anatomy_demos.default_phase AS defaultPhase,
        exercise_anatomy_demos.playback_config_json AS playbackConfigJson,
        media_assets.stable_id AS posterMediaAssetStableId,
        media_assets.media_type AS posterMediaType
      FROM exercise_anatomy_demos
      LEFT JOIN media_assets ON media_assets.id = exercise_anatomy_demos.poster_media_asset_id
    `).all<AnatomyDemoRow>().catch((error) => {
      if (/no such table:\s*exercise_anatomy_demos\b/i.test(error instanceof Error ? error.message : String(error))) {
        return { results: [] as AnatomyDemoRow[] };
      }
      throw error;
    }),
  ]);

  const tagsByExercise = groupByExercise(tagResult.results);
  const modalitiesByExercise = groupByExercise(modalityResult.results);
  const mediaByExercise = groupByExercise(mediaResult.results).entries();
  const exerciseMedia = new Map<number, ExerciseMediaSnapshot[]>([...mediaByExercise].map(([sourceId, media]) => [sourceId, media.map((item) => ({
    stableId: item.stableId,
    mediaAssetStableId: item.mediaAssetStableId,
    url: item.url,
    mediaType: item.mediaType,
    isPrimary: item.isPrimary === 1,
    displayOrder: item.displayOrder,
    caption: item.caption,
    accessibilityDescription: item.accessibilityDescription,
    thumbnail: item.thumbnailMediaAssetStableId !== null || item.thumbnailTimeSeconds !== null
      ? { mediaAssetStableId: item.thumbnailMediaAssetStableId, timeSeconds: item.thumbnailTimeSeconds }
      : null,
  }))]));
  const mediaAssetTypes: Record<string, MediaType> = Object.fromEntries(mediaResult.results
    .filter((item): item is MediaRow & { mediaAssetStableId: string; mediaAssetMediaType: MediaType } =>
      item.mediaAssetStableId !== null && item.mediaAssetMediaType !== null)
    .map((item) => [item.mediaAssetStableId, item.mediaAssetMediaType]));
  const mediaAssetSpokenInstruction = Object.fromEntries(mediaResult.results
    .filter((item): item is MediaRow & { mediaAssetStableId: string } =>
      item.mediaAssetStableId !== null && item.containsSpokenInstruction === 1)
    .map((item) => [item.mediaAssetStableId, true]));
  const anatomyByExercise = new Map<number, AnatomyDemoSpec>();
  for (const row of anatomyResult.results || []) {
    if (row.posterMediaAssetStableId && row.posterMediaType) {
      mediaAssetTypes[row.posterMediaAssetStableId] = row.posterMediaType;
    }
    anatomyByExercise.set(row.sourceId, {
      motionId: row.motionId,
      cameraPreset: row.cameraPreset && isCameraPreset(row.cameraPreset) ? row.cameraPreset : null,
      defaultPhase: row.defaultPhase || null,
      playbackConfig: parseAnatomyPlaybackConfigJson(row.playbackConfigJson),
      poster: row.posterMediaAssetStableId ? { mediaAssetStableId: row.posterMediaAssetStableId } : null,
    });
  }
  const aliasesByExercise = groupByExercise(aliasResult.results);
  const guidesByExercise = groupByExercise(guideResult.results);
  const assignmentCounts = new Map(assignmentResult.results.map((row) => [row.sourceId, row.count]));
  const prescriptionReferences = planResult.results.flatMap((row) => prescriptionsFromPlan(row));
  const knownExerciseStableIds = new Set(exerciseResult.results.map((exercise) => exercise.stableId));
  const legacyPrescriptionsByName = new Map<string, { name: string; count: number; occurrences: PrescriptionOccurrence[] }>();
  const unknownIdentityPrescriptionsByName = new Map<string, { name: string; count: number; occurrences: PrescriptionOccurrence[] }>();
  const mediaAssetsByDeliveryKey = groupMediaAssetsByDeliveryKey(mediaAssetResult.results || []);
  const adoptableMediaAssetStableIds = new Set((mediaAssetResult.results || []).filter((asset) => asset.adoptable === 1).map((asset) => asset.stableId));
  const rawMediaAssetsByName = new Map<string, Set<string>>();
  for (const prescription of prescriptionReferences) {
    if (!prescription.exerciseStableId) addPrescriptionByName(legacyPrescriptionsByName, prescription);
    else if (!knownExerciseStableIds.has(prescription.exerciseStableId)) addPrescriptionByName(unknownIdentityPrescriptionsByName, prescription);
    else continue;
    // Scoped to the one Prescription, as the readiness gate scopes it: a sibling
    // Prescription naming the identity does not excuse this one's raw URL, so the
    // blocked assets are unioned per name rather than the evidence for them.
    const blocked = blockedMediaAssetStableIds(prescriptionMediaReferences(prescription.value), mediaAssetsByDeliveryKey);
    if (!blocked.length) continue;
    const key = normalizeName(prescription.name);
    const existing = rawMediaAssetsByName.get(key) || new Set<string>();
    for (const stableId of blocked) existing.add(stableId);
    rawMediaAssetsByName.set(key, existing);
  }

  const exercises = exerciseResult.results.map(({ legacyTags, legacyModality, ...exercise }) => {
    const media = exerciseMedia.get(exercise.sourceId) || [];
    return {
      ...exercise,
      isActive: exercise.isActive === 1,
      primaryDemo: media.find((item) => item.isPrimary) || null,
      media,
      tags: tagsByExercise.get(exercise.sourceId) || [],
      modalities: modalitiesByExercise.get(exercise.sourceId) || [],
      guides: (guidesByExercise.get(exercise.sourceId) || []).map((guide) => guide.guideSlug),
      anatomyDemo: anatomyByExercise.get(exercise.sourceId) || null,
      aliases: (aliasesByExercise.get(exercise.sourceId) || []).map((alias) => alias.alias),
      historicalPrescriptionCount: prescriptionReferences.filter((prescription) => prescription.exerciseStableId === exercise.stableId).length + [...new Set([exercise.canonicalName, ...(aliasesByExercise.get(exercise.sourceId) || []).map((alias) => alias.alias)].map(normalizeName))].reduce((total, name) => total + (legacyPrescriptionsByName.get(name)?.count || 0), 0),
      directAssignmentCount: assignmentCounts.get(exercise.sourceId) || 0,
      malformedLegacyFields: malformedLegacyClassification(legacyTags, legacyModality),
    };
  });
  const resolutions = resolutionResult.results;
  const vocabulary: LibraryTerm[] = [
    ...allTagsResult.results.map((term) => ({ ...term, type: 'tag' as const })),
    ...allModalitiesResult.results.map((term) => ({ ...term, type: 'modality' as const })),
  ];
  const resolvedNames = new Set(exercises.flatMap((exercise) => [exercise.canonicalName, ...exercise.aliases]).map(normalizeName));
  const historicalOnlyNames = new Set(resolutions.filter((resolution) => resolution.resolutionType === 'historical-only' && resolution.subjectType === 'unresolved-prescription').map((resolution) => resolution.subjectStableId));
  const unresolvedByName = new Map(unknownIdentityPrescriptionsByName);
  for (const [normalizedName, prescription] of legacyPrescriptionsByName) {
    if (!resolvedNames.has(normalizedName)) mergePrescription(unresolvedByName, normalizedName, prescription);
  }
  const unresolvedPrescriptions = surfacedUnresolvedPrescriptions({
    unresolvedByName,
    historicalOnlyNames,
    rawMediaAssetsByName,
    adoptableMediaAssetStableIds,
  });

  return {
    // The media counts are deliberately outside the hash for the same reason
    // `mediaAssetTypes` is: adopting an asset changes them, and adopting must
    // not churn every Library Baseline version. Which names are surfaced, and
    // whether one is historical-only, are decisions and do belong in it — with
    // the acknowledged corollary that discovering a Media Asset a hidden name
    // already pointed at moves that name into the set, and does churn it. That
    // is rare and one-way, where adoption is routine and touches every asset.
    version: await snapshotVersion({
      // Exercises with no Guide Links or Anatomy Demo hash identically to before,
      // so deploying them does not stale every existing staged change.
      exercises: exercises.map(({ guides, anatomyDemo, ...exercise }) => ({
        ...exercise,
        ...(guides.length ? { guides } : {}),
        ...(anatomyDemo ? { anatomyDemo } : {}),
      })),
      vocabulary,
      resolutions,
      unresolvedPrescriptions: unresolvedPrescriptions.map(({ rawMediaAssetCount, blockedMediaAssetCount, ...decided }) => decided),
    }),
    exercises,
    vocabulary,
    resolutions,
    unresolvedPrescriptions,
    // Deliberately outside the version hash: an asset's own type is catalogue
    // state, and linking one must not churn every Library Baseline version.
    mediaAssetTypes,
    mediaAssetSpokenInstruction,
  };
}

function addPrescriptionByName(target: Map<string, { name: string; count: number; occurrences: PrescriptionOccurrence[] }>, prescription: PrescriptionReference) {
  const key = normalizeName(prescription.name);
  mergePrescription(target, key, { name: prescription.name.trim(), count: 1, occurrences: [prescription.occurrence] });
}

function mergePrescription(target: Map<string, { name: string; count: number; occurrences: PrescriptionOccurrence[] }>, key: string, prescription: { name: string; count: number; occurrences: PrescriptionOccurrence[] }) {
  const current = target.get(key);
  target.set(key, { name: current?.name || prescription.name, count: (current?.count || 0) + prescription.count, occurrences: [...(current?.occurrences || []), ...prescription.occurrences] });
}

function prescriptionsFromPlan(row: PlanRow): PrescriptionReference[] {
  try {
    const plan = JSON.parse(row.data) as { trainingPlan?: ProgramDay[] };
    // An occurrence still names the section it sits in — which under the tree is
    // the nearest enclosing *titled* group, the walker's own answer.
    return (plan.trainingPlan || []).flatMap((day) => prescriptionLeaves(day).flatMap(({ prescription, sectionTitle }) => (
      typeof prescription.name === 'string' && prescription.name.trim()
        ? [{
          name: prescription.name,
          exerciseStableId: prescription.exerciseStableId || undefined,
          occurrence: { clientEmail: row.email, date: typeof day.date === 'string' ? day.date : '', sectionTitle },
          value: prescription,
        }]
        : []
    )));
  } catch { return []; }
}

function groupMediaAssetsByDeliveryKey(assets: CataloguedMediaAsset[]): Map<string, string[]> {
  return assets.reduce((groups, asset) => {
    const key = providerIdentity(asset.provider, asset.providerAssetId);
    groups.set(key, [...(groups.get(key) || []), asset.stableId]);
    return groups;
  }, new Map<string, string[]>());
}

/**
 * What one published Prescription names: the Media Asset identities it carries,
 * and every recognized provider delivery URL anywhere inside it. A Prescription
 * is small and shallow, so this reads all of it rather than guessing at which
 * field the URL is in — `demo.gif`, `demo.images` and a composed `exerciseMedia`
 * are all places one has legitimately lived.
 */
export function prescriptionMediaReferences(value: unknown): { identities: string[]; deliveryKeys: string[] } {
  const identities = new Set<string>();
  const deliveryKeys = new Set<string>();
  const walk = (node: unknown) => {
    if (typeof node === 'string') {
      const recognized = parseRecognizedCloudflareDeliveryUrl(node);
      if (recognized) deliveryKeys.add(providerIdentity(recognized.provider, recognized.providerAssetId));
      return;
    }
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      if (['mediaAssetStableId', 'media_asset_stable_id'].includes(key) && typeof item === 'string' && item) identities.add(item);
      else walk(item);
    }
  };
  walk(value);
  return { identities: [...identities], deliveryKeys: [...deliveryKeys] };
}

/**
 * The distinct Media Assets one Prescription still names by raw provider URL —
 * distinct because a rotated image answers to both its own id and the id its
 * migration evidence recorded, and that is one asset, not two.
 *
 * An identity the same Prescription carries settles that asset: "still contains
 * only the original URL" has always meant only, and only within one Prescription.
 *
 * This is a near relative of the readiness gate, not the gate itself, and it is
 * deliberately the looser of the two. It ignores the gate's `mediaType`
 * discriminator, so a Prescription naming an identity with no media type reads
 * as settled here while the gate still refuses it. It also matches an image on
 * `provider:providerAssetId` alone where the gate additionally requires the
 * URL's account delivery key to appear in that asset's evidence. Both are
 * acceptable because this only decides which names the Coach is shown; the gate
 * remains the only thing that decides an adoption.
 */
export function blockedMediaAssetStableIds(
  prescription: { identities: readonly string[]; deliveryKeys: readonly string[] },
  mediaAssetsByDeliveryKey: ReadonlyMap<string, readonly string[]>,
): string[] {
  const settled = new Set(prescription.identities);
  return [...new Set(prescription.deliveryKeys.flatMap((key) => [...(mediaAssetsByDeliveryKey.get(key) || [])]))]
    .filter((stableId) => !settled.has(stableId));
}

/**
 * Which unresolved names the Coach is asked to decide. An undecided name always
 * appears; a `historical-only` name appears only while its Prescriptions still
 * name a Media Asset by raw provider URL, which is the consequence that outlives
 * the decision to leave it alone.
 */
export function surfacedUnresolvedPrescriptions(options: {
  unresolvedByName: ReadonlyMap<string, { name: string; count: number; occurrences: PrescriptionOccurrence[] }>;
  historicalOnlyNames: ReadonlySet<string>;
  rawMediaAssetsByName: ReadonlyMap<string, ReadonlySet<string>>;
  adoptableMediaAssetStableIds: ReadonlySet<string>;
}): UnresolvedPrescription[] {
  return [...options.unresolvedByName.entries()].flatMap(([normalizedName, prescription]) => {
    const historicalOnly = options.historicalOnlyNames.has(normalizedName);
    const rawMediaAssets = options.rawMediaAssetsByName.get(normalizedName) || new Set<string>();
    if (historicalOnly && rawMediaAssets.size === 0) return [];
    return [{
      ...prescription,
      historicalOnly,
      rawMediaAssetCount: rawMediaAssets.size,
      blockedMediaAssetCount: [...rawMediaAssets].filter((stableId) => options.adoptableMediaAssetStableIds.has(stableId)).length,
    }];
  });
}

function malformedLegacyClassification(tags: string | null, modality: string | null) {
  const fields: Array<'tags' | 'modalities'> = [];
  try {
    const parsed = JSON.parse(tags || '[]');
    if (!Array.isArray(parsed) || parsed.some((tag) => typeof tag !== 'string' || !tag.trim())) fields.push('tags');
  } catch { fields.push('tags'); }
  if (modality !== null && !modality.trim()) fields.push('modalities');
  return fields;
}

function normalizeName(value: string) { return value.trim().toLocaleLowerCase(); }

function groupByExercise<T extends { sourceId: number }>(rows: T[]): Map<number, T[]> {
  return rows.reduce((groups, row) => {
    const existing = groups.get(row.sourceId) || [];
    existing.push(row);
    groups.set(row.sourceId, existing);
    return groups;
  }, new Map<number, T[]>());
}

/**
 * The version identifies the *Library*, so it hashes what a coach publishes.
 * `mediaAssetTypes` is catalogue state that changes when an asset is linked or
 * adopted, and must not churn every Library Baseline version.
 */
async function snapshotVersion(value: Omit<LibrarySnapshot, 'version' | 'mediaAssetTypes' | 'mediaAssetSpokenInstruction' | 'unresolvedPrescriptions' | 'exercises'> & {
  exercises: Array<Omit<LibrarySnapshotExercise, 'guides' | 'anatomyDemo'> & { guides?: string[]; anatomyDemo?: AnatomyDemoSpec | null }>;
  unresolvedPrescriptions: Array<Omit<UnresolvedPrescription, 'rawMediaAssetCount' | 'blockedMediaAssetCount'>>;
}): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
