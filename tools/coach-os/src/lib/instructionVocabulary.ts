import { z } from 'zod';
import {
  instructionMarkerDefinitionSchema,
  type InstructionMarkerDefinition,
} from '../../../../src/lib/instructionMarkers';
import {
  canonicalInstructionMarkerDefinition,
  instructionVocabularyOperationSchema,
  sameInstructionMarkerDefinition,
  type InstructionVocabularyOperation,
  type InstructionVocabularySnapshot,
} from '../../../../src/lib/instructionVocabulary';

export {
  instructionVocabularyOperationSchema,
  type InstructionVocabularyOperation,
  type InstructionVocabularySnapshot,
} from '../../../../src/lib/instructionVocabulary';

export const instructionVocabularySnapshotSchema = z.object({
  version: z.string().trim().min(1),
  definitions: z.array(instructionMarkerDefinitionSchema),
}).strict().superRefine(({ definitions }, context) => {
  const identities = new Set<string>();
  definitions.forEach((definition, index) => {
    if (identities.has(definition.stableId)) context.addIssue({ code: 'custom', message: 'Duplicate definition identity', path: ['definitions', index, 'stableId'] });
    identities.add(definition.stableId);
  });
});

export function parseInstructionVocabularySnapshot(value: unknown): InstructionVocabularySnapshot {
  const snapshot = instructionVocabularySnapshotSchema.parse(value);
  return { ...snapshot, definitions: sortDefinitions(snapshot.definitions.map(canonicalInstructionMarkerDefinition)) };
}

export function applyInstructionVocabularyChanges(
  definitions: readonly InstructionMarkerDefinition[],
  operations: readonly InstructionVocabularyOperation[],
): InstructionMarkerDefinition[] {
  const byId = new Map(definitions.map((definition) => [definition.stableId, definition]));
  for (const operation of operations) {
    if (operation.action === 'create') byId.set(operation.stableId, operation.definition);
    if (operation.action === 'revise') byId.set(operation.stableId, operation.proposedDefinition);
    if (operation.action === 'archive') byId.set(operation.stableId, { ...operation.baselineDefinition, lifecycle: 'archived', survivorStableId: null });
    if (operation.action === 'merge') byId.set(operation.stableId, { ...operation.baselineDefinition, lifecycle: 'merged', survivorStableId: operation.survivorStableId });
    if (operation.action === 'restore') byId.set(operation.stableId, { ...operation.baselineDefinition, lifecycle: 'active', survivorStableId: null });
  }
  return sortDefinitions([...byId.values()]);
}

export function rebaseInstructionVocabularyOperation(
  snapshot: InstructionVocabularySnapshot,
  operation: InstructionVocabularyOperation,
): { conflict: boolean; operation: InstructionVocabularyOperation } {
  const current = snapshot.definitions.find((definition) => definition.stableId === operation.stableId) ?? null;
  const conflict = operation.action === 'create'
    ? current !== null
    : !sameInstructionMarkerDefinition(current, operation.baselineDefinition);
  if (conflict) return { conflict: true, operation };
  return {
    conflict: false,
    operation: instructionVocabularyOperationSchema.parse({
      ...operation,
      baselineVersion: snapshot.version,
      ...(operation.action === 'create' ? {} : { baselineDefinition: current }),
    }),
  };
}

export type StoredInstructionVocabularyChange = {
  stableId: string;
  action: string;
  baselineDefinitionJson: string | null;
  proposedDefinitionJson: string | null;
  survivorStableId: string | null;
  baselineVersion: string;
};

export function storeInstructionVocabularyOperation(operation: InstructionVocabularyOperation): StoredInstructionVocabularyChange {
  return {
    stableId: operation.stableId,
    action: operation.action,
    baselineDefinitionJson: operation.baselineDefinition ? JSON.stringify(operation.baselineDefinition) : null,
    proposedDefinitionJson: operation.action === 'create'
      ? JSON.stringify(operation.definition)
      : operation.action === 'revise'
        ? JSON.stringify(operation.proposedDefinition)
        : null,
    survivorStableId: operation.action === 'merge' ? operation.survivorStableId : null,
    baselineVersion: operation.baselineVersion,
  };
}

export function parseStoredInstructionVocabularyChange(row: StoredInstructionVocabularyChange): InstructionVocabularyOperation {
  const baselineDefinition = row.baselineDefinitionJson ? JSON.parse(row.baselineDefinitionJson) : null;
  const proposedDefinition = row.proposedDefinitionJson ? JSON.parse(row.proposedDefinitionJson) : null;
  return instructionVocabularyOperationSchema.parse({
    stableId: row.stableId,
    action: row.action,
    baselineVersion: row.baselineVersion,
    baselineDefinition,
    ...(row.action === 'create' ? { definition: proposedDefinition } : {}),
    ...(row.action === 'revise' ? { proposedDefinition } : {}),
    ...(row.action === 'merge' ? { survivorStableId: row.survivorStableId } : {}),
  });
}

export function sameInstructionVocabularyOperation(left: InstructionVocabularyOperation, right: InstructionVocabularyOperation): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sortDefinitions(definitions: InstructionMarkerDefinition[]): InstructionMarkerDefinition[] {
  return [...definitions].sort((left, right) => left.displayOrder - right.displayOrder || left.stableId.localeCompare(right.stableId));
}
