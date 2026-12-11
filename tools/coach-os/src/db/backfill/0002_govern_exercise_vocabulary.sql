-- Expand existing governed vocabulary tables with durable identities and lifecycle states.
-- Rebuild the association tables alongside their parents so foreign keys remain valid.
PRAGMA foreign_keys = OFF;

ALTER TABLE exercise_tags RENAME TO exercise_tags_legacy;
ALTER TABLE tags RENAME TO tags_legacy;
CREATE TABLE tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stable_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL UNIQUE,
    normalized_name TEXT NOT NULL,
    governance_status TEXT NOT NULL DEFAULT 'provisional'
        CHECK (governance_status IN ('provisional', 'canonical', 'archived', 'merged')),
    created_at INTEGER DEFAULT (unixepoch())
);
INSERT INTO tags (id, stable_id, name, normalized_name, governance_status, created_at)
SELECT id, 'tag:' || id, name, normalized_name, governance_status, created_at FROM tags_legacy;
CREATE TABLE exercise_tags (
    exercise_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (exercise_id, tag_id),
    FOREIGN KEY (exercise_id) REFERENCES exercises(id),
    FOREIGN KEY (tag_id) REFERENCES tags(id)
);
INSERT INTO exercise_tags SELECT * FROM exercise_tags_legacy;
CREATE UNIQUE INDEX idx_tags_canonical_normalized_name ON tags(normalized_name) WHERE governance_status = 'canonical';
DROP TABLE exercise_tags_legacy;
DROP TABLE tags_legacy;

ALTER TABLE exercise_modalities RENAME TO exercise_modalities_legacy;
ALTER TABLE modalities RENAME TO modalities_legacy;
CREATE TABLE modalities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stable_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL UNIQUE,
    normalized_name TEXT NOT NULL,
    governance_status TEXT NOT NULL DEFAULT 'provisional'
        CHECK (governance_status IN ('provisional', 'canonical', 'archived', 'merged')),
    created_at INTEGER DEFAULT (unixepoch())
);
INSERT INTO modalities (id, stable_id, name, normalized_name, governance_status, created_at)
SELECT id, 'modality:' || id, name, normalized_name, governance_status, created_at FROM modalities_legacy;
CREATE TABLE exercise_modalities (
    exercise_id INTEGER NOT NULL,
    modality_id INTEGER NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (exercise_id, modality_id),
    FOREIGN KEY (exercise_id) REFERENCES exercises(id),
    FOREIGN KEY (modality_id) REFERENCES modalities(id)
);
INSERT INTO exercise_modalities SELECT * FROM exercise_modalities_legacy;
CREATE UNIQUE INDEX idx_modalities_canonical_normalized_name ON modalities(normalized_name) WHERE governance_status = 'canonical';
DROP TABLE exercise_modalities_legacy;
DROP TABLE modalities_legacy;

PRAGMA foreign_keys = ON;
