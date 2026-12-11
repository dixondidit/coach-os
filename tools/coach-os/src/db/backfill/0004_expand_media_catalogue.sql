-- Expand the Exercise Library with stable Media Asset identities and provider
-- lifecycle state. The existing exercise_media URL rows remain the readable
-- compatibility projection until every consumer supports identity delivery.
CREATE TABLE IF NOT EXISTS media_assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stable_id TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL
        CHECK (provider IN ('cloudflare-images', 'cloudflare-stream')),
    provider_asset_id TEXT NOT NULL,
    media_type TEXT NOT NULL
        CHECK (media_type IN ('image', 'animation', 'video')),
    management_status TEXT NOT NULL DEFAULT 'discovered'
        CHECK (management_status IN ('discovered', 'managed')),
    access_policy TEXT NOT NULL DEFAULT 'private'
        CHECK (access_policy IN ('private', 'public')),
    lifecycle_status TEXT NOT NULL DEFAULT 'active'
        CHECK (lifecycle_status IN ('active', 'retired')),
    title TEXT
        CHECK (management_status != 'managed' OR NULLIF(trim(title), '') IS NOT NULL),
    description TEXT,
    source_note TEXT,
    original_filename TEXT,
    content_type TEXT,
    width INTEGER CHECK (width IS NULL OR width > 0),
    height INTEGER CHECK (height IS NULL OR height > 0),
    duration_seconds REAL CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
    size_bytes INTEGER CHECK (size_bytes IS NULL OR size_bytes >= 0),
    provider_created_at TEXT,
    provider_modified_at TEXT,
    provider_status TEXT,
    provider_metadata_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(provider_metadata_json)),
    content_fingerprint TEXT,
    catalogue_version INTEGER NOT NULL DEFAULT 1
        CHECK (catalogue_version > 0),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE(provider, provider_asset_id)
);

CREATE INDEX IF NOT EXISTS idx_media_assets_management_lifecycle
ON media_assets(management_status, lifecycle_status);

CREATE INDEX IF NOT EXISTS idx_media_assets_provider_status
ON media_assets(provider, provider_status);

CREATE INDEX IF NOT EXISTS idx_media_assets_content_fingerprint
ON media_assets(content_fingerprint)
WHERE content_fingerprint IS NOT NULL;

-- Sidecar details keep the current non-null URL contract intact during expand.
-- A later contract migration may fold these fields into an identity-first
-- association table after all consumers have migrated.
CREATE TABLE IF NOT EXISTS exercise_media_details (
    exercise_media_id INTEGER PRIMARY KEY,
    stable_id TEXT NOT NULL UNIQUE,
    media_asset_id INTEGER,
    caption TEXT,
    accessibility_description TEXT,
    thumbnail_media_asset_id INTEGER,
    thumbnail_time_seconds REAL
        CHECK (thumbnail_time_seconds IS NULL OR thumbnail_time_seconds >= 0),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (exercise_media_id) REFERENCES exercise_media(id),
    FOREIGN KEY (media_asset_id) REFERENCES media_assets(id),
    FOREIGN KEY (thumbnail_media_asset_id) REFERENCES media_assets(id)
);

CREATE INDEX IF NOT EXISTS idx_exercise_media_details_media_asset
ON exercise_media_details(media_asset_id);

CREATE INDEX IF NOT EXISTS idx_exercise_media_details_thumbnail_asset
ON exercise_media_details(thumbnail_media_asset_id)
WHERE thumbnail_media_asset_id IS NOT NULL;

INSERT OR IGNORE INTO exercise_media_details (exercise_media_id, stable_id)
SELECT id, 'exercise-media:' || id
FROM exercise_media;

CREATE TRIGGER IF NOT EXISTS create_exercise_media_details
AFTER INSERT ON exercise_media
BEGIN
    INSERT OR IGNORE INTO exercise_media_details (exercise_media_id, stable_id)
    VALUES (NEW.id, 'exercise-media:' || NEW.id);
END;

CREATE TABLE IF NOT EXISTS media_upload_reservations (
    id TEXT PRIMARY KEY,
    intended_media_asset_stable_id TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL
        CHECK (provider IN ('cloudflare-images', 'cloudflare-stream')),
    provider_asset_id TEXT,
    status TEXT NOT NULL DEFAULT 'awaiting-upload'
        CHECK (status IN (
            'awaiting-upload', 'uploading', 'processing', 'verified',
            'failed', 'indeterminate', 'abandoned', 'dismissed'
        )),
    command_key TEXT NOT NULL UNIQUE,
    original_filename TEXT,
    expected_content_type TEXT,
    expected_size_bytes INTEGER
        CHECK (expected_size_bytes IS NULL OR expected_size_bytes >= 0),
    expected_duration_seconds REAL
        CHECK (expected_duration_seconds IS NULL OR expected_duration_seconds >= 0),
    upload_url_expires_at INTEGER,
    abandon_after INTEGER NOT NULL,
    provider_metadata_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(provider_metadata_json)),
    error_json TEXT
        CHECK (error_json IS NULL OR json_valid(error_json)),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_media_upload_reservations_status
ON media_upload_reservations(status, abandon_after);

CREATE TABLE IF NOT EXISTS media_action_records (
    id TEXT PRIMARY KEY,
    command_key TEXT NOT NULL UNIQUE,
    media_asset_stable_id TEXT,
    action_type TEXT NOT NULL,
    actor_identity TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK (status IN ('requested', 'succeeded', 'failed', 'indeterminate')),
    before_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(before_json)),
    after_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(after_json)),
    error_json TEXT
        CHECK (error_json IS NULL OR json_valid(error_json)),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_media_action_records_asset_created
ON media_action_records(media_asset_stable_id, created_at);

CREATE INDEX IF NOT EXISTS idx_media_action_records_status_created
ON media_action_records(status, created_at);
