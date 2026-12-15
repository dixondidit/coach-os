import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

type Migration = {
  version: string;
  apply: (database: Database.Database) => void;
};

const databasePath = process.env.COACH_OS_DB_PATH || 'coach.db';
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const currentSchema = readFileSync(path.resolve(scriptDir, '../db/current-schema.sql'), 'utf8');
const database = new Database(databasePath);

const migrations: Migration[] = [

  {
    version: '0001-current-schema',
    apply: (target) => target.exec(currentSchema),
  },
  {
    version: '0002-media-reconciliation-fields',
    apply: (target) => {
      ensureColumn(target, 'media_assets', 'contains_spoken_instruction',
        `ALTER TABLE media_assets ADD COLUMN contains_spoken_instruction INTEGER DEFAULT false NOT NULL`);
      ensureColumn(target, 'media_assets', 'adoption_review_status',
        `ALTER TABLE media_assets ADD COLUMN adoption_review_status TEXT DEFAULT 'pending' NOT NULL`);
      ensureColumn(target, 'media_assets', 'ever_published_at',
        `ALTER TABLE media_assets ADD COLUMN ever_published_at INTEGER`);
    },
  },
  {
    version: '0003-historical-schema-expansion',
    apply: (target) => {
      ensureColumn(target, 'library_change_fields', 'baseline_thumbnail_time_seconds',
        `ALTER TABLE library_change_fields ADD COLUMN baseline_thumbnail_time_seconds REAL`);
      ensureColumn(target, 'library_change_fields', 'proposed_thumbnail_time_seconds',
        `ALTER TABLE library_change_fields ADD COLUMN proposed_thumbnail_time_seconds REAL`);
      ensureColumn(target, 'library_draft_exercises', 'primary_demo_thumbnail_time_seconds',
        `ALTER TABLE library_draft_exercises ADD COLUMN primary_demo_thumbnail_time_seconds REAL`);
      ensureColumn(target, 'library_draft_exercises', 'media_json',
        `ALTER TABLE library_draft_exercises ADD COLUMN media_json TEXT DEFAULT '[]' NOT NULL`);
      ensureColumn(target, 'media_upload_reservations', 'remote_source_url',
        `ALTER TABLE media_upload_reservations ADD COLUMN remote_source_url TEXT`);
      ensureColumn(target, 'media_upload_reservations', 'content_fingerprint',
        `ALTER TABLE media_upload_reservations ADD COLUMN content_fingerprint TEXT`);
      ensureColumn(target, 'media_upload_reservations', 'permission_confirmed',
        `ALTER TABLE media_upload_reservations ADD COLUMN permission_confirmed INTEGER DEFAULT false NOT NULL`);
    },
  },
  {
    version: '0004-stable-media-identity-fields',
    apply: (target) => {
      ensureColumn(target, 'library_change_fields', 'baseline_media_asset_stable_id',
        `ALTER TABLE library_change_fields ADD COLUMN baseline_media_asset_stable_id TEXT`);
      ensureColumn(target, 'library_change_fields', 'proposed_media_asset_stable_id',
        `ALTER TABLE library_change_fields ADD COLUMN proposed_media_asset_stable_id TEXT`);
      ensureColumn(target, 'library_draft_exercises', 'primary_demo_media_asset_stable_id',
        `ALTER TABLE library_draft_exercises ADD COLUMN primary_demo_media_asset_stable_id TEXT`);
    },
  },
  {
    version: '0005-instruction-vocabulary-state',
    apply: (target) => target.exec(`
      CREATE TABLE IF NOT EXISTS instruction_vocabulary_baselines (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        version TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        pulled_at INTEGER DEFAULT (unixepoch()) NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS instruction_vocabulary_baselines_version_unique
      ON instruction_vocabulary_baselines(version);
      CREATE TABLE IF NOT EXISTS instruction_vocabulary_changes (
        stable_id TEXT PRIMARY KEY NOT NULL,
        action TEXT NOT NULL,
        baseline_definition_json TEXT,
        proposed_definition_json TEXT,
        survivor_stable_id TEXT,
        baseline_version TEXT NOT NULL,
        updated_at INTEGER DEFAULT (unixepoch()) NOT NULL
      );
    `),
  },
  {
    version: '0006-prescribed-history-occurrence-markers',
    apply: (target) => {
      ensureColumn(target, 'history', 'prescription_occurrence_id',
        `ALTER TABLE history ADD COLUMN prescription_occurrence_id TEXT`);
      ensureColumn(target, 'history', 'instruction_markers_json',
        `ALTER TABLE history ADD COLUMN instruction_markers_json TEXT`);
    },
  },
  { version: '0007-library-publication-recovery', apply: (target) => target.exec(`CREATE TABLE IF NOT EXISTS library_publication_recovery (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  operations_json TEXT NOT NULL,
  publication_id TEXT,
  created_at INTEGER NOT NULL
);`) },
  { version: '0008-exercise-work-state', apply: (target) => target.exec(`CREATE TABLE IF NOT EXISTS exercise_work_state (
    exercise_stable_id TEXT PRIMARY KEY NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('clear', 'needs-refilming')),
    updated_at INTEGER NOT NULL
  );`) },
  {
    version: '0009-media-asset-agent-fields',
    apply: (target) => {
      ensureColumn(target, 'media_assets', 'media_role',
        `ALTER TABLE media_assets ADD COLUMN media_role TEXT`);
      ensureColumn(target, 'media_assets', 'recorded_with',
        `ALTER TABLE media_assets ADD COLUMN recorded_with TEXT`);
      ensureColumn(target, 'media_assets', 'agent_notes',
        `ALTER TABLE media_assets ADD COLUMN agent_notes TEXT`);
      ensureColumn(target, 'media_assets', 'agent_notes_origin',
        `ALTER TABLE media_assets ADD COLUMN agent_notes_origin TEXT`);
      ensureColumn(target, 'media_assets', 'superseded_by_media_asset_id',
        `ALTER TABLE media_assets ADD COLUMN superseded_by_media_asset_id INTEGER REFERENCES media_assets(id) ON DELETE SET NULL`);
    },
  },
  {
    // Existing rows stay NULL until the next sync:pull copies production's stable ids.
    version: '0010-client-resource-stable-id',
    apply: (target) => {
      ensureColumn(target, 'client_resources', 'stable_id',
        `ALTER TABLE client_resources ADD COLUMN stable_id TEXT`);
      target.exec(`CREATE UNIQUE INDEX IF NOT EXISTS client_resources_stable_id ON client_resources(stable_id)`);
    },
  },
  {
    // Guide Links (ADR 0041). Empty until the next sync:pull copies production's.
    version: '0011-exercise-guides',
    apply: (target) => target.exec(`
      CREATE TABLE IF NOT EXISTS exercise_guides (
        exercise_id INTEGER NOT NULL,
        guide_slug TEXT NOT NULL,
        display_order INTEGER DEFAULT 0 NOT NULL,
        created_at INTEGER DEFAULT (unixepoch()),
        PRIMARY KEY(exercise_id, guide_slug),
        FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_exercise_guides_slug ON exercise_guides(guide_slug);
    `),
  },
  {
    // Completion Marks (#312, ADR 0045) and the published plans they are measured
    // against (what the client was shown, read-only, never a draft). Both stay
    // empty until the next sync:pull copies production's.
    version: '0012-completion-marks',
    apply: (target) => target.exec(`
      CREATE TABLE IF NOT EXISTS published_client_plans (
        email TEXT PRIMARY KEY NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS workout_checks (
        client_email TEXT NOT NULL,
        workout_date TEXT NOT NULL,
        occurrence_key TEXT NOT NULL,
        round INTEGER NOT NULL,
        side TEXT DEFAULT '' NOT NULL,
        checked INTEGER NOT NULL,
        exercise_name TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        PRIMARY KEY(client_email, workout_date, occurrence_key, round, side)
      );
    `),
  },
  {
    // Logged Sets (#330, ADR 0046): the weight, reps and hold time a client
    // entered, beside the prescription. Empty until the next sync:pull copies
    // production's.
    version: '0013-logged-sets',
    apply: (target) => target.exec(`
      CREATE TABLE IF NOT EXISTS logged_sets (
        client_email TEXT NOT NULL,
        workout_date TEXT NOT NULL,
        occurrence_key TEXT NOT NULL,
        round INTEGER NOT NULL CHECK (round >= 1),
        side TEXT DEFAULT '' NOT NULL CHECK (side IN ('left', 'right', '')),
        weight_lb REAL,
        reps INTEGER,
        hold_seconds INTEGER,
        exercise_stable_id TEXT,
        exercise_name TEXT NOT NULL,
        changed_at TEXT NOT NULL,
        PRIMARY KEY(client_email, workout_date, occurrence_key, round, side)
      );
    `),
  },
  {
    // A cardio machine's level on a Logged Set (ADR 0046 addendum, D1 migration 0035).
    version: '0014-logged-sets-level',
    apply: (target) => ensureColumn(target, 'logged_sets', 'level', `ALTER TABLE logged_sets ADD COLUMN level INTEGER`),
  },
  {
    // Today reads every client's marks and sets for one week by date alone
    // (#524 L10). The primary key leads with the client, so without these
    // SQLite scans both tables.
    version: '0015-completion-date-indexes',
    apply: (target) => target.exec(`
      CREATE INDEX IF NOT EXISTS idx_workout_checks_workout_date ON workout_checks(workout_date);
      CREATE INDEX IF NOT EXISTS idx_logged_sets_workout_date ON logged_sets(workout_date);
    `),
  },
  {
    // Logged Runs (#570, ADR 0054): outside runs mirrored from production D1.
    version: '0016-client-runs',
    apply: (target) => target.exec(`
      CREATE TABLE IF NOT EXISTS client_runs (
        id TEXT PRIMARY KEY NOT NULL,
        client_email TEXT NOT NULL,
        run_date TEXT NOT NULL,
        distance_meters REAL NOT NULL CHECK (distance_meters > 0),
        duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0),
        avg_hr INTEGER CHECK (avg_hr IS NULL OR (avg_hr > 0 AND avg_hr <= 260)),
        max_hr INTEGER CHECK (max_hr IS NULL OR (max_hr > 0 AND max_hr <= 260)),
        avg_cadence INTEGER CHECK (avg_cadence IS NULL OR (avg_cadence > 0 AND avg_cadence <= 300)),
        title TEXT,
        client_note TEXT,
        source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'garmin')),
        source_url TEXT,
        external_id TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE INDEX IF NOT EXISTS idx_client_runs_client_date ON client_runs(client_email, run_date DESC);
      CREATE INDEX IF NOT EXISTS idx_client_runs_date ON client_runs(run_date);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_client_runs_source_external
        ON client_runs(client_email, source, external_id)
        WHERE external_id IS NOT NULL;
    `),
  },
  {
    // 3D Anatomy Demos (#632): sidecar mapping + draft column.
    version: '0017-exercise-anatomy-demos',
    apply: (target) => {
      target.exec(`
        CREATE TABLE IF NOT EXISTS exercise_anatomy_demos (
          exercise_id INTEGER PRIMARY KEY NOT NULL,
          motion_id TEXT NOT NULL,
          camera_preset TEXT,
          default_phase TEXT,
          playback_config_json TEXT DEFAULT '{}' NOT NULL,
          poster_media_asset_id INTEGER,
          created_at INTEGER DEFAULT (unixepoch()),
          updated_at INTEGER DEFAULT (unixepoch()),
          FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
          FOREIGN KEY (poster_media_asset_id) REFERENCES media_assets(id),
          CONSTRAINT chk_exercise_anatomy_demos_motion CHECK (length(trim(motion_id)) > 0),
          CONSTRAINT chk_exercise_anatomy_demos_camera CHECK (camera_preset IS NULL OR camera_preset IN ('three_quarter', 'front', 'side_right', 'side_left', 'back', 'top'))
        );
        CREATE INDEX IF NOT EXISTS idx_exercise_anatomy_demos_motion ON exercise_anatomy_demos(motion_id);
        CREATE INDEX IF NOT EXISTS idx_exercise_anatomy_demos_poster_asset ON exercise_anatomy_demos(poster_media_asset_id) WHERE poster_media_asset_id IS NOT NULL;
      `);
      ensureColumn(target, 'library_draft_exercises', 'anatomy_demo_json', `ALTER TABLE library_draft_exercises ADD COLUMN anatomy_demo_json TEXT`);
    },
  },
  {
    // Bike cadence (RPM) alongside resistance level on Logged Sets (issue #2).
    version: '0018-logged-sets-rpm',
    apply: (target) => {
      ensureColumn(target, 'logged_sets', 'rpm', 'ALTER TABLE logged_sets ADD COLUMN rpm INTEGER');
    },
  },
];

