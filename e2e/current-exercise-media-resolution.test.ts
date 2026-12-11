import assert from 'node:assert/strict';
import test from 'node:test';
import { currentExerciseMediaByStableId, resolveCurrentExerciseMedia, type CurrentExerciseMediaRow } from '../src/lib/currentExerciseMedia';
import type { ProgramDay } from '../src/lib/programGroups';

const oldMedia = {
  exerciseMediaStableId: 'exercise-media:old', mediaAssetStableId: 'media-asset:old', mediaType: 'image' as const,
  isPrimary: true, displayOrder: 0, caption: 'Old caption', accessibilityDescription: 'Old description', thumbnail: null,
};

const day: ProgramDay = {
  date: '2026-09-08', title: 'Strength', nodes: [{
    kind: 'group', rounds: 3, children: [{
      kind: 'prescription', occurrenceId: 'occurrence:kept', exerciseStableId: 'exercise:squat', name: 'Authored squat name',
      perRound: [{ reps: '8', load: '80 kg', rpe: '7' }], uniform: true, notes: 'Authored tempo', exerciseMedia: [oldMedia],
    }],
  }],
};

const currentRow: CurrentExerciseMediaRow = {
  exerciseStableId: 'exercise:squat', exerciseMediaStableId: 'exercise-media:new', mediaAssetStableId: 'media-asset:new',
  url: 'urn:media-asset:new', mediaType: 'video', isPrimary: 1, displayOrder: 0,
  caption: 'Current demonstration', accessibilityDescription: 'Current squat demonstration',
  thumbnailMediaAssetStableId: 'media-asset:poster', thumbnailTimeSeconds: null,
  mediaManagementStatus: 'managed', mediaAccessPolicy: 'private', mediaLifecycleStatus: 'active',
  thumbnailManagementStatus: 'managed', thumbnailAccessPolicy: 'private', thumbnailLifecycleStatus: 'active',
};

test('current Exercise media replaces only the render-time association snapshot', () => {
  const [resolved] = resolveCurrentExerciseMedia([day], currentExerciseMediaByStableId([currentRow]));
  const prescription = (resolved.nodes[0] as any).children[0];
  assert.equal(prescription.occurrenceId, 'occurrence:kept');
  assert.equal(prescription.name, 'Authored squat name');
  assert.deepEqual(prescription.perRound, [{ reps: '8', load: '80 kg', rpe: '7' }]);
  assert.equal(prescription.notes, 'Authored tempo');
  assert.deepEqual(prescription.exerciseMedia, [{
    exerciseMediaStableId: 'exercise-media:new', mediaAssetStableId: 'media-asset:new', mediaType: 'video',
    isPrimary: true, displayOrder: 0, caption: 'Current demonstration',
    accessibilityDescription: 'Current squat demonstration',
    thumbnail: { mediaAssetStableId: 'media-asset:poster', timeSeconds: null },
  }]);
  assert.deepEqual((day.nodes[0] as any).children[0].exerciseMedia, [oldMedia], 'the authored plan remains unchanged');
});

test('missing or invalid current composition retains the authored snapshot', () => {
  const invalid = { ...currentRow, exerciseMediaStableId: '', caption: 'Must not leak through' };
  const [resolved] = resolveCurrentExerciseMedia([day], currentExerciseMediaByStableId([invalid]));
  assert.deepEqual((resolved.nodes[0] as any).children[0].exerciseMedia, [oldMedia]);
});

test('one invalid association rejects the whole current composition', () => {
  const invalidSupplemental = { ...currentRow, exerciseMediaStableId: '', isPrimary: 0, displayOrder: 1 };
  const [resolved] = resolveCurrentExerciseMedia([day], currentExerciseMediaByStableId([currentRow, invalidSupplemental]));
  assert.deepEqual((resolved.nodes[0] as any).children[0].exerciseMedia, [oldMedia]);
});
