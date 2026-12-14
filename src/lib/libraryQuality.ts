import type { LibraryResolution, LibrarySnapshotExercise } from './librarySnapshot';

/**
 * Library Issues. Only some of them bear on readiness: Tags and Modalities are a
 * finder, not a quality gate (CONTEXT.md, "Ready Exercise"), so `missing-tag` and
 * `missing-modality` are surfaced as hints and never block an Exercise.
 */
export const READINESS_BLOCKING_ISSUES = ['missing-primary-demo', 'malformed-legacy-value', 'possible-duplicate'] as const;

export const libraryIssueDefinitions = {
  'missing-primary-demo': 'Missing Primary Demo',
  'external-primary-demo': 'External Primary Demo',
  'missing-tag': 'Missing Tag',
  'missing-modality': 'Missing Modality',
  'malformed-legacy-value': 'Malformed legacy value',
  'unused-exercise': 'Unused Exercise',
  'possible-duplicate': 'Possible Duplicate',
} as const;

export type LibraryIssueId = keyof typeof libraryIssueDefinitions;
export type LibraryBrowseIssue = LibraryIssueId | 'unresolved-prescription';
export type QualityExercise = Pick<LibrarySnapshotExercise, 'stableId' | 'canonicalName' | 'isActive' | 'primaryDemo' | 'anatomyDemo' | 'tags' | 'modalities' | 'aliases' | 'historicalPrescriptionCount' | 'directAssignmentCount' | 'malformedLegacyFields'>;
export type DuplicateCandidate = { exercise: QualityExercise; score: number; evidence: string[]; evidenceFingerprint: string };
export type LibraryQuality = Readonly<{ issues: LibraryIssueId[]; ready: boolean }>;
export type LibraryQualityEvaluation = ReadonlyMap<string, LibraryQuality>;

type QualityFeatures = Readonly<{
  id: number;
  baseIssues: readonly LibraryIssueId[];
  evidenceKey: string;
  canonicalNameIsPresent: boolean;
  names: readonly string[];
  stem: string;
  primaryDemoUrl: string | null;
  classification: string;
}>;

type PairEvidence = Readonly<{
  matchingNames: readonly string[];
  sharedPrimaryDemoUrl: string | null;
  similarNames: boolean;
  sharedClassification: string | null;
  score: number;
}>;

type QualityCache = {
  featureCache: Map<string, QualityFeatures>;
  pairSimilarityCache: Map<string, boolean>;
  resolutionCache: Map<string, ReadonlySet<string>>;
  nextFeatureId: number;
};

const FEATURE_CACHE_LIMIT = 1_024;
const PAIR_EVIDENCE_CACHE_LIMIT = 50_000;
const RESOLUTION_CACHE_LIMIT = 16;
const defaultQualityCache = createQualityCache();

export type LibraryQualityAnalyzer = Readonly<{
  evaluate: (exercises: QualityExercise[], resolutions?: LibraryResolution[]) => LibraryQualityEvaluation;
}>;

/** Creates a bounded evaluator for one caller's quality lifecycle. */
export function createLibraryQualityAnalyzer(): LibraryQualityAnalyzer {
  const cache = createQualityCache();
  return Object.freeze({ evaluate: (exercises, resolutions = []) => evaluateLibraryQualityWithCache(exercises, resolutions, cache) });
}

/**
 * Evaluates collection-wide quality once for browse projections.
 *
 * The bounded caches retain only immutable normalized features, unordered pair
 * evidence, and parsed duplicate resolutions. Their keys contain every input
 * that changes those results: name/aliases, demo URL/type, lifecycle,
 * classifications, usage/malformed state, and resolution details. This keeps
 * a one-exercise edit from repeating string comparisons for unchanged pairs,
 * without retaining or exposing a mutable previous evaluation.
 */
export function evaluateLibraryQuality(exercises: QualityExercise[], resolutions: LibraryResolution[] = []): LibraryQualityEvaluation {
  return evaluateLibraryQualityWithCache(exercises, resolutions, defaultQualityCache);
}

