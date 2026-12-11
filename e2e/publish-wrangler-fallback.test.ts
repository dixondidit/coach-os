import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  publishPlanWithWrangler,
  type WranglerPlanPublicationIo,
} from '../tools/coach-os/src/lib/wranglerPlanPublication';

type HarnessOptions = {
  failDuringStage?: boolean;
  failOnHistory?: boolean;
  failOnCleanup?: boolean;
  corruptBeforeValidation?: boolean;
  beforeFinalWrite?: (db: DatabaseSync) => void;
};

function createHarness(options: HarnessOptions = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE client_plans (
      email TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE media_assets (
      stable_id TEXT PRIMARY KEY,
      ever_published_at INTEGER
    );
    INSERT INTO client_plans (email, data) VALUES ('client@example.com', '{"version":"before"}');
    INSERT INTO media_assets (stable_id) VALUES ('asset-video'), ('asset-thumb');
  `);

  const events: string[] = [];
  const cleanupErrors: unknown[] = [];
  const statementLog: string[][] = [];
  let stagingUpdates = 0;

  const io: WranglerPlanPublicationIo = {
    executeFile(statements) {
      statementLog.push(statements);
      const cleanupFile = statements.length === 1 &&
        statements[0].includes('DELETE FROM client_plan_publish_staging');
      for (const statement of statements) {
        assert.doesNotMatch(statement, /\b(?:BEGIN|COMMIT|END|SAVEPOINT)\b/i);
      }

      if (statements.some((statement) => statement.includes('CREATE TABLE IF NOT EXISTS client_plan_publish_staging'))) {
        events.push('stage');
      } else if (statements.some((statement) => statement.includes('UPDATE media_assets'))) {
        events.push('history');
      } else if (statements.some((statement) => statement.includes('INSERT INTO client_plans'))) {
        events.push('plan');
      } else if (statements.some((statement) => statement.includes('DELETE FROM client_plan_publish_staging'))) {
        events.push('cleanup');
      }

      for (const statement of statements) {
        if (statement.includes('UPDATE client_plan_publish_staging SET data')) {
          stagingUpdates += 1;
          if (options.failDuringStage && stagingUpdates === 1) {
            throw new Error('injected staging failure');
          }
        }
        if (options.failOnHistory && statement.includes('UPDATE media_assets')) {
          throw new Error('injected history failure');
        }
        if (options.failOnCleanup && cleanupFile) {
          throw new Error('injected cleanup failure');
        }
        db.exec(statement);
      }
    },
    query<T>(statement: string): T[] {
      if (options.corruptBeforeValidation && statement.includes('json_valid(data)')) {
        db.exec("UPDATE client_plan_publish_staging SET data = data || 'not-json'");
      }
      if (statement.includes('INSERT INTO client_plans')) {
        events.push('plan');
        statementLog.push([statement]);
        options.beforeFinalWrite?.(db);
      }
      return db.prepare(statement).all() as T[];
    },
    reportCleanupError(error) {
      cleanupErrors.push(error);
    },
  };

  const planData = () => db.prepare('SELECT data FROM client_plans WHERE email = ?')
    .get('client@example.com') as { data: string };
  const historyRows = () => db.prepare(
    'SELECT stable_id AS stableId, ever_published_at AS everPublishedAt FROM media_assets ORDER BY stable_id',
  ).all() as Array<{ stableId: string; everPublishedAt: number | null }>;
  const stagingRows = () => db.prepare('SELECT COUNT(*) AS count FROM client_plan_publish_staging')
    .get() as { count: number };

  return { cleanupErrors, db, events, historyRows, io, planData, stagingRows, statementLog };
}

const publishedData = JSON.stringify({
  version: 'after',
  notes: `${'漢'.repeat(40_000)}😀`,
  exerciseMedia: [{
    mediaAssetStableId: 'asset-video',
    thumbnail: { mediaAssetStableId: 'asset-thumb' },
  }],
});

test('Wrangler rejects a stale baseline in the final statement and retains the competing published data', async () => {
  const winner = JSON.stringify({ version: 'other-publication' });
  const harness = createHarness({ beforeFinalWrite(db) {
    db.prepare('UPDATE client_plans SET data = ?').run(winner);
  } });
  await assert.rejects(publishPlanWithWrangler({
    email: 'client@example.com', data: publishedData, expectedData: '{"version":"before"}', io: harness.io,
  }), { status: 409 });
  assert.equal(harness.planData().data, winner);
  assert.equal(harness.stagingRows().count, 0);
});

test('Wrangler stages a multi-megabyte quoted Unicode baseline without exceeding the D1 statement limit', async () => {
  const harness = createHarness();
  const baseline = JSON.stringify({ notes: "漢'😀".repeat(250_000) });
  harness.db.prepare('UPDATE client_plans SET data = ?').run(baseline);
  await publishPlanWithWrangler({ email: 'client@example.com', data: publishedData, expectedData: baseline, io: harness.io });
  assert.equal(harness.planData().data, publishedData);
  assert.ok(harness.statementLog.flat().every((sql) => Buffer.byteLength(sql, 'utf8') < 100_000));
  assert.equal(harness.stagingRows().count, 0);
});

test('Wrangler null means first creation and rejects a racing creator', async () => {
  const harness = createHarness();
  harness.db.exec('DELETE FROM client_plans');
  await publishPlanWithWrangler({ email: 'client@example.com', data: publishedData, expectedData: null, io: harness.io });
  await assert.rejects(publishPlanWithWrangler({ email: 'client@example.com', data: '{"race":true}', expectedData: null, io: harness.io }), { status: 409 });
  assert.equal(harness.planData().data, publishedData);
});

test('a lost staged baseline cannot turn an update precondition into first creation', async () => {
  const harness = createHarness({ beforeFinalWrite(db) {
    db.exec("DELETE FROM client_plan_publish_staging WHERE publication_id LIKE '%:baseline'; DELETE FROM client_plans");
  } });
  await assert.rejects(publishPlanWithWrangler({
    email: 'client@example.com', data: publishedData, expectedData: '{"version":"before"}', io: harness.io,
  }), { status: 409 });
  assert.equal(harness.planData(), undefined);
});

test('the Wrangler fallback stages, validates, records history, then atomically publishes', async () => {
  const harness = createHarness();

  await publishPlanWithWrangler({
    email: 'client@example.com',
    data: publishedData,
    expectedData: '{"version":"before"}',
    io: harness.io,
    publicationId: 'publication-success',
  });

  assert.equal(harness.planData().data, publishedData);
  assert.deepEqual(harness.events, ['stage', 'history', 'plan', 'cleanup']);
  assert.deepEqual(
    harness.historyRows().map((row) => [row.stableId, typeof row.everPublishedAt]),
    [['asset-thumb', 'number'], ['asset-video', 'number']],
  );
  assert.equal(harness.stagingRows().count, 0);

  const statements = harness.statementLog.flat();
  assert.ok(
    statements.every((statement) => Buffer.byteLength(statement, 'utf-8') < 100_000),
    'every statement stays below D1\'s 100,000-byte SQL limit',
  );
  assert.equal(
    statements.filter((statement) => statement.includes('INSERT INTO client_plans')).length,
    1,
    'the real client row changes in one statement only',
  );
  assert.ok(
    statements.filter((statement) => statement.includes("data = data ||")).every(
      (statement) => statement.includes('UPDATE client_plan_publish_staging'),
    ),
    'chunk appends can only mutate the staging row',
  );
});

test('a partial staging failure leaves the published plan and media history untouched', async () => {
  const harness = createHarness({ failDuringStage: true });

  await assert.rejects(
    publishPlanWithWrangler({
      email: 'client@example.com',
      data: publishedData,
      expectedData: '{"version":"before"}',
      io: harness.io,
      publicationId: 'publication-stage-failure',
    }),
    /injected staging failure/,
  );

  assert.equal(harness.planData().data, '{"version":"before"}');
  assert.ok(harness.historyRows().every((row) => row.everPublishedAt === null));
  assert.equal(harness.stagingRows().count, 0);
});

test('a corrupt staged blob is rejected before history or publication', async () => {
  const harness = createHarness({ corruptBeforeValidation: true });

  await assert.rejects(
    publishPlanWithWrangler({
      email: 'client@example.com',
      data: publishedData,
      expectedData: '{"version":"before"}',
      io: harness.io,
      publicationId: 'publication-corrupt',
    }),
    /did not assemble intact/,
  );

  assert.equal(harness.planData().data, '{"version":"before"}');
  assert.ok(harness.historyRows().every((row) => row.everPublishedAt === null));
  assert.equal(harness.stagingRows().count, 0);
});

test('a media-history failure prevents the final client-plan write', async () => {
  const harness = createHarness({ failOnHistory: true });

  await assert.rejects(
    publishPlanWithWrangler({
      email: 'client@example.com',
      data: publishedData,
      expectedData: '{"version":"before"}',
      io: harness.io,
      publicationId: 'publication-history-failure',
    }),
    /injected history failure/,
  );

  assert.equal(harness.planData().data, '{"version":"before"}');
  assert.equal(harness.events.includes('plan'), false);
  assert.equal(harness.stagingRows().count, 0);
});

test('cleanup failure is reported without turning a completed publication into an HTTP failure', async () => {
  const harness = createHarness({ failOnCleanup: true });

  await publishPlanWithWrangler({
    email: 'client@example.com',
    data: publishedData,
    expectedData: '{"version":"before"}',
    io: harness.io,
    publicationId: 'publication-cleanup-failure',
  });

  assert.equal(harness.planData().data, publishedData);
  assert.equal(harness.cleanupErrors.length, 1);
  assert.match(String(harness.cleanupErrors[0]), /injected cleanup failure/);
  assert.equal(harness.stagingRows().count, 2);
});
