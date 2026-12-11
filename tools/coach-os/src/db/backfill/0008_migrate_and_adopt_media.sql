ALTER TABLE media_assets
ADD COLUMN adoption_review_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (adoption_review_status IN ('pending', 'left-discovered', 'adopted'));

CREATE TABLE IF NOT EXISTS media_migration_evidence (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    exercise_id INTEGER NOT NULL,
    media_asset_id INTEGER NOT NULL,
    original_url TEXT NOT NULL,
    provider TEXT NOT NULL
        CHECK (provider IN ('cloudflare-images', 'cloudflare-stream')),
    provider_asset_id TEXT NOT NULL,
    migrated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    FOREIGN KEY (exercise_id) REFERENCES exercises(id) ON DELETE CASCADE,
    FOREIGN KEY (media_asset_id) REFERENCES media_assets(id),
    UNIQUE (exercise_id, original_url)
);

CREATE INDEX IF NOT EXISTS idx_media_migration_evidence_asset
ON media_migration_evidence(media_asset_id);
