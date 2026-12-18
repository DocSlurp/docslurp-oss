-- document_artifact_refs: every stored file a document references, one row per (document, slot, URI). A run artifact
-- slot `<document>:<name>` (project_runs.artifacts) and a stage output (document_run_stage_states.artifact_uri) each
-- make one. A partial reprocess seeds its copies' slots with the source's files, so a copy has a row for every file it
-- shares. The file proxy finds every document that can serve a URI from the uri index, and the cleanup trigger keeps
-- a deleted document's files while another live document of its organization still references them.
--
-- Rows belong to their document (ON DELETE CASCADE) and outlive the run that recorded them, so a document whose run
-- is deleted still owns, and still decides, its files. A slot or stage output rewritten to another file, or removed,
-- marks the old row inactive (active = false): an inactive row never grants access to the file, but its document
-- still decides it (it can only refuse), and it never keeps the file from cleanup. Rows are recorded only when the
-- run belongs to the document's organization and project.
--
-- Rows for runs that existed before this migration are filled in by an online job (server/db/artifact-refs-backfill.mjs,
-- small batches) after it; until a run is marked done (project_runs.artifact_refs_backfilled_at, next files), the file
-- proxy also reads that run's own slots.
--
-- The table is new and empty, so its indexes build instantly. The covering uri index answers the file proxy and the
-- delete trigger from the index alone. The worker deletes documents (cascade), records its runs' file references
-- (record_run_artifact_ref_delta, next file) and marks overwritten ones inactive, so it gets SELECT, INSERT and UPDATE
-- of active and run_id only (foreign-key cascades run as the table owner).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS document_artifact_refs (
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  slot text NOT NULL,
  uri text NOT NULL,
  run_id text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, slot, uri)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS document_artifact_refs_uri_idx ON document_artifact_refs (uri) INCLUDE (document_id, slot, run_id, active);
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    GRANT SELECT, INSERT ON public.document_artifact_refs TO docslurp_worker;
    GRANT UPDATE (active, run_id) ON public.document_artifact_refs TO docslurp_worker;
  END IF;
END $$;
