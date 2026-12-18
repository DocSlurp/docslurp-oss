-- Runs failed on policy whose workflow cancel has not been confirmed (control_state 'cancel_requested' on a failed
-- run): the API's spend sweep retries their cancel, oldest attempt first. Without this partial index that read filters
-- every failed run on each sweep; with it, it reads only the few parked rows.
--
-- Built without CONCURRENTLY (migrations run in a transaction, as 0195). The predicate keeps it tiny, but the build
-- still scans project_runs under a SHARE lock that blocks run writes; lock_timeout fails fast rather than queueing
-- writers behind a long-open transaction, and a retried deploy finishes the build. On a large live table, prebuild
-- the same index before deploying, confirm it is valid (pg_index.indisvalid), and this migration then does nothing:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS project_runs_parked_cancel_idx ON project_runs (updated_at)
--     WHERE status = 'failed' AND control_state = 'cancel_requested';
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_runs_parked_cancel_idx ON project_runs (updated_at)
  WHERE status = 'failed' AND control_state = 'cancel_requested';
