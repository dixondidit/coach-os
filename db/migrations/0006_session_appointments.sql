-- Occurrences are independent of plans, private agendas and live meeting rooms.
-- Times are Unix seconds. Series position survives moves and cancellations.
CREATE TABLE IF NOT EXISTS session_appointments (
  id TEXT PRIMARY KEY NOT NULL,
  client_email TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  time_zone TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'cancelled')),
  series_id TEXT,
  series_index INTEGER NOT NULL,
  series_length INTEGER NOT NULL,
  exception INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  UNIQUE (series_id, series_index)
);
CREATE INDEX IF NOT EXISTS idx_appointments_time ON session_appointments(starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_client ON session_appointments(client_email, starts_at);

-- A retry can arrive after another edit. Remember the original request separately
-- so replaying it cannot overwrite the newer time or revive a cancelled session.
CREATE TABLE IF NOT EXISTS session_appointment_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  attempt_id TEXT NOT NULL,
  client_email TEXT NOT NULL,
  payload TEXT NOT NULL,
  appointment_id TEXT NOT NULL
);
