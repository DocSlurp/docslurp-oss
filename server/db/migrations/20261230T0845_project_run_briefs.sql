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
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.project_runs'::regclass;
    IF NOT coalesce(is_table_owner, false) THEN
      -- Non-owner runtime roles (app, worker) may never clear a committed purge marker,
      -- change status, or rotate execution_generation on an artifact-purged run.
      IF NEW.artifacts_purged_at IS NULL THEN
        RAISE EXCEPTION 'runtime role cannot clear artifacts_purged_at once committed'
          USING ERRCODE = '55000';
      END IF;
      IF NEW.status IS DISTINCT FROM OLD.status
         OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation THEN
        RAISE EXCEPTION 'cannot revive, change status, or rotate an artifact-purged project_runs row'
          USING ERRCODE = '55000';
      END IF;
    ELSIF NEW.artifacts_purged_at IS NOT NULL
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
-- Normalize a raw storage key or s3://<bucket>/<key> URI to its trimmed bucket-relative key.
CREATE OR REPLACE FUNCTION public.docslurp_normalize_storage_key(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT nullif(
    regexp_replace(
      btrim(p_raw),
      '^s3://[^/]+/',
      '',
      'i'
    ),
    ''
  );
$$;
--> statement-breakpoint
-- Normalize a storage key/URI only when it is a relative key or belongs to the exact bucket `p_bucket`.
CREATE OR REPLACE FUNCTION public.docslurp_normalize_storage_key_for_bucket(p_raw text, p_bucket text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_raw IS NULL THEN NULL
    WHEN btrim(p_raw) ~* '^s3://' THEN
      CASE
        WHEN p_bucket IS NOT NULL
             AND p_bucket <> ''
             AND position('/' in substr(btrim(p_raw), 6)) = length(p_bucket) + 1
             AND lower(split_part(substr(btrim(p_raw), 6), '/', 1)) = lower(p_bucket)
          THEN nullif(substr(btrim(p_raw), 6 + length(p_bucket) + 1), '')
        ELSE NULL
      END
    ELSE nullif(btrim(p_raw), '')
  END;
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_blocked_norm_source_key_idx
  ON public.documents (public.docslurp_normalize_storage_key(source_key))
  WHERE source_key IS NOT NULL AND source_materialization_blocked = true;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_blocked_norm_parse_key_idx
  ON public.documents (public.docslurp_normalize_storage_key(parse_source_key))
  WHERE parse_source_key IS NOT NULL AND source_materialization_blocked = true;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_runs_artifacts_purged_idx
  ON public.project_runs (id)
  WHERE artifacts_purged_at IS NOT NULL;
--> statement-breakpoint
-- Statement-level fence preventing newly admitted or updated documents (including full reprocesses,
-- s3:// URI forms, whitespace padding, cross-project copies, and parse_source_key reuses) from
-- pointing at a source key whose owning run was artifact-purged with no pre-existing live owner.
CREATE OR REPLACE FUNCTION public.enforce_document_source_not_purged_ins()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (
    WITH incoming AS (
      SELECT DISTINCT key_val
      FROM (
        SELECT public.docslurp_normalize_storage_key(n.source_key) AS key_val
        FROM new_rows n
        WHERE n.source_key IS NOT NULL
          AND n.purged_at IS NULL
          AND coalesce(n.source_materialization_blocked, false) = false
        UNION ALL
        SELECT public.docslurp_normalize_storage_key(n.parse_source_key) AS key_val
        FROM new_rows n
        WHERE n.parse_source_key IS NOT NULL
          AND n.purged_at IS NULL
          AND coalesce(n.source_materialization_blocked, false) = false
      ) raw_in
      WHERE key_val IS NOT NULL
    ),
    purged_matches AS (
      SELECT i.key_val
      FROM incoming i
      JOIN public.documents src
        ON src.source_materialization_blocked = true
       AND src.source_key IS NOT NULL
       AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
      WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
      UNION
      SELECT i.key_val
      FROM incoming i
      JOIN public.documents src
        ON src.source_materialization_blocked = true
       AND src.parse_source_key IS NOT NULL
       AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
      WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
      UNION
      SELECT i.key_val
      FROM incoming i
      JOIN (
        SELECT src.id, public.docslurp_normalize_storage_key(src.source_key) AS k
        FROM public.project_runs src_run
        JOIN public.documents src ON src.run_id = src_run.id
        WHERE src_run.artifacts_purged_at IS NOT NULL
          AND src.source_key IS NOT NULL
        UNION ALL
        SELECT src.id, public.docslurp_normalize_storage_key(src.parse_source_key) AS k
        FROM public.project_runs src_run
        JOIN public.documents src ON src.run_id = src_run.id
        WHERE src_run.artifacts_purged_at IS NOT NULL
          AND src.parse_source_key IS NOT NULL
      ) purged_run_src ON purged_run_src.k = i.key_val
      WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = purged_run_src.id)
    )
    SELECT 1
    FROM purged_matches pm
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.documents live_doc
      LEFT JOIN public.project_runs live_run ON live_run.id = live_doc.run_id
      WHERE live_doc.purged_at IS NULL
        AND coalesce(live_doc.source_materialization_blocked, false) = false
        AND (live_run.id IS NULL OR live_run.artifacts_purged_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = live_doc.id)
        AND (
          (live_doc.source_key IS NOT NULL AND public.docslurp_normalize_storage_key(live_doc.source_key) = pm.key_val)
          OR (live_doc.parse_source_key IS NOT NULL AND public.docslurp_normalize_storage_key(live_doc.parse_source_key) = pm.key_val)
        )
    )
  ) THEN
    RAISE EXCEPTION 'cannot reuse source_key or parse_source_key from an artifact-purged run'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_document_source_not_purged_upd()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF EXISTS (
    WITH incoming AS (
      SELECT DISTINCT key_val
      FROM (
        SELECT public.docslurp_normalize_storage_key(n.source_key) AS key_val
        FROM new_rows n
        JOIN old_rows o ON o.id = n.id
        WHERE n.source_key IS NOT NULL
          AND n.purged_at IS NULL
          AND coalesce(n.source_materialization_blocked, false) = false
          AND public.docslurp_normalize_storage_key(n.source_key)
              IS DISTINCT FROM public.docslurp_normalize_storage_key(o.source_key)
        UNION ALL
        SELECT public.docslurp_normalize_storage_key(n.parse_source_key) AS key_val
        FROM new_rows n
        JOIN old_rows o ON o.id = n.id
        WHERE n.parse_source_key IS NOT NULL
          AND n.purged_at IS NULL
          AND coalesce(n.source_materialization_blocked, false) = false
          AND public.docslurp_normalize_storage_key(n.parse_source_key)
              IS DISTINCT FROM public.docslurp_normalize_storage_key(o.parse_source_key)
      ) raw_in
      WHERE key_val IS NOT NULL
    ),
    purged_matches AS (
      SELECT i.key_val
      FROM incoming i
      JOIN public.documents src
        ON src.source_materialization_blocked = true
       AND src.source_key IS NOT NULL
       AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
      WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
      UNION
      SELECT i.key_val
      FROM incoming i
      JOIN public.documents src
        ON src.source_materialization_blocked = true
       AND src.parse_source_key IS NOT NULL
       AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
      WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
      UNION
      SELECT i.key_val
      FROM incoming i
      JOIN (
        SELECT src.id, public.docslurp_normalize_storage_key(src.source_key) AS k
        FROM public.project_runs src_run
        JOIN public.documents src ON src.run_id = src_run.id
        WHERE src_run.artifacts_purged_at IS NOT NULL
          AND src.source_key IS NOT NULL
        UNION ALL
        SELECT src.id, public.docslurp_normalize_storage_key(src.parse_source_key) AS k
        FROM public.project_runs src_run
        JOIN public.documents src ON src.run_id = src_run.id
        WHERE src_run.artifacts_purged_at IS NOT NULL
          AND src.parse_source_key IS NOT NULL
      ) purged_run_src ON purged_run_src.k = i.key_val
      WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = purged_run_src.id)
    )
    SELECT 1
    FROM purged_matches pm
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.documents live_doc
      LEFT JOIN public.project_runs live_run ON live_run.id = live_doc.run_id
      WHERE live_doc.purged_at IS NULL
        AND coalesce(live_doc.source_materialization_blocked, false) = false
        AND (live_run.id IS NULL OR live_run.artifacts_purged_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = live_doc.id)
        AND (
          (live_doc.source_key IS NOT NULL AND public.docslurp_normalize_storage_key(live_doc.source_key) = pm.key_val)
          OR (live_doc.parse_source_key IS NOT NULL AND public.docslurp_normalize_storage_key(live_doc.parse_source_key) = pm.key_val)
        )
    )
  ) THEN
    RAISE EXCEPTION 'cannot reuse source_key or parse_source_key from an artifact-purged run'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  DROP TRIGGER IF EXISTS trg_enforce_document_source_not_purged ON public.documents;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_document_source_not_purged_ins'
      AND tgrelid = 'public.documents'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_document_source_not_purged_ins
      AFTER INSERT ON public.documents
      REFERENCING NEW TABLE AS new_rows
      FOR EACH STATEMENT
      EXECUTE FUNCTION public.enforce_document_source_not_purged_ins();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_document_source_not_purged_upd'
      AND tgrelid = 'public.documents'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_document_source_not_purged_upd
      AFTER UPDATE ON public.documents
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
      FOR EACH STATEMENT
      EXECUTE FUNCTION public.enforce_document_source_not_purged_upd();
  END IF;
