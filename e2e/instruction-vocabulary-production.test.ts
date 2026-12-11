import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { D1Database } from '@cloudflare/workers-types';
import {
  INITIAL_INSTRUCTION_MARKERS,
  type InstructionMarkerDefinition,
} from '../src/lib/instructionMarkers';
import type { InstructionVocabularyOperation } from '../src/lib/instructionVocabulary';
import {
  InstructionVocabularyConflict,
  prepareInstructionVocabularyReversal,
  publishInstructionVocabulary,
  readInstructionVocabularyPublications,
} from '../src/lib/instructionVocabularyPublication';
import { readInstructionVocabularySnapshot } from '../src/lib/instructionVocabularySnapshot';
import { readMigrationOrInitial } from './support/d1-migrations.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationSql = readMigrationOrInitial(
  path.join(rootDir, 'db/migrations'),
  '0014_govern_instruction_marker_vocabulary.sql',
);

test('migration is idempotent and installs exactly the five governed seeds', async () => {
  const harness = createHarness();
  try {
    harness.sqlite.exec(migrationSql);
    const snapshot = await readInstructionVocabularySnapshot(harness.d1);
    assert.deepEqual(snapshot.definitions, INITIAL_INSTRUCTION_MARKERS);
    assert.equal(snapshot.version.length, 64);

    harness.sqlite.exec(migrationSql);
    assert.deepEqual((await readInstructionVocabularySnapshot(harness.d1)).definitions, INITIAL_INSTRUCTION_MARKERS);
    assert.equal(harness.sqlite.prepare('SELECT count(*) AS count FROM instruction_marker_definitions').get()!.count, 5);
    assert.equal(harness.sqlite.prepare('SELECT count(*) AS count FROM instruction_vocabulary_publication_records').get()!.count, 0);
  } finally {
    harness.close();
  }
});

test('database constraints enforce governed tokens, targets, lifecycle, and uniqueness', () => {
  const harness = createHarness();
  try {
    assert.throws(() => insertDefinition(harness.sqlite, {
      stableId: 'instruction-marker:duplicate-label',
      label: 'single SIDE',
      compactIdentity: { kind: 'text', value: 'DL' },
      color: 'indigo',
      allowedTargets: ['group'],
    }), /UNIQUE constraint/);
    assert.throws(() => insertDefinition(harness.sqlite, {
      stableId: 'instruction-marker:invalid-color',
      label: 'Invalid color',
      compactIdentity: { kind: 'text', value: 'IC' },
      color: 'chartreuse',
      allowedTargets: ['group'],
    }), /CHECK constraint/);
    assert.throws(() => insertDefinition(harness.sqlite, {
      stableId: 'instruction-marker:no-target',
      label: 'No target',
      compactIdentity: { kind: 'text', value: 'NT' },
      color: 'teal',
      allowedTargets: [],
    }), /CHECK constraint/);
    assert.throws(() => harness.sqlite.prepare(`
      UPDATE instruction_marker_definitions
      SET lifecycle = 'merged', survivor_stable_id = stable_id
      WHERE stable_id = 'instruction-marker:single-side'
    `).run(), /CHECK constraint/);
    assert.throws(() => harness.sqlite.prepare(`
      DELETE FROM instruction_marker_definitions
      WHERE stable_id = 'instruction-marker:single-side'
    `).run(), /use lifecycle instead of delete/);
  } finally {
    harness.close();
  }
});

