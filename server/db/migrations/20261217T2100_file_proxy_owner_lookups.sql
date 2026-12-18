-- File proxy (/v1/files) owner lookups by index, and copy links that survive a delete.
--
-- 1. document_copy_links records, when a document is deleted, the reprocess (reused_from_document_id) and dedup
--    (deduped_from_document_id) links that the foreign keys are about to set null: the deleted document's own links
--    to its sources, and every copy's link to it. Copies keep reading their ancestors' files after a middle copy is
--    deleted, so the file proxy walks these rows with the live links to find every copy whose PII state must allow a
--    shared file. Rows name documents by id with no foreign key (the point is to outlive them) and go with their
--    organization.
-- 2. enqueue_document_cleanup keeps a deleted document's shared files while any copy link names it (live or recorded),
--    and tests the two live links with two EXISTS so each uses its partial index (an OR fell back to scanning
--    documents once the trigger's plan went generic).
-- 3. Indexes for the file proxy's per-request reads: documents by source file within a project, and the documents
--    that list a URI as withheld (GIN on the list, matching documentWithholdsUri's predicate), and runs keyed by a
--    storage prefix.
--
-- Locking: each index build holds SHARE on documents for one pass and waits at most 5 s for its lock (as 0198). On a
-- large live table prebuild the same indexes with CREATE INDEX CONCURRENTLY and check they are valid before the
-- transactional migration runs. Every statement is idempotent.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS document_copy_links (
  copy_id text NOT NULL,
  source_id text NOT NULL,
  org_id text NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  link text NOT NULL CHECK (link IN ('reused', 'deduped')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, copy_id, link)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS document_copy_links_org_idx ON document_copy_links (org_id);
--> statement-breakpoint
-- Partial reprocess copies whose source was deleted before this migration: their seeded stage rows still name the
-- source (stats.reusedFromDocumentId). Read through the partial runs only, by index.
INSERT INTO document_copy_links (copy_id, source_id, org_id, link)
SELECT DISTINCT d.id, s.stats ->> 'reusedFromDocumentId', d.org_id, 'reused'
FROM project_runs r
JOIN documents d ON d.run_id = r.id AND d.reused_from_document_id IS NULL AND d.org_id IS NOT NULL
JOIN document_run_stage_states s ON s.run_id = r.id AND s.document_id = d.id
WHERE (r.pipeline ? 'stageSubset' OR r.pipeline ? 'restartFromStage')
  AND s.stats ->> 'reused' = 'true' AND s.stats ->> 'reusedFromDocumentId' IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_document_copy_links() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.org_id IS NULL THEN
    RETURN OLD;
  END IF;
  INSERT INTO document_copy_links (copy_id, source_id, org_id, link)
  SELECT OLD.id, OLD.reused_from_document_id, OLD.org_id, 'reused' WHERE OLD.reused_from_document_id IS NOT NULL
  UNION ALL
  SELECT OLD.id, OLD.deduped_from_document_id, OLD.org_id, 'deduped' WHERE OLD.deduped_from_document_id IS NOT NULL
  UNION ALL
  SELECT copy.id, OLD.id, OLD.org_id, 'reused' FROM documents copy
  WHERE copy.reused_from_document_id = OLD.id AND copy.id <> OLD.id AND copy.org_id = OLD.org_id
  UNION ALL
  SELECT copy.id, OLD.id, OLD.org_id, 'deduped' FROM documents copy
  WHERE copy.deduped_from_document_id = OLD.id AND copy.id <> OLD.id AND copy.org_id = OLD.org_id
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER documents_record_copy_links
  BEFORE DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION record_document_copy_links();
--> statement-breakpoint
-- The live definition (0082, as 0132 renamed workspaces to projects), with only the shared-artifacts test changed.
CREATE OR REPLACE FUNCTION public.enqueue_document_cleanup()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  INSERT INTO document_cleanup_queue (
    document_id, org_id, user_id, project_id, run_id, source_key,
    delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
  )
  SELECT
    OLD.id,
    coalesce(OLD.org_id, (SELECT w.org_id FROM projects w WHERE w.id = OLD.project_id), ''),
    OLD.user_id,
    OLD.project_id,
    OLD.run_id,
    OLD.source_key,
    -- The sweep re-checks that no remaining document shares the source.
    true,
    -- A copy that shares this document's files: a live one by either link (two EXISTS, so each uses its partial
    -- index), or one recorded in document_copy_links (deleted since, whose own copies may still read the files).
    EXISTS (SELECT 1 FROM documents copy WHERE copy.deduped_from_document_id = OLD.id AND copy.id <> OLD.id)
      OR EXISTS (SELECT 1 FROM documents copy WHERE copy.reused_from_document_id = OLD.id AND copy.id <> OLD.id)
      OR EXISTS (SELECT 1 FROM document_copy_links link WHERE link.source_id = OLD.id AND link.copy_id <> OLD.id),
    -- Only copies in the same project read this document's LanceDB rows; a copy
    -- in another project has its own rows in its own project's database.
    EXISTS (
      SELECT 1 FROM documents copy
      WHERE copy.deduped_from_document_id = OLD.id AND copy.id <> OLD.id AND copy.project_id = OLD.project_id
    ),
    coalesce((
      SELECT jsonb_agg(DISTINCT jsonb_build_object(
        'backend', vi.backend, 'embeddingModel', vi.embedding_model, 'dimension', vi.dimension))
      FROM vector_indexes vi WHERE vi.document_id = OLD.id
    ), '[]'::jsonb) || coalesce((
      SELECT jsonb_agg(DISTINCT jsonb_build_object('backend', 'lancedb', 'uri', o.lance_uri, 'table', o.lance_table))
      FROM vector_index_outbox o WHERE o.document_id = OLD.id
    ), '[]'::jsonb),
    coalesce((
      SELECT array_agg(DISTINCT stage.artifact_uri)
      FROM document_run_stage_states stage
      WHERE stage.document_id = OLD.id AND stage.artifact_uri IS NOT NULL
    ), '{}'::text[]),
    coalesce((
      SELECT array_agg(DISTINCT supported.node_id)
      FROM (
        SELECT ce.node_id
        FROM chunk_entities ce
        JOIN document_chunks c ON c.id = ce.chunk_id
        WHERE c.document_id = OLD.id
        UNION
        SELECT unnest(ARRAY[e.source_node_id, e.target_node_id])
        FROM kg_edge_evidence ev
        JOIN kg_edges e ON e.id = ev.edge_id
        WHERE ev.document_id = OLD.id
      ) supported
    ), '{}'::text[]),
    -- A document still being processed may get late writes; give the worker time to stop.
    now() + CASE WHEN OLD.status IN ('queued', 'processing') THEN interval '15 minutes' ELSE interval '0' END
  ON CONFLICT (document_id) DO UPDATE SET
    run_id = coalesce(excluded.run_id, document_cleanup_queue.run_id),
    source_key = coalesce(excluded.source_key, document_cleanup_queue.source_key),
    delete_source = document_cleanup_queue.delete_source OR excluded.delete_source,
    keep_shared_artifacts = document_cleanup_queue.keep_shared_artifacts OR excluded.keep_shared_artifacts,
    shares_vectors = document_cleanup_queue.shares_vectors OR excluded.shares_vectors,
    vector_targets = (
      SELECT coalesce(jsonb_agg(DISTINCT target), '[]'::jsonb)
      FROM jsonb_array_elements(document_cleanup_queue.vector_targets || excluded.vector_targets) AS target
    ),
    artifact_uris = ARRAY(SELECT DISTINCT unnest(document_cleanup_queue.artifact_uris || excluded.artifact_uris)),
    kg_node_ids = ARRAY(SELECT DISTINCT unnest(document_cleanup_queue.kg_node_ids || excluded.kg_node_ids)),
    not_before = greatest(document_cleanup_queue.not_before, excluded.not_before),
    attempts = 0,
    last_error = NULL;

  -- Never write vectors for a document that no longer exists.
  DELETE FROM vector_index_outbox WHERE document_id = OLD.id;
  RETURN OLD;
END;
$function$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_project_source_key_idx ON documents (project_id, source_key);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_withheld_artifact_uris_idx ON documents
  USING gin ((metadata -> 'pii' -> 'withheldArtifactUris'))
  WHERE jsonb_typeof(metadata -> 'pii' -> 'withheldArtifactUris') = 'array';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_runs_storage_prefix_idx ON project_runs (project_id) WHERE storage_prefix IS NOT NULL;
