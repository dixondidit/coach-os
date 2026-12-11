import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProductionSyncStatus } from '../tools/coach-os/src/lib/productionSyncStatus';

// The "Sync from production" button: the status the `sync:pull` script records, and the
// runner that starts it from Coach OS. Runs the real script against a synthetic coach.db
// with a fake `npx` on PATH. Nothing here reaches Wrangler, the network, or production.
const coachDir = fileURLToPath(new URL('../tools/coach-os/', import.meta.url)).replace(/\/$/, '');
const Database = createRequire(join(coachDir, 'package.json'))('better-sqlite3');
const root = mkdtempSync(join(tmpdir(), 'production-sync-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

const FAKE_NPX = `#!${process.execPath}
const fs = require('node:fs');
const command = process.argv.find(arg => arg.startsWith('--command=')) || '';
const table = (command.match(/\\bFROM (\\w+)/) || [])[1] || '';
const config = JSON.parse(fs.readFileSync(process.env.FAKE_PROD_FILE, 'utf8'));
// Wrangler only runs mid-sync, so this copy is the record as written at the start of the run.
try { fs.copyFileSync(process.env.COACH_OS_DB_PATH.replace(/coach\\.db$/, '.production-sync.json'), process.env.FAKE_PROD_FILE + '.running.json'); } catch {}
if (config.fail) { console.error('wrangler: network unreachable\\nsecond line of detail'); process.exit(1); }
console.log(JSON.stringify([{ results: config.tables[table] || [], success: true }]));
`;

const COUNTS = { clients: 1, exercises: 2, plans: 1, feedback: 1, workoutChecks: 1, loggedSets: 1, clientRuns: 1 };

function productionTables(): Record<string, any[]> {
  const plan = { trainingPlan: [{ date: '2026-09-20', title: 'Legs', nodes: [{ kind: 'prescription', name: 'Goblet Squat', perRound: [{ reps: '8', load: '35#', rpe: '' }], uniform: true, notes: '' }] }] };
  return {
    clients: [{ email: 'fresh@example.com', name: 'Fresh', status: 'active', display_order: 0, created_at: 1, updated_at: 1 }],
    exercises: [{ id: 7, name: 'Goblet Squat', is_active: 1 }, { id: 8, name: 'Row', is_active: 1 }],
    exercise_identities: [{ exercise_id: 7, stable_id: 'stable-7' }, { exercise_id: 8, stable_id: 'stable-8' }],
    client_exercises: [{ client_email: 'fresh@example.com', exercise_id: 8 }],
    client_notes: [{ id: 1, client_email: 'fresh@example.com', note_type: 'static', content: 'Knee', created_at: 1 }],
    client_resources: [{ id: 9, client_email: 'fresh@example.com', title: 'Warm-up', type: 'video', url: 'https://example.com/warmup', description: null, created_at: 1, stable_id: 'resource-9' }],
    client_plans: [{ email: 'fresh@example.com', data: JSON.stringify(plan) }],
    feedback: [{ id: 1, user_email: 'fresh@example.com', message: 'Felt strong', created_at: 1 }],
    workout_checks: [{ client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'path:0', round: 1, side: '', checked: 1, exercise_name: 'Goblet Squat', changed_at: '2026-09-20T18:00:00.000Z' }],
    logged_sets: [{ client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'path:0', round: 1, side: '', weight_lb: 40, reps: 8, hold_seconds: null, exercise_stable_id: null, exercise_name: 'Goblet Squat', changed_at: '2026-09-20T18:00:00.000Z' }],
    client_runs: [{ id: 'run-1', client_email: 'fresh@example.com', run_date: '2026-09-20', distance_meters: 5000, duration_seconds: 1620, avg_hr: 150, max_hr: 168, avg_cadence: 174, title: 'Easy run', client_note: null, source: 'manual', source_url: null, external_id: null, created_at: 1, updated_at: 1 }],
  };
}

interface Fixture { dir: string; dbPath: string; binDir: string; prodFile: string; statusPath: string; logPath: string; }

function createFixture(name: string, fail = false): Fixture {
  const dir = join(root, name);
  mkdirSync(join(dir, 'bin'), { recursive: true });
  const dbPath = join(dir, 'coach.db');
  execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], {
    cwd: coachDir, env: { ...process.env, COACH_OS_DB_PATH: dbPath }, stdio: 'ignore',
  });
  const npx = join(dir, 'bin', 'npx');
  writeFileSync(npx, FAKE_NPX);
  chmodSync(npx, 0o755);
  const sqlite = new Database(dbPath);
  try {
    sqlite.exec(`
      INSERT INTO clients (email, name, status, display_order, created_at, updated_at) VALUES ('stale@example.com', 'Stale', 'active', 0, 1, 1);
      INSERT INTO exercises (id, name, tags, is_active) VALUES (1, 'Stale Squat', '[]', 1);
      INSERT INTO exercise_identities (exercise_id, stable_id) VALUES (1, 'stale-1');
    `);
  } finally { sqlite.close(); }
  const prodFile = join(dir, 'prod.json');
  writeFileSync(prodFile, JSON.stringify({ tables: productionTables(), fail }));
  return { dir, dbPath, binDir: join(dir, 'bin'), prodFile, statusPath: join(dir, '.production-sync.json'), logPath: join(dir, '.production-sync.log') };
}

