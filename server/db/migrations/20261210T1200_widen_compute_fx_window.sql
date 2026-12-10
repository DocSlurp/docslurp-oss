-- Widen the FX staleness window on compute price receipts from 72 to 120 hours. ECB publishes no rate on TARGET
-- holidays, so 72 hours fails across Christmas, New Year and Easter; 120 hours covers Thursday 14:00Z to Tuesday 14:00Z.
-- Only widens: every existing row already satisfies the old, narrower check. The original check was unnamed, so find it
-- by its definition (fx_observed_at compared to observed_at) and replace it with a named one. Safe to re-run.
DO $$
DECLARE old_check text; window_checks integer;
BEGIN
  SET LOCAL lock_timeout = '5s';
  FOR old_check IN
    SELECT conname FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.compute_price_observations'::regclass AND contype = 'c'
      AND (conname = 'compute_price_fx_window' OR pg_get_constraintdef(oid) LIKE '%fx_observed_at >=%')
  LOOP
    EXECUTE format('ALTER TABLE public.compute_price_observations DROP CONSTRAINT %I', old_check);
  END LOOP;
  ALTER TABLE public.compute_price_observations
    ADD CONSTRAINT compute_price_fx_window
    CHECK (fx_observed_at <= observed_at AND fx_observed_at >= observed_at - interval '120 hours');
  -- A drifted database must not silently keep the old 72 hour check next to the new one.
  SELECT count(*) INTO window_checks FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.compute_price_observations'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%fx_observed_at >=%';
  IF window_checks <> 1 THEN
    RAISE EXCEPTION 'compute_price_observations: expected exactly one fx_observed_at window check, found %', window_checks;
  END IF;
END $$;
