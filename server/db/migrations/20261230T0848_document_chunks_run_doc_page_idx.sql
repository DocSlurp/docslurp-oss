-- Narrow page-level chunk readiness index for upload brief searchability and handle eligibility checks.
-- Live databases prebuild this concurrently via server/db/run-brief-chunk-index.mjs before applying this migration.
CREATE INDEX IF NOT EXISTS document_chunks_run_doc_page_idx
  ON public.document_chunks (run_id, document_id, page_number);
