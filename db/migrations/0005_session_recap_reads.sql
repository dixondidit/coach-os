CREATE TABLE IF NOT EXISTS session_recap_reads (
  publication_id TEXT PRIMARY KEY NOT NULL REFERENCES session_recap_publications(publication_id) ON DELETE CASCADE,
  read_at INTEGER NOT NULL
);
