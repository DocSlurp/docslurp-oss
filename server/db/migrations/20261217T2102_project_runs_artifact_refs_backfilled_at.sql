-- project_runs.artifact_refs_backfilled_at: when a run's file references (document_artifact_refs) are complete.
-- Runs created from now on are complete from the start (the default; the write path in the previous file records
-- every slot they get). Runs that existed before stay null until the online backfill job
-- (server/db/artifact-refs-backfill.mjs) has recorded their slots and stage outputs in small batches and marks them;
-- the file proxy reads references only while no run is left unmarked (and DOCSLURP_FILE_PROXY_ARTIFACT_REFS is on).
--
-- Catalog-only changes (no default is written to existing rows; the column default applies to new rows only): two
-- short ACCESS EXCLUSIVE locks on project_runs, bounded by lock_timeout.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE project_runs ADD COLUMN IF NOT EXISTS artifact_refs_backfilled_at timestamptz;
--> statement-breakpoint
ALTER TABLE project_runs ALTER COLUMN artifact_refs_backfilled_at SET DEFAULT now();
