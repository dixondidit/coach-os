import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import type { CloudflareStreamManagementAdapter, InspectedStreamVideo } from '../src/lib/cloudflareStreamManagement';
import { MediaWorkflowError } from '../src/lib/mediaImageWorkflow';
import { importRemoteMedia } from '../src/lib/mediaRemoteImportWorkflow';
import { reconcileStreamUpload, reserveStreamUpload } from '../src/lib/mediaStreamWorkflow';
import { reconcileMediaCatalogue } from '../src/lib/mediaReconciliation';

// #507: Cloudflare copies a remote video before this workflow can check what
// it copied. When the copy is then rejected for good, it must not stay hosted.

type Binding = string | number | null;

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  const statement = (sql: string, params: Binding[] = []) => ({
    bind: (...values: Binding[]) => statement(sql, values),
    first: async () => (sqlite.prepare(sql).get(...params) as unknown) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } }),
  });
  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const item of statements) results.push(await item.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (cause) {
        sqlite.exec('ROLLBACK');
        throw cause;
      }
    },
  } as unknown as D1Database;
  return { sqlite, db };
}

const providerAssetId = 'stream-copy';
// Above the 64 MB fingerprint limit, so only the HEAD Content-Length is read.
const sourceBytes = 100 * 1024 * 1024;

/** A Stream adapter whose copied video is reported with `video` overrides. */
function streamAdapter(video: Partial<InspectedStreamVideo> | (() => never) = {}, deleteFailure: Error | null = null) {
  const deleted: string[] = [];
  let metadata: Record<string, string> = {};
  const adapter = {
    importFromUrl: async (input: { metadata: Record<string, string> }) => { metadata = input.metadata; return { providerAssetId }; },
    createTusUpload: async (input: { metadata: Record<string, string> }) => {
      metadata = input.metadata;
      return { providerAssetId, uploadUrl: `https://upload.example.com/${providerAssetId}` };
    },
    inspectAsset: async () => ({ providerAssetId, exists: true, private: true, ready: false, scheduledDeletionAt: null }),
    inspectVideo: async (): Promise<InspectedStreamVideo> => {
      if (typeof video === 'function') video();
      return {
        providerAssetId, filename: 'squat.mp4', contentType: 'video/mp4', width: 1920, height: 1080,
        durationSeconds: 30, sizeBytes: sourceBytes, uploadedAt: '2026-12-01T00:00:00Z', modifiedAt: '2026-12-01T00:00:01Z',
        requireSignedUrls: true, readyToStream: true, state: 'ready', progressPercent: 100, errorCode: null, errorMessage: null,
        metadata: { ...metadata },
        previewUrl: null, thumbnailUrl: null, creator: null, scheduledDeletionAt: null,
        ...(typeof video === 'function' ? {} : video),
      };
    },
    deleteAsset: async (id: string) => {
      if (deleteFailure) throw deleteFailure;
      deleted.push(id);
    },
  };
  return { adapter: adapter as unknown as CloudflareStreamManagementAdapter, deleted };
}

/** Imports a remote video whose source reports `sourceBytes`, then reconciles the copy. */
async function importThenReconcile(stream: ReturnType<typeof streamAdapter>, { sqlite, db } = database()) {
  const imported = await importRemoteMedia({
    db, imagesAdapter: {} as never, streamAdapter: stream.adapter, actorIdentity: 'coach@example.com',
    input: { commandKey: 'import', sourceUrl: 'https://cdn.example.com/squat.mp4', permissionConfirmed: true, confirmedSeparateCopy: false, title: 'Squat' },
    // The source's own Content-Length claim is the size Stream's copy is held to.
    fetch: async () => new Response(null, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(sourceBytes) } }),
  });
  const { id } = (imported as { reservation: { id: string } }).reservation;
  const outcome = await reconcileStreamUpload({ db, adapter: stream.adapter, actorIdentity: 'coach@example.com', reservationId: id, commandKey: 'reconcile' })
    .then(() => null, (error: unknown) => error);
  const reservation = sqlite.prepare('SELECT status, error_json AS errorJson FROM media_upload_reservations WHERE id = ?').get(id) as { status: string; errorJson: string | null };
  return { outcome, reservation, error: reservation.errorJson ? JSON.parse(reservation.errorJson) : null };
}

