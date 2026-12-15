-- Logged Sets gain a bike cadence (RPM) column (issue #2).
-- Whole-number RPM (0-300) recorded alongside resistance level on bike/cycling exercises.
-- Nullable: every existing row has no rpm, and a row with all five numbers NULL is still a cleared Logged Set.
--
-- Apply to production before the code that writes it deploys.
ALTER TABLE logged_sets ADD COLUMN rpm INTEGER;
