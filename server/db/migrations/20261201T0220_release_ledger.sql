-- A release slot stays held until its owner completes it or an operator clears it.
-- lease_until is a diagnostic deadline and never confers ownership.
CREATE SCHEMA IF NOT EXISTS docslurp_deploy;
REVOKE ALL ON SCHEMA docslurp_deploy FROM PUBLIC;

CREATE TABLE IF NOT EXISTS docslurp_deploy.release_ledger (
  holder text PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('local', 'actions')),
  candidate_sha text NOT NULL CHECK (candidate_sha ~ '^[a-f0-9]{40}$'),
  candidate_images jsonb NOT NULL,
  previous_images jsonb NOT NULL,
  previous_parser_env jsonb NOT NULL,
  phase text NOT NULL,
  lease_until timestamptz NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  outcome text CHECK (outcome IN ('success', 'failure', 'cleared')),
  CHECK ((finished_at IS NULL) = (outcome IS NULL))
);

CREATE TABLE IF NOT EXISTS docslurp_deploy.release_lock (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  holder text REFERENCES docslurp_deploy.release_ledger(holder)
);
INSERT INTO docslurp_deploy.release_lock (singleton)
  VALUES (true) ON CONFLICT (singleton) DO NOTHING;
REVOKE ALL ON docslurp_deploy.release_lock, docslurp_deploy.release_ledger FROM PUBLIC;

DO $$
BEGIN
  -- Self-hosted installations without a release role do not use the release ledger.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_release_deploy') THEN
    GRANT USAGE ON SCHEMA docslurp_deploy TO docslurp_release_deploy;
    GRANT SELECT, UPDATE (holder) ON docslurp_deploy.release_lock TO docslurp_release_deploy;
    GRANT SELECT, INSERT, UPDATE (phase, finished_at, outcome) ON docslurp_deploy.release_ledger TO docslurp_release_deploy;
  END IF;
END
$$;
