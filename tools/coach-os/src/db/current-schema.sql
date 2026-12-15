CREATE TABLE IF NOT EXISTS client_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_email TEXT NOT NULL,
  path TEXT NOT NULL,
  createdAt INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS client_exercises (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_email TEXT NOT NULL,
  exercise_id INTEGER NOT NULL,
  assigned_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (exercise_id) REFERENCES exercises(id)
);

CREATE TABLE IF NOT EXISTS client_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_email TEXT NOT NULL,
  note_type TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS client_resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_email TEXT NOT NULL,
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT NOT NULL,
  description TEXT,
  created_at INTEGER DEFAULT (unixepoch()),
  stable_id TEXT
);

CREATE TABLE IF NOT EXISTS clients (
  email TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  joined_on TEXT,
  status TEXT DEFAULT 'active' NOT NULL,
  display_order INTEGER DEFAULT 0 NOT NULL,
  summary TEXT,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS exercises (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  tags TEXT DEFAULT '[]',
  modality TEXT,
  default_demo_url TEXT,
  is_active INTEGER DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS exercises_name_unique ON exercises(name);

CREATE TABLE IF NOT EXISTS exercise_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  exercise_id INTEGER NOT NULL,
  alias TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (exercise_id) REFERENCES exercises(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS exercise_aliases_normalized_alias_unique ON exercise_aliases(normalized_alias);
CREATE UNIQUE INDEX IF NOT EXISTS exercise_aliases_exercise_alias_unique ON exercise_aliases(exercise_id, alias);

CREATE TABLE IF NOT EXISTS exercise_identities (
  exercise_id INTEGER PRIMARY KEY NOT NULL,
  stable_id TEXT NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (exercise_id) REFERENCES exercises(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS exercise_identities_stable_id_unique ON exercise_identities(stable_id);

CREATE TABLE IF NOT EXISTS exercise_media (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  exercise_id INTEGER NOT NULL,
  url TEXT NOT NULL,
  media_type TEXT DEFAULT 'external' NOT NULL,
  is_primary INTEGER DEFAULT false NOT NULL,
  display_order INTEGER DEFAULT 0 NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()),
  FOREIGN KEY (exercise_id) REFERENCES exercises(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS exercise_media_exercise_url_unique ON exercise_media(exercise_id, url);

CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  stable_id TEXT,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  governance_status TEXT DEFAULT 'provisional' NOT NULL,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS tags_stable_id_unique ON tags(stable_id);
CREATE UNIQUE INDEX IF NOT EXISTS tags_name_unique ON tags(name);

CREATE TABLE IF NOT EXISTS modalities (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  stable_id TEXT,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  governance_status TEXT DEFAULT 'provisional' NOT NULL,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS modalities_stable_id_unique ON modalities(stable_id);
CREATE UNIQUE INDEX IF NOT EXISTS modalities_name_unique ON modalities(name);

CREATE TABLE IF NOT EXISTS exercise_modalities (
  exercise_id INTEGER NOT NULL,
  modality_id INTEGER NOT NULL,
  display_order INTEGER DEFAULT 0 NOT NULL,
  PRIMARY KEY(exercise_id, modality_id),
  FOREIGN KEY (exercise_id) REFERENCES exercises(id),
  FOREIGN KEY (modality_id) REFERENCES modalities(id)
);

CREATE TABLE IF NOT EXISTS exercise_guides (
  exercise_id INTEGER NOT NULL,
  guide_slug TEXT NOT NULL,
  display_order INTEGER DEFAULT 0 NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()),
  PRIMARY KEY(exercise_id, guide_slug),
  FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_exercise_guides_slug ON exercise_guides(guide_slug);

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

CREATE TABLE IF NOT EXISTS exercise_tags (
  exercise_id INTEGER NOT NULL,
  tag_id INTEGER NOT NULL,
  display_order INTEGER DEFAULT 0 NOT NULL,
  PRIMARY KEY(exercise_id, tag_id),
  FOREIGN KEY (exercise_id) REFERENCES exercises(id),
  FOREIGN KEY (tag_id) REFERENCES tags(id)
);

CREATE TABLE IF NOT EXISTS media_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  stable_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_asset_id TEXT NOT NULL,
  media_type TEXT NOT NULL,
  management_status TEXT DEFAULT 'discovered' NOT NULL,
  access_policy TEXT DEFAULT 'private' NOT NULL,
  lifecycle_status TEXT DEFAULT 'active' NOT NULL,
  title TEXT,
  description TEXT,
  source_note TEXT,
  original_filename TEXT,
  content_type TEXT,
  width INTEGER,
  height INTEGER,
  duration_seconds REAL,
  size_bytes INTEGER,
  provider_created_at TEXT,
  provider_modified_at TEXT,
  provider_status TEXT,
  contains_spoken_instruction INTEGER DEFAULT false NOT NULL,
  provider_metadata_json TEXT DEFAULT '{}' NOT NULL,
  content_fingerprint TEXT,
  catalogue_version INTEGER DEFAULT 1 NOT NULL,
  adoption_review_status TEXT DEFAULT 'pending' NOT NULL,
  ever_published_at INTEGER,
  created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  media_role TEXT,
  recorded_with TEXT,
  agent_notes TEXT,
  agent_notes_origin TEXT,
  superseded_by_media_asset_id INTEGER REFERENCES media_assets(id) ON DELETE SET NULL,
  CONSTRAINT media_assets_managed_title
    CHECK(management_status != 'managed' OR nullif(trim(title), '') IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS media_assets_stable_id_unique ON media_assets(stable_id);
CREATE UNIQUE INDEX IF NOT EXISTS media_assets_provider_asset_unique ON media_assets(provider, provider_asset_id);

CREATE TABLE IF NOT EXISTS exercise_media_details (
  exercise_media_id INTEGER PRIMARY KEY NOT NULL,
  stable_id TEXT NOT NULL,
  media_asset_id INTEGER,
  caption TEXT,
  accessibility_description TEXT,
  thumbnail_media_asset_id INTEGER,
  thumbnail_time_seconds REAL,
  created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  FOREIGN KEY (exercise_media_id) REFERENCES exercise_media(id),
  FOREIGN KEY (media_asset_id) REFERENCES media_assets(id),
  FOREIGN KEY (thumbnail_media_asset_id) REFERENCES media_assets(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS exercise_media_details_stable_id_unique ON exercise_media_details(stable_id);

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_email TEXT NOT NULL,
  message TEXT NOT NULL,
  workout_date TEXT,
  exercise_name TEXT,
  created_at INTEGER
);

-- What the client was shown: read-only copy of production client_plans, never a draft.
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

CREATE TABLE IF NOT EXISTS logged_sets (
  client_email TEXT NOT NULL,
  workout_date TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  round INTEGER NOT NULL CHECK (round >= 1),
  side TEXT DEFAULT '' NOT NULL CHECK (side IN ('left', 'right', '')),
  weight_lb REAL,
  reps INTEGER,
  hold_seconds INTEGER,
  level INTEGER,
  rpm INTEGER,
  exercise_stable_id TEXT,
  exercise_name TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  PRIMARY KEY(client_email, workout_date, occurrence_key, round, side)
);

CREATE INDEX IF NOT EXISTS idx_workout_checks_workout_date ON workout_checks(workout_date);
CREATE INDEX IF NOT EXISTS idx_logged_sets_workout_date ON logged_sets(workout_date);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_email TEXT NOT NULL,
  date TEXT NOT NULL,
  exercise_id INTEGER,
  sets TEXT,
  reps TEXT,
  load TEXT,
  notes TEXT,
  prescription_occurrence_id TEXT,
  instruction_markers_json TEXT,
  FOREIGN KEY (exercise_id) REFERENCES exercises(id)
);

CREATE TABLE IF NOT EXISTS intake_form_configs (
  id TEXT PRIMARY KEY NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS intake_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  token TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  data TEXT NOT NULL,
  pricing_ack INTEGER DEFAULT false,
  status TEXT DEFAULT 'new',
  created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS library_baselines (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  version TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  pulled_at INTEGER DEFAULT (unixepoch()) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS library_baselines_version_unique ON library_baselines(version);

CREATE TABLE IF NOT EXISTS library_change_fields (
  stable_id TEXT NOT NULL,
  field TEXT NOT NULL,
  baseline_value TEXT,
  proposed_value TEXT,
  baseline_media_asset_stable_id TEXT,
  proposed_media_asset_stable_id TEXT,
  baseline_thumbnail_time_seconds REAL,
  proposed_thumbnail_time_seconds REAL,
  baseline_version TEXT NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  PRIMARY KEY(stable_id, field)
);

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

CREATE TABLE IF NOT EXISTS library_draft_exercises (
  stable_id TEXT PRIMARY KEY NOT NULL,
  canonical_name TEXT DEFAULT '' NOT NULL,
  primary_demo_url TEXT,
  primary_demo_media_asset_stable_id TEXT,
  primary_demo_thumbnail_time_seconds REAL,
  media_json TEXT DEFAULT '[]' NOT NULL,
  anatomy_demo_json TEXT,
  tag_stable_ids TEXT DEFAULT '[]' NOT NULL,
  modality_stable_ids TEXT DEFAULT '[]' NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL
);

CREATE TABLE IF NOT EXISTS library_resolutions (
  id TEXT PRIMARY KEY NOT NULL,
  resolution_type TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_stable_id TEXT NOT NULL,
  details_json TEXT DEFAULT '{}' NOT NULL,
  resolved_by TEXT,
  resolved_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS local_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_email TEXT NOT NULL,
  week_start TEXT NOT NULL,
  week_plan TEXT NOT NULL,
  coach_notes TEXT,
  video_upload_url TEXT,
  saved_at INTEGER DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS local_drafts_client_email_unique ON local_drafts(client_email);

CREATE TABLE IF NOT EXISTS media_action_records (
  id TEXT PRIMARY KEY NOT NULL,
  command_key TEXT NOT NULL,
  media_asset_stable_id TEXT,
  action_type TEXT NOT NULL,
  actor_identity TEXT NOT NULL,
  status TEXT NOT NULL,
  before_json TEXT DEFAULT '{}' NOT NULL,
  after_json TEXT DEFAULT '{}' NOT NULL,
  error_json TEXT,
  created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  completed_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS media_action_records_command_key_unique ON media_action_records(command_key);

CREATE TABLE IF NOT EXISTS media_caption_tracks (
  media_asset_id INTEGER NOT NULL,
  language TEXT NOT NULL,
  label TEXT NOT NULL,
  origin TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  PRIMARY KEY(media_asset_id, language),
  FOREIGN KEY (media_asset_id) REFERENCES media_assets(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS media_catalogue_cache (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  version TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  is_complete INTEGER DEFAULT false NOT NULL,
  continuation_token TEXT,
  cached_at INTEGER DEFAULT (unixepoch()) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS media_catalogue_cache_version_unique ON media_catalogue_cache(version);

CREATE TABLE IF NOT EXISTS media_migration_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  exercise_id INTEGER NOT NULL,
  media_asset_id INTEGER NOT NULL,
  original_url TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_asset_id TEXT NOT NULL,
  migrated_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
  FOREIGN KEY (media_asset_id) REFERENCES media_assets(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS media_migration_evidence_exercise_url_unique ON media_migration_evidence(exercise_id, original_url);

CREATE TABLE IF NOT EXISTS media_upload_reservations (
  id TEXT PRIMARY KEY NOT NULL,
  intended_media_asset_stable_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_asset_id TEXT,
  status TEXT DEFAULT 'awaiting-upload' NOT NULL,
  command_key TEXT NOT NULL,
  original_filename TEXT,
  expected_content_type TEXT,
  expected_size_bytes INTEGER,
  expected_duration_seconds REAL,
  title TEXT,
  description TEXT,
  source_note TEXT,
  remote_source_url TEXT,
  content_fingerprint TEXT,
  permission_confirmed INTEGER DEFAULT false NOT NULL,
  upload_url_expires_at INTEGER,
  abandon_after INTEGER NOT NULL,
  provider_metadata_json TEXT DEFAULT '{}' NOT NULL,
  error_json TEXT,
  created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS media_upload_reservations_intended_media_asset_stable_id_unique
ON media_upload_reservations(intended_media_asset_stable_id);
CREATE UNIQUE INDEX IF NOT EXISTS media_upload_reservations_command_key_unique
ON media_upload_reservations(command_key);

CREATE TABLE IF NOT EXISTS publication_records (
  id TEXT PRIMARY KEY NOT NULL,
  actor_identity TEXT NOT NULL,
  baseline_version TEXT NOT NULL,
  operations_json TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  created_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS library_publication_recovery (
  id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
  operations_json TEXT NOT NULL,
  publication_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS exercise_work_state (
  exercise_stable_id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('clear', 'needs-refilming')),
  updated_at INTEGER NOT NULL
);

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
