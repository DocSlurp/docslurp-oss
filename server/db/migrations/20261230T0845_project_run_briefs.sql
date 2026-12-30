-- Adaptive upload brief state, bounded per-doc candidate deltas, non-cascading
-- provider attempt accounting journal, retention purge fences,
-- and database-enforced worker/tenant/PII integrity triggers.
CREATE OR REPLACE FUNCTION public.enforce_purged_run_no_revive()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  IF OLD.artifacts_purged_at IS NOT NULL THEN
    -- Non-owner runtime roles (app, worker) may never clear a committed purge marker.
    IF NEW.artifacts_purged_at IS NULL THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.project_runs'::regclass;
      IF NOT coalesce(is_table_owner, false) THEN
        RAISE EXCEPTION 'runtime role cannot clear artifacts_purged_at once committed'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    IF NEW.artifacts_purged_at IS NOT NULL
       AND (NEW.status NOT IN ('completed', 'failed')
         OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation) THEN
      RAISE EXCEPTION 'cannot revive or rotate an artifact-purged project_runs row'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_purged_run_no_revive'
      AND tgrelid = 'public.project_runs'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_purged_run_no_revive
      BEFORE UPDATE ON public.project_runs
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_purged_run_no_revive();
  END IF;
END;
$$;
--> statement-breakpoint
-- Prevent a newly admitted document version (including a full reprocess whose predecessor is a
-- newer version at a different key and whose reuse link is NULL) from reusing a raw source_key
-- whose owning run has already been marked artifact-purged with no surviving unpurged owner.
CREATE OR REPLACE FUNCTION public.enforce_document_source_not_purged()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.source_key IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.documents src
      JOIN public.project_runs src_run ON src_run.id = src.run_id
      WHERE src.project_id = NEW.project_id
        AND src.source_key = NEW.source_key
        AND src_run.artifacts_purged_at IS NOT NULL
    ) AND NOT EXISTS (
      SELECT 1
      FROM public.documents live_doc
      LEFT JOIN public.project_runs live_run ON live_run.id = live_doc.run_id
      WHERE live_doc.project_id = NEW.project_id
        AND live_doc.source_key = NEW.source_key
        AND live_doc.purged_at IS NULL
        AND live_run.artifacts_purged_at IS NULL
    ) THEN
      RAISE EXCEPTION 'cannot reuse source_key from an artifact-purged run'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_document_source_not_purged'
      AND tgrelid = 'public.documents'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_document_source_not_purged
      BEFORE INSERT ON public.documents
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_document_source_not_purged();
  END IF;
END;
$$;
--> statement-breakpoint
-- Extend storage_cleanup_queue kind check with 'artifact_keys' (NOT VALID; validated in 0847)
-- so single-transaction artifact retention durably recovers storage deletions after errors/crashes.
DO $idem$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'storage_cleanup_queue_kind_check'
      AND conrelid = 'public.storage_cleanup_queue'::regclass
      AND pg_get_constraintdef(oid) LIKE '%''artifact_keys''%'
  ) THEN
    ALTER TABLE public.storage_cleanup_queue DROP CONSTRAINT IF EXISTS storage_cleanup_queue_kind_check;
    ALTER TABLE public.storage_cleanup_queue ADD CONSTRAINT storage_cleanup_queue_kind_check
      CHECK (kind IN ('storage_prefix', 'vector_table', 'vector_prefix', 'vector_rows', 'upload_original', 'doppler_folder', 'summary_tree_document', 'upload_skipped', 'artifact_keys')) NOT VALID;
  END IF;
