import assert from 'node:assert/strict';
import test from 'node:test';
import { describeGuideLinks, guideLinkOptions, matchesGuideFilter, mergedGuideSlugs, parseGuideFilter, stagedGuideSlugs, withGuideLink } from '../tools/coach-os/src/lib/libraryGuideLinks.ts';
import { applyStagedLibraryChanges, baselineExercises, parseLibraryBaselineSnapshot } from '../tools/coach-os/src/lib/libraryBaseline.ts';
import { registerDashboardGuides, resetDashboardGuides } from '../src/lib/dashboardGuides.ts';
import { SAMPLE_DASHBOARD_GUIDES } from './support/sample-guides.ts';

test.beforeEach(() => registerDashboardGuides(SAMPLE_DASHBOARD_GUIDES));
test.afterEach(() => resetDashboardGuides());

test('without registered site guides, guideLinkOptions stays empty', () => {
  resetDashboardGuides();
  assert.deepEqual(guideLinkOptions(), []);
});

test('the Guides field offers only anchorable Guides, titled from the registry', () => {
  assert.deepEqual(guideLinkOptions(), [
    { slug: 'cars', title: 'CARs' },
    { slug: 'pails-rails', title: 'PAILs & RAILs' },
    { slug: 'squat', title: 'Squat mechanics' },
    { slug: 'hip-hinge', title: 'Hip hinge mechanics' },
  ]);
});

test('the Guide filter separates linked, unlinked and every Exercise', () => {
  assert.equal(matchesGuideFilter([], 'all'), true);
  assert.equal(matchesGuideFilter(['squat'], 'all'), true);
  assert.equal(matchesGuideFilter([], 'none'), true);
  assert.equal(matchesGuideFilter(['squat'], 'none'), false);
  assert.equal(matchesGuideFilter(['cars', 'squat'], 'squat'), true);
  assert.equal(matchesGuideFilter(['cars'], 'squat'), false);
  assert.equal(parseGuideFilter('squat'), 'squat');
  assert.equal(parseGuideFilter('none'), 'none');
  assert.equal(parseGuideFilter('install'), 'all', 'Install cannot be linked, so it is no filter');
  assert.equal(parseGuideFilter('unknown'), 'all');
  assert.equal(parseGuideFilter(null), 'all');
});

test('adding or removing one Guide keeps order and never duplicates', () => {
  assert.deepEqual(withGuideLink([], 'squat', 'add'), ['squat']);
  assert.deepEqual(withGuideLink(['cars'], 'squat', 'add'), ['cars', 'squat']);
  assert.deepEqual(withGuideLink(['squat', 'cars'], 'squat', 'add'), ['squat', 'cars']);
  assert.deepEqual(withGuideLink(['squat', 'cars'], 'squat', 'remove'), ['cars']);
  assert.deepEqual(withGuideLink(['cars'], 'squat', 'remove'), ['cars']);
  assert.deepEqual(withGuideLink([], 'install', 'add'), [], 'a non-anchorable Guide is never proposed');
  // Production accepts only anchorable slugs, so any edit drops a retired one.
  assert.deepEqual(withGuideLink(['retired-guide', 'cars'], 'squat', 'add'), ['cars', 'squat']);
});

test('a merge preview lists the survivor’s Guides first, then the other’s, once each', () => {
  assert.deepEqual(mergedGuideSlugs(['squat'], ['cars', 'squat']), ['squat', 'cars']);
  assert.deepEqual(mergedGuideSlugs([], ['pails-rails']), ['pails-rails']);
  assert.deepEqual(mergedGuideSlugs(['cars'], []), ['cars']);
});

test('a staged guides value wins over the baseline and reads as registry titles', () => {
  assert.deepEqual(stagedGuideSlugs(undefined, ['cars']), ['cars']);
  assert.deepEqual(stagedGuideSlugs('["squat"]', ['cars']), ['squat']);
  assert.deepEqual(stagedGuideSlugs('[]', ['cars']), []);
  assert.deepEqual(stagedGuideSlugs('not json', ['cars']), ['cars']);
  assert.equal(describeGuideLinks('["squat","cars"]'), 'Squat mechanics, CARs');
  assert.equal(describeGuideLinks('[]'), 'No Guides');
});

test('the working Library carries baseline Guide Links and applies a staged change', () => {
  const term = (stableId: string, type: 'tag' | 'modality', name: string) => ({ stableId, type, name, governanceStatus: 'canonical' });
  const snapshot = parseLibraryBaselineSnapshot({
    version: 'v1',
    vocabulary: [term('tag:legs', 'tag', 'Legs'), term('modality:bw', 'modality', 'Bodyweight')],
    unresolvedPrescriptions: [],
    resolutions: [],
    exercises: [
      { sourceId: 1, stableId: 'exercise:squat', canonicalName: 'Box Squat', isActive: true, primaryDemo: null, tags: [term('tag:legs', 'tag', 'Legs')], modalities: [term('modality:bw', 'modality', 'Bodyweight')], aliases: [], guides: ['squat'], historicalPrescriptionCount: 0, directAssignmentCount: 0, malformedLegacyFields: [] },
      { sourceId: 2, stableId: 'exercise:row', canonicalName: 'Row', isActive: true, primaryDemo: null, tags: [], modalities: [], aliases: [], historicalPrescriptionCount: 0, directAssignmentCount: 0, malformedLegacyFields: [] },
    ],
  });
  const working = applyStagedLibraryChanges(baselineExercises(snapshot), [
    { stableId: 'exercise:row', field: 'guides', proposedValue: '["pails-rails"]' },
  ], snapshot.vocabulary);
  const squat = working.find((exercise) => exercise.stableId === 'exercise:squat')!;
  const row = working.find((exercise) => exercise.stableId === 'exercise:row')!;
  assert.deepEqual([squat.guides, squat.baselineGuides], [['squat'], ['squat']]);
  assert.deepEqual([row.guides, row.baselineGuides], [['pails-rails'], []], 'a snapshot without Guide Links reads as none');
});
