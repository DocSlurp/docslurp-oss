-- Zip exports (worker/src/exports/build-document-export.ts) list each document's tags, so the worker role
-- reads document_tags by document_id and tag. Production logged "permission denied for table document_tags"
-- on every export. Column-limited: no user_id, no writes. Live roles work at commit; reconciliation
-- (server/db/roles.mjs WORKER_TABLES) re-grants the same after migrate.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    GRANT SELECT (document_id, tag) ON public.document_tags TO docslurp_worker;
  END IF;
END $$;
