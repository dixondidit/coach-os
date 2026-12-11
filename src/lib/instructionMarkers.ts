import { z } from 'zod';

/**
 * Governed Instruction Marker vocabulary shared by Coach OS and the client.
 *
 * A plan stores a presentation snapshot rather than a vocabulary reference.
 * Consequently every renderer can keep showing what the coach prescribed even
 * after the live definition is renamed, restyled, archived, merged, or absent.
 */

export const instructionMarkerIconSchema = z.enum([
  'ArrowLeftRight',
  'Flame',
  'Activity',
  'OctagonX',
]);

export const instructionMarkerShapeSchema = z.literal('capsule');
export const instructionMarkerColorSchema = z.enum(['indigo', 'teal', 'amber', 'violet', 'rose']);
export const instructionMarkerTargetSchema = z.enum(['group', 'prescription']);
export const instructionMarkerLifecycleSchema = z.enum(['active', 'archived', 'merged']);

const governedText = (name: string) => z.string().min(1).refine(
  (value) => value === value.trim(),
  `${name} must not have surrounding whitespace`,
);

export const instructionMarkerCompactIdentitySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), value: governedText('Compact text') }).strict(),
  z.object({ kind: z.literal('icon'), value: instructionMarkerIconSchema }).strict(),
]);

export const instructionMarkerSnapshotSchema = z.object({
  stableId: governedText('Stable identity'),
  label: governedText('Label'),
  compactIdentity: instructionMarkerCompactIdentitySchema,
  shape: instructionMarkerShapeSchema,
  color: instructionMarkerColorSchema,
}).strict();

/** A node cannot carry the same governed identity more than once. */
export const instructionMarkerSnapshotsSchema = z.array(instructionMarkerSnapshotSchema).superRefine((markers, context) => {
  const seen = new Set<string>();
  markers.forEach((marker, index) => {
    if (seen.has(marker.stableId)) {
      context.addIssue({
        code: 'custom',
        message: `Duplicate Instruction Marker stable identity: ${marker.stableId}`,
        path: [index, 'stableId'],
      });
    }
    seen.add(marker.stableId);
  });
});

export type InstructionMarkerIcon = z.infer<typeof instructionMarkerIconSchema>;
export type InstructionMarkerColor = z.infer<typeof instructionMarkerColorSchema>;
export type InstructionMarkerTarget = z.infer<typeof instructionMarkerTargetSchema>;
export type InstructionMarkerSnapshot = z.infer<typeof instructionMarkerSnapshotSchema>;

const allowedTargetsSchema = z.array(instructionMarkerTargetSchema).min(1).superRefine((targets, context) => {
  if (new Set(targets).size !== targets.length) {
    context.addIssue({ code: 'custom', message: 'Allowed targets must be unique' });
  }
});

/** The governed live catalogue entry. Snapshots intentionally omit these lifecycle fields. */
export const instructionMarkerDefinitionSchema = instructionMarkerSnapshotSchema.extend({
  allowedTargets: allowedTargetsSchema,
  lifecycle: instructionMarkerLifecycleSchema,
  survivorStableId: governedText('Survivor stable identity').nullable(),
  displayOrder: z.number().int().nonnegative(),
}).strict().superRefine((definition, context) => {
  if (definition.lifecycle === 'merged') {
    if (!definition.survivorStableId) {
      context.addIssue({ code: 'custom', message: 'A merged marker requires a survivor identity', path: ['survivorStableId'] });
    } else if (definition.survivorStableId === definition.stableId) {
      context.addIssue({ code: 'custom', message: 'A merged marker cannot survive into itself', path: ['survivorStableId'] });
    }
  } else if (definition.survivorStableId !== null) {
    context.addIssue({ code: 'custom', message: 'Only a merged marker may name a survivor', path: ['survivorStableId'] });
  }
});

export type InstructionMarkerDefinition = z.infer<typeof instructionMarkerDefinitionSchema>;

export type RenderableInstructionMarker =
  | { kind: 'snapshot'; snapshot: InstructionMarkerSnapshot }
  | { kind: 'fallback'; label: string; stableId?: string };

/** Exact accessible colour pairs selected in ADR 0036. */
export const INSTRUCTION_MARKER_COLORS: Readonly<Record<InstructionMarkerColor, {
  foreground: string;
  background: string;
  border: string;
}>> = {
  indigo: { foreground: '#4338CA', background: '#EEF2FF', border: '#818CF8' },
  teal: { foreground: '#0F766E', background: '#F0FDFA', border: '#5EEAD4' },
  amber: { foreground: '#92400E', background: '#FFFBEB', border: '#F59E0B' },
  violet: { foreground: '#6D28D9', background: '#F5F3FF', border: '#A78BFA' },
  rose: { foreground: '#BE123C', background: '#FFF1F2', border: '#FB7185' },
};

