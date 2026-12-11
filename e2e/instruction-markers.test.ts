import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIAL_INSTRUCTION_MARKERS,
  INSTRUCTION_MARKER_COLORS,
  instructionMarkerDefinitionSchema,
  instructionMarkerAllowsTarget,
  instructionMarkerSnapshotSchema,
  instructionMarkerSnapshotsSchema,
  isInstructionMarkerSnapshot,
  isAssignableInstructionMarker,
  renderableInstructionMarkers,
  resolveInstructionMarkerDefinition,
  snapshotInstructionMarker,
} from '../src/lib/instructionMarkers';
import { clientDataSchema } from '../src/lib/planPublication';

const publishedClient = (node: unknown) => ({
  name: 'Client',
  joined: '2026-01-01',
  trainingPlan: [{
    date: '2026-09-01',
    title: 'Tuesday Workout',
    nodes: [node],
  }],
});

test('the initial governed vocabulary matches ADR 0036 exactly', () => {
  assert.deepEqual(INITIAL_INSTRUCTION_MARKERS, [
    {
      stableId: 'instruction-marker:single-side', label: 'Single side',
      compactIdentity: { kind: 'text', value: '1S' }, shape: 'capsule', color: 'indigo',
      allowedTargets: ['group', 'prescription'],
      lifecycle: 'active', survivorStableId: null, displayOrder: 0,
    },
    {
      stableId: 'instruction-marker:alternating', label: 'Alternating',
      compactIdentity: { kind: 'icon', value: 'ArrowLeftRight' }, shape: 'capsule', color: 'teal',
      allowedTargets: ['group', 'prescription'],
      lifecycle: 'active', survivorStableId: null, displayOrder: 1,
    },
    {
      stableId: 'instruction-marker:lactic-style', label: 'Lactic style',
      compactIdentity: { kind: 'icon', value: 'Flame' }, shape: 'capsule', color: 'amber',
      allowedTargets: ['group'],
      lifecycle: 'active', survivorStableId: null, displayOrder: 2,
    },
    {
      stableId: 'instruction-marker:pulses', label: 'Pulses',
      compactIdentity: { kind: 'icon', value: 'Activity' }, shape: 'capsule', color: 'violet',
      allowedTargets: ['prescription'],
      lifecycle: 'active', survivorStableId: null, displayOrder: 3,
    },
    {
      stableId: 'instruction-marker:form-failure', label: 'Form failure',
      compactIdentity: { kind: 'icon', value: 'OctagonX' }, shape: 'capsule', color: 'rose',
      allowedTargets: ['prescription'],
      lifecycle: 'active', survivorStableId: null, displayOrder: 4,
    },
  ]);

  assert.deepEqual(INSTRUCTION_MARKER_COLORS, {
    indigo: { foreground: '#4338CA', background: '#EEF2FF', border: '#818CF8' },
    teal: { foreground: '#0F766E', background: '#F0FDFA', border: '#5EEAD4' },
    amber: { foreground: '#92400E', background: '#FFFBEB', border: '#F59E0B' },
    violet: { foreground: '#6D28D9', background: '#F5F3FF', border: '#A78BFA' },
    rose: { foreground: '#BE123C', background: '#FFF1F2', border: '#FB7185' },
  });
});

test('target predicates enforce group-only and prescription-only definitions', () => {
  const byId = new Map(INITIAL_INSTRUCTION_MARKERS.map((marker) => [marker.stableId, marker]));
  assert.equal(instructionMarkerAllowsTarget(byId.get('instruction-marker:single-side')!, 'group'), true);
  assert.equal(instructionMarkerAllowsTarget(byId.get('instruction-marker:single-side')!, 'prescription'), true);
  assert.equal(instructionMarkerAllowsTarget(byId.get('instruction-marker:lactic-style')!, 'prescription'), false);
  assert.equal(instructionMarkerAllowsTarget(byId.get('instruction-marker:pulses')!, 'group'), false);
  assert.equal(isAssignableInstructionMarker(byId.get('instruction-marker:pulses')!, 'prescription'), true);
});

