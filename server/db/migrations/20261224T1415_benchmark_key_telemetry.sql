-- Operator-controlled telemetry only. No change to authorization or charging.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS benchmark_telemetry boolean NOT NULL DEFAULT false;
