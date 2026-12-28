import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireBrowserSlot } from './support/browser-slot.mjs';
import { localD1File, migrationFiles, schemaOf } from './support/d1-migrations.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wranglerConfig = 'wrangler.example.toml';
const stateDir = path.join(rootDir, '.e2e-state');
const d1StateDir = path.join(stateDir, 'd1');
const referenceD1StateDir = path.join(stateDir, 'd1-reference');
const migrationsDir = path.join(rootDir, 'db/migrations');
const coachDbPath = path.join(stateDir, 'coach.db');
const wranglerLogPath = path.join(stateDir, 'logs', 'wrangler.log');
const fixturePath = path.join(rootDir, 'e2e/fixtures/exercises.json');
const planFixturePath = path.join(rootDir, 'e2e/fixtures/published-plans.json');
let missingPlanFixture = false;
const runnerArguments = process.argv.slice(2);
const libraryScaleEnabled = runnerArguments.includes('--library-scale');
const skipNodeChecks = runnerArguments.includes('--skip-node-checks');
const runnerOnlyArguments = new Set(['--library-scale', '--skip-node-checks']);
const playwrightArguments = runnerArguments.filter((arg) => !runnerOnlyArguments.has(arg));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    // If the runner is killed mid-command, keep the slot until its child exits.
    stdio: slot === undefined ? 'inherit' : ['inherit', 'inherit', 'inherit', slot],
    ...options,
  });
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    return false;
  }
  return true;
}

const wranglerEnv = {
  ...process.env,
  WRANGLER_LOG_PATH: wranglerLogPath,
};

// A second run in this checkout must not reset another run's fixtures.
const slot = acquireBrowserSlot();
rmSync(stateDir, { recursive: true, force: true });
mkdirSync(d1StateDir, { recursive: true });
mkdirSync(referenceD1StateDir, { recursive: true });
mkdirSync(path.dirname(wranglerLogPath), { recursive: true });

