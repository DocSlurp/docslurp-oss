-- settle_page_read_charge() is SECURITY INVOKER, so the worker's own page-read inserts upsert
-- completion_paid_page_reads (20261206T0200). Live roles work at commit; reconciliation
-- re-grants the same after migrate.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    GRANT SELECT, INSERT, UPDATE ON public.completion_paid_page_reads TO docslurp_worker;
  END IF;
END $$;
