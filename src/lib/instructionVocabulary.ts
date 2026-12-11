import { z } from 'zod';
import {
  instructionMarkerDefinitionSchema,
  type InstructionMarkerDefinition,
} from './instructionMarkers';

export type InstructionVocabularySnapshot = {
  version: string;
  definitions: InstructionMarkerDefinition[];
};

const operationIdentitySchema = z.object({
  stableId: z.string().min(1).refine((value) => value === value.trim(), 'Stable identity must not have surrounding whitespace'),
  baselineVersion: z.string().min(1),
}).strict();

export const instructionVocabularyOperationSchema = z.discriminatedUnion('action', [
  operationIdentitySchema.extend({
    action: z.literal('create'),
    baselineDefinition: z.null(),
    definition: instructionMarkerDefinitionSchema,
  }).strict(),
  operationIdentitySchema.extend({
    action: z.literal('revise'),
    baselineDefinition: instructionMarkerDefinitionSchema,
    proposedDefinition: instructionMarkerDefinitionSchema,
  }).strict(),
  operationIdentitySchema.extend({
    action: z.literal('archive'),
    baselineDefinition: instructionMarkerDefinitionSchema,
  }).strict(),
  operationIdentitySchema.extend({
    action: z.literal('merge'),
    baselineDefinition: instructionMarkerDefinitionSchema,
    survivorStableId: z.string().min(1).refine((value) => value === value.trim(), 'Survivor identity must not have surrounding whitespace'),
  }).strict(),
  operationIdentitySchema.extend({
    action: z.literal('restore'),
    baselineDefinition: instructionMarkerDefinitionSchema,
  }).strict(),
]).superRefine((operation, context) => {
  const definitions = operation.action === 'create'
    ? [operation.definition]
    : operation.action === 'revise'
      ? [operation.baselineDefinition, operation.proposedDefinition]
      : [operation.baselineDefinition];
  definitions.forEach((definition, index) => {
    if (definition.stableId !== operation.stableId) {
      context.addIssue({ code: 'custom', message: 'Operation and definition stable identities must match', path: [index, 'stableId'] });
    }
  });
  if (operation.action === 'create' && (operation.definition.lifecycle !== 'active' || operation.definition.survivorStableId !== null)) {
    context.addIssue({ code: 'custom', message: 'A new Instruction Marker must be active and cannot name a survivor', path: ['definition', 'lifecycle'] });
  }
  if (operation.action === 'revise') {
    if (operation.baselineDefinition.lifecycle !== 'active'
      || operation.proposedDefinition.lifecycle !== 'active'
      || operation.proposedDefinition.survivorStableId !== null) {
      context.addIssue({ code: 'custom', message: 'Revision cannot change Instruction Marker lifecycle', path: ['proposedDefinition', 'lifecycle'] });
    }
  }
  if (operation.action === 'merge' && operation.survivorStableId === operation.stableId) {
    context.addIssue({ code: 'custom', message: 'An Instruction Marker cannot merge into itself', path: ['survivorStableId'] });
  }
});

export type InstructionVocabularyOperation = z.infer<typeof instructionVocabularyOperationSchema>;

export const instructionVocabularyPublicationRequestSchema = z.object({
  operations: z.array(instructionVocabularyOperationSchema).min(1).max(100),
}).strict().superRefine(({ operations }, context) => {
  if (new Set(operations.map((operation) => operation.stableId)).size !== operations.length) {
    context.addIssue({ code: 'custom', message: 'A Publication Batch may change each Instruction Marker only once', path: ['operations'] });
  }
  if (new Set(operations.map((operation) => operation.baselineVersion)).size !== 1) {
    context.addIssue({ code: 'custom', message: 'Every operation must use the same Instruction Vocabulary Baseline', path: ['operations'] });
  }
});

export const instructionVocabularyReversalRequestSchema = z.object({
  publicationId: z.string().uuid(),
}).strict();

export type InstructionVocabularyPublicationRecord = {
  id: string;
  actorIdentity: string;
  baselineVersion: string;
  operationsJson: string;
  beforeJson: string;
  afterJson: string;
  createdAt: number;
};

export function sameInstructionMarkerDefinition(
  left: InstructionMarkerDefinition | null | undefined,
  right: InstructionMarkerDefinition | null | undefined,
): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

/** Canonical target order keeps baseline hashes and audit comparisons stable. */
export function canonicalInstructionMarkerDefinition(
  definition: InstructionMarkerDefinition,
): InstructionMarkerDefinition {
  return instructionMarkerDefinitionSchema.parse({
    ...definition,
    allowedTargets: [
      ...(definition.allowedTargets.includes('group') ? ['group' as const] : []),
      ...(definition.allowedTargets.includes('prescription') ? ['prescription' as const] : []),
    ],
  });
}

export function parseInstructionVocabularyOperations(value: string): InstructionVocabularyOperation[] {
  return z.array(instructionVocabularyOperationSchema).parse(JSON.parse(value));
}

export function parseInstructionVocabularyAuditDefinitions(value: string): Array<InstructionMarkerDefinition | null> {
  return z.array(instructionMarkerDefinitionSchema.nullable()).parse(JSON.parse(value));
}