function runScript(fixture: Fixture) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/scripts/ingest.ts'], {
    cwd: coachDir,
    env: {
      ...process.env,
      PATH: `${fixture.binDir}:${process.env.PATH}`,
      COACH_OS_DB_PATH: fixture.dbPath,
      FAKE_PROD_FILE: fixture.prodFile,
      PRODUCTION_D1_DATABASE_NAME: 'synthetic-db',
      PRODUCTION_D1_DATABASE_ID: 'synthetic-db-id',
    },
    encoding: 'utf8',
  });
}

function mirror(dbPath: string) {
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    return {
      clients: sqlite.prepare('SELECT email FROM clients ORDER BY email').all().map((r: any) => r.email),
      exercises: sqlite.prepare('SELECT id, name FROM exercises ORDER BY id').all(),
    };
  } finally { sqlite.close(); }
}

const STALE_MIRROR = { clients: ['stale@example.com'], exercises: [{ id: 1, name: 'Stale Squat' }] };
const readStatus = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

test('a successful run records succeeded with the trigger, counts, and finish time', () => {
  const fixture = createFixture('success');
  const result = runScript(fixture);
  assert.equal(result.status, 0, result.stderr);
  const status = readStatus(fixture.statusPath);
  assert.equal(status.state, 'succeeded');
  assert.equal(status.trigger, 'command');
  assert.deepEqual(status.counts, COUNTS);
  assert.ok(status.finishedAt && !Number.isNaN(Date.parse(status.finishedAt)));
  assert.ok(Date.parse(status.finishedAt) >= Date.parse(status.startedAt));
  assert.equal(status.lastSucceededAt, status.finishedAt);
  assert.deepEqual(mirror(fixture.dbPath).clients, ['fresh@example.com']);
});

test('a failing run exits 1, records a one-line error, and keeps the mirror', () => {
  const fixture = createFixture('failure', true);
  const result = runScript(fixture);
  assert.equal(result.status, 1);
  const status = readStatus(fixture.statusPath);
  assert.equal(status.state, 'failed');
  assert.equal(status.trigger, 'command');
  assert.equal(typeof status.error, 'string');
  assert.ok(status.error.length > 0);
  assert.ok(!status.error.includes('\n'), status.error);
  assert.ok(status.finishedAt);
  // No success on record: unknown, not this failed run's finish time.
  assert.equal(status.lastSucceededAt, null);
  assert.deepEqual(mirror(fixture.dbPath), STALE_MIRROR);
});

