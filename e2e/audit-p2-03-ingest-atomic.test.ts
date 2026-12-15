import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// P2-03: the real `sync:pull` script, run against a synthetic coach.db with a fake
// `npx` on PATH. Nothing here reaches Wrangler, the network, or production.
const coachDir = fileURLToPath(new URL('../tools/coach-os/', import.meta.url));
const Database = createRequire(join(coachDir, 'package.json'))('better-sqlite3');
const root = mkdtempSync(join(tmpdir(), 'audit-p2-03-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

const FAKE_NPX = `#!${process.execPath}
const fs = require('node:fs');
const command = process.argv.find(arg => arg.startsWith('--command=')) || '';
const table = (command.match(/\\bFROM (\\w+)/) || [])[1] || '';
const config = JSON.parse(fs.readFileSync(process.env.FAKE_PROD_FILE, 'utf8'));
fs.appendFileSync(process.env.FAKE_PROD_FILE + '.calls', table + '\\n');
if (config.fail && config.fail.table === table) {
  if (config.fail.mode === 'exit') { console.error('wrangler: network unreachable'); process.exit(1); }
  if (config.fail.mode === 'garbage') { console.log('{ not json'); process.exit(0); }
  if (config.fail.mode === 'no-table') {
    // What Wrangler prints for a D1 SQL error with --json, then exits non-zero.
    console.log(JSON.stringify({ error: { text: 'A request to the Cloudflare API failed.', notes: [{ text: 'no such table: ' + table + ': SQLITE_ERROR [code: 7500]' }], kind: 'error', name: 'APIError', code: 7500 } }));
    process.exit(1);
  }
  if (config.fail.mode === 'no-results') { console.log(JSON.stringify([{ success: false, error: 'no such table' }])); process.exit(0); }
  if (config.fail.mode === 'strip-column') {
    const rows = (config.tables[table] || []).map(row => { const copy = { ...row }; delete copy[config.fail.column]; return copy; });
    console.log(JSON.stringify([{ results: rows, success: true }])); process.exit(0);
  }
}
console.log(JSON.stringify([{ results: config.tables[table] || [], success: true }]));
`;

const plan = {
  trainingPlan: [{
    date: '2026-09-20', title: 'Legs',
    nodes: [{ kind: 'prescription', name: 'Goblet Squat', perRound: [{ reps: '8', load: '35#', rpe: '' }], uniform: true, notes: '' }],
  }],
};

export function productionTables(): Record<string, any[]> {
  return {
    clients: [{ email: 'fresh@example.com', name: 'Fresh', status: 'active', display_order: 0, created_at: 1, updated_at: 1 }],
    exercises: [{ id: 7, name: 'Goblet Squat', is_active: 1 }, { id: 8, name: 'Row', is_active: 1 }],
    exercise_identities: [{ exercise_id: 7, stable_id: 'stable-7' }, { exercise_id: 8, stable_id: 'stable-8' }],
    exercise_aliases: [{ exercise_id: 7, alias: 'Goblet', normalized_alias: 'goblet' }],
    tags: [{ id: 1, stable_id: 'tag-1', name: 'Legs', normalized_name: 'legs', governance_status: 'approved' }],
    modalities: [{ id: 1, stable_id: 'mod-1', name: 'Kettlebell', normalized_name: 'kettlebell', governance_status: 'approved' }],
    exercise_tags: [{ exercise_id: 7, tag_id: 1, display_order: 0 }],
    exercise_modalities: [{ exercise_id: 7, modality_id: 1, display_order: 0 }],
    exercise_guides: [{ exercise_id: 7, guide_slug: 'squat', display_order: 0, created_at: 1 }],
    exercise_anatomy_demos: [{ exercise_id: 7, motion_id: 'kettlebell-goblet-squat', camera_preset: 'three_quarter', default_phase: null, playback_config_json: '{}', poster_media_asset_id: null, created_at: 1, updated_at: 1 }],
    media_assets: [
      { id: 1, stable_id: 'asset-1', provider: 'cloudflare-stream', provider_asset_id: 'p1', media_type: 'video', management_status: 'managed', access_policy: 'signed', lifecycle_status: 'ready', title: 'A', description: null, source_note: null, original_filename: null, content_type: null, width: null, height: null, duration_seconds: null, size_bytes: null, provider_created_at: null, provider_modified_at: null, provider_status: null, contains_spoken_instruction: 0, provider_metadata_json: '{}', content_fingerprint: null, catalogue_version: 1, adoption_review_status: 'none', ever_published_at: null, created_at: 1, updated_at: 1, media_role: null, recorded_with: null, agent_notes: null, agent_notes_origin: null, superseded_by_media_asset_id: 2 },
      { id: 2, stable_id: 'asset-2', provider: 'cloudflare-stream', provider_asset_id: 'p2', media_type: 'video', management_status: 'managed', access_policy: 'signed', lifecycle_status: 'ready', title: 'B', description: null, source_note: null, original_filename: null, content_type: null, width: null, height: null, duration_seconds: null, size_bytes: null, provider_created_at: null, provider_modified_at: null, provider_status: null, contains_spoken_instruction: 0, provider_metadata_json: '{}', content_fingerprint: null, catalogue_version: 1, adoption_review_status: 'none', ever_published_at: null, created_at: 1, updated_at: 1, media_role: null, recorded_with: null, agent_notes: null, agent_notes_origin: null, superseded_by_media_asset_id: null },
    ],
    exercise_media: [{ id: 1, exercise_id: 7, url: 'https://example.com/a.mp4', media_type: 'video', is_primary: 1, display_order: 0, created_at: 1 }],
    exercise_media_details: [{ exercise_media_id: 1, stable_id: 'detail-1', media_asset_id: 1, caption: null, accessibility_description: null, thumbnail_media_asset_id: null, thumbnail_time_seconds: null, created_at: 1, updated_at: 1 }],
    client_exercises: [{ client_email: 'fresh@example.com', exercise_id: 8 }],
    client_notes: [{ id: 1, client_email: 'fresh@example.com', note_type: 'static', content: 'Knee', created_at: 1 }],
    client_resources: [{ id: 9, client_email: 'fresh@example.com', title: 'Warm-up', type: 'video', url: 'https://example.com/warmup', description: null, created_at: 1, stable_id: 'resource-9' }],
    client_plans: [{ email: 'fresh@example.com', data: JSON.stringify(plan), updated_at: 1760000000 }],
    feedback: [{ id: 1, user_email: 'fresh@example.com', message: 'Felt strong', created_at: 1 }],
    workout_checks: [
      { client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'path:0', round: 1, side: '', checked: 1, exercise_name: 'Goblet Squat', changed_at: '2026-09-20T18:00:00.000Z' },
      { client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'removed', round: 1, side: 'left', checked: 0, exercise_name: 'Bird Dog', changed_at: '2026-09-20T18:01:00.000Z' },
    ],
    logged_sets: [
      { client_email: 'Fresh@Example.com', workout_date: '2026-09-20', occurrence_key: 'path:0', round: 1, side: '', weight_lb: 30, reps: 10, hold_seconds: null, exercise_stable_id: 'stable-goblet', exercise_name: 'Goblet Squat', changed_at: '2026-09-20T18:00:00.000Z' },
      { client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'removed', round: 1, side: 'left', weight_lb: null, reps: null, hold_seconds: 30, level: 10, rpm: 80, exercise_stable_id: null, exercise_name: 'Bike Intervals', changed_at: '2026-09-20T18:01:00.000Z' },
    ],
  };
}

export interface Fixture { dbPath: string; binDir: string; prodFile: string; }

export function createFixture(name: string): Fixture {
  const directory = join(root, name);
  mkdirSync(join(directory, 'bin'), { recursive: true });
  const dbPath = join(directory, 'coach.db');
  execFileSync(process.execPath, ['--import', 'tsx', 'src/scripts/upgrade-database.ts'], {
    cwd: coachDir, env: { ...process.env, COACH_OS_DB_PATH: dbPath }, stdio: 'ignore',
  });
  const npx = join(directory, 'bin', 'npx');
  writeFileSync(npx, FAKE_NPX);
  chmodSync(npx, 0o755);
  const sqlite = new Database(dbPath);
  try {
    sqlite.exec(`
      INSERT INTO clients (email, name, status, display_order, created_at, updated_at) VALUES ('stale@example.com', 'Stale', 'active', 0, 1, 1);
      INSERT INTO exercises (id, name, tags, is_active) VALUES (1, 'Stale Squat', '[]', 1);
      INSERT INTO exercise_identities (exercise_id, stable_id) VALUES (1, 'stale-1');
      INSERT INTO history (client_email, date, exercise_id, sets, reps) VALUES ('stale@example.com', '2026-01-01', 1, '3', '5');
      INSERT INTO client_notes (client_email, note_type, content) VALUES ('stale@example.com', 'static', 'old note');
      INSERT INTO feedback (client_email, message) VALUES ('stale@example.com', 'old feedback');
      INSERT INTO published_client_plans (email, data, updated_at) VALUES ('stale@example.com', '{"trainingPlan":[]}', 1);
      INSERT INTO workout_checks (client_email, workout_date, occurrence_key, round, side, checked, exercise_name, changed_at) VALUES ('stale@example.com', '2026-01-01', 'path:0', 1, '', 1, 'Stale Squat', '2026-01-01T00:00:00.000Z');
      INSERT INTO logged_sets (client_email, workout_date, occurrence_key, round, side, weight_lb, reps, hold_seconds, exercise_stable_id, exercise_name, changed_at) VALUES ('stale@example.com', '2026-01-01', 'path:0', 1, '', 5, 5, NULL, NULL, 'Stale Squat', '2026-01-01T00:00:00.000Z');
      INSERT INTO local_drafts (client_email, week_start, week_plan, coach_notes) VALUES ('stale@example.com', '2026-01-05', '[]', 'draft note');
      INSERT INTO exercise_work_state (exercise_stable_id, status, updated_at) VALUES ('stale-1', 'needs-refilming', 1);
      INSERT INTO library_publication_recovery (id, operations_json, publication_id, created_at) VALUES (1, '[]', 'pub-1', 1);
      INSERT INTO library_draft_exercises (stable_id, canonical_name) VALUES ('draft-1', 'Local Draft');
      INSERT INTO templates (name, data) VALUES ('Template', '{}');
    `);
  } finally { sqlite.close(); }
  return { dbPath, binDir: join(directory, 'bin'), prodFile: join(directory, 'prod.json') };
}

export function runIngest(fixture: Fixture, tables: Record<string, any[]>, fail?: Record<string, string>) {
  writeFileSync(fixture.prodFile, JSON.stringify({ tables, fail }));
  writeFileSync(fixture.prodFile + '.calls', '');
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

export function snapshot(dbPath: string) {
  const sqlite = new Database(dbPath, { readonly: true });
  try {
    const count = (table: string) => sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get().n as number;
    return {
      clients: sqlite.prepare('SELECT email FROM clients ORDER BY email').all().map((r: any) => r.email),
      exercises: sqlite.prepare('SELECT id, name FROM exercises ORDER BY id').all(),
      history: count('history'), notes: count('client_notes'), feedback: count('feedback'), workoutChecks: count('workout_checks'), loggedSets: count('logged_sets'), publishedPlans: count('published_client_plans'),
      localDrafts: sqlite.prepare('SELECT client_email, coach_notes FROM local_drafts').all(),
      workState: count('exercise_work_state'), recovery: count('library_publication_recovery'),
      draftExercises: count('library_draft_exercises'), templates: count('templates'),
      foreignKeyViolations: sqlite.pragma('foreign_key_check').length,
      counts: Object.fromEntries(['exercise_identities', 'exercise_aliases', 'tags', 'modalities', 'exercise_tags', 'exercise_modalities', 'exercise_guides', 'exercise_anatomy_demos', 'media_assets', 'exercise_media', 'exercise_media_details', 'client_exercises'].map(t => [t, count(t)])),
    };
  } finally { sqlite.close(); }
}

function assertStaleMirrorIntact(dbPath: string) {
  const after = snapshot(dbPath);
  assert.deepEqual(after.clients, ['stale@example.com']);
  assert.deepEqual(after.exercises, [{ id: 1, name: 'Stale Squat' }]);
  assert.equal(after.history, 1);
  assert.equal(after.notes, 1);
  assert.equal(after.feedback, 1);
  assert.equal(after.workoutChecks, 1);
  assert.equal(after.loggedSets, 1);
  assert.equal(after.publishedPlans, 1);
  assert.equal(after.foreignKeyViolations, 0);
  assertLocalStateIntact(dbPath);
}

function assertLocalStateIntact(dbPath: string) {
  const after = snapshot(dbPath);
  assert.deepEqual(after.localDrafts, [{ client_email: 'stale@example.com', coach_notes: 'draft note' }]);
  assert.equal(after.workState, 1);
  assert.equal(after.recovery, 1);
  assert.equal(after.draftExercises, 1);
  assert.equal(after.templates, 1);
}

test('a failure at the first production read keeps the last known good mirror', () => {
  const fixture = createFixture('first-read');
  const result = runIngest(fixture, productionTables(), { table: 'clients', mode: 'exit' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Ingestion failed/);
  assertStaleMirrorIntact(fixture.dbPath);
});

test('a failure at a later production read keeps the last known good mirror', () => {
  for (const table of ['exercise_aliases', 'exercise_guides', 'media_assets', 'client_notes', 'client_plans', 'intake_submissions', 'workout_checks', 'logged_sets']) {
    const fixture = createFixture(`later-read-${table}`);
    const result = runIngest(fixture, productionTables(), { table, mode: 'exit' });
    assert.equal(result.status, 1, table);
    assert.match(result.stderr, /Ingestion failed/);
    assertStaleMirrorIntact(fixture.dbPath);
  }
});

test('malformed or schema-less responses keep the last known good mirror', () => {
  for (const [table, mode] of [['exercises', 'garbage'], ['exercise_tags', 'no-results'], ['feedback', 'garbage']]) {
    const fixture = createFixture(`parse-${table}`);
    const result = runIngest(fixture, productionTables(), { table, mode });
    assert.equal(result.status, 1, `${table} ${mode}`);
    assert.match(result.stderr, /Ingestion failed/);
    assertStaleMirrorIntact(fixture.dbPath);
  }
});

test('a malformed plan blob or a missing column keeps the last known good mirror', () => {
  const badPlan = createFixture('bad-plan');
  const tables = productionTables();
  tables.client_plans = [{ email: 'fresh@example.com', data: '{ not json' }];
  const badPlanResult = runIngest(badPlan, tables);
  assert.equal(badPlanResult.status, 1);
  assert.match(badPlanResult.stderr, /Ingestion failed/);
  assertStaleMirrorIntact(badPlan.dbPath);

  const missingColumn = createFixture('missing-column');
  const result = runIngest(missingColumn, productionTables(), { table: 'exercises', mode: 'strip-column', column: 'name' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Ingestion failed/);
  assertStaleMirrorIntact(missingColumn.dbPath);
});

test('a constraint violation during replacement rolls everything back', () => {
  const fixture = createFixture('insert-failure');
  const tables = productionTables();
  tables.exercises = [{ id: 7, name: 'Duplicate', is_active: 1 }, { id: 8, name: 'Duplicate', is_active: 1 }];
  const result = runIngest(fixture, tables);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Ingestion failed/);
  assertStaleMirrorIntact(fixture.dbPath);
});

test('a dangling foreign key in the snapshot rolls back instead of publishing a broken mirror', () => {
  const fixture = createFixture('dangling-fk');
  const tables = productionTables();
  tables.exercise_tags = [{ exercise_id: 999, tag_id: 1, display_order: 0 }];
  const result = runIngest(fixture, tables);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Ingestion failed/);
  assertStaleMirrorIntact(fixture.dbPath);
});

test('a successful refresh replaces the mirror, keeps foreign keys valid, and preserves local-only state', () => {
  const fixture = createFixture('success');
  const result = runIngest(fixture, productionTables());
  assert.equal(result.status, 0, result.stderr);
  const after = snapshot(fixture.dbPath);
  assert.deepEqual(after.clients, ['fresh@example.com']);
  assert.deepEqual(after.exercises, [{ id: 7, name: 'Goblet Squat' }, { id: 8, name: 'Row' }]);
  assert.equal(after.history, 1);
  assert.equal(after.notes, 1);
  assert.equal(after.feedback, 1);
  assert.deepEqual(after.counts, { exercise_identities: 2, exercise_aliases: 1, tags: 1, modalities: 1, exercise_tags: 1, exercise_modalities: 1, exercise_guides: 1, exercise_anatomy_demos: 1, media_assets: 2, exercise_media: 1, exercise_media_details: 1, client_exercises: 1 });
  assert.equal(after.foreignKeyViolations, 0);
  assertLocalStateIntact(fixture.dbPath);
  const sqlite = new Database(fixture.dbPath, { readonly: true });
  try {
    assert.equal(sqlite.prepare('SELECT superseded_by_media_asset_id AS s FROM media_assets WHERE id = 1').get().s, 2);
    assert.equal(sqlite.prepare('SELECT exercise_id FROM history').get().exercise_id, 7);
    // #225: edits and deletes reach production through this identity, not the row id.
    assert.deepEqual({ ...sqlite.prepare('SELECT id, stable_id FROM client_resources').get() }, { id: 9, stable_id: 'resource-9' });
  } finally { sqlite.close(); }
});

test('a production snapshot without client resource stable ids keeps the last known good mirror', () => {
  // Production must be migrated (0020) before this Coach OS pulls from it.
  const fixture = createFixture('missing-resource-stable-id');
  const result = runIngest(fixture, productionTables(), { table: 'client_resources', mode: 'strip-column', column: 'stable_id' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing column\(s\) stable_id/);
  assertStaleMirrorIntact(fixture.dbPath);
});

test('Completion Marks replace the mirror with the snapshot, as production stores them', () => {
  const fixture = createFixture('workout-checks');
  const result = runIngest(fixture, productionTables());
  assert.equal(result.status, 0, result.stderr);
  const sqlite = new Database(fixture.dbPath, { readonly: true });
  try {
    assert.deepEqual(sqlite.prepare('SELECT * FROM workout_checks ORDER BY changed_at').all().map((row: any) => ({ ...row })), [
      { client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'path:0', round: 1, side: '', checked: 1, exercise_name: 'Goblet Squat', changed_at: '2026-09-20T18:00:00.000Z' },
      { client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'removed', round: 1, side: 'left', checked: 0, exercise_name: 'Bird Dog', changed_at: '2026-09-20T18:01:00.000Z' },
    ]);
  } finally { sqlite.close(); }
});

test('Logged Sets replace the mirror with the snapshot, emails lowercased', () => {
  const fixture = createFixture('logged-sets');
  const result = runIngest(fixture, productionTables());
  assert.equal(result.status, 0, result.stderr);
  const sqlite = new Database(fixture.dbPath, { readonly: true });
  try {
    assert.deepEqual(sqlite.prepare('SELECT * FROM logged_sets ORDER BY changed_at').all().map((row: any) => ({ ...row })), [
      { client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'path:0', round: 1, side: '', weight_lb: 30, reps: 10, hold_seconds: null, level: null, rpm: null, exercise_stable_id: 'stable-goblet', exercise_name: 'Goblet Squat', changed_at: '2026-09-20T18:00:00.000Z' },
      { client_email: 'fresh@example.com', workout_date: '2026-09-20', occurrence_key: 'removed', round: 1, side: 'left', weight_lb: null, reps: null, hold_seconds: 30, level: 10, rpm: 80, exercise_stable_id: null, exercise_name: 'Bike Intervals', changed_at: '2026-09-20T18:01:00.000Z' },
    ]);
  } finally { sqlite.close(); }
});

test('a production D1 without logged_sets yet mirrors none instead of failing the sync', () => {
  // Migration 0025 is applied before the writer ships; this only keeps an early pull from failing.
  const fixture = createFixture('no-logged-sets-table');
  const result = runIngest(fixture, productionTables(), { table: 'logged_sets', mode: 'no-table' });
  assert.equal(result.status, 0, result.stderr);
  const after = snapshot(fixture.dbPath);
  assert.deepEqual(after.clients, ['fresh@example.com']);
  assert.equal(after.loggedSets, 0);
  assert.equal(after.workoutChecks, 2);
  assertLocalStateIntact(fixture.dbPath);
});

test('a production D1 without workout_checks yet mirrors no marks instead of failing the sync', () => {
  // Migration 0024 is applied before this ships; this only keeps an early pull from failing.
  const fixture = createFixture('no-workout-checks-table');
  const result = runIngest(fixture, productionTables(), { table: 'workout_checks', mode: 'no-table' });
  assert.equal(result.status, 0, result.stderr);
  const after = snapshot(fixture.dbPath);
  assert.deepEqual(after.clients, ['fresh@example.com']);
  assert.equal(after.workoutChecks, 0);
  assertLocalStateIntact(fixture.dbPath);
});

test('a missing table other than workout_checks still keeps the last known good mirror', () => {
  const fixture = createFixture('no-feedback-table');
  const result = runIngest(fixture, productionTables(), { table: 'feedback', mode: 'no-table' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Ingestion failed/);
  assertStaleMirrorIntact(fixture.dbPath);
});

test('published plans are copied verbatim, replacing the old copy, and drafts stay apart', () => {
  const fixture = createFixture('published-plans');
  const result = runIngest(fixture, productionTables());
  assert.equal(result.status, 0, result.stderr);
  const sqlite = new Database(fixture.dbPath, { readonly: true });
  try {
    assert.deepEqual(sqlite.prepare('SELECT email, data, updated_at FROM published_client_plans').all().map((row: any) => ({ ...row })), [
      { email: 'fresh@example.com', data: JSON.stringify(plan), updated_at: 1760000000 },
    ]);
  } finally { sqlite.close(); }
  assertLocalStateIntact(fixture.dbPath);
});

test('Messages-backed workout feedback mirrors into Coach OS feedback and deduplicates legacy imports (#489)', () => {
  const fixture = createFixture('messages-feedback');
  const tables = productionTables();
  tables.client_messages = [
    { id: 'feedback:1', user_email: 'fresh@example.com', message: 'Felt strong', workout_date: '2026-09-20', exercise_name: null, created_at: 1 },
    { id: 'msg-workout-1', user_email: 'fresh@example.com', message: 'Legs felt great today', workout_date: '2026-09-20', exercise_name: null, created_at: 1760000100 },
    { id: 'msg-empty', user_email: 'fresh@example.com', message: '   ', workout_date: '2026-09-20', exercise_name: null, created_at: 1760000200 },
    { id: 'msg-undated', user_email: 'fresh@example.com', message: 'General note', workout_date: null, exercise_name: null, created_at: 1760000300 },
  ];
  const result = runIngest(fixture, tables);
  assert.equal(result.status, 0, result.stderr);
  const sqlite = new Database(fixture.dbPath, { readonly: true });
  try {
    const rows = sqlite.prepare('SELECT client_email, message, workout_date, created_at FROM feedback ORDER BY id').all().map((row: any) => ({ ...row }));
    assert.deepEqual(rows, [
      { client_email: 'fresh@example.com', message: 'Felt strong', workout_date: null, created_at: 1 },
      { client_email: 'fresh@example.com', message: 'Legs felt great today', workout_date: '2026-09-20', created_at: 1760000100 },
    ]);
  } finally { sqlite.close(); }
  assertLocalStateIntact(fixture.dbPath);
});

test('a client_messages result missing a projected column aborts the sync and keeps the prior mirror (#489)', () => {
  const fixture = createFixture('missing-feedback-message-column');
  const tables = productionTables();
  tables.client_messages = [
    { id: 'msg-workout-1', user_email: 'fresh@example.com', message: 'Legs felt great today', workout_date: '2026-09-20', exercise_name: null, created_at: 1760000100 },
  ];
  const result = runIngest(fixture, tables, { table: 'client_messages', mode: 'strip-column', column: 'workout_date' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing column\(s\) workout_date/);
  assertStaleMirrorIntact(fixture.dbPath);
});