test('governed definitions validate lifecycle and resolve merged selections prospectively', () => {
  const survivor = INITIAL_INSTRUCTION_MARKERS[0];
  const source = {
    ...INITIAL_INSTRUCTION_MARKERS[1],
    lifecycle: 'merged' as const,
    survivorStableId: survivor.stableId,
  };

  assert.equal(instructionMarkerDefinitionSchema.safeParse(source).success, true);
  assert.equal(isAssignableInstructionMarker(source, 'group'), false);
  assert.equal(resolveInstructionMarkerDefinition([survivor, source], source.stableId)?.stableId, survivor.stableId);
  assert.equal(instructionMarkerDefinitionSchema.safeParse({ ...source, survivorStableId: source.stableId }).success, false);
  assert.equal(instructionMarkerDefinitionSchema.safeParse({ ...survivor, survivorStableId: source.stableId }).success, false);
  assert.equal(instructionMarkerDefinitionSchema.safeParse({ ...survivor, allowedTargets: ['group', 'group'] }).success, false);
});

test('assignment snapshots contain only immutable wire presentation', () => {
  const definition = INITIAL_INSTRUCTION_MARKERS[1];
  const snapshot = snapshotInstructionMarker(definition);

  assert.deepEqual(snapshot, {
    stableId: 'instruction-marker:alternating',
    label: 'Alternating',
    compactIdentity: { kind: 'icon', value: 'ArrowLeftRight' },
    shape: 'capsule',
    color: 'teal',
  });
  assert.equal('allowedTargets' in snapshot, false);
  assert.equal(isInstructionMarkerSnapshot(snapshot), true);
});

test('snapshot validation allowlists presentation tokens and rejects duplicate identities per node', () => {
  const snapshot = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[0]);
  assert.equal(instructionMarkerSnapshotsSchema.safeParse([snapshot, snapshot]).success, false);
  assert.equal(instructionMarkerSnapshotSchema.safeParse({ ...snapshot, color: 'chartreuse' }).success, false);
  assert.equal(instructionMarkerSnapshotSchema.safeParse({
    ...snapshot,
    compactIdentity: { kind: 'icon', value: '<svg>unsafe</svg>' },
  }).success, false);
  assert.equal(instructionMarkerSnapshotSchema.safeParse({ ...snapshot, css: 'color:red' }).success, false);
  assert.equal(instructionMarkerSnapshotSchema.safeParse({ ...snapshot, stableId: ` ${snapshot.stableId}` }).success, false);
});

test('malformed published presentation degrades to a safe full-text label', () => {
  const malformed = {
    ...snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[3]),
    compactIdentity: { kind: 'icon', value: '<svg>unsafe</svg>' },
    color: 'not-a-token',
  };

  assert.deepEqual(renderableInstructionMarkers([malformed]), [{
    kind: 'fallback',
    label: 'Pulses',
    stableId: 'instruction-marker:pulses',
  }]);
  assert.deepEqual(renderableInstructionMarkers([{ color: 'rose' }]), []);
});

test('published plan validation accepts optional snapshots and occurrence identity on both node types', () => {
  const groupMarker = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[2]);
  const prescriptionMarker = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[3]);
  const parsed = clientDataSchema.safeParse(publishedClient({
    kind: 'group', rounds: 3, markers: [groupMarker], children: [{
      kind: 'prescription', occurrenceId: 'prescription-occurrence:opaque-1',
      name: 'Split squat', perRound: [{ reps: '8', load: '', rpe: '' }],
      uniform: true, notes: '', markers: [prescriptionMarker],
    }],
  }));

  assert.equal(parsed.success, true);
});

test('legacy marker-less plans remain valid and stored unknown identities are self-rendering', () => {
  const legacy = publishedClient({
    kind: 'group', rounds: 3, children: [{
      kind: 'prescription', name: 'Split squat',
      perRound: [{ reps: '8', load: '', rpe: '' }], uniform: true, notes: '',
    }],
  });
  assert.equal(clientDataSchema.safeParse(legacy).success, true);

  const unknownSnapshot = {
    ...snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[0]),
    stableId: 'instruction-marker:no-longer-in-baseline',
    label: 'Historical instruction',
  };
  assert.equal(instructionMarkerSnapshotSchema.safeParse(unknownSnapshot).success, true);
});

test('published plan validation rejects malformed and duplicate marker assignments', () => {
  const marker = snapshotInstructionMarker(INITIAL_INSTRUCTION_MARKERS[0]);
  const invalid = publishedClient({
    kind: 'group', rounds: 3, markers: [marker, marker], children: [],
  });
  assert.equal(clientDataSchema.safeParse(invalid).success, false);
  assert.equal(clientDataSchema.safeParse(publishedClient({
    kind: 'prescription', occurrenceId: ' padded ', name: 'Split squat',
    perRound: [], uniform: true, notes: '',
  })).success, false);
});
