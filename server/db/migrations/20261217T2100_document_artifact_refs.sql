-- document_artifact_refs: every stored file a document references, one row per (document, slot, URI). A run artifact
-- slot `<document>:<name>` (project_runs.artifacts) and a stage output (document_run_stage_states.artifact_uri) each
-- make one. A partial reprocess seeds its copies' slots with the source's files, so a copy has a row for every file it
-- shares. The file proxy finds every document that can serve a URI from the uri index, and the cleanup trigger keeps
-- a deleted document's files while another document references them.
--
-- Rows belong to their document (ON DELETE CASCADE) and outlive the run that recorded them, so a document whose run
-- is deleted still owns, and still decides, its files. Rows are only added: a slot rewritten to another file leaves
-- the old row, which only makes the document a (stricter) owner of a file it once used.
--
-- The table is new and empty, so its indexes build instantly. The foreign key holds a lock on documents only for
-- this short file. The worker deletes documents (cascade) and writes run artifacts and stage rows (the triggers in the
-- next file), so it gets SELECT and INSERT (foreign-key cascades run as the table owner).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS document_artifact_refs (
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  slot text NOT NULL,
  uri text NOT NULL,
  run_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, slot, uri)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS document_artifact_refs_uri_idx ON document_artifact_refs (uri);
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    GRANT SELECT, INSERT ON public.document_artifact_refs TO docslurp_worker;
  END IF;
END $$;
