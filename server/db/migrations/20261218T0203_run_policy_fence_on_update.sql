-- The run policy fence (0180) checked inserts only: a retry rewrote a run's pipeline, and resume or recover moved a run
-- back to queued, without it. It now also checks an update that changes the pipeline or moves the run into queued or
-- processing. Inserts lock the project row as before. An update reads it without a lock: the run row already exists,
-- so a policy publication, which refuses to tighten a project that holds runs, cannot race it, and the worker's status
-- updates take no new lock on projects.
CREATE OR REPLACE FUNCTION docslurp_check_run_policy_admission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE required_policy jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.pipeline IS NOT DISTINCT FROM OLD.pipeline
       AND (NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('queued', 'processing')) THEN
      RETURN NEW;
    END IF;
    SELECT pipeline INTO required_policy FROM projects WHERE id=NEW.project_id AND org_id=NEW.org_id;
  ELSE
    SELECT pipeline INTO required_policy FROM projects WHERE id=NEW.project_id AND org_id=NEW.org_id FOR UPDATE;
  END IF;
  IF NOT FOUND OR docslurp_pipeline_policy_covers(NEW.pipeline, required_policy) IS NOT TRUE THEN
    RAISE EXCEPTION 'Run policy no longer satisfies the project policy; reload before retrying' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_policy_admission BEFORE INSERT OR UPDATE OF pipeline, status ON project_runs
FOR EACH ROW EXECUTE FUNCTION docslurp_check_run_policy_admission();
