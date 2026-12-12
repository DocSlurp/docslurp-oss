-- Every migration must be safe to run twice and must keep the previous release working
-- (AGENTS.md, docs/releases.md#schema-changes-expand-and-contract).
-- Operator-owned runtime settings for an optional cold-capacity planner (off by default; nothing in the open-source core
-- reads them): per compute fleet, the planner's mode and its hourly spend cap, changed without a deploy. A missing row
-- leaves the worker's configured defaults. Runtime roles read them; only the owner writes. No organization, document,
-- content or credential is stored here. The previous release neither reads nor writes this table.
CREATE TABLE IF NOT EXISTS public.compute_capacity_planner_settings (
  fleet_id text PRIMARY KEY CHECK (length(fleet_id) BETWEEN 1 AND 200 AND fleet_id ~ '^[A-Za-z0-9_.:-]+$'),
  mode text NOT NULL CHECK (mode IN ('off', 'shadow', 'on')),
  -- Null keeps the configured cap; 0 refuses every cold start the planner would make.
  hourly_cap_cents integer CHECK (hourly_cap_cents BETWEEN 0 AND 100000),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- The planner's spend read sums each fleet's allocation time in the last hour, released allocations included. A plain
-- build: the ledger holds one row per instance launch (empty in production on 2026-12-09), so its lock is brief.
CREATE INDEX IF NOT EXISTS compute_allocation_released_recent_idx
  ON public.compute_allocation_reservations (fleet_id, released_at) WHERE released_at IS NOT NULL;

REVOKE ALL ON public.compute_capacity_planner_settings FROM PUBLIC;
-- The table is new here, so only owner default privileges can have granted on it, and those are table-level: revoke
-- every runtime role by name (static DDL, guarded on the role existing), then grant the worker its read.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_app') THEN
    REVOKE ALL ON public.compute_capacity_planner_settings FROM docslurp_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_backup') THEN
    REVOKE ALL ON public.compute_capacity_planner_settings FROM docslurp_backup;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_release_deploy') THEN
    REVOKE ALL ON public.compute_capacity_planner_settings FROM docslurp_release_deploy;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    REVOKE ALL ON public.compute_capacity_planner_settings FROM docslurp_worker;
    GRANT SELECT ON public.compute_capacity_planner_settings TO docslurp_worker;
  END IF;
END $$;
