-- A project's privacy mode and PII policy (projects.pipeline -> 'privacyMode' and -> 'piiPolicy') change only through
-- the explicit settings edit, which sets docslurp.pii_policy_edit to the project id for its transaction
-- (set_config(..., true)) after its readability and ranking checks. Every other writer of projects.pipeline (model
-- overrides, indexing mode, anything added later) keeps both keys byte for byte; one that would change either is
-- refused with SQLSTATE 23514 instead of silently narrowing a policy it cannot read (a newer build's detector or
-- action). A pipeline that is not a JSON object (unreadable, read as the strictest settings) counts as a policy of its
-- own: any change into or out of one is a policy change. The setting names the row's existing id (an empty or unset
-- setting never matches, even a row whose id is empty), and a write that also changes the id is refused. The WHEN clause keeps updates that leave both keys alone out of PL/pgSQL, and the trigger
-- fires only on UPDATE OF pipeline. Inserts (new projects, clones) are not checked. An operator backfill that must change
-- these keys sets the same setting for the project in its transaction. Ship only after a release whose API sets the
-- setting is live and past its rollback window: an older API writes the whole pipeline on every save.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION docslurp_guard_project_policy_keys() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id
    OR nullif(current_setting('docslurp.pii_policy_edit', true), '') IS DISTINCT FROM OLD.id::text THEN
    RAISE EXCEPTION 'Project % privacy or PII policy changed outside a policy edit', OLD.id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER projects_policy_keys_guard BEFORE UPDATE OF pipeline ON projects
FOR EACH ROW WHEN (
  OLD.pipeline -> 'piiPolicy' IS DISTINCT FROM NEW.pipeline -> 'piiPolicy'
  OR OLD.pipeline -> 'privacyMode' IS DISTINCT FROM NEW.pipeline -> 'privacyMode'
  OR (OLD.pipeline IS DISTINCT FROM NEW.pipeline
    AND (jsonb_typeof(OLD.pipeline) IS DISTINCT FROM 'object' OR jsonb_typeof(NEW.pipeline) IS DISTINCT FROM 'object'))
)
EXECUTE FUNCTION docslurp_guard_project_policy_keys();
