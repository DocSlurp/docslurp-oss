-- A run's stage and document writers (worker run-ledger: startRunStage, startDocumentStage, completeDocumentStage)
-- call this inside the statements they already send, so a workflow still running after its run ended (failed,
-- completed or cancelled, or with control_state cancelled or dead-letter) cannot revive or publish its documents. A
-- run still processing with a cancel requested is not refused: a user's cancel lets documents already in flight finish
-- (and bills them once). A run refused on policy is failed first, so it is refused here whatever its control state. It
-- raises SQLSTATE 55000, which the worker reads as a stale execution. One primary-key read of the run row.
-- CREATE OR REPLACE FUNCTION takes no table lock.
CREATE OR REPLACE FUNCTION docslurp_assert_run_live(p_run_id text) RETURNS integer LANGUAGE plpgsql VOLATILE AS $$
DECLARE run_status text; run_control text;
BEGIN
  SELECT status, control_state INTO run_status, run_control FROM project_runs WHERE id = p_run_id;
  IF NOT FOUND OR run_status IN ('failed', 'completed', 'cancelled')
    OR coalesce(run_control, '') IN ('cancelled', 'dead-letter') THEN
    RAISE EXCEPTION 'Run % is no longer running; its execution is stale', p_run_id USING ERRCODE = '55000';
  END IF;
  RETURN 1;
END
$$;
