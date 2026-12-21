import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { createLibraryQualityAnalyzer, evaluateExerciseQuality, evaluateLibraryQuality, rankDuplicateCandidates, type QualityExercise } from '../src/lib/libraryQuality';
import type { LibraryResolution } from '../src/lib/librarySnapshot';

type ReferenceCandidate = { exercise: QualityExercise; score: number; evidence: string[]; evidenceFingerprint: string };

test('bulk quality evaluation matches the previous per-exercise semantics across randomized inputs', () => {
  for (let seed = 1; seed <= 24; seed += 1) {
    const exercises = randomExercises(seed, 6 + (seed % 11));
    const firstCandidate = referenceRank(exercises[0], exercises)[0];
    const resolutions: LibraryResolution[] = [
      { id: `valid-${seed}`, resolutionType: 'not-duplicates', subjectType: 'exercise-pair', subjectStableId: exercises[0].stableId, detailsJson: JSON.stringify({ otherStableId: firstCandidate?.exercise.stableId, evidenceFingerprint: firstCandidate?.evidenceFingerprint }) },
      { id: `malformed-${seed}`, resolutionType: 'not-duplicates', subjectType: 'exercise-pair', subjectStableId: exercises[1].stableId, detailsJson: '{' },
      { id: `other-${seed}`, resolutionType: 'historical-only', subjectType: 'exercise', subjectStableId: exercises[2].stableId, detailsJson: '{}' },
    ];

    const actual = evaluateLibraryQuality(exercises, resolutions);
    for (const exercise of exercises) {
      assert.deepEqual(actual.get(exercise.stableId), {
        issues: referenceIssues(exercise, exercises, resolutions),
        ready: referenceReady(exercise, exercises, resolutions),
      }, `seed ${seed}, ${exercise.stableId}`);
      assert.deepEqual(evaluateExerciseQuality(exercise, exercises, resolutions), actual.get(exercise.stableId), `editor versus filters: seed ${seed}, ${exercise.stableId}`);
      assert.deepEqual(serializeCandidates(rankDuplicateCandidates(exercise, exercises, resolutions)), serializeCandidates(referenceRank(exercise, exercises, resolutions)), `candidate ranking seed ${seed}, ${exercise.stableId}`);
    }
  }
});

test('duplicate ranking preserves the 84% boundary and independent alias and demo matches', () => {
  const source = exercise('source', 'abcdefghijklmnopqrstuvwxy', { aliases: ['Overhead Reach'] });
  const exercises = [
    source,
    exercise('four-edits', 'xxxxefghijklmnopqrstuvwxy'),
    exercise('five-edits', 'xxxxxfghijklmnopqrstuvwxy'),
    exercise('four-shorter', 'efghijklmnopqrstuvwxy'),
    exercise('five-shorter', 'fghijklmnopqrstuvwxy'),
    exercise('alias', 'Overhead Reach'),
    exercise('same-demo', 'Squat', { primaryDemoUrl: source.primaryDemo!.url }),
    exercise('no-letters', '123'),
  ];
  const quality = evaluateLibraryQuality(exercises);
  for (const item of exercises) {
    assert.deepEqual(serializeCandidates(rankDuplicateCandidates(item, exercises)), serializeCandidates(referenceRank(item, exercises)), item.stableId);
    assert.deepEqual(quality.get(item.stableId)?.issues, referenceIssues(item, exercises, []), item.stableId);
  }
});

