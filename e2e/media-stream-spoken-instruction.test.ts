import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { D1Database } from '@cloudflare/workers-types';
import type { CloudflareStreamManagementAdapter, InspectedStreamVideo } from '../src/lib/cloudflareStreamManagement';
import { importRemoteMedia } from '../src/lib/mediaRemoteImportWorkflow';
import { reconcileStreamUpload, reserveStreamUpload } from '../src/lib/mediaStreamWorkflow';

// A Stream upload used to finalize with contains_spoken_instruction hard-coded
// to 1. The coach now decides at upload time; the answer rides on the
// reservation row and is copied onto the Media Asset when Stream reports ready.

function migratedDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('db/schema.sql', 'utf8'));
  for (const file of readdirSync('db/migrations').sort()) sqlite.exec(readFileSync(`db/migrations/${file}`, 'utf8'));
  return sqlite;
}

type Binding = string | number | null;

// The smallest D1 surface the workflows use, backed by node:sqlite.
function d1(sqlite: DatabaseSync): D1Database {
  const statement = (sql: string, params: Binding[] = []) => ({
    bind: (...values: Binding[]) => statement(sql, values),
    first: async () => (sqlite.prepare(sql).get(...params) as unknown) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => { sqlite.prepare(sql).run(...params); return { success: true }; },
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      sqlite.exec('BEGIN');
      try {
        for (const item of statements) await item.run();
        sqlite.exec('COMMIT');
      } catch (cause) {
        sqlite.exec('ROLLBACK');
        throw cause;
      }
      return [];
    },
  } as unknown as D1Database;
}

function fakeAdapter(providerAssetId: string, ids: { stableId: string; reservationId: string } | null = null) {
  const captured: { metadata?: Record<string, string> } = {};
  const adapter = {
    createTusUpload: async (input: { metadata: Record<string, string> }) => {
      captured.metadata = input.metadata;
      return { providerAssetId, uploadUrl: `https://upload.example.com/${providerAssetId}` };
    },
    importFromUrl: async (input: { metadata: Record<string, string> }) => {
      captured.metadata = input.metadata;
      return { providerAssetId };
    },
    inspectVideo: async (): Promise<InspectedStreamVideo> => ({
      providerAssetId,
      filename: 'squat.mp4',
      contentType: 'video/mp4',
      width: 1920,
      height: 1080,
      durationSeconds: 30,
      sizeBytes: 1000,
      uploadedAt: '2026-10-05T00:00:00Z',
      modifiedAt: '2026-10-05T00:00:01Z',
      requireSignedUrls: true,
      readyToStream: true,
      state: 'ready',
      progressPercent: 100,
      errorCode: null,
      errorMessage: null,
      metadata: {
        coachOsStableId: ids?.stableId ?? captured.metadata?.coachOsStableId,
        coachOsReservationId: ids?.reservationId ?? captured.metadata?.coachOsReservationId,
      },
      previewUrl: null,
      thumbnailUrl: null,
      creator: null,
      scheduledDeletionAt: null,
    }),
  };
  return adapter as unknown as CloudflareStreamManagementAdapter;
}

const baseInput = {
  filename: 'squat.mp4',
  contentType: 'video/mp4',
  sizeBytes: 1000,
  durationSeconds: 30,
  title: 'Squat demo',
};

async function uploadAndFinalize(commandKey: string, extra: { containsSpokenInstruction?: boolean }) {
  const sqlite = migratedDatabase();
  const db = d1(sqlite);
  const adapter = fakeAdapter(`provider-${commandKey}`);
  const reserved = await reserveStreamUpload({
    db, adapter, actorIdentity: 'coach@example.com', input: { commandKey, ...baseInput, ...extra },
  });
  const reservationRow = sqlite.prepare('SELECT contains_spoken_instruction AS flag FROM media_upload_reservations WHERE id = ?').get(reserved.reservation.id) as { flag: number };
  const result = await reconcileStreamUpload({
    db, adapter, actorIdentity: 'coach@example.com', reservationId: reserved.reservation.id, commandKey: `${commandKey}:reconcile`,
  });
  assert.equal(result.processingState, 'ready');
  const asset = sqlite.prepare('SELECT contains_spoken_instruction AS flag FROM media_assets WHERE stable_id = ?').get(reserved.reservation.stableId) as { flag: number };
  return { reserved, reservationFlag: reservationRow.flag, assetFlag: asset.flag };
}

test('a Stream upload reserved as containing spoken instruction finalizes with the flag set', async () => {
  const { reserved, reservationFlag, assetFlag } = await uploadAndFinalize('command:spoken', { containsSpokenInstruction: true });
  assert.equal(reserved.reservation.containsSpokenInstruction, true);
  assert.equal(reservationFlag, 1);
  assert.equal(assetFlag, 1);
});

test('a Stream upload reserved without the flag finalizes as silent', async () => {
  const { reserved, reservationFlag, assetFlag } = await uploadAndFinalize('command:omitted', {});
  assert.equal(reserved.reservation.containsSpokenInstruction, false);
  assert.equal(reservationFlag, 0);
  assert.equal(assetFlag, 0);
});

test('an explicit false finalizes as silent', async () => {
  const { reservationFlag, assetFlag } = await uploadAndFinalize('command:false', { containsSpokenInstruction: false });
  assert.equal(reservationFlag, 0);
  assert.equal(assetFlag, 0);
});

async function importVideo(commandKey: string, containsSpokenInstruction: boolean | undefined) {
  const sqlite = migratedDatabase();
  const db = d1(sqlite);
  const adapter = fakeAdapter(`provider-${commandKey}`);
  const imported = await importRemoteMedia({
    db,
    imagesAdapter: {} as never,
    streamAdapter: adapter,
    actorIdentity: 'coach@example.com',
    input: {
      commandKey,
      sourceUrl: 'https://cdn.example.com/exercises/squat.mp4',
      permissionConfirmed: true,
      confirmedSeparateCopy: false,
      title: 'Imported squat',
      ...(containsSpokenInstruction === undefined ? {} : { containsSpokenInstruction }),
    },
    fetch: async (_input, init) => new Response(init?.method === 'HEAD' ? null : new Uint8Array(1000), {
      headers: { 'Content-Type': 'video/mp4', 'Content-Length': '1000' },
    }),
  });
  const reservation = (imported as { reservation: { id: string; stableId: string } }).reservation;
  await reconcileStreamUpload({
    db, adapter, actorIdentity: 'coach@example.com', reservationId: reservation.id, commandKey: `${commandKey}:reconcile`,
  });
  return sqlite.prepare('SELECT contains_spoken_instruction AS flag FROM media_assets WHERE stable_id = ?').get(reservation.stableId) as { flag: number };
}

test('a remote Stream import carries the spoken-instruction choice through finalization', async () => {
  assert.equal((await importVideo('command:import-spoken', true)).flag, 1);
  assert.equal((await importVideo('command:import-silent', undefined)).flag, 0);
  assert.equal((await importVideo('command:import-false', false)).flag, 0);
});
