import assert from 'node:assert/strict';
import test from 'node:test';
import { INITIAL_INSTRUCTION_MARKERS, type InstructionMarkerDefinition } from '../src/lib/instructionMarkers';
import {
  applyInstructionVocabularyChanges,
  instructionVocabularyOperationSchema,
  parseStoredInstructionVocabularyChange,
  parseInstructionVocabularySnapshot,
  rebaseInstructionVocabularyOperation,
  storeInstructionVocabularyOperation,
} from '../tools/coach-os/src/lib/instructionVocabulary';

const definition = (stableId: string, label: string, displayOrder: number): InstructionMarkerDefinition => ({
  stableId,
  label,
  compactIdentity: { kind: 'text', value: label.slice(0, 2).toUpperCase() },
  shape: 'capsule',
  color: 'indigo',
  allowedTargets: ['group'],
  lifecycle: 'active',
  survivorStableId: null,
  displayOrder,
});

const snapshot = parseInstructionVocabularySnapshot({
  version: 'v1',
  definitions: INITIAL_INSTRUCTION_MARKERS,
});

test('the dedicated overlay applies create, cohesive revision, archive, merge, and restore operations in display order', () => {
  const singleSide = snapshot.definitions[0];
  const alternating = snapshot.definitions[1];
  const lacticStyle = snapshot.definitions[2];
  const revisedSingleSide = {
    ...singleSide,
    label: 'One side',
    compactIdentity: { kind: 'text' as const, value: 'OS' },
    allowedTargets: ['prescription' as const],
    displayOrder: 9,
  };
  const created = definition('instruction-marker:tempo', 'Tempo', 0);

  const overlaid = applyInstructionVocabularyChanges(snapshot.definitions, [
    { action: 'create', stableId: created.stableId, baselineVersion: 'v1', baselineDefinition: null, definition: created },
    { action: 'revise', stableId: singleSide.stableId, baselineVersion: 'v1', baselineDefinition: singleSide, proposedDefinition: revisedSingleSide },
    { action: 'archive', stableId: alternating.stableId, baselineVersion: 'v1', baselineDefinition: alternating },
    { action: 'merge', stableId: lacticStyle.stableId, baselineVersion: 'v1', baselineDefinition: lacticStyle, survivorStableId: singleSide.stableId },
    { action: 'restore', stableId: snapshot.definitions[3].stableId, baselineVersion: 'v1', baselineDefinition: { ...snapshot.definitions[3], lifecycle: 'archived' } },
  ].map((operation) => instructionVocabularyOperationSchema.parse(operation)));

  assert.equal(overlaid[0].stableId, created.stableId);
  assert.deepEqual(overlaid.find((item) => item.stableId === singleSide.stableId), revisedSingleSide);
  assert.equal(overlaid.find((item) => item.stableId === alternating.stableId)?.lifecycle, 'archived');
  assert.deepEqual(
    overlaid.find((item) => item.stableId === lacticStyle.stableId),
    { ...lacticStyle, lifecycle: 'merged', survivorStableId: singleSide.stableId },
  );
  assert.deepEqual(
    overlaid.find((item) => item.stableId === snapshot.definitions[3].stableId),
    { ...snapshot.definitions[3], lifecycle: 'active', survivorStableId: null },
  );
});

test('rebase advances an untouched baseline and reports exact-definition conflicts without discarding local intent', () => {
  const baseline = snapshot.definitions[0];
  const proposed = { ...baseline, label: 'One side' };
  const operation = instructionVocabularyOperationSchema.parse({
    action: 'revise', stableId: baseline.stableId, baselineVersion: 'v1', baselineDefinition: baseline, proposedDefinition: proposed,
  });
  const nextSnapshot = parseInstructionVocabularySnapshot({ version: 'v2', definitions: snapshot.definitions });

  const clean = rebaseInstructionVocabularyOperation(nextSnapshot, operation);
  assert.equal(clean.conflict, false);
  assert.equal(clean.operation.baselineVersion, 'v2');
  assert.equal(clean.operation.action, 'revise');
  if (clean.operation.action === 'revise') assert.deepEqual(clean.operation.proposedDefinition, proposed);

  const changedSnapshot = parseInstructionVocabularySnapshot({
    version: 'v3', definitions: [{ ...baseline, label: 'Remote rename' }, ...snapshot.definitions.slice(1)],
  });
  const conflict = rebaseInstructionVocabularyOperation(changedSnapshot, operation);
  assert.equal(conflict.conflict, true);
  assert.deepEqual(conflict.operation, operation);
});

test('the authoritative operation contract rejects identity changes, lifecycle-changing revisions, and self-merges', () => {
  const baseline = snapshot.definitions[0];
  assert.equal(instructionVocabularyOperationSchema.safeParse({
    action: 'revise', stableId: baseline.stableId, baselineVersion: 'v1', baselineDefinition: baseline,
    proposedDefinition: { ...baseline, stableId: 'instruction-marker:changed' },
  }).success, false);
  assert.equal(instructionVocabularyOperationSchema.safeParse({
    action: 'merge', stableId: baseline.stableId, baselineVersion: 'v1', baselineDefinition: baseline,
    survivorStableId: baseline.stableId,
  }).success, false);
  assert.equal(instructionVocabularyOperationSchema.safeParse({
    action: 'revise', stableId: baseline.stableId, baselineVersion: 'v1', baselineDefinition: baseline,
    proposedDefinition: { ...baseline, lifecycle: 'archived' },
  }).success, false);
});

test('every production operation round-trips through one dedicated local change row', () => {
  const active = snapshot.definitions[0];
  const archived = { ...snapshot.definitions[1], lifecycle: 'archived' as const };
  const operations = [
    { action: 'create', stableId: 'instruction-marker:tempo', baselineVersion: 'v1', baselineDefinition: null, definition: definition('instruction-marker:tempo', 'Tempo', 8) },
    { action: 'revise', stableId: active.stableId, baselineVersion: 'v1', baselineDefinition: active, proposedDefinition: { ...active, label: 'One side' } },
    { action: 'archive', stableId: active.stableId, baselineVersion: 'v1', baselineDefinition: active },
    { action: 'merge', stableId: active.stableId, baselineVersion: 'v1', baselineDefinition: active, survivorStableId: snapshot.definitions[1].stableId },
    { action: 'restore', stableId: archived.stableId, baselineVersion: 'v1', baselineDefinition: archived },
  ].map((operation) => instructionVocabularyOperationSchema.parse(operation));

  for (const operation of operations) {
    assert.deepEqual(parseStoredInstructionVocabularyChange(storeInstructionVocabularyOperation(operation)), operation);
  }
});
