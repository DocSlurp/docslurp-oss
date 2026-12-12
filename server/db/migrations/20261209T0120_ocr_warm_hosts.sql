-- Every migration must be safe to run twice and must keep the previous release working
-- (AGENTS.md, docs/releases.md#schema-changes-expand-and-contract).
-- Shared warm OCR hosts for an optional OCR host adapter (off by default; nothing in the open-source core reads them):
-- hosts any worker may lease a slot on, the slot leases, recent fleet-wide OCR demand and the fleet's held target.
-- Platform bookkeeping only: no organization, document, content or credential is stored here. A host's claim token is
-- never stored (each worker derives it); the TLS pin and address are what the launching worker read before any job.
-- The previous release neither reads nor writes these tables.
CREATE TABLE IF NOT EXISTS ocr_warm_hosts (
  fleet_id text NOT NULL CHECK (length(fleet_id) BETWEEN 1 AND 200 AND fleet_id ~ '^[A-Za-z0-9_.:-]+$'),
  launch_id uuid NOT NULL,
  instance_id text UNIQUE CHECK (instance_id ~ '^i-[0-9a-f]{8,17}$'),
  -- starting: a worker is launching it (expires_at is that worker's launch lease); ready: leasable until expires_at
  -- (its lifetime less a margin); retiring: no new lease, terminated once its leases are gone.
  state text NOT NULL CHECK (state IN ('starting', 'ready', 'retiring')),
  ip text CHECK (ip ~ '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'),
  fingerprint text CHECK (fingerprint ~ '^([0-9A-F]{2}:){31}[0-9A-F]{2}$'),
  slots integer CHECK (slots BETWEEN 1 AND 32),
  hourly_usd double precision CHECK (hourly_usd >= 0 AND hourly_usd < 100),
  market text CHECK (market IN ('spot', 'on-demand')),
  launched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz,
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  -- Host time charged to jobs (slot time / slots); the rest of its life is platform cost, logged at termination.
  charged_ms double precision NOT NULL DEFAULT 0 CHECK (charged_ms >= 0),
  PRIMARY KEY (fleet_id, launch_id),
  CHECK (state <> 'ready' OR (instance_id IS NOT NULL AND ip IS NOT NULL AND fingerprint IS NOT NULL AND slots IS NOT NULL
    AND hourly_usd IS NOT NULL AND market IS NOT NULL AND ready_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS ocr_warm_slot_leases (
  fleet_id text NOT NULL,
  launch_id uuid NOT NULL,
  slot integer NOT NULL CHECK (slot BETWEEN 0 AND 31),
  lease_id uuid NOT NULL UNIQUE,
  leased_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Renewed while the job runs. An expired lease is a job whose worker stopped: its slot may still hold that job, so the
  -- slot is never leased again and the host retires.
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (fleet_id, launch_id, slot),
  FOREIGN KEY (fleet_id, launch_id) REFERENCES ocr_warm_hosts (fleet_id, launch_id) ON DELETE CASCADE
);

-- Measured OCR demand per minute across every worker: what the warm target is sized from (counts and prices only).
CREATE TABLE IF NOT EXISTS ocr_warm_demand (
  fleet_id text NOT NULL CHECK (length(fleet_id) BETWEEN 1 AND 200 AND fleet_id ~ '^[A-Za-z0-9_.:-]+$'),
  minute timestamptz NOT NULL,
  jobs integer NOT NULL DEFAULT 0 CHECK (jobs >= 0),
  pages integer NOT NULL DEFAULT 0 CHECK (pages >= 0),
  slot_ms double precision NOT NULL DEFAULT 0 CHECK (slot_ms >= 0),
  priced_slot_ms double precision NOT NULL DEFAULT 0 CHECK (priced_slot_ms >= 0),
  single_use_usd double precision NOT NULL DEFAULT 0 CHECK (single_use_usd >= 0),
  egress_usd double precision NOT NULL DEFAULT 0 CHECK (egress_usd >= 0),
  PRIMARY KEY (fleet_id, minute)
);

-- The fleet's held target (the quiet-period hold) and the latest host economics the routers reported.
CREATE TABLE IF NOT EXISTS ocr_warm_fleet_state (
  fleet_id text PRIMARY KEY CHECK (length(fleet_id) BETWEEN 1 AND 200 AND fleet_id ~ '^[A-Za-z0-9_.:-]+$'),
  held integer NOT NULL DEFAULT 0 CHECK (held BETWEEN 0 AND 16),
  satisfied_at timestamptz,
  economics jsonb,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON ocr_warm_hosts, ocr_warm_slot_leases, ocr_warm_demand, ocr_warm_fleet_state FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_app') THEN
    REVOKE ALL ON ocr_warm_hosts, ocr_warm_slot_leases, ocr_warm_demand, ocr_warm_fleet_state FROM docslurp_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ocr_warm_hosts, ocr_warm_slot_leases, ocr_warm_demand, ocr_warm_fleet_state TO docslurp_worker;
  END IF;
END $$;