END $idem$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_run_briefs (
  run_id text PRIMARY KEY REFERENCES project_runs(id) ON DELETE CASCADE,
  org_id text NOT NULL,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  execution_generation text NOT NULL,
  enrolled boolean NOT NULL DEFAULT false,
  work_status text NOT NULL DEFAULT 'idle'
    CHECK (work_status IN ('idle','claimed','settled','skipped_policy','skipped_budget','withdrawn','failed')),
  pass_completed text NOT NULL DEFAULT 'none'
    CHECK (pass_completed IN ('none','initial','settled')),
  pending_dirty boolean NOT NULL DEFAULT false,
  last_dirty_at timestamptz,
  next_due_at timestamptz NOT NULL DEFAULT now(),
  run_completed_at timestamptz,
  claim_token uuid,
  claim_fence bigint NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  physical_attempts_used integer NOT NULL DEFAULT 0,
  max_physical_attempts integer NOT NULL DEFAULT 2,
  initial_candidate_count integer,
  last_evaluated_at timestamptz,
  source_version bigint NOT NULL DEFAULT 0,
  delivery_revision bigint NOT NULL DEFAULT 0,
  visible_version integer NOT NULL DEFAULT 0,
  type_buckets jsonb NOT NULL DEFAULT '[]'::jsonb,
  scan_telemetry jsonb NOT NULL DEFAULT '{}'::jsonb,
  contributing_sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  brief jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_run_briefs_run_gen_uniq UNIQUE (run_id, execution_generation)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_run_brief_candidates (
  run_id text NOT NULL,
  execution_generation text NOT NULL,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  slot smallint NOT NULL CHECK (slot IN (1, 2)),
  page_id text NOT NULL,
  page_number integer NOT NULL CHECK (page_number >= 1),
  text_sha256 text NOT NULL,
  materialization_generation integer NOT NULL DEFAULT 0,
  policy_fingerprint text NOT NULL,
  pii_proof jsonb NOT NULL,
  processed_at timestamptz,
  evaluated_pass text CHECK (evaluated_pass IN ('initial','settled')),
  candidate_seq bigint GENERATED ALWAYS AS IDENTITY,
  committed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, execution_generation, document_id, slot),
  CONSTRAINT project_run_brief_candidates_run_gen_fkey
    FOREIGN KEY (run_id, execution_generation)
    REFERENCES project_run_briefs (run_id, execution_generation)
    ON DELETE CASCADE,
  CONSTRAINT project_run_brief_candidates_run_gen_page_uniq
    UNIQUE (run_id, execution_generation, page_id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_run_brief_attempts (
  attempt_id uuid PRIMARY KEY,
  run_id text NOT NULL,
  org_id text NOT NULL,
  project_id text NOT NULL,
  execution_generation text NOT NULL,
  pass_kind text NOT NULL CHECK (pass_kind IN ('initial','settled')),
  user_id text NOT NULL,
  api_key_id text,
  estimated_max_provider_cents numeric(12,4) NOT NULL,
  status text NOT NULL CHECK (status IN ('dispatched','usage_recorded','ambiguous','failed')),
  provider_request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_run_brief_attempts_run_gen_pass_uniq
    UNIQUE (run_id, execution_generation, pass_kind)
);
--> statement-breakpoint
-- Deterministic canonical PII policy fingerprint matching `@docslurp/shared` `runBriefPiiPolicyFingerprint`.
CREATE OR REPLACE FUNCTION public.docslurp_run_brief_pii_policy_fingerprint(p_pipeline jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  pol jsonb;
  act text;
  pats text;
  allows text;
  canonical text;
BEGIN
  pol := CASE WHEN jsonb_typeof(p_pipeline) = 'object' THEN p_pipeline->'piiPolicy' ELSE NULL END;
  IF jsonb_typeof(pol) = 'object' AND pol->'enabled' = 'true'::jsonb THEN
    act := CASE WHEN jsonb_typeof(pol->'action') = 'string' THEN pol->>'action' ELSE 'block_document' END;
    IF jsonb_typeof(pol->'patterns') = 'array' THEN
      SELECT coalesce(string_agg(to_json(val)::text, ',' ORDER BY val COLLATE "C"), '')
        INTO pats
      FROM (
        SELECT DISTINCT (elem #>> '{}') AS val
        FROM jsonb_array_elements(pol->'patterns') AS elem
        WHERE jsonb_typeof(elem) = 'string'
      ) s;
    ELSE
      pats := '';
    END IF;
    IF jsonb_typeof(pol->'allowlistPatterns') = 'array' THEN
      SELECT coalesce(string_agg(to_json(val)::text, ',' ORDER BY val COLLATE "C"), '')
        INTO allows
      FROM (
        SELECT DISTINCT (elem #>> '{}') AS val
        FROM jsonb_array_elements(pol->'allowlistPatterns') AS elem
        WHERE jsonb_typeof(elem) = 'string'
      ) s;
    ELSE
      allows := '';
    END IF;
    canonical := '{"enabled":true,"action":' || to_json(act)::text || ',"patterns":[' || pats || '],"allowlistPatterns":[' || allows || ']}';
  ELSE
    canonical := '{"enabled":false}';
  END IF;
  RETURN encode(pg_catalog.sha256(convert_to(canonical, 'UTF8')), 'hex');
END;
$$;
--> statement-breakpoint
-- Fail-closed, type-safe check that a document page is cleared under stored `documents.metadata.pii`.
-- Never raises 22P02 on malformed JSONB values; returns false whenever metadata is malformed, withheld,
-- redacted, flagged for review, blocked, or unscanned in deferred mode.
CREATE OR REPLACE FUNCTION public.docslurp_doc_pii_page_clear(
  p_status text,
  p_metadata jsonb,
  p_indexing_mode text,
  p_page_number integer
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  pii jsonb;
  scope_val text;
  is_deferred boolean;
  deferred_unmarked boolean;
  has_malformed boolean;
  is_withheld boolean;
  is_scanned boolean;
BEGIN
  IF p_status = 'pii_blocked' OR p_page_number IS NULL OR p_page_number < 1 THEN
    RETURN false;
  END IF;
  IF p_metadata IS NULL THEN
    RETURN true;
  END IF;
  IF jsonb_typeof(p_metadata) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  pii := p_metadata->'pii';
  IF pii IS NULL OR jsonb_typeof(pii) = 'null' THEN
    RETURN true;
  END IF;
  IF jsonb_typeof(pii) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  IF (pii ? 'blocked' AND pii->'blocked' IS DISTINCT FROM 'false'::jsonb AND pii->'blocked' IS DISTINCT FROM 'null'::jsonb)
     OR (pii ? 'redacted' AND pii->'redacted' IS DISTINCT FROM 'false'::jsonb AND pii->'redacted' IS DISTINCT FROM 'null'::jsonb)
     OR (pii ? 'reviewRequired' AND pii->'reviewRequired' IS DISTINCT FROM 'false'::jsonb AND pii->'reviewRequired' IS DISTINCT FROM 'null'::jsonb) THEN
    RETURN false;
  END IF;

  IF pii ? 'scope' AND jsonb_typeof(pii->'scope') NOT IN ('null', 'string') THEN
    RETURN false;
  END IF;
  scope_val := coalesce(pii->>'scope', 'none');

  IF scope_val = 'none' THEN
    IF pii ? 'withheldPages' THEN
      RETURN false;
    END IF;
  ELSIF scope_val = 'pages' THEN
    -- NULL-safe array check: a missing `withheldPages` key yields NULL jsonb_typeof and MUST fail closed.
    IF NOT (pii ? 'withheldPages')
       OR jsonb_typeof(pii->'withheldPages') IS DISTINCT FROM 'array'
       OR jsonb_array_length(pii->'withheldPages') = 0 THEN
      RETURN false;
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(pii->'withheldPages') AS elem
      WHERE jsonb_typeof(elem) IS DISTINCT FROM 'number' OR elem::text !~ '^[1-9][0-9]{0,8}$'
    ) INTO has_malformed;
    IF has_malformed THEN
      RETURN false;
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(pii->'withheldPages') AS elem
      WHERE (elem::text)::integer = p_page_number
    ) INTO is_withheld;
    IF is_withheld THEN
      RETURN false;
    END IF;
  ELSE
    RETURN false;
  END IF;

  IF (pii ? 'scanPending' AND jsonb_typeof(pii->'scanPending') NOT IN ('boolean', 'null'))
     OR (pii ? 'scanComplete' AND jsonb_typeof(pii->'scanComplete') NOT IN ('boolean', 'null')) THEN
    RETURN false;
  END IF;

  -- Exact parity with `@docslurp/shared` `piiWithholding`:
  -- An unmarked deferred outcome (neither scanPending=true nor scanComplete=true) is treated as
  -- having scanned zero pages (every page is withheld). A raw `scannedPages` list is authoritative
  -- only when `scanPending` is explicitly true.
  is_deferred := coalesce(p_indexing_mode, 'full') <> 'full';
  deferred_unmarked := is_deferred
    AND (pii->'scanPending' IS DISTINCT FROM 'true'::jsonb)
    AND (pii->'scanComplete' IS DISTINCT FROM 'true'::jsonb);
  IF deferred_unmarked THEN
    RETURN false;
  END IF;

  IF pii->'scanPending' = 'true'::jsonb THEN
    IF NOT (pii ? 'scannedPages') OR jsonb_typeof(pii->'scannedPages') IS DISTINCT FROM 'array' THEN
      RETURN false;
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(pii->'scannedPages') AS elem
      WHERE jsonb_typeof(elem) = 'number'
        AND elem::text ~ '^[1-9][0-9]{0,8}$'
        AND (elem::text)::integer = p_page_number
    ) INTO is_scanned;
    IF NOT is_scanned THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_project_run_brief_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  run_row record;
  is_trusted_publisher boolean;
  immutable_cols_unchanged boolean;
  is_completion_wake boolean;
  is_withdrawal boolean;
BEGIN
  SELECT r.id, r.org_id, r.project_id, r.status, r.execution_generation
    INTO run_row
  FROM public.project_runs r
  WHERE r.id = NEW.run_id
    AND r.org_id IS NOT NULL
    AND r.org_id = NEW.org_id
    AND r.project_id = NEW.project_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'project_run_briefs row must match owning project_runs (id, non-null org_id, project_id)'
      USING ERRCODE = '23514';
  END IF;

  -- Only principals permitted to append attempt accounting rows (table owner and API role,
  -- regardless of custom role names) may publish briefs or manage scheduler claims.
  is_trusted_publisher := pg_catalog.has_table_privilege(current_user, 'public.project_run_brief_attempts', 'INSERT');

  IF TG_OP = 'UPDATE' AND NOT is_trusted_publisher THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation THEN
      RAISE EXCEPTION 'worker role cannot mutate brief ownership or execution generation'
        USING ERRCODE = '42501';
    END IF;

    immutable_cols_unchanged :=
      NEW.enrolled = OLD.enrolled
      AND NEW.pass_completed = OLD.pass_completed
      AND NEW.claim_fence = OLD.claim_fence
      AND NEW.physical_attempts_used = OLD.physical_attempts_used
      AND NEW.max_physical_attempts = OLD.max_physical_attempts
      AND NEW.initial_candidate_count IS NOT DISTINCT FROM OLD.initial_candidate_count
      AND NEW.last_evaluated_at IS NOT DISTINCT FROM OLD.last_evaluated_at
      AND NEW.visible_version = OLD.visible_version
      AND NEW.type_buckets IS NOT DISTINCT FROM OLD.type_buckets
      AND NEW.created_at = OLD.created_at;

    is_completion_wake :=
      immutable_cols_unchanged
      AND OLD.enrolled = true
      AND OLD.work_status NOT IN ('withdrawn', 'settled')
      AND run_row.status = 'completed'
      AND run_row.execution_generation = OLD.execution_generation
      AND NEW.work_status = OLD.work_status
      AND NEW.pending_dirty = true
      AND NEW.run_completed_at IS NOT NULL
      AND NEW.brief IS NOT DISTINCT FROM OLD.brief
      AND NEW.contributing_sources IS NOT DISTINCT FROM OLD.contributing_sources
      AND NEW.scan_telemetry IS NOT DISTINCT FROM OLD.scan_telemetry
      AND NEW.claim_token IS NOT DISTINCT FROM OLD.claim_token
      AND NEW.claimed_until IS NOT DISTINCT FROM OLD.claimed_until
      AND NEW.source_version = OLD.source_version
      AND NEW.delivery_revision = OLD.delivery_revision;

    is_withdrawal :=
      immutable_cols_unchanged
      AND NEW.run_completed_at IS NOT DISTINCT FROM OLD.run_completed_at
      AND NEW.work_status = 'withdrawn'
      AND NEW.pending_dirty = false
      AND NEW.brief IS NULL
      AND NEW.contributing_sources = '[]'::jsonb
      AND NEW.scan_telemetry = '{}'::jsonb
      AND NEW.claim_token IS NULL
      AND NEW.claimed_until IS NULL
      AND NEW.source_version = OLD.source_version + 1
      AND NEW.delivery_revision = OLD.delivery_revision + 1;

    IF NOT (is_completion_wake OR is_withdrawal) THEN
      RAISE EXCEPTION 'worker role may only perform completed-run wake or monotonic null withdrawal'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_project_run_brief_integrity'
      AND tgrelid = 'public.project_run_briefs'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_project_run_brief_integrity
      BEFORE INSERT OR UPDATE ON public.project_run_briefs
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_project_run_brief_integrity();
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_project_run_brief_candidate_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  parent_row record;
  target_row record;
  proof_mode text;
  proof_coverage text;
  proof_token text;
  policy_enabled boolean;
  expected_fingerprint text;
BEGIN
  IF NEW.processed_at IS NOT NULL OR NEW.evaluated_pass IS NOT NULL THEN
    RAISE EXCEPTION 'candidate inserts must leave processed_at and evaluated_pass null'
      USING ERRCODE = '42501';
  END IF;

  -- Database-managed ordering timestamp: callers cannot spoof committed_at.
  NEW.committed_at := clock_timestamp();

  -- Validate non-empty policy fingerprint and structured pii_proof shape + mode/coverage/token pairing.
  IF length(btrim(coalesce(NEW.policy_fingerprint, ''))) = 0
     OR jsonb_typeof(NEW.pii_proof) IS DISTINCT FROM 'object'
     OR length(btrim(coalesce(NEW.pii_proof->>'clearedAt', ''))) = 0 THEN
    RAISE EXCEPTION 'candidate must supply a valid policy_fingerprint and pii_proof object'
      USING ERRCODE = '23514';
  END IF;

  proof_mode := coalesce(NEW.pii_proof->>'mode', '');
  proof_coverage := coalesce(NEW.pii_proof->>'coverageType', '');
  proof_token := NULLIF(btrim(coalesce(NEW.pii_proof->>'scanToken', '')), '');

  IF NOT (
    (proof_mode = 'none' AND proof_coverage = 'no_policy' AND proof_token IS NULL)
    OR (proof_mode = 'pii-detect' AND proof_coverage = 'full_scan' AND proof_token IS NOT NULL)
    OR (proof_mode = 'deferred-map' AND proof_coverage = 'scanned_pages' AND proof_token IS NULL)
  ) THEN
    RAISE EXCEPTION 'candidate pii_proof mode, coverageType, and scanToken combination is invalid'
      USING ERRCODE = '23514';
  END IF;

  SELECT b.org_id, b.project_id, b.enrolled, b.work_status
    INTO parent_row
  FROM public.project_run_briefs b
  WHERE b.run_id = NEW.run_id
    AND b.execution_generation = NEW.execution_generation
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'candidate parent brief does not exist for (run_id, execution_generation)'
      USING ERRCODE = '23514';
  END IF;

  -- Verify hard ownership, generation, and exact page-digest integrity first (always raises on violation).
  SELECT
    r.status AS run_status,
    r.control_state AS run_control_state,
    r.pipeline AS run_pipeline,
    d.superseded_at AS doc_superseded_at,
    d.purged_at AS doc_purged_at,
    coalesce(d.source_materialization_blocked, false) AS doc_source_blocked,
    d.status AS doc_status,
    d.metadata AS doc_metadata,
    d.indexing_mode AS doc_indexing_mode,
    d.pii_epoch AS doc_pii_epoch
    INTO target_row
  FROM public.project_runs r
  JOIN public.documents d
    ON d.id = NEW.document_id
   AND d.run_id = r.id
   AND d.org_id IS NOT NULL
   AND d.org_id = r.org_id
   AND d.project_id = r.project_id
  JOIN public.document_pages p
    ON p.id = NEW.page_id
   AND p.document_id = d.id
   AND p.run_id = r.id
   AND p.page_number = NEW.page_number
  WHERE r.id = NEW.run_id
    AND r.org_id IS NOT NULL
    AND r.org_id = parent_row.org_id
    AND r.project_id = parent_row.project_id
    AND r.execution_generation = NEW.execution_generation
    AND d.materialization_generation = NEW.materialization_generation
    AND encode(pg_catalog.sha256(convert_to(p.text, 'UTF8')), 'hex') = NEW.text_sha256;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'candidate must reference an owning page with matching tenant scope, generation, and SHA-256 digest'
      USING ERRCODE = '23514';
  END IF;

  -- Verify policy_fingerprint and proof mode against the authoritative run pipeline PII policy.
  expected_fingerprint := public.docslurp_run_brief_pii_policy_fingerprint(target_row.run_pipeline);
  IF NEW.policy_fingerprint IS DISTINCT FROM expected_fingerprint THEN
    RAISE EXCEPTION 'candidate policy_fingerprint does not match owning run PII policy'
      USING ERRCODE = '23514';
  END IF;

  policy_enabled := coalesce(
    jsonb_typeof(target_row.run_pipeline) = 'object'
    AND jsonb_typeof(target_row.run_pipeline->'piiPolicy') = 'object'
    AND (target_row.run_pipeline->'piiPolicy'->'enabled') = 'true'::jsonb,
    false
  );

  IF (policy_enabled AND proof_mode = 'none') OR (NOT policy_enabled AND proof_mode <> 'none') THEN
    RAISE EXCEPTION 'candidate pii_proof mode disagrees with owning run PII policy enabled state'
      USING ERRCODE = '23514';
  END IF;

  -- Reject query-materialized or PII-blocked page ledger rows.
  IF EXISTS (
    SELECT 1
    FROM public.document_page_states ps
    WHERE ps.document_id = NEW.document_id
      AND ps.page_number = NEW.page_number
      AND (ps.materialized_by = 'query' OR ps.state = 'blocked-pii')
  ) THEN
    RAISE EXCEPTION 'candidate cannot reference a query-materialized or PII-blocked page'
      USING ERRCODE = '23514';
  END IF;

  -- Verify stored document PII metadata clears this exact page (fail closed on malformed JSON).
  IF NOT public.docslurp_doc_pii_page_clear(
    target_row.doc_status,
    target_row.doc_metadata,
    target_row.doc_indexing_mode,
    NEW.page_number
  ) THEN
    RAISE EXCEPTION 'candidate page is not cleared by document PII metadata'
      USING ERRCODE = '23514';
  END IF;

  -- Deferred-map proof is permitted ONLY for deferred indexing modes with an actual map row,
  -- non-query page ledger state, and affirmative deferred scan metadata under withholding policies.
  IF proof_mode = 'deferred-map' THEN
    IF coalesce(target_row.doc_indexing_mode, 'full') = 'full' THEN
      RAISE EXCEPTION 'deferred-map candidate proof is not permitted for full-index documents'
        USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.document_maps m
      WHERE m.document_id = NEW.document_id
        AND m.run_id = NEW.run_id
    ) OR NOT EXISTS (
      SELECT 1
      FROM public.document_page_states ps
      WHERE ps.document_id = NEW.document_id
        AND ps.page_number = NEW.page_number
        AND ps.state IN ('parsed', 'indexed')
        AND coalesce(ps.materialized_by, 'ingest') <> 'query'
    ) THEN
      RAISE EXCEPTION 'deferred-map candidate proof requires a persisted document map and non-query parsed/indexed page state'
        USING ERRCODE = '23514';
    END IF;
    IF coalesce(target_row.run_pipeline->'piiPolicy'->>'action', 'block_document') <> 'flag_for_review'
       AND jsonb_typeof(target_row.run_pipeline->'piiPolicy'->'patterns') = 'array'
       AND jsonb_array_length(target_row.run_pipeline->'piiPolicy'->'patterns') > 0 THEN
      IF jsonb_typeof(target_row.doc_metadata) IS DISTINCT FROM 'object'
         OR jsonb_typeof(target_row.doc_metadata->'pii') IS DISTINCT FROM 'object'
         OR (
           (target_row.doc_metadata->'pii'->'scanComplete') IS DISTINCT FROM 'true'::jsonb
           AND NOT (
             (target_row.doc_metadata->'pii'->'scanPending') = 'true'::jsonb
             AND jsonb_typeof(target_row.doc_metadata->'pii'->'scannedPages') = 'array'
             AND EXISTS (
               SELECT 1
               FROM jsonb_array_elements(target_row.doc_metadata->'pii'->'scannedPages') AS elem
               WHERE jsonb_typeof(elem) = 'number'
                 AND elem::text ~ '^[1-9][0-9]{0,8}$'
                 AND (elem::text)::integer = NEW.page_number
             )
           )
         ) THEN
        RAISE EXCEPTION 'deferred-map candidate proof under withholding policy requires affirmative scanned page metadata'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  -- For full-scan PII proof, verify completed clean pii-detect stage, document pii_epoch, and in-flight page-index pii_basis.
  IF proof_mode = 'pii-detect' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.document_run_stage_states s
      WHERE s.run_id = NEW.run_id
        AND s.document_id = NEW.document_id
        AND s.stage_name = 'pii-detect'
        AND s.status = 'completed'
        AND s.attempt_token = proof_token
        AND coalesce(target_row.doc_pii_epoch, '') = proof_token
        AND s.stats->'blocked' = 'false'::jsonb
        AND s.stats->'redacted' = 'false'::jsonb
        AND s.stats->'reviewRequired' = 'false'::jsonb
        AND s.stats->>'withholding' IN ('none', 'pages')
    ) THEN
      RAISE EXCEPTION 'candidate pii-detect proof must match completed clean pii-detect stage and document pii_epoch'
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.document_run_stage_states pi
      WHERE pi.run_id = NEW.run_id
        AND pi.document_id = NEW.document_id
        AND pi.stage_name = 'page-index'
        AND pi.status = 'processing'
        AND coalesce(pi.stats->'reused', 'false'::jsonb) IS DISTINCT FROM 'true'::jsonb
        AND pi.pii_basis IS DISTINCT FROM proof_token
    ) THEN
      RAISE EXCEPTION 'in-flight page-index pii_basis must match candidate pii-detect scanToken'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Ephemeral scheduling ineligibility (e.g. pause_requested, brief settled concurrently,
  -- unenrolled, or document blocked/superseded) silently skips the optional candidate
  -- without aborting the enclosing page write transaction.
  IF parent_row.enrolled IS NOT TRUE
     OR parent_row.work_status IN ('withdrawn', 'settled')
     OR target_row.run_control_state IS NOT NULL
     OR target_row.run_status NOT IN ('queued', 'processing', 'completed')
     OR target_row.doc_superseded_at IS NOT NULL
     OR target_row.doc_purged_at IS NOT NULL
     OR target_row.doc_source_blocked = true
     OR target_row.doc_status IN ('failed', 'cancelled', 'pii_blocked') THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_project_run_brief_candidate_integrity'
      AND tgrelid = 'public.project_run_brief_candidates'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_project_run_brief_candidate_integrity
      BEFORE INSERT ON public.project_run_brief_candidates
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_project_run_brief_candidate_integrity();
  END IF;
END;
$$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS project_run_briefs_org_active_claim_idx
  ON project_run_briefs (org_id)
  WHERE work_status = 'claimed';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_due_idx
  ON project_run_briefs (next_due_at ASC, run_id ASC)
  WHERE enrolled = true AND pending_dirty = true AND work_status = 'idle';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_claimed_expiry_idx
  ON project_run_briefs (claimed_until ASC, run_id ASC)
  WHERE work_status = 'claimed';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_project_id_idx
  ON project_run_briefs (project_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_org_project_idx
  ON project_run_briefs (org_id, project_id, updated_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_candidates_unprocessed_idx
  ON project_run_brief_candidates (committed_at ASC, run_id ASC)
  WHERE processed_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_candidates_unseen_idx
  ON project_run_brief_candidates (run_id, execution_generation, candidate_seq DESC)
  WHERE evaluated_pass IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_candidates_doc_idx
  ON project_run_brief_candidates (document_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_attempts_open_idx
  ON project_run_brief_attempts (updated_at ASC, attempt_id ASC)
  WHERE status IN ('dispatched', 'ambiguous');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_attempts_org_daily_idx
  ON project_run_brief_attempts (org_id, created_at DESC);
