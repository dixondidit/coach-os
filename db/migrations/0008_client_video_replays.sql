-- One independent playback copy per submission. Keep the opaque cleanup
-- handle if a source is deleted before the scheduled sweep can reach R2.
CREATE TABLE IF NOT EXISTS client_video_replays (
  object_key TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  message_id TEXT UNIQUE REFERENCES client_message_videos(message_id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'ready', 'deleting', 'deleted')),
  attempted_at INTEGER NOT NULL,
  ticket TEXT UNIQUE,
  upload_id TEXT,
  etag TEXT
);

-- A replacement or ownership change must never inherit a previous copy.
CREATE TRIGGER IF NOT EXISTS retire_replaced_video AFTER UPDATE OF client_email, stream_uid, created_at ON client_message_videos
WHEN OLD.client_email != NEW.client_email OR OLD.stream_uid != NEW.stream_uid OR OLD.created_at != NEW.created_at
BEGIN
  UPDATE client_video_replays SET state = 'deleting', ticket = NULL
  WHERE message_id = OLD.message_id AND state != 'deleted';
END;
