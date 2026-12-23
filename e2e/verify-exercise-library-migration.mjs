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
  assert.deepEqual(files, ['0001_initial.sql', '0002_exercise_anatomy_demos.sql', '0003_logged_sets_rpm.sql', '0004_client_video_exercise_context.sql', '0005_session_recap_reads.sql', '0006_session_appointments.sql', '0007_appointment_calls.sql', '0008_client_video_replays.sql']);

  const applyInitial = execWrangler(['d1', 'migrations', 'apply', 'coach-os-db', '--local', '--persist-to', persistDir]);
  assert.equal(applyInitial.status, 0, applyInitial.stderr || applyInitial.stdout);

  // Re-applying schema.sql on top of migrations must be completely idempotent.
  const applySchema = execWrangler(['d1', 'execute', 'coach-os-db', '--local', '--persist-to', persistDir, '--file', 'db/schema.sql', '--yes']);
  assert.equal(applySchema.status, 0, applySchema.stderr || applySchema.stdout);

  const dbPath = localD1File(persistDir);
  assert.ok(dbPath.endsWith('.sqlite'));

  const tables = queryJson("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations' ORDER BY name");
  assert.equal(tables.length, 52, `expected 52 Core + Intake tables, got ${tables.length}: ${tables.map((r) => r.name).join(', ')}`);
  assert.equal(tables.some((r) => r.name === 'contacts' || r.name === 'postcard_visits'), false);
  assert.ok(tables.some((r) => r.name === 'intake_links'));
  assert.ok(tables.some((r) => r.name === 'exercise_anatomy_demos'));

  assert.ok(tables.some((r) => r.name === 'session_recap_reads'));
  assert.ok(tables.some((r) => r.name === 'session_appointments'));
  assert.ok(tables.some((r) => r.name === 'session_appointment_calls'));
  assert.ok(tables.some((r) => r.name === 'session_appointment_requests'));
  const loggedSetColumns = queryJson("PRAGMA table_info('logged_sets')");
  assert.ok(loggedSetColumns.some((c) => c.name === 'rpm'), 'logged_sets must include rpm column');

  assert.ok(tables.some((r) => r.name === 'client_video_replays'));
  const videoColumns = queryJson("PRAGMA table_info('client_message_videos')");
  for (const col of ['exercise_name', 'exercise_stable_id', 'workout_date', 'occurrence_id', 'set_round', 'set_side']) {
    assert.ok(videoColumns.some((c) => c.name === col), `client_message_videos must include ${col} column`);
  }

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

  // Verify anatomy demo deletion-fence trigger blocks linking a fenced media asset.
  const fencedInsert = execWrangler([
    'd1', 'execute', 'coach-os-db', '--local', '--persist-to', persistDir,
    '--command', `
      INSERT INTO media_assets (id, stable_id, provider, provider_asset_id, media_type, management_status, title)
      VALUES (901, 'media-asset:fenced-poster', 'cloudflare-images', 'cf-901', 'image', 'managed', 'Poster');
      INSERT INTO media_action_records (id, command_key, media_asset_stable_id, action_type, actor_identity, status)
      VALUES ('act-901', 'cmd-901', 'media-asset:fenced-poster', 'delete-media-asset', 'coach@example.com', 'requested');
      INSERT INTO exercise_anatomy_demos (exercise_id, motion_id, poster_media_asset_id)
      VALUES (101, 'bodyweight-squat', 901);
    `,
    '--yes',
  ]);
  assert.notEqual(fencedInsert.status, 0, 'anatomy demo fence trigger must block fenced poster assets');

  console.log(`✅ Open-source D1 migrations verified (${tables.length} tables, 4 views, 5 instruction markers, triggers active).`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