test('a content or resolution change re-evaluates readiness instead of serving stale quality', () => {
  const left = exercise('left', 'Split Squat', { aliases: ['Rear Foot Elevated Split Squat'] });
  const right = exercise('right', 'Split Squat');
  const exercises = [left, right];
  const fingerprint = rankDuplicateCandidates(left, exercises)[0].evidenceFingerprint;
  const resolution: LibraryResolution = {
    id: 'resolution', resolutionType: 'not-duplicates', subjectType: 'exercise-pair', subjectStableId: left.stableId,
    detailsJson: JSON.stringify({ otherStableId: right.stableId, evidenceFingerprint: fingerprint }),
  };
  const analyzer = createLibraryQualityAnalyzer();

  assert.equal(analyzer.evaluate(exercises).get(left.stableId)?.ready, false);
  const resolved = analyzer.evaluate(exercises, [resolution]);
  assert.equal(resolved.get(left.stableId)?.ready, true);
  (resolved.get(left.stableId)?.issues as string[]).push('possible-duplicate');
  assert.equal(analyzer.evaluate(exercises, [resolution]).get(left.stableId)?.ready, true, 'a caller cannot corrupt a future evaluation through its returned map');

  const changed = [{ ...left }, { ...right, canonicalName: 'Split Squats' }];
  const afterEdit = analyzer.evaluate(changed, [resolution]);
  assert.deepEqual(afterEdit.get(left.stableId), {
    issues: referenceIssues(changed[0], changed, [resolution]),
    ready: referenceReady(changed[0], changed, [resolution]),
  });
  assert.equal(afterEdit.get(left.stableId)?.ready, false, 'the changed duplicate evidence reopens review');
});

test('bulk evaluation preserves the legacy direction-sensitive similarity resolution behavior', () => {
  const singular = exercise('singular', 'Split Squat');
  const plural = exercise('plural', 'Split Squats');
  const exercises = [singular, plural];
  const fingerprint = referenceRank(singular, exercises)[0].evidenceFingerprint;
  const resolution: LibraryResolution = {
    id: 'directional-resolution', resolutionType: 'not-duplicates', subjectType: 'exercise-pair', subjectStableId: singular.stableId,
    detailsJson: JSON.stringify({ otherStableId: plural.stableId, evidenceFingerprint: fingerprint }),
  };

  const actual = evaluateLibraryQuality(exercises, [resolution]);
  for (const item of exercises) {
    assert.deepEqual(actual.get(item.stableId), { issues: referenceIssues(item, exercises, [resolution]), ready: referenceReady(item, exercises, [resolution]) });
    assert.deepEqual(serializeCandidates(rankDuplicateCandidates(item, exercises, [resolution])), serializeCandidates(referenceRank(item, exercises, [resolution])));
  }
  assert.equal(actual.get(singular.stableId)?.ready, true);
  assert.equal(actual.get(plural.stableId)?.ready, false);
});

test('reports 278-plus fixture baseline, bulk, warm, and one-edit measurements without timing gates', async (t) => {
  const productionScale = await productionScaleExercises(278);
  const largerScale = await productionScaleExercises(320);
  const baselineStarted = performance.now();
  const baseline = legacyCollectionQuality(productionScale);
  const baselineMs = performance.now() - baselineStarted;

  const analyzer = createLibraryQualityAnalyzer();
  const coldStarted = performance.now();
  const cold = analyzer.evaluate(productionScale);
  const coldMs = performance.now() - coldStarted;
  assert.deepEqual([...cold], [...baseline]);

  const warmStarted = performance.now();
  analyzer.evaluate(productionScale);
  const warmMs = performance.now() - warmStarted;

  const edited = productionScale.map((item, index) => index === 117 ? { ...item, aliases: [...item.aliases, 'Edited alias'] } : item);
  const editStarted = performance.now();
  const afterEdit = analyzer.evaluate(edited);
  const editMs = performance.now() - editStarted;
  assert.deepEqual([...afterEdit], [...legacyCollectionQuality(edited)]);

  const largerStarted = performance.now();
  const larger = analyzer.evaluate(largerScale);
  const largerMs = performance.now() - largerStarted;
  assert.equal(larger.size, 320);

  t.diagnostic(JSON.stringify({
    fixtureExercises: productionScale.length,
    largerFixtureExercises: largerScale.length,
    timingsMs: round({ legacyPerExerciseTwice: baselineMs, bulkCold: coldMs, bulkWarm: warmMs, bulkOneEdit: editMs, bulk320: largerMs }),
    heapUsedMiB: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)),
  }));
});