END;
$$;
--> statement-breakpoint
-- Dedicated, DB-authorized manifest queue for single-transaction artifact retention recovery and
-- temporary upload/creation holds. Survives run deletion (no ON DELETE CASCADE) and stays completely
-- separate from legacy `storage_cleanup_queue` so older release drainers never touch or exhaust it.
CREATE TABLE IF NOT EXISTS run_artifact_cleanup_queue (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL CHECK (org_id <> ''),
  project_id text NOT NULL CHECK (project_id <> ''),
  run_id text NOT NULL CHECK (run_id <> ''),
  storage_bucket text NOT NULL CHECK (storage_bucket <> ''),
  authorized_keys text[] NOT NULL CHECK (cardinality(authorized_keys) > 0),
  pending_keys text[] NOT NULL CHECK (cardinality(pending_keys) > 0 AND pending_keys <@ authorized_keys),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  not_before timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT run_artifact_cleanup_queue_run_bucket_uniq UNIQUE (run_id, storage_bucket)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS run_artifact_cleanup_queue_due_idx
  ON run_artifact_cleanup_queue (not_before ASC, id ASC);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_run_artifact_cleanup_queue_auth()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  run_artifacts jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT coalesce(r.artifacts, '{}'::jsonb)
      INTO run_artifacts
    FROM public.project_runs r
    WHERE r.id = NEW.run_id
      AND r.org_id = NEW.org_id
      AND r.project_id = NEW.project_id
      AND r.artifacts_purged_at IS NOT NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'run_artifact_cleanup_queue requires an artifact-purged project_runs row matching (run_id, org_id, project_id)'
        USING ERRCODE = '23514';
    END IF;

    -- Every authorized key must be a safe normalized relative key actually owned by this purged run.
    IF EXISTS (
      SELECT 1
      FROM unnest(NEW.authorized_keys) AS k(val)
      WHERE k.val IS NULL
         OR k.val = ''
         OR k.val <> btrim(k.val)
         OR k.val ~* '^s3://'
         OR left(k.val, 1) = '/'
         OR position('..' in k.val) > 0
         OR position('//' in k.val) > 0
    ) THEN
      RAISE EXCEPTION 'run_artifact_cleanup_queue authorized_keys must contain safe normalized relative keys'
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      WITH owned_keys AS (
        SELECT public.docslurp_normalize_storage_key_for_bucket(d.source_key, NEW.storage_bucket) AS k
        FROM public.documents d
        WHERE d.run_id = NEW.run_id AND d.source_key IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(d.parse_source_key, NEW.storage_bucket) AS k
        FROM public.documents d
        WHERE d.run_id = NEW.run_id AND d.parse_source_key IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(a.value, NEW.storage_bucket) AS k
        FROM jsonb_each_text(run_artifacts) AS a(key, value)
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(ps.artifact_uri, NEW.storage_bucket) AS k
        FROM public.project_run_stage_states ps
        WHERE ps.run_id = NEW.run_id AND ps.artifact_uri IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(ds.artifact_uri, NEW.storage_bucket) AS k
        FROM public.document_run_stage_states ds
        WHERE (ds.run_id = NEW.run_id OR ds.document_id IN (SELECT id FROM public.documents WHERE run_id = NEW.run_id))
          AND ds.artifact_uri IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(ar.uri, NEW.storage_bucket) AS k
        FROM public.document_artifact_refs ar
        WHERE ar.run_id = NEW.run_id OR ar.document_id IN (SELECT id FROM public.documents WHERE run_id = NEW.run_id)
      )
      SELECT 1
      FROM unnest(NEW.authorized_keys) AS req(k)
      WHERE NOT EXISTS (
        SELECT 1 FROM owned_keys o WHERE o.k = req.k
      )
    ) THEN
      RAISE EXCEPTION 'run_artifact_cleanup_queue authorized_keys contains a key not owned by purged run %', NEW.run_id
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE: freeze identity, tenant scope, bucket, and authorized_keys; allow pending_keys only to shrink.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.storage_bucket IS DISTINCT FROM OLD.storage_bucket
     OR NEW.authorized_keys IS DISTINCT FROM OLD.authorized_keys
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'run_artifact_cleanup_queue authorization fields are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF NOT (NEW.pending_keys <@ OLD.pending_keys) THEN
    RAISE EXCEPTION 'run_artifact_cleanup_queue pending_keys may only shrink'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'run_artifact_cleanup_queue attempts cannot decrease'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_run_artifact_cleanup_queue_auth'
      AND tgrelid = 'public.run_artifact_cleanup_queue'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_run_artifact_cleanup_queue_auth
      BEFORE INSERT OR UPDATE ON public.run_artifact_cleanup_queue
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_run_artifact_cleanup_queue_auth();
  END IF;
