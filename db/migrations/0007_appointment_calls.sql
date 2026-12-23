-- One room reservation and one private waiting tab per occurrence revision.
-- A move or cancellation invalidates both without reclassifying a scheduled
-- room as an on-demand call. All deadlines are Unix seconds.
CREATE TABLE IF NOT EXISTS session_appointment_calls (
  appointment_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  client_email TEXT NOT NULL,
  wait_id TEXT,
  wait_until INTEGER NOT NULL DEFAULT 0,
  session_id TEXT UNIQUE,
  starting_until INTEGER NOT NULL DEFAULT 0,
  ready INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (appointment_id, revision)
);