test('publication batches persist snapshots and audit while supporting safe lifecycle reversal', async () => {
  const harness = createHarness();
  try {
    let snapshot = await readInstructionVocabularySnapshot(harness.d1);
    const created: InstructionMarkerDefinition = {
      stableId: 'instruction-marker:tempo',
      label: 'Tempo',
      compactIdentity: { kind: 'text', value: 'T' },
      shape: 'capsule',
      color: 'indigo',
      allowedTargets: ['group', 'prescription'],
      lifecycle: 'active',
      survivorStableId: null,
      displayOrder: 5,
    };
    const createResult = await publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
      action: 'create',
      stableId: created.stableId,
      baselineVersion: snapshot.version,
      baselineDefinition: null,
      definition: created,
    }]);
    assert.notEqual(createResult.snapshot.version, snapshot.version);
    assert.deepEqual(createResult.snapshot.definitions.at(-1), created);

    const records = await readInstructionVocabularyPublications(harness.d1, createResult.publicationId);
    assert.equal(records.length, 1);
    assert.equal(records[0].actorIdentity, 'coach@example.com');
    assert.deepEqual(JSON.parse(records[0].beforeJson), [null]);
    assert.deepEqual(JSON.parse(records[0].afterJson), [created]);
    assert.throws(() => harness.sqlite.prepare(
      'UPDATE instruction_vocabulary_publication_records SET actor_identity = ? WHERE id = ?',
    ).run('other@example.com', createResult.publicationId), /append-only/);
    assert.throws(() => harness.sqlite.prepare(
      'DELETE FROM instruction_vocabulary_publication_records WHERE id = ?',
    ).run(createResult.publicationId), /append-only/);

    const createReversal = await prepareInstructionVocabularyReversal(harness.d1, createResult.publicationId);
    assert.equal(createReversal.operations[0].action, 'archive');
    const archiveResult = await publishInstructionVocabulary(harness.d1, 'coach@example.com', createReversal.operations);
    assert.equal(findDefinition(archiveResult.snapshot.definitions, created.stableId).lifecycle, 'archived');
    await assert.rejects(
      prepareInstructionVocabularyReversal(harness.d1, createResult.publicationId),
      InstructionVocabularyConflict,
    );

    const restore = await prepareInstructionVocabularyReversal(harness.d1, archiveResult.publicationId);
    assert.equal(restore.operations[0].action, 'restore');
    const restoreResult = await publishInstructionVocabulary(harness.d1, 'coach@example.com', restore.operations);
    assert.equal(findDefinition(restoreResult.snapshot.definitions, created.stableId).lifecycle, 'active');

    snapshot = restoreResult.snapshot;
    const baseline = findDefinition(snapshot.definitions, created.stableId);
    const mergeResult = await publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
      action: 'merge',
      stableId: created.stableId,
      baselineVersion: snapshot.version,
      baselineDefinition: baseline,
      survivorStableId: 'instruction-marker:single-side',
    }]);
    assert.deepEqual(
      pickLifecycle(findDefinition(mergeResult.snapshot.definitions, created.stableId)),
      { lifecycle: 'merged', survivorStableId: 'instruction-marker:single-side' },
    );
  } finally {
    harness.close();
  }
});

test('stale or invalid batches conflict without mutating definitions or audit history', async () => {
  const harness = createHarness();
  try {
    const stale = await readInstructionVocabularySnapshot(harness.d1);
    const original = findDefinition(stale.definitions, 'instruction-marker:single-side');
    const changed: InstructionVocabularyOperation = {
      action: 'revise',
      stableId: original.stableId,
      baselineVersion: stale.version,
      baselineDefinition: original,
      proposedDefinition: { ...original, label: 'Single limb', displayOrder: 8 },
    };
    const published = await publishInstructionVocabulary(harness.d1, 'coach@example.com', [changed]);

    const alternating = findDefinition(stale.definitions, 'instruction-marker:alternating');
    await assert.rejects(publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
      action: 'archive',
      stableId: alternating.stableId,
      baselineVersion: stale.version,
      baselineDefinition: alternating,
    }]), /Baseline is stale/);

    const current = published.snapshot;
    const pulses = findDefinition(current.definitions, 'instruction-marker:pulses');
    await assert.rejects(publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
      action: 'revise',
      stableId: pulses.stableId,
      baselineVersion: current.version,
      baselineDefinition: pulses,
      proposedDefinition: { ...pulses, label: 'Alternating' },
    }]), /already uses that label/);

    assert.deepEqual(await readInstructionVocabularySnapshot(harness.d1), current);
    assert.equal((await readInstructionVocabularyPublications(harness.d1)).length, 1);
  } finally {
    harness.close();
  }
});

test('cohesive batches permit identity swaps and atomically reject a baseline race', async () => {
  const harness = createHarness();
  try {
    const baseline = await readInstructionVocabularySnapshot(harness.d1);
    const singleSide = findDefinition(baseline.definitions, 'instruction-marker:single-side');
    const alternating = findDefinition(baseline.definitions, 'instruction-marker:alternating');
    const swapped = await publishInstructionVocabulary(harness.d1, 'coach@example.com', [
      {
        action: 'revise', stableId: singleSide.stableId, baselineVersion: baseline.version,
        baselineDefinition: singleSide,
        proposedDefinition: { ...singleSide, label: alternating.label, compactIdentity: alternating.compactIdentity },
      },
      {
        action: 'revise', stableId: alternating.stableId, baselineVersion: baseline.version,
        baselineDefinition: alternating,
        proposedDefinition: { ...alternating, label: singleSide.label, compactIdentity: singleSide.compactIdentity },
      },
    ]);
    assert.equal(findDefinition(swapped.snapshot.definitions, singleSide.stableId).label, 'Alternating');
    assert.equal(findDefinition(swapped.snapshot.definitions, alternating.stableId).label, 'Single side');

    const pulses = findDefinition(swapped.snapshot.definitions, 'instruction-marker:pulses');
    harness.driver.beforeBatch = () => harness.sqlite.prepare(`
      UPDATE instruction_marker_definitions
      SET label = 'Concurrent form failure'
      WHERE stable_id = 'instruction-marker:form-failure'
    `).run();
    await assert.rejects(publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
      action: 'archive',
      stableId: pulses.stableId,
      baselineVersion: swapped.snapshot.version,
      baselineDefinition: pulses,
    }]), /changed while the Publication Batch was being committed/);

    const afterRace = await readInstructionVocabularySnapshot(harness.d1);
    assert.equal(findDefinition(afterRace.definitions, pulses.stableId).lifecycle, 'active');
    assert.equal(findDefinition(afterRace.definitions, 'instruction-marker:form-failure').label, 'Concurrent form failure');
    assert.equal((await readInstructionVocabularyPublications(harness.d1)).length, 1);
  } finally {
    harness.close();
  }
});