END;
$$;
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
  estimated_max_provider_cents numeric(12,4) NOT NULL CHECK (estimated_max_provider_cents >= 0),
  status text NOT NULL CHECK (status IN ('dispatched','usage_recorded','ambiguous','failed')),
  provider_request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_run_brief_attempts_run_gen_pass_uniq
    UNIQUE (run_id, execution_generation, pass_kind)
);
--> statement-breakpoint
-- Enforce immutable attribution, monotonic settlement transitions, write-once provider_request_id,
-- and terminal freeze on `project_run_brief_attempts` (allowing identical idempotent retries).
CREATE OR REPLACE FUNCTION public.enforce_project_run_brief_attempt_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.attempt_id IS DISTINCT FROM OLD.attempt_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation
     OR NEW.pass_kind IS DISTINCT FROM OLD.pass_kind
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.api_key_id IS DISTINCT FROM OLD.api_key_id
     OR NEW.estimated_max_provider_cents IS DISTINCT FROM OLD.estimated_max_provider_cents
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'project_run_brief_attempts attribution columns are immutable'
      USING ERRCODE = '55000';
  END IF;

  -- Finalized rows (`usage_recorded` or `failed`) are frozen; only exact idempotent no-ops pass.
  IF OLD.status IN ('usage_recorded', 'failed') THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.provider_request_id IS DISTINCT FROM OLD.provider_request_id
       OR NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
      RAISE EXCEPTION 'finalized project_run_brief_attempts row (%) is immutable', OLD.status
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  -- Once ambiguous, an attempt may reconcile to usage_recorded or failed, never regress to dispatched.
  IF OLD.status = 'ambiguous' AND NEW.status NOT IN ('ambiguous', 'usage_recorded', 'failed') THEN
    RAISE EXCEPTION 'ambiguous project_run_brief_attempts row cannot transition to %', NEW.status
      USING ERRCODE = '55000';
  END IF;

  -- provider_request_id is write-once once populated.
  IF OLD.provider_request_id IS NOT NULL AND NEW.provider_request_id IS DISTINCT FROM OLD.provider_request_id THEN
    RAISE EXCEPTION 'project_run_brief_attempts provider_request_id is immutable once set'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'project_run_brief_attempts updated_at cannot move backward'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_project_run_brief_attempt_immutability'
      AND tgrelid = 'public.project_run_brief_attempts'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_project_run_brief_attempt_immutability
      BEFORE UPDATE ON public.project_run_brief_attempts
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_project_run_brief_attempt_immutability();
  END IF;
