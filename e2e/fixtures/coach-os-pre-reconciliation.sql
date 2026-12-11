PRAGMA foreign_keys = ON;

CREATE TABLE exercises (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  tags TEXT DEFAULT '[]',
  modality TEXT,
  default_demo_url TEXT,
  is_active INTEGER DEFAULT 1
);
CREATE UNIQUE INDEX exercises_name_unique ON exercises(name);
INSERT INTO exercises (id, name, tags, modality, is_active)
VALUES (41, 'Fixture Split Squat', '["Strength"]', 'Dumbbell', 1);

CREATE TABLE local_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  client_email TEXT NOT NULL,
  week_start TEXT NOT NULL,
  week_plan TEXT NOT NULL,
  coach_notes TEXT,
  video_upload_url TEXT,
  saved_at INTEGER DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX local_drafts_client_email_unique ON local_drafts(client_email);
INSERT INTO local_drafts (client_email, week_start, week_plan, coach_notes)
VALUES ('fixture@example.com', '2026-07-13', '{"days":[]}', 'Preserve this draft');

CREATE TABLE media_assets (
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
  provider_metadata_json TEXT DEFAULT '{}' NOT NULL,
  content_fingerprint TEXT,
  catalogue_version INTEGER DEFAULT 1 NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  CONSTRAINT media_assets_managed_title
    CHECK(management_status != 'managed' OR nullif(trim(title), '') IS NOT NULL)
);
CREATE UNIQUE INDEX media_assets_stable_id_unique ON media_assets(stable_id);
CREATE UNIQUE INDEX media_assets_provider_asset_unique ON media_assets(provider, provider_asset_id);
INSERT INTO media_assets (
  stable_id, provider, provider_asset_id, media_type, management_status,
  access_policy, lifecycle_status, title, provider_status
) VALUES (
  'media-asset:fixture', 'cloudflare-images', 'fixture-provider-id', 'image',
  'managed', 'private', 'active', 'Fixture image', 'ready'
);

CREATE TABLE library_change_fields (
  stable_id TEXT NOT NULL,
  field TEXT NOT NULL,
  baseline_value TEXT,
  proposed_value TEXT,
  baseline_version TEXT NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  PRIMARY KEY(stable_id, field)
);
INSERT INTO library_change_fields (
  stable_id, field, baseline_value, proposed_value, baseline_version
) VALUES (
  'exercise:fixture', 'primaryDemo', 'old-demo', 'new-demo', 'baseline:fixture'
);

CREATE TABLE library_draft_exercises (
  stable_id TEXT PRIMARY KEY NOT NULL,
  canonical_name TEXT DEFAULT '' NOT NULL,
  primary_demo_url TEXT,
  tag_stable_ids TEXT DEFAULT '[]' NOT NULL,
  modality_stable_ids TEXT DEFAULT '[]' NOT NULL,
  created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL
);
INSERT INTO library_draft_exercises (
  stable_id, canonical_name, primary_demo_url, tag_stable_ids, modality_stable_ids
) VALUES (
  'exercise:fixture', 'Fixture Split Squat', 'https://example.com/demo', '["tag:strength"]', '["modality:dumbbell"]'
);

CREATE TABLE media_upload_reservations (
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
  upload_url_expires_at INTEGER,
  abandon_after INTEGER NOT NULL,
  provider_metadata_json TEXT DEFAULT '{}' NOT NULL,
  error_json TEXT,
  created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
  updated_at INTEGER DEFAULT (unixepoch()) NOT NULL
);
CREATE UNIQUE INDEX media_upload_reservations_intended_media_asset_stable_id_unique
ON media_upload_reservations(intended_media_asset_stable_id);
CREATE UNIQUE INDEX media_upload_reservations_command_key_unique
ON media_upload_reservations(command_key);
INSERT INTO media_upload_reservations (
  id, intended_media_asset_stable_id, provider, status, command_key,
  original_filename, title, abandon_after
) VALUES (
  'reservation:fixture', 'media-asset:reserved-fixture', 'cloudflare-images',
  'awaiting-upload', 'command:fixture', 'fixture.jpg', 'Reserved fixture', 2000000000
);
