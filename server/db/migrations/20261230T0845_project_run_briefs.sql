-- Adaptive upload brief state, bounded per-doc candidate deltas, non-cascading
-- provider attempt accounting journal, and chat_turns brief provenance columns.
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
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_run_brief_candidates (
  run_id text NOT NULL REFERENCES project_run_briefs(run_id) ON DELETE CASCADE,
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
  UNIQUE (run_id, execution_generation, pass_kind)
);
--> statement-breakpoint
ALTER TABLE chat_turns
  ADD COLUMN IF NOT EXISTS turn_origin text CHECK (turn_origin IN ('user','brief_suggestion')),
  ADD COLUMN IF NOT EXISTS origin_run_id text,
  ADD COLUMN IF NOT EXISTS origin_execution_generation text,
  ADD COLUMN IF NOT EXISTS origin_delivery_revision bigint,
  ADD COLUMN IF NOT EXISTS origin_question_id text,
  ADD COLUMN IF NOT EXISTS origin_scope_json jsonb,
  ADD COLUMN IF NOT EXISTS privacy_floor text;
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
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_org_project_idx
  ON project_run_briefs (org_id, project_id, updated_at DESC);
