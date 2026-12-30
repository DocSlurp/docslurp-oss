-- Adaptive upload brief state, bounded per-doc candidate deltas, non-cascading
-- provider attempt accounting journal, and database-enforced worker/tenant integrity triggers.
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
CREATE OR REPLACE FUNCTION public.enforce_project_run_brief_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  run_row record;
  is_trusted_publisher boolean;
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

    is_completion_wake :=
      OLD.enrolled = true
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
      NEW.work_status = 'withdrawn'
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
BEGIN
  IF NEW.processed_at IS NOT NULL OR NEW.evaluated_pass IS NOT NULL THEN
    RAISE EXCEPTION 'candidate inserts must leave processed_at and evaluated_pass null'
      USING ERRCODE = '42501';
  END IF;

  -- Database-managed ordering timestamp: callers cannot spoof committed_at.
  NEW.committed_at := clock_timestamp();

  -- Validate non-empty policy fingerprint and structured pii_proof shape.
  IF length(btrim(coalesce(NEW.policy_fingerprint, ''))) = 0
     OR jsonb_typeof(NEW.pii_proof) IS DISTINCT FROM 'object'
     OR coalesce(NEW.pii_proof->>'mode', '') NOT IN ('none', 'pii-detect', 'deferred-map')
     OR coalesce(NEW.pii_proof->>'coverageType', '') NOT IN ('no_policy', 'full_scan', 'scanned_pages')
     OR length(btrim(coalesce(NEW.pii_proof->>'clearedAt', ''))) = 0 THEN
    RAISE EXCEPTION 'candidate must supply a valid policy_fingerprint and pii_proof object'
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
    d.superseded_at AS doc_superseded_at,
    d.purged_at AS doc_purged_at,
    coalesce(d.source_materialization_blocked, false) AS doc_source_blocked,
    d.status AS doc_status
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