test('publication binds a fixed parameter count however large the vocabulary grows', async () => {
  const harness = createHarness();
  try {
    const snapshot = await seedLargeVocabulary(harness);
    assert.equal(snapshot.definitions.length, 13);
    assert.equal(findDefinition(snapshot.definitions, 'instruction-marker:seeded-0').lifecycle, 'merged');

    harness.driver.boundParameterCounts.length = 0;
    const revised = findDefinition(snapshot.definitions, 'instruction-marker:seeded-7');
    const published = await publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
      action: 'revise',
      stableId: revised.stableId,
      baselineVersion: snapshot.version,
      baselineDefinition: revised,
      proposedDefinition: { ...revised, label: 'Seeded seven' },
    }]);
    assert.equal(findDefinition(published.snapshot.definitions, revised.stableId).label, 'Seeded seven');
    assert.ok(harness.driver.boundParameterCounts.length > 0);
    assert.ok(Math.max(...harness.driver.boundParameterCounts) <= D1_MAX_BOUND_PARAMETERS);
  } finally {
    harness.close();
  }
});

test('a large vocabulary still rejects a batch whose snapshot changed underneath it', async () => {
  // Each compared column, plus a row added behind the snapshot.
  const concurrentChanges = [
    `UPDATE instruction_marker_definitions SET label = 'Concurrent' WHERE stable_id = 'instruction-marker:seeded-3'`,
    `UPDATE instruction_marker_definitions SET compact_kind = 'text', compact_value = 'PU' WHERE stable_id = 'instruction-marker:pulses'`,
    `UPDATE instruction_marker_definitions SET compact_value = 'CC' WHERE stable_id = 'instruction-marker:seeded-3'`,
    `UPDATE instruction_marker_definitions SET color = 'rose' WHERE stable_id = 'instruction-marker:seeded-1'`,
    `UPDATE instruction_marker_definitions SET allows_group = 0, allows_prescription = 1 WHERE stable_id = 'instruction-marker:seeded-2'`,
    `UPDATE instruction_marker_definitions SET allows_prescription = 1 WHERE stable_id = 'instruction-marker:seeded-4'`,
    `UPDATE instruction_marker_definitions SET display_order = 99 WHERE stable_id = 'instruction-marker:seeded-3'`,
    `UPDATE instruction_marker_definitions SET lifecycle = 'archived' WHERE stable_id = 'instruction-marker:seeded-6'`,
    `UPDATE instruction_marker_definitions SET survivor_stable_id = 'instruction-marker:alternating' WHERE stable_id = 'instruction-marker:seeded-0'`,
    `INSERT INTO instruction_marker_definitions (
      stable_id, label, compact_kind, compact_value, shape, color,
      allows_group, allows_prescription, lifecycle, survivor_stable_id, display_order
    ) VALUES ('instruction-marker:concurrent', 'Concurrent row', 'text', 'CR', 'capsule', 'teal', 1, 0, 'active', NULL, 50)`,
  ];
  for (const change of concurrentChanges) {
    const harness = createHarness();
    try {
      const snapshot = await seedLargeVocabulary(harness);
      const target = findDefinition(snapshot.definitions, 'instruction-marker:seeded-5');
      const recordsBefore = (await readInstructionVocabularyPublications(harness.d1)).length;
      harness.driver.beforeBatch = () => harness.sqlite.prepare(change).run();
      await assert.rejects(publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
        action: 'archive',
        stableId: target.stableId,
        baselineVersion: snapshot.version,
        baselineDefinition: target,
      }]), /changed while the Publication Batch was being committed/, change);
      const after = await readInstructionVocabularySnapshot(harness.d1);
      assert.equal(findDefinition(after.definitions, target.stableId).lifecycle, 'active', change);
      assert.notEqual(after.version, snapshot.version, change);
      assert.equal((await readInstructionVocabularyPublications(harness.d1)).length, recordsBefore, change);
    } finally {
      harness.close();
    }
  }
});

