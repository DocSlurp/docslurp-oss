-- Every migration must be safe to run twice and must keep the previous release working
-- (AGENTS.md, docs/releases.md#schema-changes-expand-and-contract).
-- Reliability history of rented compute hosts, so a worker can stop renting options that keep failing: one row per
-- provider, hardware class, host network (IPv4 /24 or IPv6 /48) and country, with launch, boot, fault, read and latency
-- counters and an optional block window. Written by workers that rent hosts (nothing in the open-source core does yet).
-- It holds provider host metadata only: no organization, document, content or credential. The previous release neither
-- reads nor writes this table.
CREATE TABLE IF NOT EXISTS public.compute_host_reliability (
  provider text NOT NULL CHECK (provider ~ '^[a-z0-9-]{1,40}$'),
  hw_class text NOT NULL CHECK (hw_class ~ '^[a-z0-9-]{1,40}$'),
  subnet text NOT NULL CHECK (length(subnet) BETWEEN 1 AND 64),
  country text NOT NULL CHECK (country ~ '^([A-Z]{2}|--)$'),
  launches integer NOT NULL DEFAULT 0 CHECK (launches >= 0),
  ready integer NOT NULL DEFAULT 0 CHECK (ready >= 0),
  boot_failures integer NOT NULL DEFAULT 0 CHECK (boot_failures >= 0),
  faults integer NOT NULL DEFAULT 0 CHECK (faults >= 0),
  boot_ms_sum bigint NOT NULL DEFAULT 0 CHECK (boot_ms_sum >= 0),
  pages_read bigint NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  pages_failed bigint NOT NULL DEFAULT 0 CHECK (pages_failed >= 0),
  read_ms_sum bigint NOT NULL DEFAULT 0 CHECK (read_ms_sum >= 0),
  -- What the same reads should have taken at the hardware's expected rate for their load: speed = expected / actual.
  expected_read_ms_sum bigint NOT NULL DEFAULT 0 CHECK (expected_read_ms_sum >= 0),
  rtt_ms_ewma real CHECK (rtt_ms_ewma IS NULL OR rtt_ms_ewma >= 0),
  last_outcome text CHECK (last_outcome IS NULL OR length(last_outcome) <= 64),
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  blocked_until timestamptz,
  block_reason text CHECK (block_reason IS NULL OR length(block_reason) <= 200),
  PRIMARY KEY (provider, hw_class, subnet, country)
);

CREATE INDEX IF NOT EXISTS compute_host_reliability_blocked_idx
  ON public.compute_host_reliability (blocked_until) WHERE blocked_until IS NOT NULL;

REVOKE ALL ON public.compute_host_reliability FROM PUBLIC;
-- The table is new here, so only owner default privileges can have granted on it, and those are table-level: revoke
-- every runtime role by name (static DDL, guarded on the role existing), then grant the worker its read and upsert.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_app') THEN
    REVOKE ALL ON public.compute_host_reliability FROM docslurp_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_backup') THEN
    REVOKE ALL ON public.compute_host_reliability FROM docslurp_backup;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_release_deploy') THEN
    REVOKE ALL ON public.compute_host_reliability FROM docslurp_release_deploy;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    REVOKE ALL ON public.compute_host_reliability FROM docslurp_worker;
    GRANT SELECT, INSERT, UPDATE ON public.compute_host_reliability TO docslurp_worker;
  END IF;
END $$;
