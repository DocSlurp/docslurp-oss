-- The run policy fence (0180) checked inserts only: a retry rewrote a run's pipeline, and resume, recover or a spend
-- resume made a run runnable again, without it. Two update triggers now check the run against its project's policy:
-- one when the pipeline changes, one when the run moves to another project or organization or becomes runnable (status
-- queued or processing with no pause, cancel or dead-letter hold, entered by a status or control state change). Their
-- WHEN clauses keep every other update (progress flushes, terminal states) out of PL/pgSQL. Inserts and checked
-- updates lock the project row FOR SHARE (0180 took FOR UPDATE on insert): a policy change (UPDATE projects) still waits
-- for them, while concurrent run inserts and checks no longer queue behind each other or a share holder.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION docslurp_check_run_policy_admission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE required_policy jsonb;
BEGIN
  SELECT pipeline INTO required_policy FROM projects WHERE id=NEW.project_id AND org_id=NEW.org_id FOR SHARE;
  IF NOT FOUND OR docslurp_pipeline_policy_covers(NEW.pipeline, required_policy) IS NOT TRUE THEN
    RAISE EXCEPTION 'Run policy no longer satisfies the project policy; reload before retrying' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_policy_admission BEFORE INSERT ON project_runs
FOR EACH ROW EXECUTE FUNCTION docslurp_check_run_policy_admission();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_policy_admission_pipeline BEFORE UPDATE OF pipeline ON project_runs
FOR EACH ROW WHEN (NEW.pipeline IS DISTINCT FROM OLD.pipeline)
EXECUTE FUNCTION docslurp_check_run_policy_admission();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_policy_admission_runnable
BEFORE UPDATE OF status, control_state, project_id, org_id ON project_runs
FOR EACH ROW WHEN (
  NEW.project_id IS DISTINCT FROM OLD.project_id
  OR NEW.org_id IS DISTINCT FROM OLD.org_id
  OR (
    NEW.status IN ('queued', 'processing')
    AND coalesce(NEW.control_state, '') NOT IN ('paused', 'pause_requested', 'cancelled', 'cancel_requested', 'dead-letter')
    AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.control_state IS DISTINCT FROM OLD.control_state)
  )
)
EXECUTE FUNCTION docslurp_check_run_policy_admission();
