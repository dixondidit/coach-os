-- Additive normalized Exercise Library structures. Legacy exercise columns remain
-- the compatibility projection until every consumer has migrated.
CREATE TABLE IF NOT EXISTS exercise_identities (
    exercise_id INTEGER PRIMARY KEY,
    stable_id TEXT NOT NULL UNIQUE,
    created_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY (exercise_id) REFERENCES exercises(id)
);

CREATE TABLE IF NOT EXISTS exercise_aliases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    exercise_id INTEGER NOT NULL,
    alias TEXT NOT NULL,
    normalized_alias TEXT NOT NULL UNIQUE,
    created_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY (exercise_id) REFERENCES exercises(id),
    UNIQUE(exercise_id, alias)
);

CREATE TABLE IF NOT EXISTS exercise_media (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    exercise_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    media_type TEXT NOT NULL DEFAULT 'external',
    is_primary INTEGER NOT NULL DEFAULT 0,
    display_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch()),
    FOREIGN KEY (exercise_id) REFERENCES exercises(id),
    UNIQUE(exercise_id, url)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_exercise_media_one_primary
ON exercise_media(exercise_id)
WHERE is_primary = 1;

CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    governance_status TEXT NOT NULL DEFAULT 'provisional'
        CHECK (governance_status IN ('provisional', 'canonical')),
    created_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(name)
);

CREATE TABLE IF NOT EXISTS modalities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    governance_status TEXT NOT NULL DEFAULT 'provisional'
        CHECK (governance_status IN ('provisional', 'canonical')),
    created_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(name)
);

CREATE TABLE IF NOT EXISTS exercise_tags (
    exercise_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (exercise_id, tag_id),
    FOREIGN KEY (exercise_id) REFERENCES exercises(id),
    FOREIGN KEY (tag_id) REFERENCES tags(id)
);

CREATE TABLE IF NOT EXISTS exercise_modalities (
    exercise_id INTEGER NOT NULL,
    modality_id INTEGER NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (exercise_id, modality_id),
    FOREIGN KEY (exercise_id) REFERENCES exercises(id),
    FOREIGN KEY (modality_id) REFERENCES modalities(id)
);

CREATE TABLE IF NOT EXISTS library_resolutions (
    id TEXT PRIMARY KEY,
    resolution_type TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_stable_id TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    resolved_by TEXT,
    resolved_at INTEGER DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS publication_records (
    id TEXT PRIMARY KEY,
    actor_identity TEXT NOT NULL,
    baseline_version TEXT NOT NULL,
    operations_json TEXT NOT NULL,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch())
);

-- Whitespace-only legacy classification values are not meaningful library terms.
-- Nonblank values are trimmed but never renamed, merged, or classified automatically.
UPDATE exercises
SET tags = COALESCE((
    SELECT json_group_array(trim(value))
    FROM json_each(CASE
        WHEN json_valid(exercises.tags) AND json_type(exercises.tags) = 'array' THEN exercises.tags
        ELSE json_array(exercises.tags)
    END)
    WHERE trim(COALESCE(value, '')) <> ''
), '[]');

UPDATE exercises
SET modality = NULLIF(trim(modality), '');

INSERT OR IGNORE INTO exercise_identities (exercise_id, stable_id)
SELECT id, 'exercise:' || id
FROM exercises;

INSERT OR IGNORE INTO exercise_media (exercise_id, url, media_type, is_primary, display_order)
SELECT id, default_demo_url, 'external', 1, 0
FROM exercises
WHERE NULLIF(trim(default_demo_url), '') IS NOT NULL;

INSERT OR IGNORE INTO tags (name, normalized_name, governance_status)
SELECT DISTINCT trim(tag_value.value), lower(trim(tag_value.value)), 'provisional'
FROM exercises AS exercise
CROSS JOIN json_each(exercise.tags) AS tag_value
WHERE trim(COALESCE(tag_value.value, '')) <> '';

INSERT OR IGNORE INTO modalities (name, normalized_name, governance_status)
SELECT DISTINCT modality, lower(modality), 'provisional'
FROM exercises
WHERE modality IS NOT NULL;

INSERT OR IGNORE INTO exercise_tags (exercise_id, tag_id, display_order)
SELECT exercise.id, tag.id, CAST(tag_value.key AS INTEGER)
FROM exercises AS exercise
CROSS JOIN json_each(exercise.tags) AS tag_value
JOIN tags AS tag ON tag.name = trim(tag_value.value);

INSERT OR IGNORE INTO exercise_modalities (exercise_id, modality_id, display_order)
SELECT exercise.id, modality.id, 0
FROM exercises AS exercise
JOIN modalities AS modality ON modality.name = exercise.modality
WHERE exercise.modality IS NOT NULL;
