import type { AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import type { ExerciseMediaSnapshot } from '../../../../src/lib/mediaModel';
import { prescriptionMediaType, type PrescriptionMediaSnapshot } from '../../../../src/lib/prescriptionMedia';
import { mapPrescriptions, type Prescription, type ProgramDay } from '../../../../src/lib/programGroups';
import { mediaAssetStableIdsInPlanData } from '../../../../src/lib/planPublication';

/**
 * An Exercise reduced to what composition needs: the three ways a Prescription
 * can name it, and its ordered Exercise Media already in Prescription shape.
 */
export interface ComposableExercise {
  stableId: string;
  canonicalName: string;
  aliases: readonly string[];
  media: readonly PrescriptionMediaSnapshot[];
  anatomyDemo?: AnatomyDemoSpec | null;
}

/** How much of a plan will carry Media Asset identity once it is published. */
export interface PlanMediaCoverage {
  total: number;
  withIdentity: number;
  withoutIdentity: number;
  /** Prescriptions whose Exercise could not be resolved at all — a naming problem. */
  unresolvedExercises: Array<{ name: string; count: number }>;
  /** Prescriptions whose Exercise resolved but holds no Exercise Media — a library gap. */
  exercisesWithoutMedia: Array<{ name: string; count: number }>;
}


/**
 * A published snapshot carries what the Media Asset *is*, not how today's Media
 * Access Policy makes it serve. The Exercise Library projects a public Managed
 * Media Asset as an External Media Reference, so taking the projection would
 * freeze `external` into the plan and leave it pointing at a URL that stops
 * resolving the moment that asset is adopted.
 *
 * The provider URL travels alongside as a fallback, so the same snapshot renders
 * before adoption — when no signed link can be produced — and after it.
 */
export function prescriptionMediaFromSnapshot(
  media: ExerciseMediaSnapshot,
  mediaAssetTypes: Readonly<Record<string, string>> = {},
  mediaAssetSpokenInstruction: Readonly<Record<string, boolean>> = {},
): PrescriptionMediaSnapshot {
  const assetType = media.mediaAssetStableId ? mediaAssetTypes[media.mediaAssetStableId] : undefined;
  const mediaType = prescriptionMediaType(assetType || media.mediaType);
  const carriesUrl = mediaType === 'external' || /^https?:\/\//i.test(media.url);
  const containsSpokenInstruction = Boolean(
    media.mediaAssetStableId && mediaAssetSpokenInstruction[media.mediaAssetStableId] === true,
  );
  return {
    exerciseMediaStableId: media.stableId,
    mediaAssetStableId: media.mediaAssetStableId,
    mediaType,
    ...(carriesUrl ? { url: media.url } : {}),
    isPrimary: media.isPrimary,
    displayOrder: media.displayOrder,
    caption: media.caption,
    accessibilityDescription: media.accessibilityDescription,
    thumbnail: media.thumbnail,
    ...(containsSpokenInstruction ? { containsSpokenInstruction: true } : {}),
  };
}

export function composableExercises(
  exercises: readonly {
    stableId: string;
    canonicalName: string;
    aliases: readonly string[];
    media: readonly ExerciseMediaSnapshot[];
    anatomyDemo?: AnatomyDemoSpec | null;
  }[],
  mediaAssetTypes: Readonly<Record<string, string>> = {},
  mediaAssetSpokenInstruction: Readonly<Record<string, boolean>> = {},
): ComposableExercise[] {
  return exercises.map((exercise) => ({
    stableId: exercise.stableId,
    canonicalName: exercise.canonicalName,
    aliases: exercise.aliases,
    media: exercise.media.map((media) => prescriptionMediaFromSnapshot(media, mediaAssetTypes, mediaAssetSpokenInstruction)),
    ...(exercise.anatomyDemo ? { anatomyDemo: exercise.anatomyDemo } : {}),
  }));
}

/**
 * Attach each Exercise's ordered Exercise Media to the Prescriptions that refer
 * to it, and report the coverage the publication will achieve. Additive and
 * pure: the legacy `demo` field is never touched, and a Prescription that gains
 * nothing is returned untouched — with no `exerciseMedia` key rather than an
 * empty array, because the client's exercise row reads a present-but-empty
 * value as "ordered media exists" and suppresses the legacy demo.
 */
export function composePlanMedia(input: {
  sessions: readonly ProgramDay[];
  exercises: readonly ComposableExercise[];
}): { sessions: ProgramDay[]; coverage: PlanMediaCoverage } {
  const index = exerciseIndex(input.exercises);
  const unresolved = new Map<string, number>();
  const withoutMedia = new Map<string, number>();
  let total = 0;
  let withIdentity = 0;

  // There remains exactly one place a Prescription exists, so Media Asset
  // identity still cannot fork (ADR 0009) — the walk got deeper, not wider.
  const sessions = input.sessions.map((session) => mapPrescriptions(session, ({ prescription }) => {
    total += 1;
    const exercise = resolveExercise(prescription, index);
    if (!exercise) {
      tally(unresolved, prescriptionName(prescription) || 'Unnamed exercise');
      return prescription;
    }
    if (exercise.media.length === 0 && !exercise.anatomyDemo?.motionId) {
      tally(withoutMedia, exercise.canonicalName);
      return prescription;
    }
    withIdentity += 1;
    const { anatomyDemo: _prevAnatomy, ...base } = prescription;
    return {
      ...base,
      ...(exercise.media.length > 0 ? { exerciseMedia: exercise.media.map((media) => ({ ...media })) } : {}),
      ...(exercise.anatomyDemo ? { anatomyDemo: JSON.parse(JSON.stringify(exercise.anatomyDemo)) as AnatomyDemoSpec } : {}),
    };
  }));

  return {
    sessions,
    coverage: {
      total,
      withIdentity,
      withoutIdentity: total - withIdentity,
      unresolvedExercises: tallied(unresolved),
      exercisesWithoutMedia: tallied(withoutMedia),
    },
  };
}

/**
 * The same rule publication applies when writing local Exercise history: stable
 * identity when the Prescription carries one, otherwise canonical name and then
 * Exercise Alias, case-insensitively. Deliberately not re-derived — if the two
 * disagreed, media and history would describe different Exercises.
 */
function resolveExercise(prescription: Prescription, index: ExerciseIndex): ComposableExercise | null {
  const stableId = prescription.exerciseStableId;
  if (typeof stableId === 'string' && stableId) return index.byStableId.get(stableId) || null;
  const name = prescriptionName(prescription);
  if (!name) return null;
  return index.byName.get(name.toLowerCase()) || index.byAlias.get(name.toLowerCase()) || null;
}

interface ExerciseIndex {
  byStableId: Map<string, ComposableExercise>;
  byName: Map<string, ComposableExercise>;
  byAlias: Map<string, ComposableExercise>;
}

function exerciseIndex(exercises: readonly ComposableExercise[]): ExerciseIndex {
  const index: ExerciseIndex = { byStableId: new Map(), byName: new Map(), byAlias: new Map() };
  for (const exercise of exercises) {
    if (!index.byStableId.has(exercise.stableId)) index.byStableId.set(exercise.stableId, exercise);
    const name = exercise.canonicalName.trim().toLowerCase();
    if (name && !index.byName.has(name)) index.byName.set(name, exercise);
    for (const alias of exercise.aliases) {
      const key = alias.trim().toLowerCase();
      if (key && !index.byAlias.has(key)) index.byAlias.set(key, exercise);
    }
  }
  return index;
}

function prescriptionName(prescription: Prescription): string {
  return typeof prescription.name === 'string' ? prescription.name.trim() : '';
}

function tally(counts: Map<string, number>, name: string): void {
  counts.set(name, (counts.get(name) || 0) + 1);
}

function tallied(counts: Map<string, number>): Array<{ name: string; count: number }> {
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((left, right) => left.name.localeCompare(right.name));
}

export function mediaPublicationHistorySql(
  stableIds: readonly string[],
  stableIdExpression: (stableId: string) => string,
): string | null {
  if (stableIds.length === 0) return null;
  return `UPDATE media_assets
         SET ever_published_at = COALESCE(ever_published_at, unixepoch())
         WHERE stable_id IN (${stableIds.map(stableIdExpression).join(', ')})`;
}

export async function publishPlanWithConservativeMediaHistory(input: {
  data: string;
  recordHistory: (stableIds: string[]) => Promise<unknown>;
  publishPlan: () => Promise<unknown>;
}): Promise<void> {
  const stableIds = mediaAssetStableIdsInPlanData(input.data);
  if (stableIds.length > 0) await input.recordHistory(stableIds);
  await input.publishPlan();
}
