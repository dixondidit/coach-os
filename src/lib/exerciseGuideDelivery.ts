import type { D1Database } from '@cloudflare/workers-types';
import { anchorableGuide, type DashboardGuideSource } from './dashboardGuides';
import { normalizePrescriptionName } from './prescriptionResolution';
import { mapPrescriptions, prescriptionLeaves, type Prescription, type ProgramDay } from './programGroups';

/** A Guide as a client's exercise row offers it: identity from `exercise_guides`, title and path from the registry. */
export type DeliveredGuideLink = { slug: string; title: string; path: string };

/**
 * A Prescription as delivered to a dashboard. `guides` is resolved live from
 * the Exercise's Guide Links on every read (ADR 0041) and is never part of a
 * stored plan, so it lives here rather than on `Prescription`.
 */
export type GuideLinkedPrescription = Prescription & { guides?: DeliveredGuideLink[] };

export type ExerciseGuideLinkRow = {
  exerciseStableId: string;
  name: string;
  /** JSON array of the Exercise's normalised aliases. */
  aliases: string;
  guideSlug: string;
};

export type ExerciseGuideLinks = {
  byStableId: ReadonlyMap<string, readonly DeliveredGuideLink[]>;
  /** Normalised canonical name or alias → Guide Links, for legacy name-only Prescriptions. */
  byName: ReadonlyMap<string, readonly DeliveredGuideLink[]>;
};

const none: ExerciseGuideLinks = { byStableId: new Map(), byName: new Map() };

/**
 * Read every Exercise's Guide Links in one query. The table holds a handful of
 * rows account-wide (a few Guides across the Exercises that teach them), so it
 * is read whole rather than filtered by the plan's identities and names.
 */
export async function loadExerciseGuideLinks(
  db: D1Database,
  days: readonly ProgramDay[],
  guides?: DashboardGuideSource,
): Promise<ExerciseGuideLinks> {
  if (!days.some((day) => prescriptionLeaves(day).length > 0)) return none;
  const result = await db.prepare(`
    SELECT exercise_identities.stable_id AS exerciseStableId,
      exercises.name,
      COALESCE((SELECT json_group_array(exercise_aliases.normalized_alias) FROM exercise_aliases WHERE exercise_aliases.exercise_id = exercises.id), '[]') AS aliases,
      exercise_guides.guide_slug AS guideSlug
    FROM exercise_guides
    JOIN exercises ON exercises.id = exercise_guides.exercise_id
    JOIN exercise_identities ON exercise_identities.exercise_id = exercises.id
    ORDER BY exercises.id, exercise_guides.display_order, exercise_guides.guide_slug
  `).all<ExerciseGuideLinkRow>();
  const rows = result.results || [];
  // An alias only stands for an Exercise while no Exercise holds it as its
  // canonical name. That other Exercise may carry no Guide Links, so it is not
  // among the rows above; read the names only when a legacy Prescription
  // could actually reach an alias.
  const legacyNames = days.some((day) => prescriptionLeaves(day).some(({ prescription }) => !prescription.exerciseStableId));
  const hasAliases = rows.some((row) => parseAliases(row.aliases).length > 0);
  if (!legacyNames || !hasAliases) return exerciseGuideLinksFromRows(rows, new Set(), guides);
  const names = await db.prepare('SELECT name FROM exercises').all<{ name: string }>();
  return exerciseGuideLinksFromRows(
    rows,
    new Set((names.results || []).map((row) => normalizePrescriptionName(row.name))),
    guides,
  );
}

/**
 * Group rows by Exercise, keeping display order. Titles and paths come from the
 * registry; a slug it does not know, or knows as not anchorable, is skipped.
 */
export function exerciseGuideLinksFromRows(
  rows: readonly ExerciseGuideLinkRow[],
  canonicalNames: ReadonlySet<string> = new Set(),
  guides?: DashboardGuideSource,
): ExerciseGuideLinks {
  const exercises = new Map<string, { name: string; aliases: string[]; guides: DeliveredGuideLink[] }>();
  for (const row of rows) {
    const guide = anchorableGuide(row.guideSlug, guides);
    if (!guide) continue;
    const exercise = exercises.get(row.exerciseStableId) ?? { name: row.name, aliases: parseAliases(row.aliases), guides: [] };
    exercise.guides.push({ slug: guide.slug, title: guide.title, path: guide.path });
    exercises.set(row.exerciseStableId, exercise);
  }
  const byStableId = new Map<string, DeliveredGuideLink[]>();
  const byName = new Map<string, DeliveredGuideLink[]>();
  for (const [stableId, exercise] of exercises) byStableId.set(stableId, exercise.guides);
  // A canonical name outranks another Exercise's alias, so names are set last.
  for (const exercise of exercises.values()) for (const alias of exercise.aliases) if (!canonicalNames.has(alias)) byName.set(alias, exercise.guides);
  for (const exercise of exercises.values()) byName.set(normalizePrescriptionName(exercise.name), exercise.guides);
  return { byStableId, byName };
}

/**
 * Attach each Prescription's current Guide Links: by `exerciseStableId`, or by
 * normalised name for a legacy Prescription that has none. A Prescription
 * whose Exercise has no Guide Links is returned untouched.
 */
export function resolveExerciseGuideLinks(days: readonly ProgramDay[], links: ExerciseGuideLinks): ProgramDay[] {
  if (links.byStableId.size === 0) return [...days];
  return days.map((day) => mapPrescriptions(day, ({ prescription }) => {
    const guides = prescription.exerciseStableId
      ? links.byStableId.get(prescription.exerciseStableId)
      : links.byName.get(normalizePrescriptionName(prescription.name || ''));
    if (!guides?.length) return prescription;
    const delivered: GuideLinkedPrescription = { ...prescription, guides: guides.map((guide) => ({ ...guide })) };
    return delivered;
  }));
}

function parseAliases(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((alias): alias is string => typeof alias === 'string') : [];
  } catch { return []; }
}
