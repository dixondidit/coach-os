-- Coach-assigned exercise name or workout set attachment on client message videos.
-- Lets the coach either name an unscheduled exercise (with optional Exercise Library stable id)
-- or attach a client video to a workout day, exercise occurrence, and optional specific set/round.
-- Nullable: every existing row starts with no coach-assigned override.
--
-- Apply to production before the code that writes these columns deploys.
ALTER TABLE client_message_videos ADD COLUMN exercise_name TEXT;
ALTER TABLE client_message_videos ADD COLUMN exercise_stable_id TEXT;
ALTER TABLE client_message_videos ADD COLUMN workout_date TEXT;
ALTER TABLE client_message_videos ADD COLUMN occurrence_id TEXT;
ALTER TABLE client_message_videos ADD COLUMN set_round INTEGER;
ALTER TABLE client_message_videos ADD COLUMN set_side TEXT;

CREATE INDEX IF NOT EXISTS client_message_videos_workout
  ON client_message_videos(client_email, workout_date)
  WHERE workout_date IS NOT NULL;
