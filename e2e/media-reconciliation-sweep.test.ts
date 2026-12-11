import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { MediaProviderRequestError } from '../src/lib/cloudflareManagementTransport';
import { MEDIA_RECONCILIATION_ASSET_LIMIT, readMediaReconciliationSummary, reconcileMediaCatalogue } from '../src/lib/mediaReconciliation';
import {
  sweepMediaReconciliation,
  type MediaReconciliationPageCommand,
  type MediaReconciliationPageRun,
} from '../src/lib/mediaReconciliationSweep';
import { applySchemaOrMigrations } from './support/d1-migrations.mjs';

// Issue #353: the nightly job sent one request, which covers one page of 60
// managed assets, and logged success. These tests run the real nightly script
// against a stand-in for the reconciliation route backed by the real
// reconciliation code and an in-memory D1 holding more than two pages.

const coachDir = fileURLToPath(new URL('../tools/coach-os/', import.meta.url));
const migrationsDir = fileURLToPath(new URL('../db/migrations', import.meta.url));
const ASSET_COUNT = MEDIA_RECONCILIATION_ASSET_LIMIT * 2 + 30;

const migrations = [
  '0004_expand_media_catalogue.sql',
  '0005_expand_image_upload_reservations.sql',
  '0008_migrate_and_adopt_media.sql',
  '0010_reconcile_media_catalogue.sql',
  '0011_contract_legacy_media_paths.sql',
  '0012_bound_media_reconciliation.sql',
];

type Bind = Array<string | number | null>;
type Db = Parameters<typeof reconcileMediaCatalogue>[0]['db'];

function d1(sqlite: DatabaseSync) {
  const statement = (sql: string, params: Bind = []) => ({
    bind: (...values: Bind) => statement(sql, values),
    run: async () => { sqlite.prepare(sql).run(...params); return { success: true }; },
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
  });
  return { prepare: (sql: string) => statement(sql) } as unknown as Db;
}

function catalogue(count = ASSET_COUNT) {
  const sqlite = new DatabaseSync(':memory:');
  applySchemaOrMigrations(sqlite, migrationsDir, migrations, () => {
    sqlite.exec(`
      CREATE TABLE exercises (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
      CREATE TABLE exercise_media (
        id INTEGER PRIMARY KEY AUTOINCREMENT, exercise_id INTEGER NOT NULL, url TEXT NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'external', is_primary INTEGER NOT NULL DEFAULT 0,
        display_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER DEFAULT (unixepoch())
      );
    `);
  });
  const insert = sqlite.prepare(`
    INSERT INTO media_assets (stable_id, provider, provider_asset_id, media_type, management_status, access_policy, title, width, height, size_bytes, adoption_review_status)
    VALUES (?, 'cloudflare-images', ?, 'image', 'managed', 'private', ?, 10, 10, 10, 'adopted')
  `);
  for (let index = 1; index <= count; index += 1) {
    const id = `asset-${String(index).padStart(4, '0')}`;
    insert.run(`media-asset:cloudflare-images:${id}`, id, id);
  }
  return sqlite;
}

/** Read-only provider stand-in; `failing` assets throw a transient error. */
function imagesAdapter(failing: Set<string>) {
  return {
    // This account refuses image bytes, so details are the inspection that runs.
    inspectWithBytes: async () => { throw new MediaProviderRequestError('Authentication error', 'failed', 401); },
    // Upload reservations are inspected here; a failing one throws a transient error.
    inspectAsset: async (id: string) => {
      if (failing.has(id)) throw new Error('provider timed out');
      return { ready: false };
    },
    inspectDetails: async (id: string) => {
      if (failing.has(id)) throw new Error('provider timed out');
      return {
        providerAssetId: id,
        filename: `${id}.webp`,
        uploadedAt: '2026-01-02T03:04:05Z',
        requireSignedUrls: true,
        draft: false,
        metadata: {},
        deliveryUrl: `https://imagedelivery.net/hash/${id}/public`,
      };
    },
  } as unknown as Parameters<typeof reconcileMediaCatalogue>[0]['imagesAdapter'];
}

/** What the route does with a command, against the in-memory catalogue. */
function route(sqlite: DatabaseSync, options: { failing?: Set<string>; refuseAfter?: number | null } = {}) {
  return async (command: MediaReconciliationPageCommand) => {
    if (options.refuseAfter !== undefined && command.afterAssetId === options.refuseAfter) {
      return Response.json({ error: 'Media Reconciliation failed' }, { status: 500 });
    }
    const result = await reconcileMediaCatalogue({
      db: d1(sqlite),
      imagesAdapter: imagesAdapter(options.failing ?? new Set()),
      streamAdapter: {} as Parameters<typeof reconcileMediaCatalogue>[0]['streamAdapter'],
      actorIdentity: 'test',
      commandKey: command.commandKey,
      trigger: command.trigger,
      afterAssetId: command.afterAssetId,
    });
    return Response.json(result);
  };
}