const rejected = (status: number) => (error: unknown) => error instanceof MediaWorkflowError && error.status === status;

test('a copied remote video whose size differs from the source is rejected and deleted from Stream', async () => {
  const stream = streamAdapter({ sizeBytes: 90 * 1024 * 1024 });
  const { outcome, reservation, error } = await importThenReconcile(stream);
  assert.ok(rejected(422)(outcome));
  assert.deepEqual(stream.deleted, [providerAssetId]);
  assert.equal(reservation.status, 'failed');
  assert.equal(error.providerCopy, 'deleted');
});

test('a copied remote video Stream could not process, or that runs too long, is deleted', async () => {
  for (const video of [{ state: 'error' as const, readyToStream: false, errorMessage: 'bad codec' }, { durationSeconds: 3600 }]) {
    const stream = streamAdapter(video);
    const { outcome, error } = await importThenReconcile(stream);
    assert.ok(rejected(422)(outcome));
    assert.deepEqual(stream.deleted, [providerAssetId]);
    assert.equal(error.providerCopy, 'deleted');
  }
});

test('a failed provider delete is recorded and the original rejection still stands', async () => {
  const stream = streamAdapter({ sizeBytes: 90 * 1024 * 1024 }, new MediaProviderRequestError('Stream unavailable', 'indeterminate', 503));
  const { outcome, reservation, error } = await importThenReconcile(stream);
  assert.ok(rejected(422)(outcome));
  assert.equal(reservation.status, 'failed');
  assert.equal(error.providerCopy, 'delete-failed');
  assert.match(error.message, /size does not match/);
});

test('a Stream 404 on delete counts as already gone', async () => {
  const stream = streamAdapter({ sizeBytes: 90 * 1024 * 1024 }, new MediaProviderRequestError('Not found', 'failed', 404));
  assert.equal((await importThenReconcile(stream)).error.providerCopy, 'deleted');
});

test('the copy is kept while the outcome is unknown, or when it does not carry this reservation\'s identity', async () => {
  const unknown = streamAdapter(() => { throw new MediaProviderRequestError('Stream unavailable', 'indeterminate'); });
  const pending = await importThenReconcile(unknown);
  assert.ok(rejected(503)(pending.outcome));
  assert.equal(pending.reservation.status, 'indeterminate');
  assert.deepEqual(unknown.deleted, []);

  const foreign = streamAdapter({ sizeBytes: 90 * 1024 * 1024, metadata: { coachOsStableId: 'media-asset:someone-else' } });
  const mismatch = await importThenReconcile(foreign);
  assert.ok(rejected(422)(mismatch.outcome));
  assert.deepEqual(foreign.deleted, []);
});

// A direct upload's metadata has no remote-copy marker, including one that
// replaced a remote copy through a resumed upload attempt.
test('a rejected direct upload is left for the coach to resume, not deleted', async () => {
  const { db } = database();
  const stream = streamAdapter({ sizeBytes: 90 * 1024 * 1024 });
  const reserved = await reserveStreamUpload({
    db, adapter: stream.adapter, actorIdentity: 'coach@example.com',
    input: { commandKey: 'upload', filename: 'squat.mp4', contentType: 'video/mp4', sizeBytes: 1000, durationSeconds: 30, title: 'Squat' },
  });
  await assert.rejects(reconcileStreamUpload({ db, adapter: stream.adapter, actorIdentity: 'coach@example.com', reservationId: reserved.reservation.id, commandKey: 'reconcile' }), rejected(422));
  assert.deepEqual(stream.deleted, []);
});