END;
$$;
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

  -- For full-scan PII proof, verify completed clean pii-detect stage, document pii_epoch,
  -- page-level withholding consistency, and in-flight page-index pii_basis.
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
        AND (
          s.stats->>'withholding' = 'none'
          OR (
            s.stats->>'withholding' = 'pages'
            AND jsonb_typeof(target_row.doc_metadata) = 'object'
            AND jsonb_typeof(target_row.doc_metadata->'pii') = 'object'
            AND target_row.doc_metadata->'pii'->>'scope' = 'pages'
            AND jsonb_typeof(s.stats->'withheldPages') = 'array'
            AND jsonb_array_length(s.stats->'withheldPages') > 0
            AND NOT EXISTS (
              SELECT 1
              FROM jsonb_array_elements(s.stats->'withheldPages') AS wp
              WHERE jsonb_typeof(wp) IS DISTINCT FROM 'number'
                 OR wp::text !~ '^[1-9][0-9]{0,8}$'
                 OR (wp::text)::integer = NEW.page_number
            )
          )
        )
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
-- Prevent in-place forging of `document_run_stage_states.pii_basis` on an already running stage
-- attempt, and require any non-null `pii_basis` to match the completed `pii-detect` epoch for
-- `(run_id, document_id)` (either `<epoch>` or `'pre:' || <epoch>`).
CREATE OR REPLACE FUNCTION public.enforce_stage_state_pii_basis_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  cur_epoch text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.pii_basis IS DISTINCT FROM OLD.pii_basis THEN
    IF NEW.attempt_token IS NOT DISTINCT FROM OLD.attempt_token
       AND NEW.attempts <= OLD.attempts THEN
      RAISE EXCEPTION 'cannot mutate document_run_stage_states.pii_basis in place without starting a new stage attempt'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.pii_basis IS NOT NULL THEN
    SELECT coalesce(p.attempt_token, '')
      INTO cur_epoch
    FROM public.document_run_stage_states p
    WHERE p.run_id = NEW.run_id
      AND p.document_id = NEW.document_id
      AND p.stage_name = 'pii-detect'
      AND p.status = 'completed';

    IF NOT FOUND OR (NEW.pii_basis <> cur_epoch AND NEW.pii_basis <> ('pre:' || cur_epoch)) THEN
      RAISE EXCEPTION 'document_run_stage_states.pii_basis must match completed pii-detect epoch'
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
    WHERE tgname = 'trg_enforce_stage_state_pii_basis_integrity'
      AND tgrelid = 'public.document_run_stage_states'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_stage_state_pii_basis_integrity
      BEFORE INSERT OR UPDATE OF pii_basis ON public.document_run_stage_states
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_stage_state_pii_basis_integrity();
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