/** The first account-wide vocabulary publication. Order is display order. */
export const INITIAL_INSTRUCTION_MARKERS = [
  {
    stableId: 'instruction-marker:single-side',
    label: 'Single side',
    compactIdentity: { kind: 'text', value: '1S' },
    shape: 'capsule',
    color: 'indigo',
    allowedTargets: ['group', 'prescription'],
    lifecycle: 'active',
    survivorStableId: null,
    displayOrder: 0,
  },
  {
    stableId: 'instruction-marker:alternating',
    label: 'Alternating',
    compactIdentity: { kind: 'icon', value: 'ArrowLeftRight' },
    shape: 'capsule',
    color: 'teal',
    allowedTargets: ['group', 'prescription'],
    lifecycle: 'active',
    survivorStableId: null,
    displayOrder: 1,
  },
  {
    stableId: 'instruction-marker:lactic-style',
    label: 'Lactic style',
    compactIdentity: { kind: 'icon', value: 'Flame' },
    shape: 'capsule',
    color: 'amber',
    allowedTargets: ['group'],
    lifecycle: 'active',
    survivorStableId: null,
    displayOrder: 2,
  },
  {
    stableId: 'instruction-marker:pulses',
    label: 'Pulses',
    compactIdentity: { kind: 'icon', value: 'Activity' },
    shape: 'capsule',
    color: 'violet',
    allowedTargets: ['prescription'],
    lifecycle: 'active',
    survivorStableId: null,
    displayOrder: 3,
  },
  {
    stableId: 'instruction-marker:form-failure',
    label: 'Form failure',
    compactIdentity: { kind: 'icon', value: 'OctagonX' },
    shape: 'capsule',
    color: 'rose',
    allowedTargets: ['prescription'],
    lifecycle: 'active',
    survivorStableId: null,
    displayOrder: 4,
  },
] as const satisfies readonly InstructionMarkerDefinition[];

export function isInstructionMarkerSnapshot(value: unknown): value is InstructionMarkerSnapshot {
  return instructionMarkerSnapshotSchema.safeParse(value).success;
}

export function instructionMarkerAllowsTarget(
  definition: Pick<InstructionMarkerDefinition, 'allowedTargets'>,
  target: InstructionMarkerTarget,
): boolean {
  return definition.allowedTargets.includes(target);
}

/** Selection requires both target compatibility and an active catalogue entry. */
export function isAssignableInstructionMarker(
  definition: InstructionMarkerDefinition,
  target: InstructionMarkerTarget,
): boolean {
  return definition.lifecycle === 'active' && instructionMarkerAllowsTarget(definition, target);
}

/** Resolve a legacy merged selection to its active survivor without mutating stored snapshots. */
export function resolveInstructionMarkerDefinition(
  definitions: readonly InstructionMarkerDefinition[],
  stableId: string,
): InstructionMarkerDefinition | undefined {
  const byId = new Map(definitions.map((definition) => [definition.stableId, definition]));
  const visited = new Set<string>();
  let current = byId.get(stableId);
  while (current?.lifecycle === 'merged' && current.survivorStableId) {
    if (visited.has(current.stableId)) return undefined;
    visited.add(current.stableId);
    current = byId.get(current.survivorStableId);
  }
  return current?.lifecycle === 'active' ? current : undefined;
}

/** Copy only immutable wire fields when assigning a live definition. */
export function snapshotInstructionMarker(definition: InstructionMarkerDefinition): InstructionMarkerSnapshot {
  return instructionMarkerSnapshotSchema.parse({
    stableId: definition.stableId,
    label: definition.label,
    compactIdentity: definition.compactIdentity,
    shape: definition.shape,
    color: definition.color,
  });
}

/**
 * Tolerant display projection for already-published data. New assignments use
 * the strict schema above; malformed historical presentation falls back to its
 * safe full-text label instead of blanking a session.
 */
export function renderableInstructionMarkers(markers: unknown): RenderableInstructionMarker[] {
  if (!Array.isArray(markers)) return [];
  return markers.flatMap((value): RenderableInstructionMarker[] => {
    if (isInstructionMarkerSnapshot(value)) return [{ kind: 'snapshot', snapshot: value }];
    if (!value || typeof value !== 'object') return [];
    const rawLabel = Reflect.get(value, 'label');
    const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
    if (!label) return [];
    const rawStableId = Reflect.get(value, 'stableId');
    return [{
      kind: 'fallback',
      label,
      ...(typeof rawStableId === 'string' && rawStableId.trim() ? { stableId: rawStableId.trim() } : {}),
    }];
  });
}
