-- Flat per-option page pricing backstop (worker pipeline/option-page-class.ts, docs/billing/option-page-pricing.md). A run
-- pinned to an option class (project_runs.artifacts 'run:page-billing-option-class' = fast | ocr | rich) is charged only by
-- workers that stamp metadata.optionClass on every page charge. A worker of an earlier release (a rollback, or a stale machine
-- picking up an activity) would price such a run's pages by their reader; its page charge is refused with DS001, so its
-- activity fails and a current worker retries it. No-op until a run carries the pin, so the previous release keeps working
-- against this schema. The same switch as 0185 turns it off: ALTER DATABASE <db> SET docslurp.page_rules_guard = 'off'.
--
-- Everything else in the function is 20261126T0327's definition, unchanged. CREATE OR REPLACE: idempotent.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION settle_page_read_charge() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page text;
  v_other numeric;
  v_rules text;
  v_rules_n int;
  v_pin text;
BEGIN
  IF coalesce(NEW.metadata ->> 'unitCharge', 'false') <> 'true' OR NEW.run_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- Option-class backstop: a page charge without metadata.optionClass on a run pinned to an option class comes from a
  -- worker that predates flat per-option pricing, which would price the page by its reader. Refused; the activity fails
  -- and a current worker retries it. Same rollback switch as 0185.
  IF NEW.metric IN ('ingest-page-ocr', 'ingest-page-rich', 'ingest-page-fast') AND NEW.metadata ->> 'optionClass' IS NULL
     AND coalesce(current_setting('docslurp.page_rules_guard', true), '') <> 'off' THEN
    SELECT r.artifacts ->> 'run:page-billing-option-class' INTO v_pin FROM public.project_runs r WHERE r.id = NEW.run_id;
    IF v_pin IN ('fast', 'ocr', 'rich') THEN
      RAISE EXCEPTION 'docslurp page billing rules mismatch: run % bills every page at its option class and this worker predates that rule', NEW.run_id
        USING ERRCODE = 'DS001',
          HINT = 'An older worker is charging a run started under flat per-option pricing. Roll workers forward; before a worker rollback, set DOCSLURP_OPTION_PAGE_PRICING=off on current workers and let pinned runs finish, or set docslurp.page_rules_guard = off (docs/billing/option-page-pricing.md).';
    END IF;
  END IF;
  IF NEW.metric = 'ingest-page-ocr' AND NEW.id LIKE 'ocr:%' THEN
    v_page := substr(NEW.id, 5);
    PERFORM 1 FROM public.project_runs r WHERE r.id = NEW.run_id FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM public.usage_events e WHERE e.id = 'rich:' || v_page AND e.run_id = NEW.run_id) THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.metric = 'ingest-page-rich' AND NEW.id LIKE 'rich:%' AND NEW.id NOT LIKE '%:unit:%' THEN
    v_page := substr(NEW.id, 6);
    PERFORM 1 FROM public.project_runs r WHERE r.id = NEW.run_id FOR NO KEY UPDATE;
    SELECT e.cost_cents INTO v_other FROM public.usage_events e
    WHERE e.id = 'ocr:' || v_page AND e.run_id = NEW.run_id;
    IF FOUND THEN
      NEW.cost_cents := greatest(0, NEW.cost_cents - coalesce(v_other, 0));
      NEW.metadata := NEW.metadata || jsonb_build_object('upgradeOf', 'ocr:' || v_page, 'upgradeFrom', 'ocr');
    END IF;
    RETURN NEW;
  END IF;
  -- The backstop can be turned off for a worker rollback: ALTER DATABASE <db> SET docslurp.page_rules_guard = 'off'.
  IF NEW.metric = 'ingest-page-fast' AND coalesce(current_setting('docslurp.page_rules_guard', true), '') <> 'off' THEN
    v_rules := NEW.metadata ->> 'pageRules';
    v_rules_n := CASE WHEN v_rules ~ '^[0-9]{1,4}$' THEN v_rules::int ELSE 0 END;
    IF v_rules_n < 2
       AND EXISTS (SELECT 1 FROM public.usage_events e WHERE e.run_id = NEW.run_id AND e.metric = 'ingest-page-ocr') THEN
      RAISE EXCEPTION 'docslurp page billing rules mismatch: run % has OCR page charges and this worker predates the OCR page class', NEW.run_id
        USING ERRCODE = 'DS001',
          HINT = 'An older worker is settling a run started under the OCR page class. Roll workers forward; before a worker rollback, set docslurp.page_rules_guard = off (docs/extraction/ocr.md, rollout and rollback).';
    END IF;
    -- perDocument: a run billed Fast per document. An older worker's run-wide Fast charge would bill those pages again. The
    -- run row lock first (as the read branches above take it): a per-document charge still in flight holds it (its usage
    -- statement's spent_cents update, 0056) until it commits, so this check sees it.
    IF v_rules_n < 3 THEN
      PERFORM 1 FROM public.project_runs r WHERE r.id = NEW.run_id FOR NO KEY UPDATE;
    END IF;
    IF v_rules_n < 3
       AND EXISTS (SELECT 1 FROM public.usage_events e WHERE e.run_id = NEW.run_id AND e.metric = 'ingest-page-fast'
         AND e.metadata ->> 'perDocument' = 'true') THEN
      RAISE EXCEPTION 'docslurp page billing rules mismatch: run % bills Fast per document and this worker predates that rule', NEW.run_id
        USING ERRCODE = 'DS001',
          HINT = 'An older worker is completing a run started under the per-document Fast rule. Roll workers forward; before a worker rollback, set DOCSLURP_FAST_PER_DOCUMENT=off on current workers and let per-document runs finish (docs/extraction/ocr.md, rollout and rollback).';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
