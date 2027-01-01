-- An API key's spend check sums usage_events.cost_cents over the key's last 31 days. The (api_key_id, created_at) index
-- does not hold the cost, so every event was read from the table: a busy key's first request after a quiet spell waited
-- for hundreds of thousands of page reads. This index carries the cost, so the sum reads the index alone.
-- On a large live database, first create it with CREATE INDEX CONCURRENTLY under the same name and definition; the
-- migration then skips the build, which otherwise holds back writes to usage_events until it commits.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

-- IF NOT EXISTS would keep an unusable index that an interrupted concurrent build left behind.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('public.usage_events_api_key_spend_idx') AND NOT (i.indisvalid AND i.indisready)
  ) THEN
    RAISE EXCEPTION 'Invalid index left by an interrupted build: usage_events_api_key_spend_idx. Drop it with DROP INDEX CONCURRENTLY and retry.';
  END IF;
END $$;
--> statement-breakpoint

DO $$ BEGIN IF to_regclass('public.usage_events_api_key_spend_idx') IS NULL THEN
  CREATE INDEX usage_events_api_key_spend_idx ON public.usage_events (api_key_id, created_at) INCLUDE (cost_cents) WHERE api_key_id IS NOT NULL;
END IF; END $$;
--> statement-breakpoint

-- Same keys and predicate as the index above, without the cost.
-- contract: no release names this index; every query it served uses usage_events_api_key_spend_idx, which has the same keys and predicate.
DROP INDEX IF EXISTS public.usage_events_api_key_id_created_idx;
--> statement-breakpoint

-- An index-only read still visits the table for pages vacuum has not marked all-visible. The table mostly grows, and at
-- the default 20% of its rows that came months apart; at 1% the unmarked part stays small.
ALTER TABLE public.usage_events SET (autovacuum_vacuum_insert_scale_factor = 0.01, autovacuum_vacuum_scale_factor = 0.02);
