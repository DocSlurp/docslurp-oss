-- Fences for a run's stage writes (with 20261217T2101: a stage output's URI grants file access through
-- document_artifact_refs, so a write that lands after its attempt was superseded can serve a file it should not).
--
-- - document_run_stage_states.attempt_token: the attempt that started the document stage, written by the worker's
--   startDocumentStage as '<scheduled ms, 15 digits>|<attempt, 10 digits>|<activity>|<uuid>' (when Temporal scheduled
--   this attempt of the activity, and its attempt number). A start takes the stage over only by compare-and-set: never a
--   completed stage (unless the caller reruns that completion on purpose and names the token it read), and never a row
--   an attempt scheduled later holds, whatever its activity: a delayed attempt, or an activity the workflow gave up on
--   (a timed-out first pass or shard, whose documents the ordinary pass then runs), cannot take a stage from the live
--   one. completeDocumentStage and failDocumentStage write only a stage row that is still processing with their own
--   token: a delayed attempt (a Temporal retry of the same execution, so the generation and liveness checks pass) writes
--   nothing. Nullable, no default: a catalog-only change. Rows written by an earlier release have no token; a caller
--   with no token still matches them.
-- - The PII epoch of a document: the token of its completed pii-detect stage row on its own run ('' for a row an
--   earlier release completed, which has none; NULL while pii-detect has not completed). docslurp_pii_epoch(document)
--   reads it. A file the worker writes is servable under a withholding policy only when it was vetted under the
--   document's current epoch (the file proxy's check): stale writers may still land files, but never serve them.
-- - document_run_stage_states.pii_basis: the document's epoch when the attempt started (NULL before pii-detect
--   completed). The epoch a stage's outputs were produced under; pii-detect's own completed row stands for its own token.
-- - document_artifact_refs.pii_token: the epoch the reference's file was vetted or produced under (NULL: none, or a
--   reference an earlier release recorded, which counts as '': legacy documents keep serving as before). Set from the
--   writing attempt's epoch (write_run_artifacts: the caller's attempt per document in docslurp.artifact_attempts; the
--   stage trigger: the row's own), and by pii-detect's completion for every file it scanned or kept.
-- - write_run_artifacts (redefined, same signature): per written document, one lookup of the caller's attempt (a slot of
--   a document whose named attempt no stage row of the run carries any more is dropped: a superseded attempt's late
--   checkpoint), its epoch, and the document's current epoch. A slot whose current file was vetted under the current
--   epoch is never replaced by a file that was not (monotonic: an earlier attempt's unredacted file never displaces
--   the redacted one, nor the outputs produced after the scan). Page artifacts (page images, renders, Doppler figures)
--   are decided per page by the outcome itself and are not held to it. The dropped slots are left in
--   docslurp.artifact_dropped (a JSON array) for the caller.
-- - docslurp_execution_run(run, generation): the run id, after taking the run row FOR NO KEY UPDATE and checking that the
--   caller's execution generation is the run's (SQLSTATE DS001 otherwise, as write_run_artifacts raises). Wrapped around the
--   run id given to migration 0205's liveness checks (docslurp_assert_run_live, docslurp_assert_stage_write), it makes them
--   read the run after the lock and only for the run's own execution: run-stage writes of a superseded execution are refused.
--   FOR NO KEY UPDATE, the lock the caller's later run-row update takes anyway: a weaker lock upgraded later in the same
--   transaction deadlocks against a transition waiting for FOR UPDATE (below).
-- - project_runs_transition_lock: an update that ends or cancels a run (status to anything but queued or processing;
--   control_state to cancelled, cancel_requested or dead-letter) or rotates its execution generation takes the run row
--   FOR UPDATE before it writes. A plain UPDATE takes FOR NO KEY UPDATE, which does not conflict with the FOR KEY SHARE
--   the stage-write guards take, so a stage write could read the run as live and commit after the transition. FOR UPDATE
--   conflicts with FOR KEY SHARE: the transition waits for stage writes already in flight, and a stage write that comes
--   later waits for the transition, then reads it and is refused. One trigger covers every writer (the worker, the API and
--   an operator's SQL). Such updates are rare; ordinary checkpoints do not fire it (WHEN clause).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE document_run_stage_states ADD COLUMN IF NOT EXISTS attempt_token text;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION docslurp_execution_run(p_run_id text, p_execution_generation text) RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  PERFORM 1 FROM project_runs r
  WHERE r.id = p_run_id AND r.execution_generation IS NOT DISTINCT FROM p_execution_generation
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Run % execution ownership does not match', p_run_id USING ERRCODE = 'DS001';
  END IF;
  RETURN p_run_id;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lock_project_run_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Before the update writes (a BEFORE trigger runs before the row is locked for the update): FOR UPDATE, which waits for
  -- every FOR KEY SHARE stage-write guard in flight, and which a later guard waits for.
  PERFORM 1 FROM project_runs WHERE id = OLD.id FOR UPDATE;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER project_runs_transition_lock
BEFORE UPDATE ON project_runs
FOR EACH ROW
WHEN (
  (NEW.status IS DISTINCT FROM OLD.status AND (NEW.status IS NULL OR NEW.status NOT IN ('queued', 'processing')))
  OR (NEW.control_state IS DISTINCT FROM OLD.control_state AND NEW.control_state IN ('cancelled', 'cancel_requested', 'dead-letter'))
  OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation
)
EXECUTE FUNCTION lock_project_run_transition();
--> statement-breakpoint
ALTER TABLE document_run_stage_states ADD COLUMN IF NOT EXISTS pii_basis text;
--> statement-breakpoint
ALTER TABLE document_artifact_refs ADD COLUMN IF NOT EXISTS pii_token text;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION docslurp_pii_epoch(p_document_id text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce(s.attempt_token, '')
  FROM documents d
  JOIN document_run_stage_states s ON s.run_id = d.run_id AND s.document_id = d.id
  WHERE d.id = p_document_id AND s.stage_name = 'pii-detect' AND s.status = 'completed'
$$;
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
  caller_attempts jsonb;
  docs jsonb;
  dropped jsonb;
  mark text;
BEGIN
  -- The caller's attempt per document, for this call only (a later call in the same transaction names its own).
  caller_attempts := nullif(current_setting('docslurp.artifact_attempts', true), '')::jsonb;
  PERFORM set_config('docslurp.artifact_attempts', '', true);
  PERFORM set_config('docslurp.artifact_dropped', '[]', true);
  IF jsonb_typeof(caller_attempts) IS DISTINCT FROM 'object' THEN
    caller_attempts := '{}'::jsonb;
  END IF;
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
  -- Per written document, once (not per slot): whether the caller's named attempt is still one of the run's stage rows
  -- (held), the epoch that attempt wrote under (stamp: pii-detect's own completed row stands for its own token), and
  -- the document's current epoch. Read after the run lock (VOLATILE function: each statement reads what is committed).
  SELECT coalesce(jsonb_object_agg(x.id, jsonb_build_object('held', x.held, 'stamp', x.stamp, 'epoch', x.epoch)), '{}'::jsonb)
    INTO docs
  FROM (
    SELECT w.id,
      (NOT caller_attempts ? w.id OR coalesce(a.found, false)) AS held,
      a.stamp,
      docslurp_pii_epoch(w.id) AS epoch
    FROM (SELECT DISTINCT split_part(k, ':', 1) AS id FROM jsonb_object_keys(p_slots) AS slot(k) WHERE strpos(k, ':') > 1) w
    LEFT JOIN LATERAL (
      SELECT true AS found,
        CASE WHEN st.stage_name = 'pii-detect' AND st.status = 'completed' THEN coalesce(st.attempt_token, '') ELSE st.pii_basis END AS stamp
      FROM document_run_stage_states st
      WHERE caller_attempts ? w.id AND st.run_id = p_run_id AND st.document_id = w.id AND st.attempt_token = caller_attempts ->> w.id
      LIMIT 1
    ) a ON true
  ) x;
  -- Dropped: a slot of a document whose named attempt was superseded; or a document's slot (not a page artifact) whose
  -- current file was vetted under the document's current epoch, replaced by a file written under any other epoch.
  SELECT coalesce(jsonb_agg(slot.key ORDER BY slot.key), '[]'::jsonb) INTO dropped
  FROM jsonb_each(p_slots) AS slot(key, value)
  CROSS JOIN LATERAL (SELECT docs -> split_part(slot.key, ':', 1) AS info) i
  WHERE strpos(slot.key, ':') > 1 AND (
    (i.info ->> 'held')::boolean IS FALSE
    OR (i.info ->> 'epoch' IS NOT NULL
      AND coalesce(i.info ->> 'stamp', '') <> i.info ->> 'epoch'
      AND (previous ->> slot.key) IS DISTINCT FROM (slot.value #>> '{}')
      AND substr(slot.key, strpos(slot.key, ':') + 1) !~ '(^|:)([a-z0-9-]*-)?page-[1-9][0-9]{0,8}$'
      AND substr(slot.key, strpos(slot.key, ':') + 1) !~ '(^|:)doppler-figure:p[1-9][0-9]{0,8}\.g?(0|[1-9][0-9]{0,5})$'
      AND EXISTS (SELECT 1 FROM document_artifact_refs v
        WHERE v.document_id = split_part(slot.key, ':', 1) AND v.uri = previous ->> slot.key
          AND coalesce(v.pii_token, '') = i.info ->> 'epoch')));
  IF dropped <> '[]'::jsonb THEN
    PERFORM set_config('docslurp.artifact_dropped', dropped::text, true);
  END IF;
  IF p_keep_existing THEN
    SELECT coalesce(jsonb_object_agg(slot.key, slot.value), '{}'::jsonb) INTO written
    FROM jsonb_each(p_slots) AS slot(key, value) WHERE NOT previous ? slot.key AND NOT dropped ? slot.key;
  ELSIF dropped <> '[]'::jsonb THEN
    SELECT coalesce(jsonb_object_agg(slot.key, slot.value), '{}'::jsonb) INTO written
    FROM jsonb_each(p_slots) AS slot(key, value) WHERE NOT dropped ? slot.key;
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
  -- Stamped with the writer's epoch; a file already vetted under the document's current epoch keeps that.
  INSERT INTO document_artifact_refs AS r (document_id, slot, uri, run_id, pii_token)
  SELECT d.id, slot.key, slot.value, p_run_id, docs -> d.id ->> 'stamp'
  FROM jsonb_each_text(written) AS slot(key, value)
  JOIN documents d ON d.id = split_part(slot.key, ':', 1) AND d.org_id = run_org AND d.project_id = run_project
  WHERE strpos(slot.key, ':') > 1 AND left(slot.value, 5) = 's3://'
  ON CONFLICT (document_id, slot, uri) DO UPDATE SET active = true, run_id = EXCLUDED.run_id,
    pii_token = CASE WHEN coalesce(r.pii_token, '') = (docs -> r.document_id ->> 'epoch') THEN r.pii_token
      ELSE coalesce(EXCLUDED.pii_token, r.pii_token) END
    WHERE NOT r.active OR (coalesce(r.pii_token, '') IS DISTINCT FROM (docs -> r.document_id ->> 'epoch')
      AND EXCLUDED.pii_token IS NOT NULL AND EXCLUDED.pii_token IS DISTINCT FROM r.pii_token);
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
CREATE OR REPLACE FUNCTION record_stage_artifact_refs() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  stamp text;
  epoch text;
BEGIN
  -- The row's output is its current value: recorded, or active again (a retried stage rewrites its deterministic key).
  -- First, with the document locked FOR KEY SHARE before any reference row (a document's delete locks the document,
  -- then its references by cascade; the other order deadlocks). Stamped with the epoch the attempt ran under
  -- (pii-detect's own completed row: its own token); a file already vetted under the current epoch keeps that.
  IF TG_OP <> 'DELETE' AND NEW.artifact_uri IS NOT NULL AND left(NEW.artifact_uri, 5) = 's3://' THEN
    stamp := CASE WHEN NEW.stage_name = 'pii-detect' AND NEW.status = 'completed' THEN coalesce(NEW.attempt_token, '') ELSE NEW.pii_basis END;
    epoch := docslurp_pii_epoch(NEW.document_id);
    INSERT INTO document_artifact_refs AS r (document_id, slot, uri, run_id, pii_token)
    SELECT d.id, 'stage:' || NEW.stage_name, NEW.artifact_uri, NEW.run_id, stamp
    FROM documents d JOIN project_runs runs ON runs.id = NEW.run_id
    WHERE d.id = NEW.document_id AND d.org_id = runs.org_id AND d.project_id = runs.project_id
    FOR KEY SHARE OF d
    ON CONFLICT (document_id, slot, uri) DO UPDATE SET active = true, run_id = EXCLUDED.run_id,
      pii_token = CASE WHEN coalesce(r.pii_token, '') = epoch THEN r.pii_token ELSE coalesce(EXCLUDED.pii_token, r.pii_token) END
      WHERE NOT r.active OR (coalesce(r.pii_token, '') IS DISTINCT FROM epoch
        AND EXCLUDED.pii_token IS NOT NULL AND EXCLUDED.pii_token IS DISTINCT FROM r.pii_token);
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
