-- usage_events_api_key_spend_idx (20270101T2231) has the same keys and predicate, plus the cost. Kept apart from that
-- build, so waiting too long for a lock here does not repeat it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

-- The index may have changed since the last migration: never drop the old one without its replacement.
DO $$
DECLARE definition text := (SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i
  WHERE i.indexrelid = to_regclass('public.usage_events_api_key_spend_idx') AND i.indisvalid AND i.indisready);
BEGIN
  IF definition IS DISTINCT FROM 'CREATE INDEX usage_events_api_key_spend_idx ON public.usage_events USING btree (api_key_id, created_at) INCLUDE (cost_cents) WHERE (api_key_id IS NOT NULL)' THEN
    RAISE EXCEPTION 'usage_events_api_key_spend_idx is missing, unusable or differs from its migration: %. Drop it if present (DROP INDEX CONCURRENTLY), build it with CREATE INDEX CONCURRENTLY and retry.', coalesce(definition, 'no valid index');
  END IF;
END $$;
--> statement-breakpoint

-- contract: no release names this index; every query it served uses usage_events_api_key_spend_idx, which has the same keys and predicate.
DROP INDEX IF EXISTS public.usage_events_api_key_id_created_idx;
--> statement-breakpoint

-- An index-only read still visits the table for pages vacuum has not marked all-visible. The table mostly grows, and at
-- the default 20% of its rows that came months apart; at 1% the unmarked part stays small.
ALTER TABLE public.usage_events SET (autovacuum_vacuum_insert_scale_factor = 0.01, autovacuum_vacuum_scale_factor = 0.02);