function evaluateLibraryQualityWithCache(exercises: QualityExercise[], resolutions: LibraryResolution[], cache: QualityCache): LibraryQualityEvaluation {
  const features = exercises.map((exercise) => qualityFeatures(exercise, cache));
  const resolvedDuplicates = resolvedDuplicateKeys(resolutions, cache);
  const hasUnresolvedDuplicate = new Set<string>();

  for (let leftIndex = 0; leftIndex < exercises.length; leftIndex += 1) {
    const left = exercises[leftIndex];
    const leftFeatures = features[leftIndex];
    if (!left.isActive) continue;

    for (let rightIndex = leftIndex + 1; rightIndex < exercises.length; rightIndex += 1) {
      const right = exercises[rightIndex];
      if (left.stableId === right.stableId || !right.isActive) continue;

      const rightFeatures = features[rightIndex];
      const evidence = pairEvidence(leftFeatures, rightFeatures, cache);
      if (evidence.score < 60) continue;

      if (!resolvedDuplicates.has(resolutionKey(left.stableId, right.stableId, evidenceFingerprint(leftFeatures, rightFeatures, evidence)))) {
        hasUnresolvedDuplicate.add(left.stableId);
      }
      if (!resolvedDuplicates.has(resolutionKey(left.stableId, right.stableId, evidenceFingerprint(rightFeatures, leftFeatures, evidence)))) {
        hasUnresolvedDuplicate.add(right.stableId);
      }
    }
  }

  return new Map(exercises.map((exercise, index) => {
    const issues = [...features[index].baseIssues];
    if (hasUnresolvedDuplicate.has(exercise.stableId)) issues.push('possible-duplicate');
    return [exercise.stableId, {
      issues,
      ready: exercise.isActive && features[index].canonicalNameIsPresent
        && !issues.some((issue) => (READINESS_BLOCKING_ISSUES as readonly string[]).includes(issue)),
    }];
  }));
}

export function deriveLibraryIssues(exercise: QualityExercise, exercises: QualityExercise[], resolutions: LibraryResolution[] = []): LibraryIssueId[] {
  const issues: LibraryIssueId[] = [];
  if (!exercise.primaryDemo?.url && !exercise.anatomyDemo?.motionId) issues.push('missing-primary-demo');
  if (exercise.primaryDemo?.url && exercise.primaryDemo.mediaType === 'external') issues.push('external-primary-demo');
  if (assignableTerms(exercise.tags).length === 0) issues.push('missing-tag');
  if (assignableTerms(exercise.modalities).length === 0) issues.push('missing-modality');
  if (exercise.malformedLegacyFields.length > 0) issues.push('malformed-legacy-value');
  if (exercise.historicalPrescriptionCount + exercise.directAssignmentCount === 0) issues.push('unused-exercise');
  if (rankDuplicateCandidates(exercise, exercises, resolutions).length > 0) issues.push('possible-duplicate');
  return issues;
}

export function isLibraryReady(exercise: QualityExercise, exercises: QualityExercise[], resolutions: LibraryResolution[] = []) {
  const issues = deriveLibraryIssues(exercise, exercises, resolutions);
  return exercise.isActive && Boolean(exercise.canonicalName.trim())
    && !issues.some((issue) => (READINESS_BLOCKING_ISSUES as readonly string[]).includes(issue));
}

export function duplicateEvidenceFingerprint(left: QualityExercise, right: QualityExercise) {
  const leftFeatures = qualityFeatures(left, defaultQualityCache);
  const rightFeatures = qualityFeatures(right, defaultQualityCache);
  return evidenceFingerprint(leftFeatures, rightFeatures, pairEvidence(leftFeatures, rightFeatures, defaultQualityCache)) || null;
}