try {
  if (!skipNodeChecks) {
    if (!run(process.execPath, ['e2e/verify-exercise-library-migration.mjs'])) process.exit(process.exitCode || 1);

    const nodeSuites = [
      ['e2e/media-thumbnail-batch.test.ts', 'e2e/library-thumbnail-delivery.test.ts'],
      ['e2e/client-media-signing.test.ts'],
      ['e2e/media-image-adapter.test.ts'],
      ['e2e/media-image-verify.test.ts'],
      ['e2e/media-stream-adapter.test.ts'],
      ['e2e/media-caption-batch-state.test.ts'],
      ['e2e/media-walkthrough-state.test.ts'],
      ['e2e/media-remote-import.test.ts'],
      ['e2e/media-lifecycle.test.ts'],
      ['e2e/plan-media-publication.test.ts'],
      ['e2e/publish-wrangler-fallback.test.ts'],
      ['e2e/program-groups.test.ts', 'e2e/program-week.test.ts'],
      ['e2e/instruction-vocabulary-production.test.ts'],
      ['e2e/rail-exercise-filters.test.ts'],
      ['e2e/prescription-history.test.ts'],
      ['e2e/print-media.test.ts'],
      ['e2e/unresolved-prescription-media.test.ts'],
      ['e2e/media-adoption-batching.test.ts'],
      ['e2e/client-media-delivery.test.ts'],
      ['e2e/media-reconciliation-bounding.test.ts'],
      ['e2e/media-reconciliation-image-facts.test.ts'],
      ['e2e/media-ownership-marker.test.ts'],
      ['e2e/media-catalogue-review-view.test.ts'],
      ['e2e/exercise-media-catalogue.test.ts'],
      ['e2e/media-metadata-inference.test.ts'],
      ['e2e/media-backfill.test.ts'],
      ['e2e/library-hygiene.test.mjs', 'e2e/library-vocabulary-archive.test.ts'],
    ];

    for (const files of nodeSuites) {
      if (!run(process.execPath, ['--import', 'tsx', '--test', ...files])) {
        process.exit(process.exitCode || 1);
      }
    }

    if (existsSync(planFixturePath)) {
      if (!run(process.execPath, ['--import', 'tsx', '--test', 'e2e/verify-plan-grouping-migration.test.ts'])) {
        process.exit(process.exitCode || 1);
      }
    } else {
      missingPlanFixture = true;
    }

    if (!run(process.execPath, ['--test', 'e2e/media-rollout-smoke.test.mjs'])) {
      process.exit(process.exitCode || 1);
    }
  }

  if (!run(
    path.join(rootDir, 'node_modules/.bin/wrangler'),
    ['d1', 'execute', 'coach-os-db', '--local', '--config', wranglerConfig, '--persist-to', d1StateDir, '--file', 'db/schema.sql', '--yes'],
    { env: wranglerEnv },
  )) throw new Error('Failed to initialize disposable D1');

  // The scale fixture is larger than Linux allows in one command-line argument.
  const exerciseSeed = path.join(stateDir, 'exercises.sql');
  writeFileSync(exerciseSeed, buildProductionSeed(fixturePath, libraryScaleEnabled));
  if (!run(
    path.join(rootDir, 'node_modules/.bin/wrangler'),
    ['d1', 'execute', 'coach-os-db', '--local', '--config', wranglerConfig, '--persist-to', d1StateDir, '--file', exerciseSeed, '--yes'],
    { env: wranglerEnv },
  )) throw new Error('Failed to seed disposable D1');

  const intakeExpiry = Math.floor(Date.now() / 1000) + 86400;
  const intakeSeed = `INSERT INTO intake_links (token, prospect_email, prospect_name, expires_at) VALUES ('e2e-intake-valid-token', 'prospect@example.invalid', 'Browser Prospect', ${intakeExpiry}), ('e2e-intake-expired-token', 'expired@example.invalid', 'Expired Prospect', ${intakeExpiry - 172800});`;
  if (!run(
    path.join(rootDir, 'node_modules/.bin/wrangler'),
    ['d1', 'execute', 'coach-os-db', '--local', '--config', wranglerConfig, '--persist-to', d1StateDir, '--command', intakeSeed, '--yes'],
    { env: wranglerEnv },
  )) throw new Error('Failed to seed disposable intake links');

  for (const migration of migrationFiles(migrationsDir)) {
    if (!run(
      path.join(rootDir, 'node_modules/.bin/wrangler'),
      ['d1', 'execute', 'coach-os-db', '--local', '--config', wranglerConfig, '--persist-to', d1StateDir, '--file', `db/migrations/${migration}`, '--yes'],
      { env: wranglerEnv },
    )) throw new Error(`Failed to apply ${migration} to disposable D1`);
  }

  if (!run(
    path.join(rootDir, 'node_modules/.bin/wrangler'),
    ['d1', 'execute', 'coach-os-db', '--local', '--config', wranglerConfig, '--persist-to', referenceD1StateDir, '--file', 'db/schema.sql', '--yes'],
    { env: wranglerEnv },
  )) throw new Error('Failed to initialize reference D1');
  if (!run(
    path.join(rootDir, 'node_modules/.bin/wrangler'),
    ['d1', 'migrations', 'apply', 'coach-os-db', '--local', '--config', wranglerConfig, '--persist-to', referenceD1StateDir],
    { env: { ...wranglerEnv, CI: 'true' } },
  )) throw new Error('Failed to migrate reference D1');
  const seededSchema = schemaOf(localD1File(d1StateDir));
  const referenceSchema = schemaOf(localD1File(referenceD1StateDir));
  const onlySeeded = seededSchema.filter((entry) => !referenceSchema.includes(entry));
  const onlyReference = referenceSchema.filter((entry) => !seededSchema.includes(entry));
  if (onlySeeded.length || onlyReference.length) {
    throw new Error([
      'The disposable D1 schema differs from schema.sql plus `wrangler d1 migrations apply`.',
      ...onlySeeded.map((entry) => `  only in the disposable D1: ${entry}`),
      ...onlyReference.map((entry) => `  only after migrations apply: ${entry}`),
    ].join('\n'));
  }

  if (!run(
    process.execPath,
    ['--import', 'tsx', 'src/scripts/upgrade-database.ts'],
    {
      cwd: path.join(rootDir, 'tools/coach-os'),
      env: { ...process.env, COACH_OS_DB_PATH: coachDbPath },
    },
  )) throw new Error('Failed to upgrade disposable Coach OS SQLite');

  if (!run(
    path.join(rootDir, 'tools/coach-os/node_modules/.bin/tsx'),
    ['src/test-support/seed-e2e.ts'],
    {
      cwd: path.join(rootDir, 'tools/coach-os'),
      env: {
        ...process.env,
        COACH_OS_DB_PATH: coachDbPath,
        E2E_EXERCISE_FIXTURE_PATH: fixturePath,
      },
    },
  )) throw new Error('Failed to seed disposable Coach OS SQLite');

  if (!run(
    path.join(rootDir, 'tools/coach-os/node_modules/.bin/tsx'),
    ['src/scripts/backfill-exercise-library.ts'],
    {
      cwd: path.join(rootDir, 'tools/coach-os'),
      env: { ...process.env, COACH_OS_DB_PATH: coachDbPath },
    },
  )) throw new Error('Failed to backfill disposable Coach OS SQLite');

  if (!run(
    path.join(rootDir, 'tools/coach-os/node_modules/.bin/tsx'),
    ['src/test-support/desync-e2e-legacy.ts'],
    { cwd: path.join(rootDir, 'tools/coach-os'), env: { ...process.env, COACH_OS_DB_PATH: coachDbPath } },
  )) throw new Error('Failed to seed normalized-read parity fixture');

  run(
    path.join(rootDir, 'node_modules/.bin/playwright'),
    ['test', ...playwrightArguments],
    {
      env: {
        ...process.env,
        COACH_OS_DB_PATH: coachDbPath,
        E2E_LIBRARY_SCALE: libraryScaleEnabled ? '1' : '0',
        ...(slot === undefined ? {} : { E2E_BROWSER_SLOT_HELD: '1' }),
      },
    },
  );
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}

