-- Write path for document_artifact_refs. Every function here is SECURITY DEFINER (search_path pinned, pg_temp last) and
-- is the only way a runtime role writes the table: the worker reads it and executes write_run_artifacts, nothing else.
--
-- A reference is active exactly when its file is the current value of its slot (a run artifact slot, or a stage
-- output): every writer records the pairs it just wrote into the locked row, and marks the slot's previous file
-- inactive. A file written into a slot again (a retried extraction reuses its deterministic keys) is active again; a
-- pair that is not the slot's current value is never recorded or made active.
--
-- - write_run_artifacts(run, slots, keep_existing, live_only, execution_generation): the worker's only path for
--   project_runs.artifacts. It locks the run row (FOR NO KEY UPDATE, as every update of the run does: foreign-key
--   checks of child rows still pass), refuses a caller whose execution generation is not the run's (SQLSTATE DS001,
--   nothing written: a superseded attempt never puts its files back), reads the map once, writes the slots
--   (keep_existing: a slot already present keeps its file), and records the slots it wrote. live_only: only a queued or
--   processing run that is not cancelled, cancel-requested or dead-lettered takes them (a paused or pause-requested run
--   still takes its in-flight work, as its checkpoints do); otherwise nothing is written or recorded. A null
--   keep_existing or live_only writes nothing. The fallback trigger below skips its update (it marks the run in
--   docslurp.refs_recorded for that update only, and honours the mark only for a role that can insert into
--   document_artifact_refs itself, so a runtime role cannot set it to skip the trigger). Cost: one read and one write of the map, as a merge in
--   the caller's own update would cost.
-- - project_runs triggers (fallback): any other writer (a release before this one during the rollout, an operator's
--   SQL, a removal such as an expired figure resume) still records its changes: after an insert, or an update that
--   changes artifacts, the slots that differ between the old and the new map are recorded and the overwritten or
--   removed ones marked inactive (each map read once per row).
-- - document_run_stage_states: a stage output URI adds a row named `stage:<stage>` (WHEN clauses: only a new or
--   changed URI); an output rewritten to another URI, or a stage row deleted while its run exists, marks its row
--   inactive. Deleting a run (which cascades its stage rows) leaves the rows as they are: the documents still decide
--   the files they used.
-- - A reference is recorded only for a document of the run's own organization and project (a document with no
--   organization gets none, and the file proxy refuses its files).
-- - enqueue_document_cleanup (live definition, as 0082 and 0132 left it): keep_shared_artifacts is also true while
--   another live document of the same organization holds an active reference to one of the deleted document's own
--   files.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION write_run_artifacts(p_run_id text, p_slots jsonb, p_keep_existing boolean, p_live_only boolean,
  p_execution_generation text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  run_org text;
  run_project text;
  run_status text;
  run_control text;
  run_generation text;
  previous jsonb;
  written jsonb;
  mark text;
BEGIN
  IF jsonb_typeof(p_slots) IS DISTINCT FROM 'object' OR p_slots = '{}'::jsonb
    OR p_keep_existing IS NULL OR p_live_only IS NULL THEN
    RETURN false;
  END IF;
  SELECT r.org_id, r.project_id, r.status, r.control_state, r.execution_generation, r.artifacts
    INTO run_org, run_project, run_status, run_control, run_generation, previous
  FROM project_runs r WHERE r.id = p_run_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF run_generation IS DISTINCT FROM p_execution_generation THEN
    RAISE EXCEPTION 'Run execution ownership does not match' USING ERRCODE = 'DS001';
  END IF;
  IF p_live_only AND (run_status IS NULL OR run_status NOT IN ('queued', 'processing')
    OR coalesce(run_control, '') IN ('cancelled', 'cancel_requested', 'dead-letter')) THEN
    RETURN false;
  END IF;
  -- One in-memory copy of the stored (TOAST) map; one that is not an object counts as empty.
  IF jsonb_typeof(previous) = 'object' THEN
    previous := previous || '{}'::jsonb;
  ELSE
    previous := '{}'::jsonb;
  END IF;
  IF p_keep_existing THEN
    SELECT coalesce(jsonb_object_agg(slot.key, slot.value), '{}'::jsonb) INTO written
    FROM jsonb_each(p_slots) AS slot(key, value) WHERE NOT previous ? slot.key;
  ELSE
    written := p_slots;
  END IF;
  IF written = '{}'::jsonb THEN
    RETURN false;
  END IF;
  mark := current_setting('docslurp.refs_recorded', true);
  PERFORM set_config('docslurp.refs_recorded', p_run_id, true);
  UPDATE project_runs SET artifacts = previous || written WHERE id = p_run_id;
  PERFORM set_config('docslurp.refs_recorded', coalesce(mark, ''), true);
  -- Lock order: the documents first (FOR KEY SHARE, in id order, every one before any reference row), then their
  -- references, as a document's delete takes them (the document, then its references by cascade); the other order, or
  -- two writers locking the same documents in different orders, deadlocks. Every written slot's document, whatever
  -- the new value (a file overwritten by a non-file value is still deactivated below).
  PERFORM 1 FROM documents d
  WHERE d.id IN (SELECT split_part(slot.key, ':', 1) FROM jsonb_object_keys(written) AS slot(key) WHERE strpos(slot.key, ':') > 1)
    AND d.org_id = run_org AND d.project_id = run_project
  ORDER BY d.id
  FOR KEY SHARE;
  -- The written files: now each slot's current value, so a reference recorded before (and deactivated) is active again.
  INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
  SELECT d.id, slot.key, slot.value, p_run_id
  FROM jsonb_each_text(written) AS slot(key, value)
  JOIN documents d ON d.id = split_part(slot.key, ':', 1) AND d.org_id = run_org AND d.project_id = run_project
  WHERE strpos(slot.key, ':') > 1 AND left(slot.value, 5) = 's3://'
  ON CONFLICT (document_id, slot, uri) DO UPDATE SET active = true, run_id = EXCLUDED.run_id
    WHERE NOT document_artifact_refs.active;
  -- The slot's previous file, recorded by this run, no longer grants access.
  UPDATE document_artifact_refs r SET active = false
  FROM jsonb_each_text(written) AS slot(key, value)
  WHERE strpos(slot.key, ':') > 1
    AND r.document_id = split_part(slot.key, ':', 1) AND r.slot = slot.key
    AND r.run_id = p_run_id AND r.active AND r.uri IS DISTINCT FROM slot.value;
  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_run_artifact_refs() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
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
  -- Every document whose slots this write changed or removed, locked FOR KEY SHARE in id order before any reference
  -- row (a document's delete locks the document, then its references; two writers lock shared documents alike).
  PERFORM 1 FROM documents d
  WHERE d.id IN (
      SELECT split_part(slot.key, ':', 1)
      FROM (SELECT jsonb_object_keys(current) UNION SELECT jsonb_object_keys(previous)) AS slot(key)
      WHERE strpos(slot.key, ':') > 1 AND (previous ->> slot.key) IS DISTINCT FROM (current ->> slot.key))
    AND d.org_id = NEW.org_id AND d.project_id = NEW.project_id
  ORDER BY d.id
  FOR KEY SHARE;
  -- The new or changed slots are the row's current values: recorded, or active again.
  WITH changed AS MATERIALIZED (
    SELECT artifact.key, artifact.value
    FROM jsonb_each_text(current) AS artifact(key, value)
    WHERE (previous ->> artifact.key) IS DISTINCT FROM artifact.value
      AND strpos(artifact.key, ':') > 1 AND left(artifact.value, 5) = 's3://'
  )
  INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
  SELECT d.id, changed.key, changed.value, NEW.id
  FROM changed
  JOIN documents d ON d.id = split_part(changed.key, ':', 1) AND d.org_id = NEW.org_id AND d.project_id = NEW.project_id
  ON CONFLICT (document_id, slot, uri) DO UPDATE SET active = true, run_id = EXCLUDED.run_id
    WHERE NOT document_artifact_refs.active;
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
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_record_artifact_refs_insert
  AFTER INSERT ON project_runs
  FOR EACH ROW WHEN (NEW.artifacts IS NOT NULL AND NEW.artifacts <> '{}'::jsonb)
  EXECUTE FUNCTION record_run_artifact_refs();
--> statement-breakpoint
-- The setting first: write_run_artifacts recorded its own update, so the (large) maps are never compared. Any role can
-- set a custom setting, so it counts only for a role that can write the reference table itself: inside
-- write_run_artifacts the update runs as the function's owner; a runtime role (or any role it is a member of or
-- that is a member of it, such as a rotated login) cannot, and its own update (with the setting forged) is still
-- recorded.
CREATE OR REPLACE TRIGGER project_runs_record_artifact_refs_update
  AFTER UPDATE OF artifacts ON project_runs
  FOR EACH ROW WHEN ((current_setting('docslurp.refs_recorded', true) IS DISTINCT FROM NEW.id
    OR NOT pg_catalog.has_table_privilege(current_user, 'public.document_artifact_refs', 'INSERT'))
    AND NEW.artifacts IS DISTINCT FROM OLD.artifacts)
  EXECUTE FUNCTION record_run_artifact_refs();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_stage_artifact_refs() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  -- The row's output is its current value: recorded, or active again (a retried stage rewrites its deterministic key).
  -- First, with the document locked FOR KEY SHARE before any reference row (a document's delete locks the document,
  -- then its references by cascade; the other order deadlocks).
  IF TG_OP <> 'DELETE' AND NEW.artifact_uri IS NOT NULL AND left(NEW.artifact_uri, 5) = 's3://' THEN
    INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
    SELECT d.id, 'stage:' || NEW.stage_name, NEW.artifact_uri, NEW.run_id
    FROM documents d JOIN project_runs runs ON runs.id = NEW.run_id
    WHERE d.id = NEW.document_id AND d.org_id = runs.org_id AND d.project_id = runs.project_id
    FOR KEY SHARE OF d
    ON CONFLICT (document_id, slot, uri) DO UPDATE SET active = true, run_id = EXCLUDED.run_id
      WHERE NOT document_artifact_refs.active;
  END IF;
  -- An output rewritten, or its stage row deleted while the run exists (a run's delete cascades its stage rows and
  -- keeps their references), no longer grants access. In both branches the stage row is already locked by the
  -- statement that fired this, so no lock taken here can come before it: a document delete racing a stage write of
  -- the same document may deadlock, and Postgres aborts one (the worker retries its stage writes, run-ledger.ts
  -- retryTransaction; the delete fails with a retryable 40P01). Accepted: both need one document at the same moment.
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.artifact_uri IS NOT NULL
    AND (TG_OP = 'UPDATE' OR EXISTS (SELECT 1 FROM project_runs WHERE id = OLD.run_id)) THEN
    UPDATE document_artifact_refs SET active = false
    WHERE document_id = OLD.document_id AND slot = 'stage:' || OLD.stage_name AND uri = OLD.artifact_uri
      AND run_id = OLD.run_id AND active;
  END IF;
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
-- Owner-privileged: no runtime role executes them but the worker write_run_artifacts (triggers need no EXECUTE).
REVOKE ALL ON FUNCTION write_run_artifacts(text, jsonb, boolean, boolean, text), record_run_artifact_refs(), record_stage_artifact_refs() FROM PUBLIC;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    GRANT EXECUTE ON FUNCTION write_run_artifacts(text, jsonb, boolean, boolean, text) TO docslurp_worker;
  END IF;
  -- The API role's default privileges may cover new functions: taken back here.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_app') THEN
    REVOKE ALL ON FUNCTION write_run_artifacts(text, jsonb, boolean, boolean, text), record_run_artifact_refs(), record_stage_artifact_refs() FROM docslurp_app;
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enqueue_document_cleanup()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  own_uris text[];
BEGIN
  -- This document's own files with a reference (`/<id>.` or `/<id>/` in the key, as the sweep's ownership test), read
  -- first so the shared-reference check below probes the uri index for exactly these: one EXISTS joining the two
  -- reference rows gets a cached generic plan that scans every reference per deleted document.
  own_uris := ARRAY(
    SELECT mine.uri FROM document_artifact_refs mine
    WHERE mine.document_id = OLD.id
      AND (strpos(mine.uri, '/' || OLD.id || '.') > 0 OR strpos(mine.uri, '/' || OLD.id || '/') > 0)
  );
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
      OR (cardinality(own_uris) > 0 AND EXISTS (
        SELECT 1 FROM document_artifact_refs other
        JOIN documents other_doc ON other_doc.id = other.document_id AND other_doc.org_id = OLD.org_id
        WHERE other.uri = ANY (own_uris) AND other.document_id <> OLD.id AND other.active
      )),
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
