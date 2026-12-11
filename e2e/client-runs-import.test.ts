import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseImportPayload,
  runClientRunsImport,
} from '../tools/coach-os/src/lib/clientRunsImport';
import type { ClientRun } from '../src/lib/clientRuns';

/**
 * Synthetic tests for bulk run import (#570).
 */

test('parseImportPayload normalizes canonical, miles/duration, and Garmin JSON rows and catches duplicates', () => {
  const batch = parseImportPayload([
    // Canonical
    {
      runDate: '2026-12-01',
      distanceMeters: 6759.24,
      durationSeconds: 2295,
      avgHr: 152,
      maxHr: 168,
      avgCadence: 175,
      sourceUrl: 'https://connect.garmin.com/modern/activity/11111111111',
    },
    // Human-friendly miles + duration string
    {
      runDate: '2026-12-02',
      miles: 3.5,
      duration: '31:30',
      note: 'Easy shakeout',
    },
    // Raw Garmin Connect summaryDTO shape
    {
      activityId: 22222222222,
      activityName: 'Tempo run',
      description: 'Controlled threshold effort',
      summaryDTO: {
        startTimeLocal: '2026-12-03 07:15:00',
        distance: 8046.72,
        movingDuration: 2400.4,
        averageHR: 164.2,
        maxHR: 178.9,
        averageRunCadence: 179.6,
      },
    },
    // Duplicate externalId in the same file
    {
      runDate: '2026-12-01',
      miles: 4.2,
      duration: '38:15',
      sourceUrl: 'https://connect.garmin.com/modern/activity/11111111111',
    },
    // Invalid row (missing duration)
    {
      runDate: '2026-12-04',
      miles: 5,
    },
  ]);

  assert.equal(batch.valid.length, 3);
  assert.equal(batch.inFileDuplicates.length, 1);
  assert.equal(batch.invalid.length, 1);

  assert.equal(batch.valid[0].input.externalId, '11111111111');
  assert.equal(batch.valid[1].input.durationSeconds, 1890);
  assert.equal(batch.valid[1].input.clientNote, 'Easy shakeout');
  assert.equal(batch.valid[2].input.runDate, '2026-12-03');
  assert.equal(batch.valid[2].input.avgHr, 164);
  assert.equal(batch.valid[2].input.maxHr, 179);
  assert.equal(batch.valid[2].input.avgCadence, 180);
  assert.equal(batch.valid[2].input.sourceUrl, 'https://connect.garmin.com/modern/activity/22222222222');
});

test('runClientRunsImport runs dry-run without writing and skips duplicates idempotently on execute', async () => {
  const batch = parseImportPayload([
    { runDate: '2026-12-01', miles: 4, duration: '36:00', sourceUrl: 'https://connect.garmin.com/modern/activity/11111111111' },
    { runDate: '2026-12-02', miles: 5, duration: '45:00', sourceUrl: 'https://connect.garmin.com/modern/activity/22222222222' },
    { runDate: '2026-12-03', miles: 3, duration: '28:00', sourceUrl: 'https://connect.garmin.com/modern/activity/33333333333' },
  ]);

  const posted: string[] = [];
  const mirrored: ClientRun[] = [];
  const fakeFetch: typeof fetch = async (_input, init) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      return Response.json({
        email: 'runner@example.com',
        runs: [{ id: 'existing-1', source: 'manual', externalId: '11111111111' }],
      });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    posted.push(body.externalId);
    if (body.externalId === '22222222222') {
      return Response.json({ error: 'Duplicate' }, { status: 409 });
    }
    const created: ClientRun = {
      id: `created-${body.externalId}`,
      clientEmail: 'runner@example.com',
      ...body,
      createdAt: 1,
      updatedAt: 1,
    };
    return Response.json({ run: created }, { status: 201 });
  };

  // Dry run writes nothing.
  const dry = await runClientRunsImport({
    email: 'runner@example.com',
    batch,
    apiUrl: 'https://worker.test',
    headers: {},
    execute: false,
    fetchImpl: fakeFetch,
  });
  assert.equal(dry.executed, false);
  assert.equal(dry.alreadyInProduction, 1);
  assert.equal(dry.toCreate, 2);
  assert.equal(posted.length, 0);

  // Execute posts pending rows, counts 409 as alreadyInProduction, and mirrors created rows.
  const live = await runClientRunsImport({
    email: 'runner@example.com',
    batch,
    apiUrl: 'https://worker.test',
    headers: {},
    execute: true,
    fetchImpl: fakeFetch,
    onCreated: (run) => mirrored.push(run),
  });
  assert.equal(live.executed, true);
  assert.deepEqual(posted, ['22222222222', '33333333333']);
  assert.equal(live.created, 1);
  assert.equal(live.alreadyInProduction, 2);
  assert.equal(live.failed.length, 0);
  assert.equal(mirrored.length, 1);
  assert.equal(mirrored[0].id, 'created-33333333333');
});
