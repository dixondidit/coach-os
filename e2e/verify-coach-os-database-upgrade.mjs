import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const coachDir = path.join(rootDir, 'tools/coach-os');
const fixturePath = path.join(rootDir, 'e2e/fixtures/coach-os-pre-reconciliation.sql');
const requireCoachOs = createRequire(path.join(coachDir, 'package.json'));
const Database = requireCoachOs('better-sqlite3');
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'coach-os-upgrade-'));

try {
  const existingPath = path.join(stateDir, 'existing.db');
  const existing = new Database(existingPath);
  existing.exec(readFileSync(fixturePath, 'utf8'));
  existing.exec(`
    CREATE TABLE history (
      id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      client_email TEXT NOT NULL,
      date TEXT NOT NULL,
      exercise_id INTEGER,
      sets TEXT,
      reps TEXT,
      load TEXT,
      notes TEXT
    );
    INSERT INTO history (client_email, date, exercise_id, sets, reps, load, notes)
    VALUES ('fixture@example.com', '2026-07-14', 41, '3', '8', '20kg', 'Preserve this history');
  `);
  existing.close();

  runUpgrade(existingPath);
  runUpgrade(existingPath);

  const upgraded = new Database(existingPath, { readonly: true });
  try {
    assert.deepEqual(upgraded.pragma('quick_check'), [{ quick_check: 'ok' }]);
    assert.deepEqual(upgraded.prepare(`
      SELECT id, name, tags, modality, is_active
      FROM exercises
    `).all(), [{ id: 41, name: 'Fixture Split Squat', tags: '["Strength"]', modality: 'Dumbbell', is_active: 1 }]);
    assert.deepEqual(upgraded.prepare(`
      SELECT client_email, week_start, week_plan, coach_notes
      FROM local_drafts
    `).all(), [{ client_email: 'fixture@example.com', week_start: '2026-07-13', week_plan: '{"days":[]}', coach_notes: 'Preserve this draft' }]);
    assert.deepEqual(upgraded.prepare(`
      SELECT stable_id, contains_spoken_instruction, adoption_review_status, ever_published_at,
        media_role, recorded_with, agent_notes, agent_notes_origin, superseded_by_media_asset_id
      FROM media_assets
    `).all(), [{
      stable_id: 'media-asset:fixture',
      contains_spoken_instruction: 0,
      adoption_review_status: 'pending',
      ever_published_at: null,
      media_role: null,
      recorded_with: null,
      agent_notes: null,
      agent_notes_origin: null,
      superseded_by_media_asset_id: null,
    }]);
    assert.deepEqual(upgraded.prepare(`
      SELECT stable_id, field, baseline_value, proposed_value,
        baseline_media_asset_stable_id, proposed_media_asset_stable_id,
        baseline_thumbnail_time_seconds, proposed_thumbnail_time_seconds
      FROM library_change_fields
    `).all(), [{
      stable_id: 'exercise:fixture',
      field: 'primaryDemo',
      baseline_value: 'old-demo',
      proposed_value: 'new-demo',
      baseline_media_asset_stable_id: null,
      proposed_media_asset_stable_id: null,
      baseline_thumbnail_time_seconds: null,
      proposed_thumbnail_time_seconds: null,
    }]);
    assert.deepEqual(upgraded.prepare(`
      SELECT stable_id, canonical_name, primary_demo_url,
        primary_demo_media_asset_stable_id,
        primary_demo_thumbnail_time_seconds, media_json
      FROM library_draft_exercises
    `).all(), [{
      stable_id: 'exercise:fixture',
      canonical_name: 'Fixture Split Squat',
      primary_demo_url: 'https://example.com/demo',
      primary_demo_media_asset_stable_id: null,
      primary_demo_thumbnail_time_seconds: null,
      media_json: '[]',
    }]);
    assert.deepEqual(upgraded.prepare(`
      SELECT id, intended_media_asset_stable_id, remote_source_url,
        content_fingerprint, permission_confirmed
      FROM media_upload_reservations
    `).all(), [{
      id: 'reservation:fixture',
      intended_media_asset_stable_id: 'media-asset:reserved-fixture',
      remote_source_url: null,
      content_fingerprint: null,
      permission_confirmed: 0,
    }]);
    assert.deepEqual(
      upgraded.prepare(`SELECT name FROM pragma_table_info('history') ORDER BY cid`).all().slice(-2),
      [
        { name: 'prescription_occurrence_id' },
        { name: 'instruction_markers_json' },
      ],
    );
    assert.deepEqual(upgraded.prepare(`
      SELECT client_email, date, exercise_id, sets, reps, load, notes,
        prescription_occurrence_id, instruction_markers_json
      FROM history
    `).all(), [{
      client_email: 'fixture@example.com',
      date: '2026-07-14',
      exercise_id: 41,
      sets: '3',
      reps: '8',
      load: '20kg',
      notes: 'Preserve this history',
      prescription_occurrence_id: null,
      instruction_markers_json: null,
    }]);
    assert.deepEqual(
      upgraded.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN (
          'instruction_vocabulary_baselines', 'instruction_vocabulary_changes',
          'library_baselines', 'media_caption_tracks', 'media_catalogue_cache',
          'logged_sets', 'media_upload_reservations', 'published_client_plans', 'workout_checks'
        )
        ORDER BY name
      `).all(),
      [
        { name: 'instruction_vocabulary_baselines' },
        { name: 'instruction_vocabulary_changes' },
        { name: 'library_baselines' },
        { name: 'logged_sets' },
        { name: 'media_caption_tracks' },
        { name: 'media_catalogue_cache' },
        { name: 'media_upload_reservations' },
        { name: 'published_client_plans' },
        { name: 'workout_checks' },
      ],
    );
  } finally {
    upgraded.close();
  }

  const freshPath = path.join(stateDir, 'fresh.db');
  runUpgrade(freshPath);
  runUpgrade(freshPath);
  const fresh = new Database(freshPath, { readonly: true });
  try {
    assert.deepEqual(fresh.pragma('quick_check'), [{ quick_check: 'ok' }]);
    assert.deepEqual(fresh.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name IN ('exercises', 'local_drafts', 'media_assets')
      ORDER BY name
    `).all(), [{ name: 'exercises' }, { name: 'local_drafts' }, { name: 'media_assets' }]);
    assertFreshSchemaMatchesDrizzle(fresh);
  } finally {
    fresh.close();
  }

  console.log('Coach OS database upgrade preserves existing data and is repeatable.');
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}

