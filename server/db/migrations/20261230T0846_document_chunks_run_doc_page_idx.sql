-- Narrow page-level chunk readiness index for upload brief searchability and handle eligibility checks.
CREATE INDEX IF NOT EXISTS document_chunks_run_doc_page_idx
  ON document_chunks (run_id, document_id, page_number);
