-- Fences for a run's stage writes (with 20261217T2101: a stage output's URI grants file access through
-- document_artifact_refs, so a write that lands after its attempt was superseded can serve a file it should not).
--
-- - document_run_stage_states.attempt_token: the attempt that started the document stage. The worker's
--   startDocumentStage writes a fresh token and refuses to reopen a completed stage unless the caller reruns that
--   completion on purpose and names the token it read (compare-and-set). completeDocumentStage and failDocumentStage write
--   only a stage row that is still processing with their own token: a delayed attempt (a Temporal retry of the same
--   execution, so the generation and liveness checks pass) writes nothing. Nullable, no default: a catalog-only change.
--   Rows written by an earlier release have no token; a caller with no token still matches them.
-- - docslurp_execution_run(run, generation): the run id, after taking the run row FOR KEY SHARE and checking that the
--   caller's execution generation is the run's (SQLSTATE DS001 otherwise, as write_run_artifacts raises). Wrapped around the
--   run id given to migration 0205's liveness checks (docslurp_assert_run_live, docslurp_assert_stage_write), it makes them
--   read the run after the lock and only for the run's own execution: run-stage writes of a superseded execution are refused.
-- - project_runs_transition_lock: an update that ends or cancels a run (status to completed, failed, cancelled or blocked;
--   control_state to cancelled, cancel_requested or dead-letter) or rotates its execution generation takes the run row
--   FOR UPDATE before it writes. A plain UPDATE takes FOR NO KEY UPDATE, which does not conflict with the FOR KEY SHARE
--   the stage-write guards take, so a stage write could read the run as live and commit after the transition. FOR UPDATE
--   conflicts with FOR KEY SHARE: the transition waits for stage writes already in flight, and a stage write that comes
--   later waits for the transition, then reads it and is refused. One trigger covers every writer (the worker, the API and
--   an operator's SQL). Such updates are rare; ordinary checkpoints do not fire it (WHEN clause).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE document_run_stage_states ADD COLUMN IF NOT EXISTS attempt_token text;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION docslurp_execution_run(p_run_id text, p_execution_generation text) RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  PERFORM 1 FROM project_runs r
  WHERE r.id = p_run_id AND r.execution_generation IS NOT DISTINCT FROM p_execution_generation
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Run % execution ownership does not match', p_run_id USING ERRCODE = 'DS001';
  END IF;
  RETURN p_run_id;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lock_project_run_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- The row is already locked FOR NO KEY UPDATE by this update; this strengthens it to FOR UPDATE before the write.
  PERFORM 1 FROM project_runs WHERE id = OLD.id FOR UPDATE;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_transition_lock
BEFORE UPDATE ON project_runs
FOR EACH ROW
WHEN (
  (NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('completed', 'failed', 'cancelled', 'blocked'))
  OR (NEW.control_state IS DISTINCT FROM OLD.control_state AND NEW.control_state IN ('cancelled', 'cancel_requested', 'dead-letter'))
  OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation
)
EXECUTE FUNCTION lock_project_run_transition();