function referenceIssues(exercise: QualityExercise, exercises: QualityExercise[], resolutions: LibraryResolution[]) {
  const issues: string[] = [];
  if (!exercise.primaryDemo?.url) issues.push('missing-primary-demo');
  if (exercise.primaryDemo?.url && exercise.primaryDemo.mediaType === 'external') issues.push('external-primary-demo');
  if (assignable(exercise.tags).length === 0) issues.push('missing-tag');
  if (assignable(exercise.modalities).length === 0) issues.push('missing-modality');
  if (exercise.malformedLegacyFields.length > 0) issues.push('malformed-legacy-value');
  if (exercise.historicalPrescriptionCount + exercise.directAssignmentCount === 0) issues.push('unused-exercise');
  if (referenceRank(exercise, exercises, resolutions).length > 0) issues.push('possible-duplicate');
  return issues;
}

function referenceReady(exercise: QualityExercise, exercises: QualityExercise[], resolutions: LibraryResolution[]) {
  const issues = referenceIssues(exercise, exercises, resolutions);
  return exercise.isActive && Boolean(exercise.canonicalName.trim())
    && !issues.some((issue) => ['missing-primary-demo', 'malformed-legacy-value', 'possible-duplicate'].includes(issue));
}

function referenceRank(exercise: QualityExercise, exercises: QualityExercise[], resolutions: LibraryResolution[] = []): ReferenceCandidate[] {
  if (!exercise.isActive) return [];
  return exercises.filter((candidate) => candidate.stableId !== exercise.stableId && candidate.isActive).map((candidate) => {
    const evidence = referenceEvidence(exercise, candidate);
    return { exercise: candidate, score: evidence.score, evidence: evidence.labels, evidenceFingerprint: evidence.signals.sort().join('|') };
  }).filter((candidate) => candidate.score >= 60 && referenceUnresolved(exercise, candidate.exercise, resolutions, candidate.evidenceFingerprint)).sort((left, right) => right.score - left.score || left.exercise.canonicalName.localeCompare(right.exercise.canonicalName));
}

function referenceEvidence(left: QualityExercise, right: QualityExercise) {
  const signals: string[] = [];
  const labels: string[] = [];
  let score = 0;
  const leftNames = new Set([left.canonicalName, ...left.aliases].map(normalize));
  const rightNames = new Set([right.canonicalName, ...right.aliases].map(normalize));
  const matchingNames = [...leftNames].filter((name) => rightNames.has(name)).sort();
  if (matchingNames.length > 0) { signals.push(`name-or-alias:${matchingNames.join(',')}`); labels.push('Canonical Name or Alias match'); score += 100; }
  if (left.primaryDemo?.url && left.primaryDemo.url === right.primaryDemo?.url) { signals.push(`demo:${left.primaryDemo.url}`); labels.push('Shared Primary Demo'); score += 80; }
  const leftStem = stem(left.canonicalName);
  const rightStem = stem(right.canonicalName);
  if (leftStem && (leftStem === rightStem || similarity(leftStem, rightStem) >= 0.84)) { signals.push(`name-similarity:${leftStem}:${rightStem}`); labels.push('Likely typo or numbered variant'); score += 60; }
  if (signature(left) && signature(left) === signature(right)) { signals.push(`classification:${signature(left)}`); labels.push('Shared Tag and Modality evidence'); score += 20; }
  return { signals, labels, score };
}

function referenceUnresolved(left: QualityExercise, right: QualityExercise, resolutions: LibraryResolution[], fingerprint: string) {
  if (!fingerprint) return false;
  return !resolutions.some((resolution) => {
    if (resolution.resolutionType !== 'not-duplicates') return false;
    try {
      const details = JSON.parse(resolution.detailsJson) as { otherStableId?: string; evidenceFingerprint?: string };
      return ((resolution.subjectStableId === left.stableId && details.otherStableId === right.stableId) || (resolution.subjectStableId === right.stableId && details.otherStableId === left.stableId)) && details.evidenceFingerprint === fingerprint;
    } catch { return false; }
  });
}

function legacyCollectionQuality(exercises: QualityExercise[]) {
  return new Map(exercises.map((exercise) => [exercise.stableId, { issues: referenceIssues(exercise, exercises, []), ready: referenceReady(exercise, exercises, []) }]));
}