export function rankDuplicateCandidates(exercise: QualityExercise, exercises: QualityExercise[], resolutions: LibraryResolution[] = []): DuplicateCandidate[] {
  if (!exercise.isActive) return [];
  const exerciseFeatures = qualityFeatures(exercise, defaultQualityCache);
  const resolvedDuplicates = resolvedDuplicateKeys(resolutions, defaultQualityCache);
  return exercises.filter((candidate) => candidate.stableId !== exercise.stableId && candidate.isActive).map((candidate) => {
    const candidateFeatures = qualityFeatures(candidate, defaultQualityCache);
    const evidence = pairEvidence(exerciseFeatures, candidateFeatures, defaultQualityCache);
    return { exercise: candidate, score: evidence.score, evidence: evidenceLabels(evidence), evidenceFingerprint: evidenceFingerprint(exerciseFeatures, candidateFeatures, evidence) };
  }).filter((candidate) => candidate.score >= 60 && !resolvedDuplicates.has(resolutionKey(exercise.stableId, candidate.exercise.stableId, candidate.evidenceFingerprint))).sort((left, right) => right.score - left.score || left.exercise.canonicalName.localeCompare(right.exercise.canonicalName));
}

function qualityFeatures(exercise: QualityExercise, cache: QualityCache): QualityFeatures {
  const assignableTags = assignableTerms(exercise.tags);
  const assignableModalities = assignableTerms(exercise.modalities);
  const names = [...new Set([exercise.canonicalName, ...exercise.aliases].map(normalizeName))].sort();
  const stem = nameStem(exercise.canonicalName);
  const classification = classificationSignatureFromTerms(assignableTags, assignableModalities);
  const primaryDemoUrl = exercise.primaryDemo?.url || null;
  const anatomyMotionId = exercise.anatomyDemo?.motionId || null;
  const baseIssues: LibraryIssueId[] = [];
  if (!primaryDemoUrl && !anatomyMotionId) baseIssues.push('missing-primary-demo');
  if (primaryDemoUrl && exercise.primaryDemo?.mediaType === 'external') baseIssues.push('external-primary-demo');
  if (assignableTags.length === 0) baseIssues.push('missing-tag');
  if (assignableModalities.length === 0) baseIssues.push('missing-modality');
  if (exercise.malformedLegacyFields.length > 0) baseIssues.push('malformed-legacy-value');
  if (exercise.historicalPrescriptionCount + exercise.directAssignmentCount === 0) baseIssues.push('unused-exercise');

  const key = JSON.stringify({
    isActive: exercise.isActive,
    canonicalNameIsPresent: Boolean(exercise.canonicalName.trim()),
    names,
    stem,
    primaryDemoUrl,
    primaryDemoMediaType: exercise.primaryDemo?.mediaType || null,
    anatomyMotionId,
    assignableTags: assignableTags.length > 0,
    assignableModalities: assignableModalities.length > 0,
    classification,
    malformed: exercise.malformedLegacyFields.length > 0,
    unused: exercise.historicalPrescriptionCount + exercise.directAssignmentCount === 0,
  });
  return cached(cache.featureCache, key, FEATURE_CACHE_LIMIT, () => Object.freeze({
    id: cache.nextFeatureId++,
    baseIssues: Object.freeze(baseIssues),
    evidenceKey: JSON.stringify({ names, stem, primaryDemoUrl, classification }),
    canonicalNameIsPresent: Boolean(exercise.canonicalName.trim()),
    names: Object.freeze(names),
    stem,
    primaryDemoUrl,
    classification,
  }));
}

function pairEvidence(left: QualityFeatures, right: QualityFeatures, cache: QualityCache): PairEvidence {
  const key = left.id < right.id ? `${left.id}:${right.id}` : `${right.id}:${left.id}`;
  const similarNames = cached(cache.pairSimilarityCache, key, PAIR_EVIDENCE_CACHE_LIMIT, () => Boolean(left.stem && (left.stem === right.stem || similarity(left.stem, right.stem) >= 0.84)));
  const matchingNames = left.names.filter((name) => right.names.includes(name)).sort();
  const sharedPrimaryDemoUrl = left.primaryDemoUrl && left.primaryDemoUrl === right.primaryDemoUrl ? left.primaryDemoUrl : null;
  const sharedClassification = left.classification && left.classification === right.classification ? left.classification : null;
  return {
    matchingNames,
    sharedPrimaryDemoUrl,
    similarNames,
    sharedClassification,
    score: (matchingNames.length > 0 ? 100 : 0) + (sharedPrimaryDemoUrl ? 80 : 0) + (similarNames ? 60 : 0) + (sharedClassification ? 20 : 0),
  };
}