async function listen(handle: (command: MediaReconciliationPageCommand) => Promise<Response>) {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const answer = request.method === 'POST' && request.url === '/api/admin/media/reconciliations'
      ? await handle(JSON.parse(body) as MediaReconciliationPageCommand)
      : Response.json({ error: 'Not found' }, { status: 404 });
    response.writeHead(answer.status, { 'Content-Type': 'application/json' });
    response.end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

/** Run the nightly script exactly as cron does, pointed at `server`. */
async function runNightlyScript(server: Server) {
  const { port } = server.address() as AddressInfo;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/scripts/reconcile-media.ts'], {
    cwd: coachDir,
    env: {
      ...process.env,
      COACH_OS_LIBRARY_API_URL: `http://127.0.0.1:${port}`,
      COACH_OS_SERVICE_ID: 'test-service',
      COACH_OS_SERVICE_SECRET: 'test-secret',
    },
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { code, output };
}

async function withServer<T>(handle: Parameters<typeof listen>[0], use: (server: Server) => Promise<T>) {
  const server = await listen(handle);
  try {
    return await use(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const unreconciled = (sqlite: DatabaseSync) => (sqlite
  .prepare("SELECT COUNT(*) AS count FROM media_assets WHERE management_status = 'managed' AND provider_reconciled_at IS NULL")
  .get() as { count: number }).count;

const pages = (sqlite: DatabaseSync) => sqlite
  .prepare('SELECT command_key AS commandKey, status, inspected_assets AS inspectedAssets FROM media_reconciliation_runs ORDER BY rowid')
  .all() as Array<{ commandKey: string; status: string; inspectedAssets: number }>;

test('one nightly run reconciles every managed asset, not just the first page', async () => {
  const sqlite = catalogue();
  const { code, output } = await withServer(route(sqlite), runNightlyScript);

  assert.equal(code, 0, output);
  assert.equal(unreconciled(sqlite), 0);
  assert.deepEqual(pages(sqlite).map((page) => page.inspectedAssets), [60, 60, 30]);
  assert.ok(pages(sqlite).every((page) => page.status === 'succeeded'));
  assert.match(output, /Media Reconciliation succeeded · 150 assets in 3 pages/);
});

test('a sweep with failed items still covers the whole catalogue but exits non-zero', async () => {
  const sqlite = catalogue();
  const { code, output } = await withServer(route(sqlite, { failing: new Set(['asset-0075']) }), runNightlyScript);

  assert.equal(code, 1, output);
  assert.equal(unreconciled(sqlite), 1, 'only the failed asset is left unreconciled');
  assert.deepEqual(pages(sqlite).map((page) => page.status), ['succeeded', 'partial', 'succeeded']);
  assert.match(output, /completed with 1 partial failure · 150 assets in 3 pages/);
});

test('an upload reservation that keeps failing is checked once per sweep, not once per page', async () => {
  const sqlite = catalogue();
  sqlite.prepare(`
    INSERT INTO media_upload_reservations (id, intended_media_asset_stable_id, provider, provider_asset_id, status, command_key, abandon_after)
    VALUES ('reservation-stuck', 'media-asset:cloudflare-images:stuck', 'cloudflare-images', 'stuck', 'uploading', 'command:upload-stuck', unixepoch() + 3600)
  `).run();
  const { code, output } = await withServer(route(sqlite, { failing: new Set(['stuck']) }), runNightlyScript);

  assert.equal(code, 1, output);
  assert.equal(unreconciled(sqlite), 0);
  assert.deepEqual(pages(sqlite).map((page) => page.status), ['partial', 'succeeded', 'succeeded']);
  assert.match(output, /completed with 1 partial failure · 150 assets in 3 pages/);
});

test('a sweep that stops partway exits non-zero and says the catalogue was not finished', async () => {
  const sqlite = catalogue();
  const { code, output } = await withServer(route(sqlite, { refuseAfter: 60 }), runNightlyScript);

  assert.equal(code, 1, output);
  assert.equal(unreconciled(sqlite), ASSET_COUNT - 60);
  assert.match(output, /stopped before the end of the catalogue · 60 assets in 1 page checked · Page after asset 60 failed: Media Reconciliation failed/);

  // Coach OS shows the latest run; it must say the catalogue was not finished.
  const summary = await readMediaReconciliationSummary(d1(sqlite));
  assert.equal(summary.latestRun?.nextAssetId, 60);
  assert.equal(summary.latestRun?.complete, false);
});

test('a same-day retry after a failure runs the sweep again instead of replaying it', async () => {
  const sqlite = catalogue();
  const failed = await withServer(route(sqlite, { refuseAfter: 60 }), runNightlyScript);
  assert.equal(failed.code, 1, failed.output);
  const firstAttempt = pages(sqlite).length;

  const retried = await withServer(route(sqlite), runNightlyScript);
  assert.equal(retried.code, 0, retried.output);
  assert.equal(unreconciled(sqlite), 0);
  const retryPages = pages(sqlite).slice(firstAttempt);
  assert.deepEqual(retryPages.map((page) => page.inspectedAssets), [60, 60, 30]);

  // Both attempts are dated, and each has its own run id in every page key.
  const keys = pages(sqlite).map((page) => page.commandKey);
  assert.ok(keys.every((key) => /^command:daily-media-reconciliation:\d{4}-\d{2}-\d{2}:[0-9a-f-]{36}:after-/.test(key)), keys.join('\n'));
  assert.equal(new Set(keys.map((key) => key.slice(0, key.indexOf(':after-')))).size, 2);
});

// The sweep loop itself, for the answers a real route only gives when broken.

const page = (run: Partial<MediaReconciliationPageRun>): MediaReconciliationPageRun => ({
  status: 'succeeded',
  inspectedAssets: 60,
  repairedAssets: 0,
  manualReviewAssets: 0,
  mediaErrorAssets: 0,
  failedItems: 0,
  nextAssetId: null,
  complete: true,
  ...run,
});

function scripted(...runs: MediaReconciliationPageRun[]) {
  const commands: MediaReconciliationPageCommand[] = [];
  const post = async (command: MediaReconciliationPageCommand) => {
    commands.push(command);
    const run = runs.shift();
    return run ? Response.json({ run }) : Response.json({ error: 'no more pages' }, { status: 500 });
  };
  return { commands, post };
}

test('a replayed failed page stops the sweep even though it reads as complete', async () => {
  // A failed run never recorded a cursor, so its `complete` is true by default.
  const { post } = scripted(page({ status: 'failed', inspectedAssets: 0, failedItems: 1, complete: true }));
  const sweep = await sweepMediaReconciliation({ commandKeyPrefix: 'command:test', trigger: 'daily', post });
  assert.equal(sweep.outcome, 'stopped');
  assert.equal(sweep.pages, 0);
  assert.match(sweep.error ?? '', /failed/);
});

test('a page still running stops the sweep', async () => {
  const { post } = scripted(page({ status: 'running', complete: true }));
  const sweep = await sweepMediaReconciliation({ commandKeyPrefix: 'command:test', trigger: 'daily', post });
  assert.equal(sweep.outcome, 'stopped');
  assert.match(sweep.error ?? '', /still running/);
});

test('a cursor that does not advance stops the sweep instead of looping', async () => {
  const { post, commands } = scripted(
    page({ nextAssetId: 60, complete: false }),
    page({ nextAssetId: 60, complete: false }),
  );
  const sweep = await sweepMediaReconciliation({ commandKeyPrefix: 'command:test', trigger: 'daily', post });
  assert.equal(sweep.outcome, 'stopped');
  assert.equal(commands.length, 2);
  assert.match(sweep.error ?? '', /did not advance/);
});

test('a network error stops the sweep with the reason', async () => {
  const sweep = await sweepMediaReconciliation({
    commandKeyPrefix: 'command:test',
    trigger: 'manual',
    post: async () => { throw new Error('fetch failed'); },
  });
  assert.equal(sweep.outcome, 'stopped');
  assert.equal(sweep.error, 'Page from the start failed: fetch failed');
});

test('each page sends the previous cursor and its own command key', async () => {
  const { post, commands } = scripted(
    page({ nextAssetId: 60, complete: false }),
    page({ nextAssetId: 125, complete: false }),
    page({ inspectedAssets: 7 }),
  );
  const sweep = await sweepMediaReconciliation({ commandKeyPrefix: 'command:test', trigger: 'manual', post });
  assert.equal(sweep.outcome, 'succeeded');
  assert.equal(sweep.inspectedAssets, 127);
  assert.deepEqual(commands, [
    { commandKey: 'command:test:after-start', trigger: 'manual', afterAssetId: null },
    { commandKey: 'command:test:after-60', trigger: 'manual', afterAssetId: 60 },
    { commandKey: 'command:test:after-125', trigger: 'manual', afterAssetId: 125 },
  ]);
});

test('a runaway catalogue stops at the page limit', async () => {
  let cursor = 0;
  const sweep = await sweepMediaReconciliation({
    commandKeyPrefix: 'command:test',
    trigger: 'daily',
    maxPages: 3,
    post: async () => { cursor += 60; return Response.json({ run: page({ nextAssetId: cursor, complete: false }) }); },
  });
  assert.equal(sweep.outcome, 'stopped');
  assert.equal(sweep.pages, 3);
});
