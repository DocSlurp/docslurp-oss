-- A run's stage and document writers (worker run-ledger: startRunStage, startDocumentStage, completeDocumentStage)
-- call docslurp_assert_stage_write inside the statements they already send, so a workflow still running after its run
-- ended cannot start, revive or publish anything. It raises SQLSTATE 55000, which the worker reads as a stale execution.
-- Refused, for every write: a run that is gone or not queued or processing (failed, completed, cancelled, or blocked:
-- saved but never admitted), or whose control_state is cancelled or dead-letter (a run refused on policy is failed first, so it is refused whatever its control state), and a document
-- that was cancelled. Refused while a cancel is requested: starting a run or document stage, and completing a document
-- stage that was not already in flight. A user's cancel lets the stages already in flight finish (billed once); nothing
-- new starts. docslurp_assert_run_live is the run-only check. Primary-key reads only. CREATE OR REPLACE FUNCTION takes
-- no table lock.
CREATE OR REPLACE FUNCTION docslurp_assert_run_live(p_run_id text) RETURNS integer LANGUAGE plpgsql VOLATILE AS $$
DECLARE run_status text; run_control text;
BEGIN
  SELECT status, control_state INTO run_status, run_control FROM project_runs WHERE id = p_run_id;
  IF NOT FOUND OR run_status IS NULL OR run_status NOT IN ('queued', 'processing')
    OR coalesce(run_control, '') IN ('cancelled', 'dead-letter') THEN
    RAISE EXCEPTION 'Run % is no longer running; its execution is stale', p_run_id USING ERRCODE = '55000';
  END IF;
  RETURN 1;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION docslurp_assert_stage_write(
  p_run_id text, p_starting boolean, p_document_id text DEFAULT NULL, p_stage text DEFAULT NULL
) RETURNS integer LANGUAGE plpgsql VOLATILE AS $$
DECLARE run_status text; run_control text; document_status text;
BEGIN
  SELECT status, control_state INTO run_status, run_control FROM project_runs WHERE id = p_run_id;
  IF NOT FOUND OR run_status IS NULL OR run_status NOT IN ('queued', 'processing')
    OR coalesce(run_control, '') IN ('cancelled', 'dead-letter') THEN
    RAISE EXCEPTION 'Run % is no longer running; its execution is stale', p_run_id USING ERRCODE = '55000';
  END IF;
  IF p_document_id IS NOT NULL THEN
    SELECT status INTO document_status FROM documents WHERE id = p_document_id;
    IF document_status = 'cancelled' THEN
      RAISE EXCEPTION 'Run % document % was cancelled: it is no longer running; its execution is stale', p_run_id, p_document_id
        USING ERRCODE = '55000';
    END IF;
  END IF;
  IF run_control = 'cancel_requested' AND (p_starting OR p_document_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM document_run_stage_states
    WHERE run_id = p_run_id AND document_id = p_document_id AND stage_name = p_stage AND status = 'processing'
  )) THEN
    RAISE EXCEPTION 'Run % has a cancel requested: it is no longer running; its execution is stale', p_run_id USING ERRCODE = '55000';
  END IF;
  RETURN 1;
END
$$;
