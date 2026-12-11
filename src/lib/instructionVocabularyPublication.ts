import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type { InstructionMarkerDefinition } from './instructionMarkers';
import {
  canonicalInstructionMarkerDefinition,
  instructionVocabularyPublicationRequestSchema,
  parseInstructionVocabularyAuditDefinitions,
  parseInstructionVocabularyOperations,
  sameInstructionMarkerDefinition,
  type InstructionVocabularyOperation,
  type InstructionVocabularyPublicationRecord,
  type InstructionVocabularySnapshot,
} from './instructionVocabulary';
import { readInstructionVocabularySnapshot } from './instructionVocabularySnapshot';

export class InstructionVocabularyConflict extends Error {}

export async function publishInstructionVocabulary(
  db: D1Database,
  actorIdentity: string,
  requestedOperations: InstructionVocabularyOperation[],
): Promise<{ publicationId: string; snapshot: InstructionVocabularySnapshot }> {
  const parsed = instructionVocabularyPublicationRequestSchema.parse({ operations: requestedOperations });
  const operations = parsed.operations.map(canonicalOperation);
  const snapshot = await readInstructionVocabularySnapshot(db);

  if (operations.some((operation) => operation.baselineVersion !== snapshot.version)) {
    throw new InstructionVocabularyConflict('Instruction Vocabulary Baseline is stale; pull the latest baseline before publishing');
  }

  const baselineById = new Map(snapshot.definitions.map((definition) => [definition.stableId, definition]));
  for (const operation of operations) {
    const current = baselineById.get(operation.stableId) ?? null;
    if (!sameInstructionMarkerDefinition(current, operation.baselineDefinition)) {
      throw new InstructionVocabularyConflict('The production Instruction Marker changed since this operation was staged');
    }
    if (operation.action === 'merge') {
      const survivor = baselineById.get(operation.survivorStableId);
      if (!survivor || survivor.lifecycle !== 'active') {
        throw new InstructionVocabularyConflict('A merge survivor must be an active Instruction Marker in the published baseline');
      }
    }
  }

  const prospective = applyInstructionVocabularyOperations(snapshot.definitions, operations);
  validateProspectiveVocabulary(prospective);

  const prospectiveById = new Map(prospective.map((definition) => [definition.stableId, definition]));
  const before = operations.map((operation) => baselineById.get(operation.stableId) ?? null);
  const after = operations.map((operation) => prospectiveById.get(operation.stableId) ?? null);
  const publicationId = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [publicationGuardStatement(
    db,
    publicationId,
    actorIdentity,
    snapshot,
    operations,
    before,
    after,
  )];
  statements.push(...operations.flatMap((operation, index) => operation.action === 'create'
    ? []
    : [stageDefinitionStatement(db, operation.stableId, publicationId, index)]));
  statements.push(...operations.map((operation) => definitionStatement(
    db,
    operation,
    prospectiveById.get(operation.stableId)!,
    publicationId,
  )));

  try {
    const results = await db.batch(statements);
    if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
      throw new InstructionVocabularyConflict('Instruction Vocabulary changed while the Publication Batch was being committed');
    }
  } catch (error) {
    if (error instanceof InstructionVocabularyConflict) throw error;
    if (isConstraintError(error)) {
      throw new InstructionVocabularyConflict('Instruction Vocabulary changed while the Publication Batch was being committed');
    }
    throw error;
  }

  return { publicationId, snapshot: await readInstructionVocabularySnapshot(db) };
}