try {
  database.pragma('foreign_keys = ON');
  database.exec(`
    CREATE TABLE IF NOT EXISTS coach_os_schema_migrations (
      version TEXT PRIMARY KEY NOT NULL,
      applied_at INTEGER DEFAULT (unixepoch()) NOT NULL
    )
  `);

  const applied = database.prepare(`
    SELECT 1 FROM coach_os_schema_migrations WHERE version = ?
  `);
  const record = database.prepare(`
    INSERT INTO coach_os_schema_migrations (version) VALUES (?)
  `);
  const upgrade = database.transaction(() => {
    for (const migration of migrations) {
      if (applied.get(migration.version)) continue;
      migration.apply(database);
      record.run(migration.version);
    }
  });
  upgrade();

  const integrity = database.pragma('quick_check') as Array<Record<string, string>>;
  if (integrity.length !== 1 || integrity[0].quick_check !== 'ok') {
    throw new Error(`SQLite quick_check failed: ${JSON.stringify(integrity)}`);
  }
  console.log(`Coach OS database is current: ${databasePath}`);
} finally {
  database.close();
}

function ensureColumn(
  target: Database.Database,
  table: string,
  column: string,
  statement: string,
) {
  const columns = target.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((candidate) => candidate.name === column)) target.exec(statement);
}
