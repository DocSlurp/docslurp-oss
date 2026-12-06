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
-- charged before it (an earlier read is covered by the existing branches), the page is inside the document's pages, and the
-- completion charge has a page left: it pays at most metadata.pages later reads (completion_paid_page_reads counts them),
-- so a count that left some pages out (a full-index run's stamped pages, billing_pages below page_count) never pays more
-- reads than it charged pages. The read records `paidBy` (the completion charge's id), `upgradeFrom` 'fast' and
-- `paidByCents` (the per-page price it was credited). No `upgradeOf`: usage readers take that to mean the named charge was
-- replaced, and a completion charge covers the document's other pages too. A later Rich read of a page whose OCR read was
-- settled that way is credited the OCR charge plus the completion charge's price per page, so the page still pays its dearest class once. The
-- trigger drops `paidBy`/`paidByCents` a writer supplies itself: only this function sets them.
--
-- The run-wide charge (`fast:<run>`, runs not on the per-document rule) is written when the run completes, after every
-- stage, so no read of the run follows it; it is not considered.
--
-- Compatible with the running release: it writes the same ids and metrics, adds a table only this trigger uses, and a read it settles to 0 is one that
-- release counts as uncharged in the org's vision budget (stricter), until the worker that releases it rolls out.
-- Everything else in the function is 20261205T1900's definition, unchanged. CREATE OR REPLACE: idempotent.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
-- How many of a per-document completion charge's pages later reads have claimed (page_read_completion_charge): never more
-- than the charge counted (metadata.pages), so its pages can pay at most that many reads. Written only by the settlement
-- trigger, inside the read's insert, under the run row lock; a retried read whose id already exists claims nothing.
CREATE TABLE IF NOT EXISTS completion_paid_page_reads (
  -- The completion charge's id: fast:<run>:<document>.
  charge_id text PRIMARY KEY,
  run_id text NOT NULL REFERENCES project_runs(id) ON DELETE CASCADE,
  pages_claimed integer NOT NULL DEFAULT 0 CHECK (pages_claimed >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS completion_paid_page_reads_run_idx ON completion_paid_page_reads (run_id);
--> statement-breakpoint
-- The per-document completion charge that already paid the page a first read (`ocr:`/`rich:<run>:<document>:<page>`, no
-- earlier read of the page) is charging: its id and price per page (cost_cents / metadata.pages), or nulls. Both rows carry
-- metadata.optionClass; the completion charge is the document's own in the same run and organization and counted pages;
-- the page is inside the document's pages; and the charge has a page left to claim (completion_paid_page_reads), which this
-- claims. A read whose id already exists (a retry, about to conflict) claims nothing. Lookups by primary key. Called by
-- settle_page_read_charge with the run row locked.
CREATE OR REPLACE FUNCTION page_read_completion_charge(p_read public.usage_events, OUT charge_id text, OUT page_cents numeric)
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_doc text;
  v_page_text text;
  v_page int;
  v_prefix text;
  v_fast public.usage_events;
  v_pages bigint;
  v_bound bigint;
BEGIN
  IF p_read.metadata ->> 'optionClass' IS NULL OR p_read.org_id IS NULL THEN
    RETURN;
  END IF;
  v_doc := p_read.metadata ->> 'documentId';
  v_page_text := p_read.metadata ->> 'pageNumber';
  IF v_doc IS NULL OR v_page_text IS NULL OR v_page_text !~ '^[0-9]{1,9}$' THEN
    RETURN;
  END IF;
  v_page := v_page_text::int;
  v_prefix := CASE p_read.metric WHEN 'ingest-page-ocr' THEN 'ocr:' WHEN 'ingest-page-rich' THEN 'rich:' END;
  -- The charge's id names the same run, document and page its metadata does.
  IF v_prefix IS NULL OR p_read.id <> v_prefix || p_read.run_id || ':' || v_doc || ':' || v_page THEN
    RETURN;
  END IF;
  -- A retried read: the insert will conflict and change nothing, so it claims nothing either.
  IF EXISTS (SELECT 1 FROM public.usage_events e WHERE e.id = p_read.id) THEN
    RETURN;
  END IF;
  SELECT e.* INTO v_fast FROM public.usage_events e
  WHERE e.id = 'fast:' || p_read.run_id || ':' || v_doc
    AND e.run_id = p_read.run_id AND e.org_id = p_read.org_id AND e.metric = 'ingest-page-fast';
  IF NOT FOUND OR v_fast.metadata ->> 'perDocument' IS DISTINCT FROM 'true' OR v_fast.metadata ->> 'optionClass' IS NULL
     OR v_fast.metadata ->> 'documentId' IS DISTINCT FROM v_doc
     OR coalesce(v_fast.metadata ->> 'pages', '') !~ '^[0-9]{1,9}$' OR v_fast.cost_cents IS NULL OR v_fast.cost_cents < 0 THEN
    RETURN;
  END IF;
  v_pages := (v_fast.metadata ->> 'pages')::bigint;
  IF v_pages <= 0 THEN
    RETURN;
  END IF;
  -- Inside the document's pages (page_count, else its measured billing pages). A page a read charged before completion has
  -- its own read row and never reaches this function.
  SELECT coalesce(d.page_count, d.billing_pages, 0) INTO v_bound FROM public.documents d
  WHERE d.id = v_doc AND d.run_id = p_read.run_id AND d.org_id = p_read.org_id;
  IF NOT FOUND OR v_page < 1 OR v_page > v_bound THEN
    RETURN;
  END IF;
  -- Claim one of the charge's pages; none left: the read is charged as before.
  INSERT INTO public.completion_paid_page_reads AS c (charge_id, run_id, pages_claimed)
  VALUES (v_fast.id, p_read.run_id, 1)
  ON CONFLICT ON CONSTRAINT completion_paid_page_reads_pkey DO UPDATE SET pages_claimed = c.pages_claimed + 1
    WHERE c.pages_claimed < v_pages AND c.run_id = p_read.run_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  charge_id := v_fast.id;
  page_cents := v_fast.cost_cents / v_pages;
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
    SELECT p.charge_id, p.page_cents INTO v_paid_id, v_paid_cents FROM public.page_read_completion_charge(NEW) p;
    IF v_paid_id IS NOT NULL THEN
      NEW.cost_cents := greatest(0, NEW.cost_cents - v_paid_cents);
      NEW.metadata := NEW.metadata || jsonb_build_object('upgradeFrom', 'fast', 'paidBy', v_paid_id, 'paidByCents', v_paid_cents);
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.metric = 'ingest-page-rich' AND NEW.id LIKE 'rich:%' AND NEW.id NOT LIKE '%:unit:%' THEN
    v_page := substr(NEW.id, 6);
    PERFORM 1 FROM public.project_runs r WHERE r.id = NEW.run_id FOR NO KEY UPDATE;
    SELECT e.cost_cents, e.metadata INTO v_other, v_other_meta FROM public.usage_events e
    WHERE e.id = 'ocr:' || v_page AND e.run_id = NEW.run_id;
    IF FOUND THEN
      -- An OCR read the completion charge paid (paidBy, set only above, on a unit charge) also cost the page that charge's
      -- price per page, read again from the charge itself (same run, organization and document).
      IF NEW.metadata ->> 'optionClass' IS NOT NULL AND v_other_meta ->> 'optionClass' IS NOT NULL
         AND v_other_meta ->> 'unitCharge' = 'true'
         AND v_other_meta ->> 'paidBy' = 'fast:' || NEW.run_id || ':' || (v_other_meta ->> 'documentId') THEN
        SELECT e.cost_cents / (e.metadata ->> 'pages')::numeric INTO v_paid_cents FROM public.usage_events e
        WHERE e.id = v_other_meta ->> 'paidBy' AND e.run_id = NEW.run_id AND e.org_id = NEW.org_id AND e.metric = 'ingest-page-fast'
          AND e.metadata ->> 'perDocument' = 'true' AND e.metadata ->> 'documentId' = v_other_meta ->> 'documentId'
          AND (e.metadata ->> 'pages') ~ '^[1-9][0-9]{0,8}$' AND e.cost_cents >= 0;
        IF FOUND THEN
          v_other := coalesce(v_other, 0) + v_paid_cents;
          NEW.metadata := NEW.metadata || jsonb_build_object('paidBy', v_other_meta ->> 'paidBy');
        END IF;
      END IF;
      NEW.cost_cents := greatest(0, NEW.cost_cents - coalesce(v_other, 0));
      NEW.metadata := NEW.metadata || jsonb_build_object('upgradeOf', 'ocr:' || v_page, 'upgradeFrom', 'ocr');
      RETURN NEW;
    END IF;
    SELECT p.charge_id, p.page_cents INTO v_paid_id, v_paid_cents FROM public.page_read_completion_charge(NEW) p;
    IF v_paid_id IS NOT NULL THEN
      NEW.cost_cents := greatest(0, NEW.cost_cents - v_paid_cents);
      NEW.metadata := NEW.metadata || jsonb_build_object('upgradeFrom', 'fast', 'paidBy', v_paid_id, 'paidByCents', v_paid_cents);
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