export function applyInstructionVocabularyOperations(
  baseline: readonly InstructionMarkerDefinition[],
  operations: readonly InstructionVocabularyOperation[],
): InstructionMarkerDefinition[] {
  const definitions = new Map(baseline.map((definition) => [definition.stableId, canonicalInstructionMarkerDefinition(definition)]));

  for (const operation of operations.map(canonicalOperation)) {
    const current = definitions.get(operation.stableId);
    switch (operation.action) {
      case 'create':
        if (current) throw new InstructionVocabularyConflict('Instruction Marker stable identity already exists');
        definitions.set(operation.stableId, operation.definition);
        break;
      case 'revise':
        requireActive(current);
        definitions.set(operation.stableId, operation.proposedDefinition);
        break;
      case 'archive':
        requireActive(current);
        definitions.set(operation.stableId, { ...current, lifecycle: 'archived', survivorStableId: null });
        break;
      case 'merge':
        requireActive(current);
        definitions.set(operation.stableId, { ...current, lifecycle: 'merged', survivorStableId: operation.survivorStableId });
        break;
      case 'restore':
        if (!current || current.lifecycle === 'active') {
          throw new InstructionVocabularyConflict('Only an archived or merged Instruction Marker can be restored');
        }
        definitions.set(operation.stableId, { ...current, lifecycle: 'active', survivorStableId: null });
        break;
    }
  }

  return [...definitions.values()].sort(compareDefinitions);
}

export function validateProspectiveVocabulary(definitions: readonly InstructionMarkerDefinition[]): void {
  const canonical = definitions.map(canonicalInstructionMarkerDefinition);
  if (new Set(canonical.map((definition) => definition.stableId)).size !== canonical.length) {
    throw new InstructionVocabularyConflict('Instruction Marker stable identities must be unique');
  }

  const labels = new Set<string>();
  const compactIdentities = new Set<string>();
  const byId = new Map(canonical.map((definition) => [definition.stableId, definition]));
  for (const definition of canonical) {
    if (definition.lifecycle !== 'merged') {
      const label = definition.label.toLocaleLowerCase();
      if (labels.has(label)) throw new InstructionVocabularyConflict('Another Instruction Marker already uses that label');
      labels.add(label);
      const compactIdentity = `${definition.compactIdentity.kind}:${definition.compactIdentity.value.toLocaleLowerCase()}`;
      if (compactIdentities.has(compactIdentity)) throw new InstructionVocabularyConflict('Another Instruction Marker already uses that compact identity');
      compactIdentities.add(compactIdentity);
    }
    if (definition.lifecycle === 'merged') {
      const survivor = definition.survivorStableId ? byId.get(definition.survivorStableId) : undefined;
      if (!survivor || survivor.lifecycle !== 'active') {
        throw new InstructionVocabularyConflict('A merge survivor must be an active Instruction Marker');
      }
    }
  }
}

export async function readInstructionVocabularyPublications(
  db: D1Database,
  id?: string,
): Promise<InstructionVocabularyPublicationRecord[]> {
  const query = id
    ? db.prepare(`
        SELECT id, actor_identity AS actorIdentity, baseline_version AS baselineVersion,
          operations_json AS operationsJson, before_json AS beforeJson,
          after_json AS afterJson, created_at AS createdAt
        FROM instruction_vocabulary_publication_records
        WHERE id = ?
      `).bind(id)
    : db.prepare(`
        SELECT id, actor_identity AS actorIdentity, baseline_version AS baselineVersion,
          operations_json AS operationsJson, before_json AS beforeJson,
          after_json AS afterJson, created_at AS createdAt
        FROM instruction_vocabulary_publication_records
        ORDER BY created_at DESC, id DESC
        LIMIT 100
      `);
  return (await query.all<InstructionVocabularyPublicationRecord>()).results;
}

