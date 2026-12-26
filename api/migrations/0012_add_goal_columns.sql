-- The goals table comes from the old backend and lacks columns that the goals
-- API writes, so creating a goal always failed. Adds them without rebuilding
-- the table, because dropping it would delete goal_progress by its cascade.
ALTER TABLE goals ADD COLUMN type TEXT NOT NULL DEFAULT 'custom'
  CHECK (type IN ('practice_time', 'accuracy', 'repertoire', 'custom'));
ALTER TABLE goals ADD COLUMN target_value REAL;
ALTER TABLE goals ADD COLUMN current_value REAL NOT NULL DEFAULT 0;
