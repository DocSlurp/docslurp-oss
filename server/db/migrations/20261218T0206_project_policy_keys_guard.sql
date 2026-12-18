-- A project's privacy mode and PII policy (projects.pipeline -> 'privacyMode' and -> 'piiPolicy') change only through
-- the explicit settings edit, which sets docslurp.pii_policy_edit to the project id for its transaction
-- (set_config(..., true)) after its readability and ranking checks. Every other writer of projects.pipeline (model
-- overrides, indexing mode, anything added later) keeps both keys byte for byte; one that would change either is
-- refused with SQLSTATE 23514 instead of silently narrowing a policy it cannot read (a newer build's detector or
-- action). The WHEN clause keeps updates that leave both keys alone out of PL/pgSQL, and the trigger fires only on
-- UPDATE OF pipeline. Inserts (new projects, clones) are not checked. An operator backfill that must change these keys
-- sets the same setting for the project in its transaction.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION docslurp_guard_project_policy_keys() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('docslurp.pii_policy_edit', true), '') IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'Project % privacy or PII policy changed outside a policy edit', NEW.id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER projects_policy_keys_guard BEFORE UPDATE OF pipeline ON projects
FOR EACH ROW WHEN (
  OLD.pipeline -> 'piiPolicy' IS DISTINCT FROM NEW.pipeline -> 'piiPolicy'
  OR OLD.pipeline -> 'privacyMode' IS DISTINCT FROM NEW.pipeline -> 'privacyMode'
)
EXECUTE FUNCTION docslurp_guard_project_policy_keys();
