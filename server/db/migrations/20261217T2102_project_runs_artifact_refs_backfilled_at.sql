-- project_runs.artifact_refs_backfilled_at: when a run's file references (document_artifact_refs) are complete.
-- Runs created from now on are complete from the start (the default; the write path in the previous file records
-- every slot they get). Runs that existed before stay null until the online backfill job
-- (server/db/artifact-refs-backfill.mjs) has recorded their slots and stage outputs in small batches and marks them;
-- until then the file proxy also reads such a run's own slots, and document cleanup keeps shared files as before.
--
-- Catalog-only changes (no default is written to existing rows; the column default applies to new rows only): two
-- short ACCESS EXCLUSIVE locks on project_runs, bounded by lock_timeout.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE project_runs ADD COLUMN IF NOT EXISTS artifact_refs_backfilled_at timestamptz;
--> statement-breakpoint
ALTER TABLE project_runs ALTER COLUMN artifact_refs_backfilled_at SET DEFAULT now();
