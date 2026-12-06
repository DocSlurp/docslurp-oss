-- A page read after its document's completion charge paid it (flat per-option pricing, docs/billing/option-page-pricing.md).
-- Under the per-document Fast rule a document's unread pages are charged when it completes (`fast:<run>:<document>`, priced
-- at the run's option class); a read of one of those pages later in the same run (index-before-enrich: the document is
-- searchable, then an enrichment stage reads the page) inserted its own `ocr:`/`rich:<run>:<document>:<page>` charge at the
-- full class price, so the page paid twice. This settles such a read against the completion charge, as 0185 settles a
-- Rich read against an OCR read: it owes only the difference between its price and the completion charge's price per page
-- (cost_cents / metadata.pages), which is 0 when both are the option class.
--
-- When: the read and the completion charge both carry metadata.optionClass (a pinned run; per-read runs are unchanged), the
-- completion charge is that document's own per-document charge in the same run and organization, no read of the page was
-- charged before it (an earlier read is covered by the existing branches), and the page is one the completion charge
-- counted (1..least(page_count, billing_pages)). The read records `upgradeOf`/`paidBy` (the completion charge's id),
-- `upgradeFrom` 'fast' and `paidByCents` (the per-page price it was credited). A later Rich read of a page whose OCR read
-- was settled that way is credited the OCR charge plus `paidByCents`, so the page still pays its dearest class once.
-- The trigger drops `paidBy`/`paidByCents` a writer supplies itself: only this function sets them.
--
-- The run-wide charge (`fast:<run>`, runs not on the per-document rule) is written when the run completes, after every
-- stage, so no read of the run follows it; it is not considered.
--
-- Compatible with the running release: it writes the same ids, metrics and metadata, and a read it settles to 0 is one that
-- release counts as uncharged in the org's vision budget (stricter), until the worker that releases it rolls out.
-- Everything else in the function is 20261205T1900's definition, unchanged. CREATE OR REPLACE: idempotent.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
-- The id of the per-document completion charge that already paid the page a first read (`ocr:`/`rich:<run>:<document>:<page>`,
-- no earlier read of the page) is charging, or null. Both rows carry metadata.optionClass; the completion charge is the
-- document's own in the same run and organization, counted pages (metadata.pages > 0), and the page is one it counted.
-- Lookups by primary key. Called by settle_page_read_charge with the run row locked.
CREATE OR REPLACE FUNCTION page_read_completion_charge(p_read public.usage_events) RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_doc text;
  v_page_text text;
  v_page int;
  v_prefix text;
  v_fast public.usage_events;
  v_bound bigint;
BEGIN
  IF p_read.metadata ->> 'optionClass' IS NULL OR p_read.org_id IS NULL THEN
    RETURN NULL;
  END IF;
  v_doc := p_read.metadata ->> 'documentId';
  v_page_text := p_read.metadata ->> 'pageNumber';
  IF v_doc IS NULL OR v_page_text IS NULL OR v_page_text !~ '^[0-9]{1,9}$' THEN
    RETURN NULL;
  END IF;
  v_page := v_page_text::int;
  v_prefix := CASE p_read.metric WHEN 'ingest-page-ocr' THEN 'ocr:' WHEN 'ingest-page-rich' THEN 'rich:' END;
  -- The charge's id names the same run, document and page its metadata does.
  IF v_prefix IS NULL OR p_read.id <> v_prefix || p_read.run_id || ':' || v_doc || ':' || v_page THEN
    RETURN NULL;
  END IF;
  SELECT e.* INTO v_fast FROM public.usage_events e
  WHERE e.id = 'fast:' || p_read.run_id || ':' || v_doc
    AND e.run_id = p_read.run_id AND e.org_id = p_read.org_id AND e.metric = 'ingest-page-fast';
  IF NOT FOUND OR v_fast.metadata ->> 'perDocument' IS DISTINCT FROM 'true' OR v_fast.metadata ->> 'optionClass' IS NULL
     OR v_fast.metadata ->> 'documentId' IS DISTINCT FROM v_doc
     OR coalesce(v_fast.metadata ->> 'pages', '') !~ '^[0-9]{1,9}$' OR (v_fast.metadata ->> 'pages')::bigint <= 0
     OR v_fast.cost_cents IS NULL OR v_fast.cost_cents < 0 THEN
    RETURN NULL;
  END IF;
  -- A page the completion charge counted: inside the document's pages (its page_count, and its measured billing pages when
  -- fewer). A page a read had charged before completion has its own read row and never reaches this function.
  SELECT least(coalesce(d.page_count, 0), coalesce(d.billing_pages, d.page_count, 0)) INTO v_bound FROM public.documents d
  WHERE d.id = v_doc AND d.run_id = p_read.run_id AND d.org_id = p_read.org_id;
  IF NOT FOUND OR v_page < 1 OR v_page > v_bound THEN
    RETURN NULL;
  END IF;
  RETURN v_fast.id;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION settle_page_read_charge() RETURNS trigger
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page text;
  v_other numeric;
  v_other_meta jsonb;
  v_rules text;
  v_rules_n int;
  v_pin text;
  v_paid_id text;
  v_paid_cents numeric;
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
  IF NEW.metric IN ('ingest-page-ocr', 'ingest-page-rich') AND NEW.metadata ?| ARRAY['paidBy', 'paidByCents'] THEN
    NEW.metadata := NEW.metadata - 'paidBy' - 'paidByCents';
  END IF;
  IF NEW.metric = 'ingest-page-ocr' AND NEW.id LIKE 'ocr:%' THEN
    v_page := substr(NEW.id, 5);
    PERFORM 1 FROM public.project_runs r WHERE r.id = NEW.run_id FOR NO KEY UPDATE;
    IF EXISTS (SELECT 1 FROM public.usage_events e WHERE e.id = 'rich:' || v_page AND e.run_id = NEW.run_id) THEN
      RETURN NULL;
    END IF;
    v_paid_id := public.page_read_completion_charge(NEW);
    IF v_paid_id IS NOT NULL THEN
      SELECT e.cost_cents / (e.metadata ->> 'pages')::numeric INTO v_paid_cents FROM public.usage_events e WHERE e.id = v_paid_id;
      NEW.cost_cents := greatest(0, NEW.cost_cents - v_paid_cents);
      NEW.metadata := NEW.metadata || jsonb_build_object('upgradeOf', v_paid_id, 'upgradeFrom', 'fast', 'paidBy', v_paid_id, 'paidByCents', v_paid_cents);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.metric = 'ingest-page-rich' AND NEW.id LIKE 'rich:%' AND NEW.id NOT LIKE '%:unit:%' THEN
    v_page := substr(NEW.id, 6);
    PERFORM 1 FROM public.project_runs r WHERE r.id = NEW.run_id FOR NO KEY UPDATE;
    SELECT e.cost_cents, e.metadata INTO v_other, v_other_meta FROM public.usage_events e
    WHERE e.id = 'ocr:' || v_page AND e.run_id = NEW.run_id;
    IF FOUND THEN
      -- An OCR read the completion charge paid (paidByCents, set only above) cost the page that much more.
      IF NEW.metadata ->> 'optionClass' IS NOT NULL AND v_other_meta ->> 'optionClass' IS NOT NULL
         AND v_other_meta ->> 'paidBy' LIKE 'fast:%' AND (v_other_meta ->> 'paidByCents') ~ '^[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$' THEN
        v_other := coalesce(v_other, 0) + (v_other_meta ->> 'paidByCents')::numeric;
        NEW.metadata := NEW.metadata || jsonb_build_object('paidBy', v_other_meta ->> 'paidBy');
      END IF;
      NEW.cost_cents := greatest(0, NEW.cost_cents - coalesce(v_other, 0));
      NEW.metadata := NEW.metadata || jsonb_build_object('upgradeOf', 'ocr:' || v_page, 'upgradeFrom', 'ocr');
      RETURN NEW;
    END IF;
    v_paid_id := public.page_read_completion_charge(NEW);
    IF v_paid_id IS NOT NULL THEN
      SELECT e.cost_cents / (e.metadata ->> 'pages')::numeric INTO v_paid_cents FROM public.usage_events e WHERE e.id = v_paid_id;
      NEW.cost_cents := greatest(0, NEW.cost_cents - v_paid_cents);
      NEW.metadata := NEW.metadata || jsonb_build_object('upgradeOf', v_paid_id, 'upgradeFrom', 'fast', 'paidBy', v_paid_id, 'paidByCents', v_paid_cents);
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