/** Publishes eight more markers (13 in all, past the old 9-marker failure) and merges one. */
async function seedLargeVocabulary(harness: ReturnType<typeof createHarness>) {
  const colors = ['indigo', 'teal', 'amber', 'violet', 'rose'] as const;
  for (let index = 0; index < 8; index += 1) {
    const snapshot = await readInstructionVocabularySnapshot(harness.d1);
    const stableId = `instruction-marker:seeded-${index}`;
    await publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
      action: 'create',
      stableId,
      baselineVersion: snapshot.version,
      baselineDefinition: null,
      definition: {
        stableId,
        label: `Seeded ${index}`,
        compactIdentity: { kind: 'text', value: `S${index}` },
        shape: 'capsule',
        color: colors[index % colors.length],
        allowedTargets: index % 2 === 0 ? ['group'] : ['group', 'prescription'],
        lifecycle: 'active',
        survivorStableId: null,
        displayOrder: 10 + index,
      },
    }]);
  }
  const snapshot = await readInstructionVocabularySnapshot(harness.d1);
  const seeded = findDefinition(snapshot.definitions, 'instruction-marker:seeded-0');
  return (await publishInstructionVocabulary(harness.d1, 'coach@example.com', [{
    action: 'merge',
    stableId: seeded.stableId,
    baselineVersion: snapshot.version,
    baselineDefinition: seeded,
    survivorStableId: 'instruction-marker:single-side',
  }])).snapshot;
}

function createHarness() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(migrationSql);
  const driver = new TestD1(sqlite);
  const d1 = driver as unknown as D1Database;
  return { sqlite, driver, d1, close: () => sqlite.close() };
}

// D1 refuses any statement that binds more than 100 parameters; node:sqlite
// allows 32766, so the harness enforces D1's cap itself.
const D1_MAX_BOUND_PARAMETERS = 100;

class TestD1 {
  beforeBatch?: () => void;
  readonly boundParameterCounts: number[] = [];

  constructor(private readonly sqlite: any) {}

  prepare(sql: string) {
    return new TestD1Statement(this.sqlite, sql, this.boundParameterCounts);
  }

  async batch(statements: TestD1Statement[]) {
    const beforeBatch = this.beforeBatch;
    this.beforeBatch = undefined;
    beforeBatch?.();
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => statement.runSync());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}

class TestD1Statement {
  private values: unknown[] = [];

  constructor(
    private readonly sqlite: any,
    private readonly sql: string,
    private readonly boundParameterCounts: number[],
  ) {}

  bind(...values: unknown[]) {
    this.boundParameterCounts.push(values.length);
    if (values.length > D1_MAX_BOUND_PARAMETERS) {
      throw new Error(`D1_ERROR: too many SQL variables (${values.length} bound, limit ${D1_MAX_BOUND_PARAMETERS})`);
    }
    this.values = values;
    return this;
  }

  async all<T>() {
    return { results: this.sqlite.prepare(this.sql).all(...this.values) as T[] };
  }

  async first<T>() {
    return (this.sqlite.prepare(this.sql).get(...this.values) ?? null) as T | null;
  }

  async run() {
    return this.runSync();
  }

  runSync() {
    const result = this.sqlite.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes: result.changes } };
  }
}

function insertDefinition(
  sqlite: any,
  input: {
    stableId: string;
    label: string;
    compactIdentity: { kind: 'text' | 'icon'; value: string };
    color: string;
    allowedTargets: Array<'group' | 'prescription'>;
  },
) {
  return sqlite.prepare(`
    INSERT INTO instruction_marker_definitions (
      stable_id, label, compact_kind, compact_value, shape, color,
      allows_group, allows_prescription, lifecycle, survivor_stable_id, display_order
    ) VALUES (?, ?, ?, ?, 'capsule', ?, ?, ?, 'active', NULL, 99)
  `).run(
    input.stableId,
    input.label,
    input.compactIdentity.kind,
    input.compactIdentity.value,
    input.color,
    input.allowedTargets.includes('group') ? 1 : 0,
    input.allowedTargets.includes('prescription') ? 1 : 0,
  );
}

function findDefinition(definitions: readonly InstructionMarkerDefinition[], stableId: string) {
  const definition = definitions.find((candidate) => candidate.stableId === stableId);
  assert.ok(definition);
  return definition;
}

function pickLifecycle(definition: InstructionMarkerDefinition) {
  return { lifecycle: definition.lifecycle, survivorStableId: definition.survivorStableId };
}
