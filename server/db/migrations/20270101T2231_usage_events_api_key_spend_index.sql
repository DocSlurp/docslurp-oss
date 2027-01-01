-- An API key's spend check sums usage_events.cost_cents over the key's last 31 days. The (api_key_id, created_at) index
-- does not hold the cost, so every event was read from the table: a busy key's first request after a quiet spell waited
-- for a page read for most of its events. This index carries the cost, so the sum reads the index alone.
-- On a large live database, first create it with CREATE INDEX CONCURRENTLY under the same name and definition; the
-- migration then skips the build, which otherwise holds back writes to usage_events until it commits.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

DO $$ BEGIN IF to_regclass('public.usage_events_api_key_spend_idx') IS NULL THEN
  CREATE INDEX usage_events_api_key_spend_idx ON public.usage_events (api_key_id, created_at) INCLUDE (cost_cents) WHERE api_key_id IS NOT NULL;
END IF; END $$;
--> statement-breakpoint

-- Stop on an index of that name that an interrupted concurrent build left unusable, or that was built differently: the
-- next migration drops the index it replaces.
DO $$
DECLARE usable boolean; definition text;
BEGIN
  SELECT i.indisvalid AND i.indisready, pg_get_indexdef(i.indexrelid) INTO usable, definition
  FROM pg_index i WHERE i.indexrelid = to_regclass('public.usage_events_api_key_spend_idx');
  IF NOT usable OR definition <> 'CREATE INDEX usage_events_api_key_spend_idx ON public.usage_events USING btree (api_key_id, created_at) INCLUDE (cost_cents) WHERE (api_key_id IS NOT NULL)' THEN
    RAISE EXCEPTION 'usage_events_api_key_spend_idx is unusable or differs from this migration: %. Drop it with DROP INDEX CONCURRENTLY and retry.', definition;
  END IF;
END $$;
