import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterRailExercises,
  railFacetChoices,
  type RailExercise,
  type RailFilterState,
  type RailGovernedTerm,
} from '../tools/coach-os/src/lib/railExerciseFilters';

type FixtureExercise = RailExercise & { hasMedia: boolean };

const term = (name: string, governanceStatus = 'canonical'): RailGovernedTerm => ({
  name,
  governanceStatus,
});

const exercises: FixtureExercise[] = [
  {
    id: 1,
    name: 'Rear-Foot Elevated Split Squat',
    aliases: ['Bulgarian Split Squat'],
    tagTerms: [term('Lower Body'), term('Strength')],
    modalityTerms: [term('Dumbbell'), term('Bodyweight')],
    hasMedia: false,
  },
  {
    id: 2,
    name: 'Cable Row',
    aliases: ['Seated Pulley Row'],
    tagTerms: [term('Upper Body'), term('Strength')],
    modalityTerms: [term('Cable')],
    hasMedia: true,
  },
  {
    id: 3,
    name: 'Air Squat',
    aliases: [],
    tagTerms: [term('Lower Body'), term('Deprecated Tag', 'archived')],
    modalityTerms: [],
    hasMedia: true,
  },
  {
    id: 4,
    name: 'Archived Apparatus Drill',
    aliases: [],
    tagTerms: [term('Upper Body')],
    modalityTerms: [term('Old Machine', 'archived')],
    hasMedia: false,
  },
  {
    id: 5,
    name: 'Inactive Exercise',
    aliases: ['Hidden Alias'],
    tagTerms: [term('Hidden Tag')],
    modalityTerms: [term('Hidden Modality')],
    isActive: false,
    hasMedia: false,
  },
];

const unrestricted: RailFilterState = {
  searchTerm: '',
  selectedTags: [],
  selectedModalities: [],
  showHistoryOnly: false,
  showAssignedOnly: false,
  showMissingMediaOnly: false,
};

const context = {
  historyExerciseIds: new Set([1, 2, 3]),
  assignedExerciseIds: new Set([1, 3]),
  hasMedia: (exercise: FixtureExercise) => exercise.hasMedia,
};

const names = (filters: Partial<RailFilterState>) => filterRailExercises(
  exercises,
  { ...unrestricted, ...filters },
  context,
).map((exercise) => exercise.name);

test('text search is case-insensitive across canonical names and aliases only', () => {
  assert.deepEqual(names({ searchTerm: 'cAbLe' }), ['Cable Row']);
  assert.deepEqual(names({ searchTerm: 'BULGARIAN' }), ['Rear-Foot Elevated Split Squat']);
  assert.deepEqual(names({ searchTerm: 'Strength' }), []);
  assert.deepEqual(names({ searchTerm: 'Dumbbell' }), []);
});

test('multiple selected tags and modalities use OR semantics within each facet', () => {
  assert.deepEqual(names({ selectedTags: ['Lower Body', 'Upper Body'] }), [
    'Air Squat',
    'Archived Apparatus Drill',
    'Cable Row',
    'Rear-Foot Elevated Split Squat',
  ]);
  assert.deepEqual(names({ selectedModalities: ['Cable', 'Bodyweight'] }), [
    'Cable Row',
    'Rear-Foot Elevated Split Squat',
  ]);
});

test('tag, modality, text, history, assignment, and media facets intersect', () => {
  assert.deepEqual(names({
    searchTerm: 'split',
    selectedTags: ['Strength'],
    selectedModalities: ['Bodyweight'],
    showHistoryOnly: true,
    showAssignedOnly: true,
    showMissingMediaOnly: true,
  }), ['Rear-Foot Elevated Split Squat']);

  assert.deepEqual(names({
    searchTerm: 'row',
    selectedTags: ['Strength'],
    selectedModalities: ['Cable'],
    showHistoryOnly: true,
    showAssignedOnly: true,
  }), []);
});

test('exercises without modalities are unrestricted until a modality is selected', () => {
  assert.ok(names({}).includes('Air Squat'));
  assert.ok(!names({ selectedModalities: ['Bodyweight'] }).includes('Air Squat'));
});

test('facet choices and results exclude inactive exercises and inactive governed terms', () => {
  assert.deepEqual(railFacetChoices(exercises, 'tagTerms'), [
    'Lower Body',
    'Strength',
    'Upper Body',
  ]);
  assert.deepEqual(railFacetChoices(exercises, 'modalityTerms'), [
    'Bodyweight',
    'Cable',
    'Dumbbell',
  ]);
  assert.deepEqual(names({ searchTerm: 'Hidden Alias' }), []);
  assert.deepEqual(names({ selectedModalities: ['Old Machine'] }), []);
});

test('clearing either facet restores the active, alphabetically sorted result set', () => {
  assert.deepEqual(names({ selectedTags: [], selectedModalities: [] }), [
    'Air Squat',
    'Archived Apparatus Drill',
    'Cable Row',
    'Rear-Foot Elevated Split Squat',
  ]);
});