function evidenceFingerprint(left: QualityFeatures, right: QualityFeatures, evidence: PairEvidence) {
  const signals: string[] = [];
  if (evidence.matchingNames.length > 0) signals.push(`name-or-alias:${evidence.matchingNames.join(',')}`);
  if (evidence.sharedPrimaryDemoUrl) signals.push(`demo:${evidence.sharedPrimaryDemoUrl}`);
  if (evidence.similarNames) signals.push(`name-similarity:${left.stem}:${right.stem}`);
  if (evidence.sharedClassification) signals.push(`classification:${evidence.sharedClassification}`);
  return signals.sort().join('|');
}

function evidenceLabels(evidence: PairEvidence) {
  const labels: string[] = [];
  if (evidence.matchingNames.length > 0) labels.push('Canonical Name or Alias match');
  if (evidence.sharedPrimaryDemoUrl) labels.push('Shared Primary Demo');
  if (evidence.similarNames) labels.push('Likely typo or numbered variant');
  if (evidence.sharedClassification) labels.push('Shared Tag and Modality evidence');
  return labels;
}

function resolvedDuplicateKeys(resolutions: LibraryResolution[], cache: QualityCache) {
  const key = JSON.stringify(resolutions.filter((resolution) => resolution.resolutionType === 'not-duplicates').map((resolution) => ({
    resolutionType: resolution.resolutionType,
    subjectStableId: resolution.subjectStableId,
    detailsJson: resolution.detailsJson,
  })));
  return cached(cache.resolutionCache, key, RESOLUTION_CACHE_LIMIT, () => {
    const resolved = new Set<string>();
    for (const resolution of resolutions) {
      if (resolution.resolutionType !== 'not-duplicates') continue;
      try {
        const details = JSON.parse(resolution.detailsJson) as { otherStableId?: unknown; evidenceFingerprint?: unknown };
        if (typeof details.otherStableId === 'string' && typeof details.evidenceFingerprint === 'string') {
          resolved.add(resolutionKey(resolution.subjectStableId, details.otherStableId, details.evidenceFingerprint));
        }
      } catch { /* Malformed historical resolutions do not suppress a candidate. */ }
    }
    return resolved;
  });
}

function resolutionKey(leftStableId: string, rightStableId: string, fingerprint: string) {
  return JSON.stringify([[leftStableId, rightStableId].sort(), fingerprint]);
}

function cached<T>(cache: Map<string, T>, key: string, limit: number, create: () => T): T {
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const value = create();
  cache.set(key, value);
  if (cache.size > limit) cache.delete(cache.keys().next().value!);
  return value;
}

function createQualityCache(): QualityCache {
  return { featureCache: new Map(), pairSimilarityCache: new Map(), resolutionCache: new Map(), nextFeatureId: 1 };
}

function assignableTerms(terms: QualityExercise['tags']) { return terms.filter((term) => term.governanceStatus === 'canonical' || term.governanceStatus === 'provisional'); }
function classificationSignatureFromTerms(tags: QualityExercise['tags'], modalities: QualityExercise['modalities']) { const value = [tags.map((term) => term.stableId).sort(), modalities.map((term) => term.stableId).sort()]; return value[0].length && value[1].length ? JSON.stringify(value) : ''; }
function normalizeName(value: string) { return value.trim().toLocaleLowerCase(); }
function nameStem(value: string) { return normalizeName(value).replace(/[^a-z]+/g, ' ').replace(/\b\d+\b/g, '').trim(); }
function similarity(left: string, right: string) { const longest = Math.max(left.length, right.length); return longest === 0 ? 1 : 1 - levenshtein(left, right) / longest; }
function levenshtein(left: string, right: string) { const row = Array.from({ length: right.length + 1 }, (_, index) => index); for (let i = 1; i <= left.length; i += 1) { let previous = row[0]; row[0] = i; for (let j = 1; j <= right.length; j += 1) { const current = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (left[i - 1] === right[j - 1] ? 0 : 1)); previous = current; } } return row[right.length]; }
