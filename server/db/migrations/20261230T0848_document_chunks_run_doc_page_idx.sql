-- Narrow page-level chunk readiness index for upload brief searchability and handle eligibility checks.
-- Live populated databases MUST prebuild this concurrently via `node server/db/run-brief-chunk-index.mjs`
-- before running migrations. Fresh/empty databases build it idempotently here.
DO $$
DECLARE
  idx_ok boolean;
  idx_exists boolean;
  chunks_populated boolean;
BEGIN
  SELECT to_regclass('public.document_chunks_run_doc_page_idx') IS NOT NULL INTO idx_exists;
  SELECT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_am am ON am.oid = c.relam
    WHERE c.oid = to_regclass('public.document_chunks_run_doc_page_idx')
      AND n.nspname = 'public'
      AND t.relname = 'document_chunks'
      AND am.amname = 'btree'
      AND NOT i.indisunique
      AND i.indisvalid
      AND i.indisready
      AND i.indpred IS NULL
      AND i.indexprs IS NULL
      AND (
        SELECT array_agg(a.attname ORDER BY ord)
        FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        WHERE ord <= i.indnkeyatts
      ) = ARRAY['run_id', 'document_id', 'page_number']::name[]
  ) INTO idx_ok;

  IF idx_ok THEN
    RETURN;
  END IF;

  IF idx_exists THEN
    RAISE EXCEPTION 'document_chunks_run_doc_page_idx exists but is invalid or has the wrong definition; run `node server/db/run-brief-chunk-index.mjs` first';
  END IF;

  SELECT EXISTS (SELECT 1 FROM public.document_chunks LIMIT 1) INTO chunks_populated;
  IF chunks_populated THEN
    RAISE EXCEPTION 'document_chunks is populated without document_chunks_run_doc_page_idx; prebuild concurrently via `node server/db/run-brief-chunk-index.mjs` before migrating';
  END IF;

  CREATE INDEX IF NOT EXISTS document_chunks_run_doc_page_idx
    ON public.document_chunks (run_id, document_id, page_number);
END;
$$;