function runUpgrade(databasePath) {
  const result = spawnSync('npm', ['run', 'db:upgrade'], {
    cwd: coachDir,
    encoding: 'utf8',
    env: { ...process.env, COACH_OS_DB_PATH: databasePath, TMPDIR: stateDir },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Coach OS database is current/);
}

function assertFreshSchemaMatchesDrizzle(database) {
  const result = spawnSync('node', ['--import', 'tsx', 'src/scripts/describe-schema.ts'], {
    cwd: coachDir,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const expectedTables = JSON.parse(result.stdout);
  const actualTableNames = database.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = 'table'
      AND name NOT LIKE 'sqlite_%'
      AND name != 'coach_os_schema_migrations'
    ORDER BY name
  `).all().map((row) => row.name);

  assert.deepEqual(actualTableNames, expectedTables.map((table) => table.name), 'bootstrap tables drifted from Drizzle schema');

  for (const expected of expectedTables) {
    const columns = database.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY cid').all(expected.name)
      .map((column) => ({
        name: column.name,
        type: column.type.toLowerCase(),
        notNull: Boolean(column.notnull),
        defaultSql: normalizeSql(column.dflt_value),
        primaryKeyPosition: column.pk,
      }));
    const expectedColumns = expected.columns.map((column) => ({
      ...column,
      defaultSql: normalizeSql(column.defaultSql),
    }));
    assert.deepEqual(columns, expectedColumns, `${expected.name} columns drifted from Drizzle schema`);

    const indexes = database.prepare('SELECT name, "unique" FROM pragma_index_list(?) WHERE origin != \'pk\' ORDER BY name').all(expected.name)
      .map((index) => ({
        name: index.name,
        unique: Boolean(index.unique),
        columns: database.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name).map((column) => column.name),
      }));
    assert.deepEqual(indexes, expected.indexes, `${expected.name} indexes drifted from Drizzle schema`);

    const foreignKeyRows = database.prepare(`
      SELECT id, seq, "table", "from", "to", on_update, on_delete
      FROM pragma_foreign_key_list(?)
      ORDER BY id, seq
    `).all(expected.name);
    const foreignKeys = [...new Set(foreignKeyRows.map((row) => row.id))].map((id) => {
      const rows = foreignKeyRows.filter((row) => row.id === id);
      return {
        columns: rows.map((row) => row.from),
        foreignTable: rows[0].table,
        foreignColumns: rows.map((row) => row.to),
        onDelete: rows[0].on_delete.toLowerCase(),
        onUpdate: rows[0].on_update.toLowerCase(),
      };
    }).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    assert.deepEqual(foreignKeys, expected.foreignKeys, `${expected.name} foreign keys drifted from Drizzle schema`);

    const createSql = database.prepare('SELECT sql FROM sqlite_master WHERE type = \'table\' AND name = ?').get(expected.name).sql;
    for (const check of expected.checks) {
      const actualExpression = extractNamedCheck(createSql, check.name);
      assert.notEqual(actualExpression, null, `${expected.name} is missing ${check.name}`);
      assert.equal(
        normalizeCheckExpression(actualExpression, expected.name),
        normalizeCheckExpression(check.expression, expected.name),
        `${expected.name}.${check.name} expression drifted from Drizzle schema`,
      );
    }
  }
}

function normalizeSql(sql) {
  if (sql === null) return null;
  let normalized = String(sql).trim().replace(/\s+/g, ' ').toLowerCase();
  while (hasWrappingParentheses(normalized)) normalized = normalized.slice(1, -1).trim();
  return normalized;
}

function hasWrappingParentheses(sql) {
  if (!sql.startsWith('(') || !sql.endsWith(')')) return false;
  let depth = 0;
  let quote = null;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index];
    if (quote) {
      if (character === quote && sql[index + 1] === quote) index += 1;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === '(') depth += 1;
    else if (character === ')') depth -= 1;
    if (depth === 0 && index < sql.length - 1) return false;
  }
  return depth === 0;
}

function normalizeCheckExpression(sql, tableName) {
  return normalizeSql(sql)
    .replaceAll(`"${tableName.toLowerCase()}".`, '')
    .replaceAll('"', '')
    .replace(/\s+/g, '');
}

function extractNamedCheck(createSql, constraintName) {
  const match = new RegExp(`\\bCONSTRAINT\\s+${constraintName}\\s+CHECK\\s*\\(`, 'i').exec(createSql);
  if (!match) return null;

  const expressionStart = match.index + match[0].length;
  let depth = 1;
  let quote = null;
  for (let index = expressionStart; index < createSql.length; index += 1) {
    const character = createSql[index];
    if (quote) {
      if (character === quote && createSql[index + 1] === quote) index += 1;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === '(') depth += 1;
    else if (character === ')') {
      depth -= 1;
      if (depth === 0) return createSql.slice(expressionStart, index);
    }
  }
  throw new Error(`Unclosed CHECK constraint ${constraintName}`);
}