export async function prepareInstructionVocabularyReversal(
  db: D1Database,
  publicationId: string,
): Promise<{ baselineVersion: string; operations: InstructionVocabularyOperation[] }> {
  const [record] = await readInstructionVocabularyPublications(db, publicationId);
  if (!record) throw new InstructionVocabularyConflict('Instruction Vocabulary Publication Record was not found');

  const publishedOperations = parseInstructionVocabularyOperations(record.operationsJson);
  const before = parseInstructionVocabularyAuditDefinitions(record.beforeJson);
  const after = parseInstructionVocabularyAuditDefinitions(record.afterJson);
  if (publishedOperations.length !== before.length || publishedOperations.length !== after.length) {
    throw new InstructionVocabularyConflict('Instruction Vocabulary Publication Record is incomplete');
  }

  const snapshot = await readInstructionVocabularySnapshot(db);
  const currentById = new Map(snapshot.definitions.map((definition) => [definition.stableId, definition]));
  const inverse = publishedOperations.map((operation, index) => {
    const current = currentById.get(operation.stableId) ?? null;
    const expected = after[index] ?? null;
    const original = before[index] ?? null;
    if (!sameInstructionMarkerDefinition(current, expected)) {
      throw new InstructionVocabularyConflict('Newer production Instruction Vocabulary data blocks this reversal');
    }
    return inverseOperation(operation.stableId, snapshot.version, current, original);
  });
  return { baselineVersion: snapshot.version, operations: inverse };
}

function inverseOperation(
  stableId: string,
  baselineVersion: string,
  current: InstructionMarkerDefinition | null,
  original: InstructionMarkerDefinition | null,
): InstructionVocabularyOperation {
  if (!current) throw new InstructionVocabularyConflict('The published Instruction Marker no longer exists');
  if (!original) {
    return { action: 'archive', stableId, baselineVersion, baselineDefinition: current };
  }
  if (current.lifecycle === 'active' && original.lifecycle === 'active') {
    return { action: 'revise', stableId, baselineVersion, baselineDefinition: current, proposedDefinition: original };
  }
  if (current.lifecycle === 'archived' || current.lifecycle === 'merged') {
    if (original.lifecycle !== 'active') throw new InstructionVocabularyConflict('Publication lifecycle cannot be reversed automatically');
    return { action: 'restore', stableId, baselineVersion, baselineDefinition: current };
  }
  if (original.lifecycle === 'archived') {
    return { action: 'archive', stableId, baselineVersion, baselineDefinition: current };
  }
  if (original.lifecycle === 'merged' && original.survivorStableId) {
    return { action: 'merge', stableId, baselineVersion, baselineDefinition: current, survivorStableId: original.survivorStableId };
  }
  throw new InstructionVocabularyConflict('Publication lifecycle cannot be reversed automatically');
}

function canonicalOperation(operation: InstructionVocabularyOperation): InstructionVocabularyOperation {
  switch (operation.action) {
    case 'create': return { ...operation, definition: canonicalInstructionMarkerDefinition(operation.definition) };
    case 'revise': return {
      ...operation,
      baselineDefinition: canonicalInstructionMarkerDefinition(operation.baselineDefinition),
      proposedDefinition: canonicalInstructionMarkerDefinition(operation.proposedDefinition),
    };
    default: return { ...operation, baselineDefinition: canonicalInstructionMarkerDefinition(operation.baselineDefinition) };
  }
}

function definitionStatement(
  db: D1Database,
  operation: InstructionVocabularyOperation,
  definition: InstructionMarkerDefinition,
  publicationId: string,
): D1PreparedStatement {
  const bindings = definitionBindings(definition);
  if (operation.action === 'create') {
    return db.prepare(`
      INSERT INTO instruction_marker_definitions (
        stable_id, label, compact_kind, compact_value, shape, color,
        allows_group, allows_prescription, lifecycle, survivor_stable_id, display_order
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM instruction_vocabulary_publication_records WHERE id = ?
      )
    `).bind(definition.stableId, ...bindings, publicationId);
  }
  return db.prepare(`
    UPDATE instruction_marker_definitions
    SET label = ?, compact_kind = ?, compact_value = ?, shape = ?, color = ?,
      allows_group = ?, allows_prescription = ?, lifecycle = ?,
      survivor_stable_id = ?, display_order = ?, updated_at = unixepoch()
    WHERE stable_id = ? AND EXISTS (
      SELECT 1 FROM instruction_vocabulary_publication_records WHERE id = ?
    )
  `).bind(...bindings, definition.stableId, publicationId);
}

