-- Write path for document_artifact_refs, installed before the backfill (next files) so no artifact written or document
-- deleted while it runs is missed (the backfill inserts with ON CONFLICT DO NOTHING).
--
-- - project_runs: after an insert, or an update that changes artifacts, each slot `<document>:<name>` whose value is
--   new or changed and is a stored file (s3://) adds a row for its document, if that document exists. Only the slots
--   that differ from the old map are inserted; the old map is read once per row. An update that leaves the map as it
--   was (a progress write that re-sends it) does no work. Slots are written only for documents that exist (the
--   worker processes existing documents; a partial reprocess seeds its copies after inserting them).
-- - document_run_stage_states: a stage output URI adds a row named `stage:<stage>`.
-- - enqueue_document_cleanup (live definition, as 0082 and 0132 left it): keep_shared_artifacts is also true while any
--   other document references one of the deleted document's own files. No row outlives its document, so a file whose
--   every user is gone is cleaned up.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_run_artifact_refs() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  previous jsonb := '{}'::jsonb;
BEGIN
  IF jsonb_typeof(NEW.artifacts) IS DISTINCT FROM 'object' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND jsonb_typeof(OLD.artifacts) = 'object' THEN
    -- A fresh in-memory copy: looking each slot up in OLD.artifacts itself would read the stored (TOAST) value again
    -- for every slot.
    previous := OLD.artifacts || '{}'::jsonb;
  END IF;
  -- The changed slots first (materialized), then one document lookup per changed slot, never per slot of the map.
  WITH changed AS MATERIALIZED (
    SELECT artifact.key, artifact.value
    FROM jsonb_each_text(NEW.artifacts) AS artifact(key, value)
    WHERE (previous ->> artifact.key) IS DISTINCT FROM artifact.value
      AND strpos(artifact.key, ':') > 1 AND left(artifact.value, 5) = 's3://'
  )
  INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
  SELECT d.id, changed.key, changed.value, NEW.id
  FROM changed JOIN documents d ON d.id = split_part(changed.key, ':', 1)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_record_artifact_refs_insert
  AFTER INSERT ON project_runs
  FOR EACH ROW EXECUTE FUNCTION record_run_artifact_refs();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_record_artifact_refs_update
  AFTER UPDATE OF artifacts ON project_runs
  FOR EACH ROW WHEN (NEW.artifacts IS DISTINCT FROM OLD.artifacts)
  EXECUTE FUNCTION record_run_artifact_refs();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_stage_artifact_refs() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.artifact_uri IS NULL OR left(NEW.artifact_uri, 5) <> 's3://' THEN
    RETURN NULL;
  END IF;
  INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
  SELECT d.id, 'stage:' || NEW.stage_name, NEW.artifact_uri, NEW.run_id FROM documents d WHERE d.id = NEW.document_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER document_run_stage_states_record_artifact_refs
  AFTER INSERT OR UPDATE OF artifact_uri ON document_run_stage_states
  FOR EACH ROW EXECUTE FUNCTION record_stage_artifact_refs();
--> statement-breakpoint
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
    -- Another document still uses this document's own files: a live copy by either link (two EXISTS, so each uses its
    -- partial index), or any document with a reference to one of them (document_artifact_refs, by uri). Only this
    -- document's own files count (`/<id>.` or `/<id>/` in the key, as the sweep's ownership test): the files it reused
    -- from another document are reclaimed by the sweep once unreferenced.
    EXISTS (SELECT 1 FROM documents copy WHERE copy.deduped_from_document_id = OLD.id AND copy.id <> OLD.id)
      OR EXISTS (SELECT 1 FROM documents copy WHERE copy.reused_from_document_id = OLD.id AND copy.id <> OLD.id)
      OR EXISTS (
        SELECT 1 FROM document_artifact_refs mine
        JOIN document_artifact_refs other ON other.uri = mine.uri AND other.document_id <> OLD.id
        WHERE mine.document_id = OLD.id
          AND (strpos(mine.uri, '/' || OLD.id || '.') > 0 OR strpos(mine.uri, '/' || OLD.id || '/') > 0)
      ),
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
