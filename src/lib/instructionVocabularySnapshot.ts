import type { D1Database } from '@cloudflare/workers-types';
import {
  instructionMarkerDefinitionSchema,
  type InstructionMarkerDefinition,
} from './instructionMarkers';
import type { InstructionVocabularySnapshot } from './instructionVocabulary';

type DefinitionRow = {
  stableId: string;
  label: string;
  compactKind: string;
  compactValue: string;
  shape: string;
  color: string;
  allowsGroup: number;
  allowsPrescription: number;
  lifecycle: string;
  survivorStableId: string | null;
  displayOrder: number;
};

export async function readInstructionVocabularySnapshot(db: D1Database): Promise<InstructionVocabularySnapshot> {
  const result = await db.prepare(`
    SELECT
      stable_id AS stableId,
      label,
      compact_kind AS compactKind,
      compact_value AS compactValue,
      shape,
      color,
      allows_group AS allowsGroup,
      allows_prescription AS allowsPrescription,
      lifecycle,
      survivor_stable_id AS survivorStableId,
      display_order AS displayOrder
    FROM instruction_marker_definitions
    ORDER BY display_order, stable_id
  `).all<DefinitionRow>();

  const definitions = result.results.map(definitionFromRow);
  return {
    version: await instructionVocabularyVersion(definitions),
    definitions,
  };
}

export async function instructionVocabularyVersion(
  definitions: readonly InstructionMarkerDefinition[],
): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify(definitions));
  const digest = await crypto.subtle.digest('SHA-256', input);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function definitionFromRow(row: DefinitionRow): InstructionMarkerDefinition {
  return instructionMarkerDefinitionSchema.parse({
    stableId: row.stableId,
    label: row.label,
    compactIdentity: row.compactKind === 'text'
      ? { kind: 'text', value: row.compactValue }
      : { kind: 'icon', value: row.compactValue },
    shape: row.shape,
    color: row.color,
    allowedTargets: [
      ...(row.allowsGroup === 1 ? ['group' as const] : []),
      ...(row.allowsPrescription === 1 ? ['prescription' as const] : []),
    ],
    lifecycle: row.lifecycle,
    survivorStableId: row.survivorStableId,
    displayOrder: row.displayOrder,
  });
}