if (missingPlanFixture) {
  process.exitCode = 1;
  console.error('❌ Missing e2e/fixtures/published-plans.json');
}

function buildProductionSeed(sourcePath, includeLibraryScale) {
  const fixture = [
    ...JSON.parse(readFileSync(sourcePath, 'utf8')),
    ...Array.from({ length: 50 }, (_, index) => ({
      id: 9100 + index,
      name: index === 49 ? 'E2E Archived Incomplete' : `E2E Z Generated ${String(index + 1).padStart(2, '0')}`,
      tags: index === 49 ? [''] : ['Generated'],
      modality: index === 49 ? '' : 'Bodyweight',
      primaryDemoUrl: index === 49 ? null : `https://imagedelivery.net/e2e-account/e2e-generated-${String(index + 1).padStart(2, '0')}/public`,
      isActive: index !== 49,
    })),
    ...Array.from({ length: includeLibraryScale ? 226 : 0 }, (_, index) => ({
      id: 9200 + index,
      name: `E2E ZZ Scale ${String(index + 1).padStart(3, '0')}`,
      tags: ['Generated'],
      modality: 'Bodyweight',
      primaryDemoUrl: `https://imagedelivery.net/e2e-account/e2e-scale-${String(index + 1).padStart(3, '0')}/public`,
      isActive: true,
    })),
  ];

  // Squashed OSS D1 enforces neutral legacy columns on exercises and stores
  // identities, tags, modalities, and media references in normalized tables.
  const tagIds = new Map();
  const modalityIds = new Map();
  let nextTagId = 1;
  let nextModalityId = 1;
  const statements = [];
  for (const exercise of fixture) {
    const id = Number(exercise.id);
    statements.push(`
      INSERT INTO exercises (id, name, tags, modality, default_demo_url, is_active)
      VALUES (${id}, '${escapeSql(exercise.name)}', '[]', NULL, NULL, ${exercise.isActive ? 1 : 0});
      INSERT INTO exercise_identities (exercise_id, stable_id)
      VALUES (${id}, 'exercise:${id}');
    `);
    const cleanedTags = (Array.isArray(exercise.tags) ? exercise.tags : [])
      .map((tag) => String(tag ?? '').trim())
      .filter(Boolean);
    for (let index = 0; index < cleanedTags.length; index += 1) {
      const tag = cleanedTags[index];
      const norm = tag.toLowerCase();
      let tagId = tagIds.get(tag);
      if (!tagId) {
        tagId = nextTagId++;
        tagIds.set(tag, tagId);
        statements.push(`
          INSERT OR IGNORE INTO tags (id, stable_id, name, normalized_name, governance_status)
          VALUES (${tagId}, 'tag:${tagId}', '${escapeSql(tag)}', '${escapeSql(norm)}', 'provisional');
        `);
      }
      statements.push(`
        INSERT OR IGNORE INTO exercise_tags (exercise_id, tag_id, display_order)
        SELECT ${id}, id, ${index} FROM tags WHERE name = '${escapeSql(tag)}';
      `);
    }
    const modality = String(exercise.modality ?? '').trim();
    if (modality) {
      let modalityId = modalityIds.get(modality);
      if (!modalityId) {
        modalityId = nextModalityId++;
        modalityIds.set(modality, modalityId);
        statements.push(`
          INSERT OR IGNORE INTO modalities (id, stable_id, name, normalized_name, governance_status)
          VALUES (${modalityId}, 'modality:${modalityId}', '${escapeSql(modality)}', '${escapeSql(modality.toLowerCase())}', 'provisional');
        `);
      }
      statements.push(`
        INSERT OR IGNORE INTO exercise_modalities (exercise_id, modality_id, display_order)
        SELECT ${id}, id, 0 FROM modalities WHERE name = '${escapeSql(modality)}';
      `);
    }
    if (exercise.primaryDemoUrl) {
      statements.push(`
        INSERT OR IGNORE INTO exercise_media (exercise_id, url, media_type, is_primary, display_order)
        VALUES (${id}, '${escapeSql(exercise.primaryDemoUrl)}', 'external', 1, 0);
      `);
    }
  }

  // Temporarily relax legacy projection freeze while seeding normalized-read &
  // malformed-legacy E2E cases; 0001_initial.sql restores the trigger immediately after.
  return `${statements.join('\n')}
    DROP TRIGGER IF EXISTS freeze_exercise_legacy_projections;
    UPDATE exercises SET tags = '["LEGACY WRONG"]', modality = 'LEGACY WRONG', default_demo_url = 'https://example.invalid/legacy-wrong.jpg' WHERE id = 9001;
    UPDATE exercises SET tags = '[""]', modality = '' WHERE id = 9149;

    INSERT INTO clients (email, name, status)
    VALUES ('coach@example.com', 'E2E Coach', 'active');

    INSERT INTO client_plans (email, data)
    VALUES ('coach@example.com', '{"name":"E2E Coach","trainingPlan":[{"date":"2026-07-01","title":"Seed","nodes":[{"kind":"group","rounds":1,"title":"Main","children":[{"kind":"group","rounds":3,"children":[{"kind":"prescription","name":"E2E Split Squat","perRound":[{"reps":"8","load":"","rpe":""}],"uniform":true,"notes":""}]},{"kind":"group","rounds":3,"children":[{"kind":"prescription","name":"E2E Z Generated 06","perRound":[{"reps":"8","load":"","rpe":""}],"uniform":true,"notes":""}]},{"kind":"group","rounds":3,"children":[{"kind":"prescription","name":"E2E Ghost Curl","perRound":[{"reps":"8","load":"","rpe":""}],"uniform":true,"notes":""}]}]}]}]}');

    INSERT INTO client_exercises (client_email, exercise_id)
    VALUES ('coach@example.com', 9001), ('coach@example.com', 9105);
  `;
}

function escapeSql(value) {
  return String(value).replaceAll("'", "''");
}
