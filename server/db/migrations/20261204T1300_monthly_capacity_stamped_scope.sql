SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- Budget admission counts only usage stamped to the organization, including consumption of pending reservations.
CREATE OR REPLACE VIEW pending_monthly_capacity AS
SELECT r.id AS run_id, r.org_id, r.project_id,
 greatest(0, r.monthly_reservation_cents - coalesce((
   SELECT sum(u.cost_cents) FROM usage_attribution u
   WHERE u.source_run_id = r.id AND u.stamped_org_id = r.org_id
 ),0)) AS cents
FROM project_runs r WHERE r.status IN ('queued','processing');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION reserve_monthly_run_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org_cap numeric; project_cap numeric; org_used numeric; project_used numeric; demand numeric;
BEGIN
 IF NEW.status NOT IN ('queued','processing') THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' AND OLD.status IN ('queued','processing') AND OLD.monthly_reservation_cents=NEW.monthly_reservation_cents THEN RETURN NEW; END IF;
 IF NEW.monthly_reservation_cents IS NULL OR NEW.monthly_reservation_cents < 1 THEN RAISE EXCEPTION 'Invalid monthly capacity'; END IF;
 PERFORM pg_advisory_xact_lock(spend_admission_lock_key(NEW.org_id));
 SELECT monthly_budget_cents INTO org_cap FROM organizations WHERE id=NEW.org_id;
 SELECT monthly_budget_cents INTO project_cap FROM projects WHERE id=NEW.project_id AND org_id=NEW.org_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'Run billing scope mismatch'; END IF;
 -- Admission into an active status reads API-only capacity state, so a role without access to it (the worker) is still
 -- refused here with or without a cap (db-roles.test.ts). WHERE false keeps the privilege check and reads nothing.
 PERFORM 1 FROM pending_monthly_capacity WHERE false;
 IF org_cap IS NULL AND project_cap IS NULL THEN RETURN NEW; END IF;
 SELECT coalesce(sum(cost_cents),0), coalesce(sum(cost_cents) FILTER (WHERE project_id=NEW.project_id),0)
 INTO org_used, project_used FROM usage_attribution
 WHERE created_at>=date_trunc('month',now())
   AND stamped_org_id=NEW.org_id;
 SELECT org_used+coalesce(sum(cents),0),project_used+coalesce(sum(cents) FILTER (WHERE project_id=NEW.project_id),0)
 INTO org_used,project_used FROM pending_monthly_capacity WHERE org_id=NEW.org_id AND run_id<>NEW.id;
 SELECT greatest(0,NEW.monthly_reservation_cents-coalesce(sum(cost_cents),0)) INTO demand
 FROM usage_attribution WHERE source_run_id=NEW.id AND stamped_org_id=NEW.org_id;
 IF org_cap IS NOT NULL AND org_used+demand>org_cap THEN
   RAISE EXCEPTION 'Monthly organization capacity exhausted' USING ERRCODE='P4021';
 END IF;
 IF project_cap IS NOT NULL AND project_used+demand>project_cap THEN
   RAISE EXCEPTION 'Monthly project capacity exhausted' USING ERRCODE='P4022';
 END IF;
 RETURN NEW;
END $$;
