import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localD1File, migrationFiles } from './support/d1-migrations.mjs';

/**
 * Verifies the squashed Open-Source D1 migration (`db/migrations/0001_initial.sql`)
 * and `db/schema.sql` execute idempotently under `wrangler d1` with all contract
 * triggers, foreign keys, views, and built-in instruction markers enforced.
 */

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wrangler = path.join(rootDir, 'node_modules/.bin/wrangler');
const wranglerConfig = 'wrangler.example.toml';
const workDir = mkdtempSync(path.join(tmpdir(), 'oss-d1-migration-'));
const persistDir = path.join(workDir, 'd1');
const logPath = path.join(workDir, 'wrangler.log');
mkdirSync(persistDir, { recursive: true });

function execWrangler(args) {
  const withConfig = args.includes('--config') ? args : [...args, '--config', wranglerConfig];
  const result = spawnSync(wrangler, withConfig, {
    cwd: rootDir,
    env: { ...process.env, WRANGLER_LOG_PATH: logPath, CI: 'true' },
    encoding: 'utf8',
  });
  return result;
}

function queryJson(sql) {
  const result = execWrangler(['d1', 'execute', 'coach-os-db', '--local', '--persist-to', persistDir, '--command', sql, '--json']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const start = result.stdout.indexOf('[');
  const parsed = JSON.parse(result.stdout.slice(start));
  return parsed[0]?.results ?? [];
}

try {
  const files = migrationFiles(path.join(rootDir, 'db/migrations'));
  assert.deepEqual(files, ['0001_initial.sql']);

  const applyInitial = execWrangler(['d1', 'migrations', 'apply', 'coach-os-db', '--local', '--persist-to', persistDir]);
  assert.equal(applyInitial.status, 0, applyInitial.stderr || applyInitial.stdout);

  // Re-applying schema.sql on top of 0001_initial.sql must be completely idempotent.
  const applySchema = execWrangler(['d1', 'execute', 'coach-os-db', '--local', '--persist-to', persistDir, '--file', 'db/schema.sql', '--yes']);
  assert.equal(applySchema.status, 0, applySchema.stderr || applySchema.stdout);

  const dbPath = localD1File(persistDir);
  assert.ok(dbPath.endsWith('.sqlite'));

  const tables = queryJson("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations' ORDER BY name");
  assert.equal(tables.length, 46, `expected 46 Core + Intake tables, got ${tables.length}: ${tables.map((r) => r.name).join(', ')}`);
  assert.equal(tables.some((r) => r.name === 'contacts' || r.name === 'postcard_visits'), false);
  assert.ok(tables.some((r) => r.name === 'intake_links'));

  const markers = queryJson('SELECT stable_id FROM instruction_marker_definitions ORDER BY display_order');
  assert.equal(markers.length, 5);

  const views = queryJson("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name");
  assert.equal(views.length, 4);

  // Verify exercise legacy column contract trigger blocks legacy inserts.
  const badExercise = execWrangler([
    'd1', 'execute', 'coach-os-db', '--local', '--persist-to', persistDir,
    '--command', `INSERT INTO exercises (id, name, tags, modality) VALUES (101, 'Squat', '["Legs"]', 'Barbell')`,
    '--yes',
  ]);
  assert.notEqual(badExercise.status, 0, 'contract trigger must reject non-neutral legacy columns');

  // Neutral exercise insert + freeze trigger enforcement.
  const okExercise = execWrangler([
    'd1', 'execute', 'coach-os-db', '--local', '--persist-to', persistDir,
    '--command', `INSERT INTO exercises (id, name, tags, modality) VALUES (101, 'Squat', '[]', NULL); INSERT INTO exercise_identities (exercise_id, stable_id) VALUES (101, 'exercise:101');`,
    '--yes',
  ]);
  assert.equal(okExercise.status, 0, okExercise.stderr || okExercise.stdout);

  const freezeCheck = execWrangler([
    'd1', 'execute', 'coach-os-db', '--local', '--persist-to', persistDir,
    '--command', `UPDATE exercises SET tags = '["Legs"]' WHERE id = 101`,
    '--yes',
  ]);
  assert.notEqual(freezeCheck.status, 0, 'freeze trigger must block legacy column mutations');

  console.log('✅ Open-source D1 squashed migration verified (46 tables, 4 views, 5 instruction markers, triggers active).');
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
