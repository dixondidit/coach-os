-- Sidecar 3D anatomy demonstrations (ADR 0041 pattern, #632).
-- Keeps external anatomy-rig motion references separate from media_assets / exercise_media
-- while preserving 0018 deletion-fence and ever_published_at invariants for optional posters.

CREATE TABLE IF NOT EXISTS exercise_anatomy_demos (
    exercise_id INTEGER PRIMARY KEY REFERENCES exercises(id) ON DELETE CASCADE,
    motion_id TEXT NOT NULL,
    camera_preset TEXT,
    default_phase TEXT,
    playback_config_json TEXT NOT NULL DEFAULT '{}',
    poster_media_asset_id INTEGER REFERENCES media_assets(id),
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch()),
    CONSTRAINT chk_exercise_anatomy_demos_motion CHECK (length(trim(motion_id)) > 0),
    CONSTRAINT chk_exercise_anatomy_demos_camera CHECK (
        camera_preset IS NULL OR camera_preset IN ('three_quarter', 'front', 'side_right', 'side_left', 'back', 'top')
    )
);

CREATE INDEX IF NOT EXISTS idx_exercise_anatomy_demos_motion ON exercise_anatomy_demos(motion_id);
CREATE INDEX IF NOT EXISTS idx_exercise_anatomy_demos_poster_asset
ON exercise_anatomy_demos(poster_media_asset_id)
WHERE poster_media_asset_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS fence_exercise_anatomy_demo_insert
BEFORE INSERT ON exercise_anatomy_demos
WHEN NEW.poster_media_asset_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM media_assets AS asset WHERE asset.id = NEW.poster_media_asset_id
      AND NOT EXISTS (SELECT 1 FROM media_asset_publication_fences WHERE stable_id = asset.stable_id)
)
BEGIN
    SELECT RAISE(ABORT, 'Media Asset is unavailable for publication');
END;

CREATE TRIGGER IF NOT EXISTS fence_exercise_anatomy_demo_update
BEFORE UPDATE OF poster_media_asset_id ON exercise_anatomy_demos
WHEN NEW.poster_media_asset_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM media_assets AS asset WHERE asset.id = NEW.poster_media_asset_id
      AND NOT EXISTS (SELECT 1 FROM media_asset_publication_fences WHERE stable_id = asset.stable_id)
)
BEGIN
    SELECT RAISE(ABORT, 'Media Asset is unavailable for publication');
END;

CREATE TRIGGER IF NOT EXISTS remember_exercise_anatomy_demo_insert
AFTER INSERT ON exercise_anatomy_demos
WHEN NEW.poster_media_asset_id IS NOT NULL
BEGIN
    UPDATE media_assets SET ever_published_at = COALESCE(ever_published_at, unixepoch())
    WHERE id = NEW.poster_media_asset_id;
END;

CREATE TRIGGER IF NOT EXISTS remember_exercise_anatomy_demo_update
AFTER UPDATE OF poster_media_asset_id ON exercise_anatomy_demos
WHEN NEW.poster_media_asset_id IS NOT NULL
BEGIN
    UPDATE media_assets SET ever_published_at = COALESCE(ever_published_at, unixepoch())
    WHERE id = NEW.poster_media_asset_id;
END;