test('a copy still downloading stays processing, even while Stream reports no size yet', async () => {
  const stream = streamAdapter({ state: 'processing', readyToStream: false, sizeBytes: 0, durationSeconds: null });
  const { outcome, reservation } = await importThenReconcile(stream);
  assert.equal(outcome, null);
  assert.equal(reservation.status, 'processing');
  assert.deepEqual(stream.deleted, []);
});

test('a rejected copy whose id production already mentions is kept for ADR 0037 cleanup', async () => {
  const stream = streamAdapter({ sizeBytes: 90 * 1024 * 1024 });
  const { sqlite, db } = database();
  sqlite.prepare('INSERT INTO client_plans (email, data) VALUES (?, ?)')
    .run('client@example.com', JSON.stringify({ trainingPlan: [{ demo: { video: `https://customer.cloudflarestream.com/${providerAssetId}/iframe` } }] }));
  const { outcome, error } = await importThenReconcile(stream, { sqlite, db });
  assert.ok(rejected(422)(outcome));
  assert.deepEqual(stream.deleted, []);
  assert.equal(error.providerCopy, 'kept-referenced');
});

test('a dismissed or abandoned reservation is closed: reconciliation neither reopens nor finalizes it', async () => {
  for (const closed of ['dismissed', 'abandoned']) {
    const { sqlite, db } = database();
    const stream = streamAdapter();
    const imported = await importRemoteMedia({
      db, imagesAdapter: {} as never, streamAdapter: stream.adapter, actorIdentity: 'coach@example.com',
      input: { commandKey: 'import', sourceUrl: 'https://cdn.example.com/squat.mp4', permissionConfirmed: true, confirmedSeparateCopy: false, title: 'Squat' },
      fetch: async () => new Response(null, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(sourceBytes) } }),
    });
    const { id, stableId } = (imported as { reservation: { id: string; stableId: string } }).reservation;
    sqlite.prepare('UPDATE media_upload_reservations SET status = ? WHERE id = ?').run(closed, id);
    // A late Stream webhook for a video that is fine reaches the same function.
    await assert.rejects(reconcileStreamUpload({ db, adapter: stream.adapter, actorIdentity: 'coach@example.com', reservationId: id, commandKey: 'late' }), rejected(409), closed);
    assert.equal((sqlite.prepare('SELECT status FROM media_upload_reservations WHERE id = ?').get(id) as { status: string }).status, closed);
    assert.equal(sqlite.prepare('SELECT 1 FROM media_assets WHERE stable_id = ?').get(stableId), undefined, closed);

    // The closure lands while Stream is being inspected: still no catalogue row.
    sqlite.prepare("UPDATE media_upload_reservations SET status = 'processing' WHERE id = ?").run(id);
    const inspect = stream.adapter.inspectVideo.bind(stream.adapter);
    stream.adapter.inspectVideo = async (assetId: string) => {
      sqlite.prepare('UPDATE media_upload_reservations SET status = ? WHERE id = ?').run(closed, id);
      return inspect(assetId);
    };
    await assert.rejects(reconcileStreamUpload({ db, adapter: stream.adapter, actorIdentity: 'coach@example.com', reservationId: id, commandKey: 'racing' }), rejected(409), closed);
    assert.equal((sqlite.prepare('SELECT status FROM media_upload_reservations WHERE id = ?').get(id) as { status: string }).status, closed);
    assert.equal(sqlite.prepare('SELECT 1 FROM media_assets WHERE stable_id = ?').get(stableId), undefined, closed);
  }
});

test('a scan that cannot read production keeps the copy and still reports the rejection', async () => {
  const stream = streamAdapter({ sizeBytes: 90 * 1024 * 1024 });
  const fixture = database();
  const prepare = fixture.db.prepare.bind(fixture.db);
  fixture.db.prepare = ((sql: string) => {
    if (sql.includes('FROM client_plans WHERE instr')) throw new Error('D1 unavailable');
    return prepare(sql);
  }) as typeof fixture.db.prepare;
  const { outcome, error } = await importThenReconcile(stream, fixture);
  assert.ok(rejected(422)(outcome));
  assert.deepEqual(stream.deleted, []);
  assert.equal(error.providerCopy, 'reference-check-failed');
});