test('the last success survives a later run while it runs and when it fails, and moves only on the next success', () => {
  const fixture = createFixture('last-succeeded');
  const setFail = (fail: boolean) => writeFileSync(fixture.prodFile, JSON.stringify({ tables: productionTables(), fail }));
  const whileRunning = () => readStatus(`${fixture.prodFile}.running.json`);

  assert.equal(runScript(fixture).status, 0);
  const firstSuccess = readStatus(fixture.statusPath).lastSucceededAt;
  assert.ok(firstSuccess);

  setFail(true);
  const failing = runScript(fixture);
  assert.equal(failing.status, 1);
  assert.equal(whileRunning().pid, failing.pid);
  assert.equal(whileRunning().state, 'running');
  assert.equal(whileRunning().lastSucceededAt, firstSuccess);
  const failed = readStatus(fixture.statusPath);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.lastSucceededAt, firstSuccess);
  assert.ok(failed.finishedAt > firstSuccess);

  // The run after a failed one still starts from the same last success.
  setFail(false);
  const recovering = runScript(fixture);
  assert.equal(recovering.status, 0);
  assert.equal(whileRunning().pid, recovering.pid);
  assert.equal(whileRunning().state, 'running');
  assert.equal(whileRunning().lastSucceededAt, firstSuccess);
  const second = readStatus(fixture.statusPath);
  assert.equal(second.lastSucceededAt, second.finishedAt);
  assert.ok(second.lastSucceededAt > firstSuccess);
});

test('a failed run after a record from before lastSucceededAt existed leaves the last success unknown', () => {
  const fixture = createFixture('legacy', true);
  writeFileSync(fixture.statusPath, JSON.stringify({ state: 'succeeded', trigger: 'command', pid: 1, startedAt: '2026-10-23T00:00:00.000Z', finishedAt: '2026-10-23T00:00:31.000Z' }));
  assert.equal(runScript(fixture).status, 1);
  assert.equal(readStatus(fixture.statusPath).lastSucceededAt, null);
});

test('a second sync refuses to start while another live process is syncing', async () => {
  const fixture = createFixture('already-running');
  const foreign = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    assert.ok(foreign.pid);
    const seeded = { state: 'running', trigger: 'button', pid: foreign.pid, startedAt: '2026-10-23T00:00:00.000Z' };
    writeFileSync(fixture.statusPath, JSON.stringify(seeded));
    const before = readFileSync(fixture.statusPath, 'utf8');
    const result = runScript(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`pid ${foreign.pid}`));
    assert.equal(readFileSync(fixture.statusPath, 'utf8'), before);
    assert.deepEqual(mirror(fixture.dbPath), STALE_MIRROR);
  } finally { foreign.kill(); }
});

test('a running record whose process is gone reads as failed', () => {
  const dir = join(root, 'dead-pid');
  mkdirSync(dir, { recursive: true });
  const statusPath = join(dir, '.production-sync.json');
  const dead = spawnSync(process.execPath, ['-e', '']);
  assert.ok(dead.pid);
  const record = { state: 'running', trigger: 'command', pid: dead.pid, startedAt: '2026-10-23T00:00:00.000Z' };
  writeFileSync(statusPath, JSON.stringify(record));
  const status = readProductionSyncStatus(statusPath);
  assert.equal(status?.state, 'failed');
  assert.ok(status?.error && status.error.length > 0);
  assert.equal(status?.pid, dead.pid);
  // Written before lastSucceededAt existed: unknown.
  assert.equal(status?.lastSucceededAt, null);
  // The killed sync changed nothing, so the last success it started from still stands.
  writeFileSync(statusPath, JSON.stringify({ ...record, lastSucceededAt: '2026-10-22T08:00:00.000Z' }));
  const killed = readProductionSyncStatus(statusPath);
  assert.equal(killed?.state, 'failed');
  assert.equal(killed?.lastSucceededAt, '2026-10-22T08:00:00.000Z');
  // A live pid stays running; a missing file is null.
  writeFileSync(statusPath, JSON.stringify({ ...record, pid: process.pid }));
  assert.equal(readProductionSyncStatus(statusPath)?.state, 'running');
  assert.equal(readProductionSyncStatus(join(dir, 'missing.json')), null);
});

test('a record from before lastSucceededAt existed reads as last success unknown', () => {
  const dir = join(root, 'legacy-read');
  mkdirSync(dir, { recursive: true });
  const statusPath = join(dir, '.production-sync.json');
  writeFileSync(statusPath, JSON.stringify({ state: 'succeeded', trigger: 'command', pid: 1, startedAt: '2026-10-23T00:00:00.000Z', finishedAt: '2026-10-23T00:00:31.000Z' }));
  const status = readProductionSyncStatus(statusPath);
  assert.equal(status?.state, 'succeeded');
  assert.equal(status?.lastSucceededAt, null);
});

