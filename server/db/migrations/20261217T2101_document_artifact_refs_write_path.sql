-- Write path for document_artifact_refs. Every function here is SECURITY DEFINER (search_path pinned) and is the only
-- way a runtime role writes the table: the worker reads it and executes record_run_artifact_ref_delta, and nothing else.
--
-- - record_run_artifact_ref_delta(run, delta): the worker's path. In a progress checkpoint's transaction the worker sets
--   docslurp.refs_recorded to the run's id (transaction-local), makes its project_runs update with only the slots it
--   changed (the run row locked first, as every writer of a run's documents does), calls this with the slots that update
--   wrote (none on a terminal or cancelled run, whose map a checkpoint leaves alone), and clears the setting. The
--   fallback trigger below skips an update of that run while the setting names it; any other run's update in the
--   transaction is still recorded. Each stored file (s3://) adds a row for its
--   document, if that document exists and the run belongs to its organization and project (a document with no
--   organization is still recorded, and the file proxy refuses it); the run's row for the slot's previous file is
--   marked inactive. O(delta): the run's map is never read.
-- - project_runs triggers (fallback): any other writer (a release before this one during the rollout, an operator's
--   SQL, a removal such as an expired figure resume) still records its changes: after an insert, or an update that
--   changes artifacts while docslurp.refs_recorded does not name the run, the slots that differ between the old and
--   the new map are recorded and the overwritten or removed ones marked inactive (each map read once per row).
-- - document_run_stage_states: a stage output URI adds a row named `stage:<stage>` under the same organization and
--   project check (WHEN clauses: only a new or changed URI); an output rewritten to another URI, or a stage row deleted
--   while its run exists, marks its row inactive. Deleting a run (which cascades its stage rows) leaves the rows as they
--   are: the documents still decide the files they used.
-- - Deactivation is final: an inactive row is never made active again (ON CONFLICT DO NOTHING), so a late or stale
--   writer that puts an overwritten file back in a slot cannot serve it again; the file is refused.
-- - enqueue_document_cleanup (live definition, as 0082 and 0132 left it): keep_shared_artifacts is also true while
--   another live document of the same organization holds an active reference to one of the deleted document's own
--   files.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_run_artifact_ref_delta(p_run_id text, p_delta jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  run_org text;
  run_project text;
BEGIN
  IF jsonb_typeof(p_delta) IS DISTINCT FROM 'object' OR p_delta = '{}'::jsonb THEN
    RETURN;
  END IF;
  SELECT r.org_id, r.project_id INTO run_org, run_project FROM project_runs r WHERE r.id = p_run_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- The run's row for each written slot's previous file no longer grants access.
  UPDATE document_artifact_refs r SET active = false
  FROM jsonb_each_text(p_delta) AS delta(key, value)
  WHERE strpos(delta.key, ':') > 1
    AND r.document_id = split_part(delta.key, ':', 1) AND r.slot = delta.key
    AND r.run_id = p_run_id AND r.active AND r.uri IS DISTINCT FROM delta.value;
  INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
  SELECT d.id, delta.key, delta.value, p_run_id
  FROM jsonb_each_text(p_delta) AS delta(key, value)
  JOIN documents d ON d.id = split_part(delta.key, ':', 1)
    AND (d.org_id IS NULL OR (d.org_id = run_org AND d.project_id = run_project))
  WHERE strpos(delta.key, ':') > 1 AND left(delta.value, 5) = 's3://'
  ON CONFLICT (document_id, slot, uri) DO NOTHING;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_run_artifact_refs() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  previous jsonb := '{}'::jsonb;
  current jsonb := '{}'::jsonb;
BEGIN
  -- Fresh in-memory copies: looking each slot up in OLD.artifacts or NEW.artifacts itself would read the stored
  -- (TOAST) value again for every slot. A map that is not an object counts as empty.
  IF jsonb_typeof(NEW.artifacts) = 'object' THEN
    current := NEW.artifacts || '{}'::jsonb;
  END IF;
  IF TG_OP = 'UPDATE' AND jsonb_typeof(OLD.artifacts) = 'object' THEN
    previous := OLD.artifacts || '{}'::jsonb;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Slots this update overwrote or removed: this run's row for the old file no longer grants access.
    WITH gone AS MATERIALIZED (
      SELECT artifact.key, artifact.value
      FROM jsonb_each_text(previous) AS artifact(key, value)
      WHERE (current ->> artifact.key) IS DISTINCT FROM artifact.value
        AND strpos(artifact.key, ':') > 1 AND left(artifact.value, 5) = 's3://'
    )
    UPDATE document_artifact_refs r SET active = false
    FROM gone
    WHERE r.document_id = split_part(gone.key, ':', 1) AND r.slot = gone.key AND r.uri = gone.value
      AND r.run_id = NEW.id AND r.active;
  END IF;
  WITH changed AS MATERIALIZED (
    SELECT artifact.key, artifact.value
    FROM jsonb_each_text(current) AS artifact(key, value)
    WHERE (previous ->> artifact.key) IS DISTINCT FROM artifact.value
      AND strpos(artifact.key, ':') > 1 AND left(artifact.value, 5) = 's3://'
  )
  INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
  SELECT d.id, changed.key, changed.value, NEW.id
  FROM changed
  JOIN documents d ON d.id = split_part(changed.key, ':', 1)
    AND (d.org_id IS NULL OR (d.org_id = NEW.org_id AND d.project_id = NEW.project_id))
  ON CONFLICT (document_id, slot, uri) DO NOTHING;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_record_artifact_refs_insert
  AFTER INSERT ON project_runs
  FOR EACH ROW WHEN (NEW.artifacts IS NOT NULL AND NEW.artifacts <> '{}'::jsonb)
  EXECUTE FUNCTION record_run_artifact_refs();
--> statement-breakpoint
-- The setting first: when the worker recorded this run's delta itself, the (large) maps are never compared.
CREATE OR REPLACE TRIGGER project_runs_record_artifact_refs_update
  AFTER UPDATE OF artifacts ON project_runs
  FOR EACH ROW WHEN (current_setting('docslurp.refs_recorded', true) IS DISTINCT FROM NEW.id AND NEW.artifacts IS DISTINCT FROM OLD.artifacts)
  EXECUTE FUNCTION record_run_artifact_refs();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_stage_artifact_refs() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  -- An output rewritten, or its stage row deleted while the run exists (a run's delete cascades its stage rows and
  -- keeps their references), no longer grants access.
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.artifact_uri IS NOT NULL
    AND (TG_OP = 'UPDATE' OR EXISTS (SELECT 1 FROM project_runs WHERE id = OLD.run_id)) THEN
    UPDATE document_artifact_refs SET active = false
    WHERE document_id = OLD.document_id AND slot = 'stage:' || OLD.stage_name AND uri = OLD.artifact_uri
      AND run_id = OLD.run_id AND active;
  END IF;
  IF TG_OP = 'DELETE' OR NEW.artifact_uri IS NULL OR left(NEW.artifact_uri, 5) <> 's3://' THEN
    RETURN NULL;
  END IF;
  INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
  SELECT d.id, 'stage:' || NEW.stage_name, NEW.artifact_uri, NEW.run_id
  FROM documents d JOIN project_runs runs ON runs.id = NEW.run_id
  WHERE d.id = NEW.document_id
    AND (d.org_id IS NULL OR (d.org_id = runs.org_id AND d.project_id = runs.project_id))
  ON CONFLICT (document_id, slot, uri) DO NOTHING;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER document_run_stage_states_record_artifact_refs_insert
  AFTER INSERT ON document_run_stage_states
  FOR EACH ROW WHEN (NEW.artifact_uri IS NOT NULL AND left(NEW.artifact_uri, 5) = 's3://')
  EXECUTE FUNCTION record_stage_artifact_refs();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER document_run_stage_states_record_artifact_refs_update
  AFTER UPDATE OF artifact_uri ON document_run_stage_states
  FOR EACH ROW WHEN (NEW.artifact_uri IS DISTINCT FROM OLD.artifact_uri)
  EXECUTE FUNCTION record_stage_artifact_refs();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER document_run_stage_states_record_artifact_refs_delete
  AFTER DELETE ON document_run_stage_states
  FOR EACH ROW WHEN (OLD.artifact_uri IS NOT NULL AND left(OLD.artifact_uri, 5) = 's3://')
  EXECUTE FUNCTION record_stage_artifact_refs();
--> statement-breakpoint
-- Owner-privileged: no runtime role executes them but the worker the delta writer (triggers need no EXECUTE).
REVOKE ALL ON FUNCTION record_run_artifact_ref_delta(text, jsonb), record_run_artifact_refs(), record_stage_artifact_refs() FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    GRANT EXECUTE ON FUNCTION record_run_artifact_ref_delta(text, jsonb) TO docslurp_worker;
  END IF;
  -- The API role's default privileges may cover new functions: taken back here.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_app') THEN
    REVOKE ALL ON FUNCTION record_run_artifact_ref_delta(text, jsonb), record_run_artifact_refs(), record_stage_artifact_refs() FROM docslurp_app;
  END IF;
END $$;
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
    -- partial index), or another document of the same organization with an active reference to one of them
    -- (document_artifact_refs, by uri; an overwritten or removed slot does not count). Only this document's own files
    -- count (`/<id>.` or `/<id>/` in the key, as the sweep's ownership test): the files it reused from another
    -- document are reclaimed by the sweep once unreferenced.
    EXISTS (SELECT 1 FROM documents copy WHERE copy.deduped_from_document_id = OLD.id AND copy.id <> OLD.id)
      OR EXISTS (SELECT 1 FROM documents copy WHERE copy.reused_from_document_id = OLD.id AND copy.id <> OLD.id)
      OR EXISTS (
        SELECT 1 FROM document_artifact_refs mine
        JOIN document_artifact_refs other ON other.uri = mine.uri AND other.document_id <> OLD.id AND other.active
        JOIN documents other_doc ON other_doc.id = other.document_id
          AND other_doc.org_id = coalesce(OLD.org_id, (SELECT w.org_id FROM projects w WHERE w.id = OLD.project_id))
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