test('a newer upload attempt that lands mid-verification is not catalogued as the old one', async () => {
  const { sqlite, db } = database();
  const stream = streamAdapter();
  const imported = await importRemoteMedia({
    db, imagesAdapter: {} as never, streamAdapter: stream.adapter, actorIdentity: 'coach@example.com',
    input: { commandKey: 'import', sourceUrl: 'https://cdn.example.com/squat.mp4', permissionConfirmed: true, confirmedSeparateCopy: false, title: 'Squat' },
    fetch: async () => new Response(null, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(sourceBytes) } }),
  });
  const { id, stableId } = (imported as { reservation: { id: string; stableId: string } }).reservation;
  const inspect = stream.adapter.inspectVideo.bind(stream.adapter);
  stream.adapter.inspectVideo = async (assetId: string) => {
    sqlite.prepare("UPDATE media_upload_reservations SET provider_asset_id = 'newer-attempt' WHERE id = ?").run(id);
    return inspect(assetId);
  };
  await assert.rejects(reconcileStreamUpload({ db, adapter: stream.adapter, actorIdentity: 'coach@example.com', reservationId: id, commandKey: 'reconcile' }), rejected(409));
  assert.equal(sqlite.prepare('SELECT 1 FROM media_assets WHERE stable_id = ?').get(stableId), undefined);
  // The stale attempt's failure is not written over the newer one.
  assert.equal((sqlite.prepare('SELECT status FROM media_upload_reservations WHERE id = ?').get(id) as { status: string }).status, 'processing');
});

test('a remote video import dismissed while Cloudflare copies it stays dismissed and answers 409', async () => {
  const { sqlite, db } = database();
  const stream = streamAdapter();
  const copy = stream.adapter.importFromUrl.bind(stream.adapter);
  stream.adapter.importFromUrl = async (input) => {
    sqlite.prepare("UPDATE media_upload_reservations SET status = 'dismissed'").run();
    return copy(input);
  };
  await assert.rejects(importRemoteMedia({
    db, imagesAdapter: {} as never, streamAdapter: stream.adapter, actorIdentity: 'coach@example.com',
    input: { commandKey: 'import', sourceUrl: 'https://cdn.example.com/squat.mp4', permissionConfirmed: true, confirmedSeparateCopy: false, title: 'Squat' },
    fetch: async () => new Response(null, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(sourceBytes) } }),
  }), rejected(409));
  assert.equal((sqlite.prepare('SELECT status FROM media_upload_reservations').get() as { status: string }).status, 'dismissed');
});

test('the nightly sweep still deletes an errored copy whose reservation has expired, then abandons it', async () => {
  const { sqlite, db } = database();
  const stream = streamAdapter({ state: 'error', readyToStream: false, errorMessage: 'bad codec' });
  const imported = await importRemoteMedia({
    db, imagesAdapter: {} as never, streamAdapter: stream.adapter, actorIdentity: 'coach@example.com',
    input: { commandKey: 'import', sourceUrl: 'https://cdn.example.com/squat.mp4', permissionConfirmed: true, confirmedSeparateCopy: false, title: 'Squat' },
    fetch: async () => new Response(null, { headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(sourceBytes) } }),
  });
  const { id } = (imported as { reservation: { id: string } }).reservation;
  // The webhook was missed and nobody polled before the reservation expired.
  sqlite.prepare('UPDATE media_upload_reservations SET abandon_after = 0 WHERE id = ?').run(id);
  await reconcileMediaCatalogue({
    db, imagesAdapter: {} as never, streamAdapter: stream.adapter, actorIdentity: 'test', commandKey: 'sweep', trigger: 'daily',
  });
  assert.deepEqual(stream.deleted, [providerAssetId]);
  assert.equal((sqlite.prepare('SELECT status FROM media_upload_reservations WHERE id = ?').get(id) as { status: string }).status, 'abandoned');
});