test('coachOsAppDir finds the release from the built entry and otherwise uses the working directory', async () => {
  const { coachOsAppDir } = await import('../tools/coach-os/src/lib/productionSyncRunner');
  const entry = '/x/releases/r1/tools/coach-os/dist/server/entry.mjs';
  assert.equal(coachOsAppDir(['node', entry], {}, '/cwd'), '/x/releases/r1/tools/coach-os');
  assert.equal(coachOsAppDir(['node', '/x/node_modules/.bin/astro'], {}, '/cwd'), '/cwd');
  assert.equal(coachOsAppDir(['node'], {}, '/cwd'), '/cwd');
});

test('coachOsAppDir finds the release under PM2, where argv[1] is PM2\'s container script', async () => {
  const { coachOsAppDir } = await import('../tools/coach-os/src/lib/productionSyncRunner');
  const container = '/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js';
  const entry = '/srv/coachos/releases/r1/tools/coach-os/dist/server/entry.mjs';
  assert.equal(
    coachOsAppDir(['node', container], { pm_exec_path: entry }, '/srv/coachos/tools/coach-os'),
    '/srv/coachos/releases/r1/tools/coach-os',
  );
});

test('the button starts the real script once, reports running, then succeeded with a log', async () => {
  const fixture = createFixture('runner');
  const saved = {
    db: process.env.COACH_OS_DB_PATH,
    path: process.env.PATH,
    prod: process.env.FAKE_PROD_FILE,
    dbName: process.env.PRODUCTION_D1_DATABASE_NAME,
    dbId: process.env.PRODUCTION_D1_DATABASE_ID,
  };
  process.env.COACH_OS_DB_PATH = fixture.dbPath;
  process.env.PATH = `${fixture.binDir}:${process.env.PATH}`;
  process.env.FAKE_PROD_FILE = fixture.prodFile;
  process.env.PRODUCTION_D1_DATABASE_NAME = 'synthetic-db';
  process.env.PRODUCTION_D1_DATABASE_ID = 'synthetic-db-id';
  try {
    const { startProductionSync, currentProductionSyncStatus } = await import('../tools/coach-os/src/lib/productionSyncRunner');
    assert.equal(currentProductionSyncStatus(), null);

    const first = startProductionSync(coachDir);
    assert.equal(first.started, true);
    assert.equal(first.status?.state, 'running');
    assert.equal(first.status?.trigger, 'button');

    const second = startProductionSync(coachDir);
    assert.equal(second.started, false);
    assert.equal(second.status?.state, 'running');

    const deadline = Date.now() + 60_000;
    let status = currentProductionSyncStatus();
    while (status?.state === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = currentProductionSyncStatus();
    }
    const log = existsSync(fixture.logPath) ? readFileSync(fixture.logPath, 'utf8') : '(no log)';
    assert.equal(status?.state, 'succeeded', `${JSON.stringify(status)}\n${log}`);
    assert.equal(status?.trigger, 'button');
    // The record comes from the process the server launched, not a fork of it.
    assert.equal(status?.pid, first.status?.pid);
    assert.deepEqual(status?.counts, COUNTS);
    assert.ok(statSync(fixture.logPath).size > 0);
    assert.match(log, /Ingestion complete/);
    assert.deepEqual(mirror(fixture.dbPath).clients, ['fresh@example.com']);
    assert.equal(status?.lastSucceededAt, status?.finishedAt);

    // The next run reports that success from the moment it starts, before its own first record.
    const next = startProductionSync(coachDir);
    assert.equal(next.started, true);
    assert.equal(next.status?.state, 'running');
    assert.equal(next.status?.lastSucceededAt, status?.finishedAt);
    while (currentProductionSyncStatus()?.state === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(currentProductionSyncStatus()?.state, 'succeeded');
  } finally {
    for (const [key, value] of [
      ['COACH_OS_DB_PATH', saved.db],
      ['PATH', saved.path],
      ['FAKE_PROD_FILE', saved.prod],
      ['PRODUCTION_D1_DATABASE_NAME', saved.dbName],
      ['PRODUCTION_D1_DATABASE_ID', saved.dbId],
    ] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
