-- Widen the FX staleness window on compute price receipts from 72 to 120 hours. ECB publishes no rate on TARGET
-- holidays, so 72 hours fails across Christmas, New Year and Easter; 120 hours covers Thursday 14:00Z to Tuesday 14:00Z.
--
-- Only widens: every existing row already satisfies the old, narrower check, and every receipt the running release
-- writes still passes the new one. The original CHECK was unnamed; Postgres named it compute_price_observations_check2
-- (the third table-level CHECK of 0177_compute_observations.sql). The assertion at the end fails the migration, and so
-- rolls it back, if a drifted database would still hold more or fewer than one fx_observed_at window check.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
-- contract: replaced below in the same transaction by a wider CHECK; no code names this auto-generated constraint
ALTER TABLE compute_price_observations DROP CONSTRAINT IF EXISTS compute_price_observations_check2;
--> statement-breakpoint
-- contract: dropped only so a repeat run re-adds it; replaced below in the same transaction
ALTER TABLE compute_price_observations DROP CONSTRAINT IF EXISTS compute_price_fx_window;
--> statement-breakpoint
-- contract-compatible: 9719dcb538623bc33290863e9cb325e3238ebb90 the running release writes FX observations at most 72 hours old, which the 120 hour CHECK admits
-- contract: widens the FX window CHECK; every row the 72 hour CHECK allowed still passes
ALTER TABLE compute_price_observations ADD CONSTRAINT compute_price_fx_window
  CHECK (fx_observed_at <= observed_at AND fx_observed_at >= observed_at - interval '120 hours');
--> statement-breakpoint
DO $$
DECLARE window_checks integer;
BEGIN
  SELECT count(*) INTO window_checks FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.compute_price_observations'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%fx_observed_at >=%';
  IF window_checks <> 1 THEN
    RAISE EXCEPTION 'compute_price_observations: expected exactly one fx_observed_at window check, found %', window_checks;
  END IF;
END $$;