function publicationGuardStatement(
  db: D1Database,
  publicationId: string,
  actorIdentity: string,
  snapshot: InstructionVocabularySnapshot,
  operations: readonly InstructionVocabularyOperation[],
  before: readonly (InstructionMarkerDefinition | null)[],
  after: readonly (InstructionMarkerDefinition | null)[],
): D1PreparedStatement {
  // D1 caps a statement at 100 bound parameters, so the snapshot goes in as one
  // JSON array and json_each compares it row by row. stable_id is the primary
  // key, so a matching row count plus a match for every snapshot row means the
  // table is exactly the snapshot.
  const snapshotJson = JSON.stringify(snapshot.definitions.map((definition) => [
    definition.stableId,
    ...definitionBindings(definition),
  ]));
  return db.prepare(`
    INSERT INTO instruction_vocabulary_publication_records (
      id, actor_identity, baseline_version, operations_json, before_json, after_json
    )
    SELECT ?, ?, ?, ?, ?, ?
    WHERE (SELECT count(*) FROM instruction_marker_definitions) = json_array_length(?)
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS expected
        WHERE NOT EXISTS (
          SELECT 1 FROM instruction_marker_definitions
          WHERE stable_id = json_extract(expected.value, '$[0]')
            AND label = json_extract(expected.value, '$[1]')
            AND compact_kind = json_extract(expected.value, '$[2]')
            AND compact_value = json_extract(expected.value, '$[3]')
            AND shape = json_extract(expected.value, '$[4]')
            AND color = json_extract(expected.value, '$[5]')
            AND allows_group = json_extract(expected.value, '$[6]')
            AND allows_prescription = json_extract(expected.value, '$[7]')
            AND lifecycle = json_extract(expected.value, '$[8]')
            AND survivor_stable_id IS json_extract(expected.value, '$[9]')
            AND display_order = json_extract(expected.value, '$[10]')
        )
      )
  `).bind(
    publicationId,
    actorIdentity.trim() || 'instruction-vocabulary-service',
    snapshot.version,
    JSON.stringify(operations),
    JSON.stringify(before),
    JSON.stringify(after),
    snapshotJson,
    snapshotJson,
  );
}

/** Frees governed unique keys inside the transaction so cohesive rename swaps are valid. */
function stageDefinitionStatement(
  db: D1Database,
  stableId: string,
  publicationId: string,
  index: number,
): D1PreparedStatement {
  const temporaryIdentity = `__instruction-vocabulary-publication:${publicationId}:${index}`;
  return db.prepare(`
    UPDATE instruction_marker_definitions
    SET label = ?, compact_kind = 'text', compact_value = ?
    WHERE stable_id = ? AND EXISTS (
      SELECT 1 FROM instruction_vocabulary_publication_records WHERE id = ?
    )
  `).bind(temporaryIdentity, temporaryIdentity, stableId, publicationId);
}

function definitionBindings(definition: InstructionMarkerDefinition) {
  return [
    definition.label,
    definition.compactIdentity.kind,
    definition.compactIdentity.value,
    definition.shape,
    definition.color,
    definition.allowedTargets.includes('group') ? 1 : 0,
    definition.allowedTargets.includes('prescription') ? 1 : 0,
    definition.lifecycle,
    definition.survivorStableId,
    definition.displayOrder,
  ] as const;
}

function requireActive(definition: InstructionMarkerDefinition | undefined): asserts definition is InstructionMarkerDefinition {
  if (!definition || definition.lifecycle !== 'active') {
    throw new InstructionVocabularyConflict('Only an active Instruction Marker can be changed');
  }
}

function compareDefinitions(left: InstructionMarkerDefinition, right: InstructionMarkerDefinition) {
  return left.displayOrder - right.displayOrder || left.stableId.localeCompare(right.stableId);
}

function isConstraintError(error: unknown) {
  return error instanceof Error && /(?:UNIQUE|CHECK|FOREIGN KEY) constraint/i.test(error.message);
}
