-- Extract runs keep their files under their storage prefix (`extracts/<org>/<extract>`): the file proxy resolves the
-- run an `extracts/` key names by that prefix. Small (extract runs only); on a large live table prebuild it with
-- CREATE INDEX CONCURRENTLY and verify it is valid before running the transactional migration.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_runs_storage_prefix_idx ON project_runs (storage_prefix) WHERE storage_prefix IS NOT NULL;
