-- Queue chosen by the submitting server. A normal run, including all legacy
-- rows, has no dedicated queue. No backfill or index on the hot table.
ALTER TABLE project_runs ADD COLUMN IF NOT EXISTS loadtest_task_queue text;