function randomExercises(seed: number, count: number) {
  let state = seed;
  const next = () => { state = (state * 1_103_515_245 + 12_345) >>> 0; return state; };
  return Array.from({ length: count }, (_, index) => exercise(`random-${seed}-${index}`, `Movement ${next() % 5} ${next() % 4}`, {
    aliases: next() % 3 === 0 ? [`Alias ${next() % 5}`] : [],
    isActive: next() % 7 !== 0,
    primaryDemoUrl: next() % 6 === 0 ? null : `https://example.test/demo-${next() % 6}`,
    tagId: `tag:${next() % 4}`,
    modalityId: `modality:${next() % 4}`,
    used: next() % 4 !== 0,
    malformed: next() % 9 === 0,
  }));
}

async function productionScaleExercises(count: number) {
  const source = JSON.parse(await readFile(new URL('./fixtures/exercises.json', import.meta.url), 'utf8')) as Array<{ id: number; name: string; primaryDemoUrl: string | null; isActive: boolean; usedInCoachOs: boolean }>;
  const generated = Array.from({ length: Math.max(0, count - source.length) }, (_, index) => ({
    id: 9_100 + index,
    name: `E2E ZZ Scale ${String(index + 1).padStart(3, '0')}`,
    primaryDemoUrl: `https://imagedelivery.net/e2e-account/e2e-scale-${String(index + 1).padStart(3, '0')}/public`,
    isActive: true,
    usedInCoachOs: index % 17 === 0,
  }));
  return [...source, ...generated].map((item) => exercise(`exercise:${item.id}`, item.name, { primaryDemoUrl: item.primaryDemoUrl, isActive: item.isActive, used: item.usedInCoachOs }));
}

function exercise(stableId: string, canonicalName: string, options: Partial<{ aliases: string[]; isActive: boolean; primaryDemoUrl: string | null; tagId: string; modalityId: string; used: boolean; malformed: boolean }> = {}): QualityExercise {
  return {
    stableId,
    canonicalName,
    isActive: options.isActive ?? true,
    primaryDemo: options.primaryDemoUrl === null ? null : { url: options.primaryDemoUrl || `https://example.test/${stableId}`, mediaType: 'image' } as QualityExercise['primaryDemo'],
    tags: [{ stableId: options.tagId || 'tag:generated', type: 'tag', name: 'Generated', governanceStatus: 'canonical' }],
    modalities: [{ stableId: options.modalityId || 'modality:bodyweight', type: 'modality', name: 'Bodyweight', governanceStatus: 'canonical' }],
    aliases: options.aliases || [],
    historicalPrescriptionCount: options.used === false ? 0 : 1,
    directAssignmentCount: 0,
    malformedLegacyFields: options.malformed ? ['tags'] : [],
  };
}

function serializeCandidates(candidates: ReferenceCandidate[]) { return candidates.map(({ exercise: item, ...candidate }) => ({ stableId: item.stableId, ...candidate })); }
function assignable(terms: QualityExercise['tags']) { return terms.filter((term) => term.governanceStatus === 'canonical' || term.governanceStatus === 'provisional'); }
function signature(exercise: QualityExercise) { const value = [assignable(exercise.tags).map((term) => term.stableId).sort(), assignable(exercise.modalities).map((term) => term.stableId).sort()]; return value[0].length && value[1].length ? JSON.stringify(value) : ''; }
function normalize(value: string) { return value.trim().toLocaleLowerCase(); }
function stem(value: string) { return normalize(value).replace(/[^a-z]+/g, ' ').replace(/\b\d+\b/g, '').trim(); }
function similarity(left: string, right: string) { const longest = Math.max(left.length, right.length); return longest === 0 ? 1 : 1 - levenshtein(left, right) / longest; }
function levenshtein(left: string, right: string) { const row = Array.from({ length: right.length + 1 }, (_, index) => index); for (let i = 1; i <= left.length; i += 1) { let previous = row[0]; row[0] = i; for (let j = 1; j <= right.length; j += 1) { const current = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (left[i - 1] === right[j - 1] ? 0 : 1)); previous = current; } } return row[right.length]; }
function round(values: Record<string, number>) { return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, Number(value.toFixed(1))])); }
