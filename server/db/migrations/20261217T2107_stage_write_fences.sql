-- Fences for a run's stage writes (with 20261217T2101: a stage output's URI grants file access through
-- document_artifact_refs, so a write that lands after its attempt was superseded can serve a file it should not).
--
-- - document_run_stage_states.attempt_token: the attempt that started the document stage, written by the worker's
--   startDocumentStage as '<activity>|<attempt, 10 digits>|<uuid>' (the Temporal activity and its attempt number). A start
--   takes the stage over only by compare-and-set: never a completed stage (unless the caller reruns that completion on
--   purpose and names the token it read), and never a row a later attempt of the same activity holds, so a delayed
--   attempt cannot take a stage from a live retry. completeDocumentStage and failDocumentStage write only a stage row that
--   is still processing with their own token: a delayed attempt (a Temporal retry of the same execution, so the generation
--   and liveness checks pass) writes nothing. Nullable, no default: a catalog-only change. Rows written by an earlier
--   release have no token; a caller with no token still matches them.
-- - docslurp_attempt_slots(run, slots, attempts): the per-document file slots a checkpoint may write. A slot
--   '<document>:...' of a document the caller holds an attempt for (attempts: document -> token) stays only while a stage
--   row of that document still carries that token; the others are returned as dropped. Called after the checkpoint locks
--   the run row (and before write_run_artifacts), so a stale attempt's late checkpoint cannot put its document files back
--   over a later attempt's (a redacted file replaced by the unredacted one it superseded). Other slots pass unchanged
--   (the execution generation fences them).
-- - docslurp_execution_run(run, generation): the run id, after taking the run row FOR NO KEY UPDATE and checking that the
--   caller's execution generation is the run's (SQLSTATE DS001 otherwise, as write_run_artifacts raises). Wrapped around the
--   run id given to migration 0205's liveness checks (docslurp_assert_run_live, docslurp_assert_stage_write), it makes them
--   read the run after the lock and only for the run's own execution: run-stage writes of a superseded execution are refused.
--   FOR NO KEY UPDATE, the lock the caller's later run-row update takes anyway: a weaker lock upgraded later in the same
--   transaction deadlocks against a transition waiting for FOR UPDATE (below).
-- - project_runs_transition_lock: an update that ends or cancels a run (status to anything but queued or processing;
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
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Run % execution ownership does not match', p_run_id USING ERRCODE = 'DS001';
  END IF;
  RETURN p_run_id;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION docslurp_attempt_slots(p_run_id text, p_slots jsonb, p_attempts jsonb)
RETURNS TABLE (slots jsonb, dropped text[])
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  -- VOLATILE: this query reads the stage rows as committed now (after the caller's run lock), not at the statement's start.
  RETURN QUERY
  SELECT coalesce(jsonb_object_agg(s.key, s.value) FILTER (WHERE s.held), '{}'::jsonb),
         coalesce(array_agg(s.key ORDER BY s.key) FILTER (WHERE NOT s.held), '{}'::text[])
  FROM (
    SELECT slot.key, slot.value,
      (strpos(slot.key, ':') <= 1 OR NOT coalesce(p_attempts ? split_part(slot.key, ':', 1), false) OR EXISTS (
        SELECT 1 FROM document_run_stage_states st
        WHERE st.run_id = p_run_id AND st.document_id = split_part(slot.key, ':', 1)
          AND st.attempt_token = p_attempts ->> split_part(slot.key, ':', 1)
      )) AS held
    FROM jsonb_each(CASE WHEN jsonb_typeof(p_slots) = 'object' THEN p_slots ELSE '{}'::jsonb END) AS slot(key, value)
  ) s;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lock_project_run_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Before the update writes (a BEFORE trigger runs before the row is locked for the update): FOR UPDATE, which waits for
  -- every FOR KEY SHARE stage-write guard in flight, and which a later guard waits for.
  PERFORM 1 FROM project_runs WHERE id = OLD.id FOR UPDATE;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_transition_lock
BEFORE UPDATE ON project_runs
FOR EACH ROW
WHEN (
  (NEW.status IS DISTINCT FROM OLD.status AND (NEW.status IS NULL OR NEW.status NOT IN ('queued', 'processing')))
  OR (NEW.control_state IS DISTINCT FROM OLD.control_state AND NEW.control_state IN ('cancelled', 'cancel_requested', 'dead-letter'))
  OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation
)
EXECUTE FUNCTION lock_project_run_transition();
