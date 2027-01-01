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

-- Stop on a relation of that name that is not this index, or that an interrupted concurrent build left unusable.
DO $$
DECLARE definition text := (SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i
  WHERE i.indexrelid = to_regclass('public.usage_events_api_key_spend_idx') AND i.indisvalid AND i.indisready);
BEGIN
  IF definition IS DISTINCT FROM 'CREATE INDEX usage_events_api_key_spend_idx ON public.usage_events USING btree (api_key_id, created_at) INCLUDE (cost_cents) WHERE (api_key_id IS NOT NULL)' THEN
    RAISE EXCEPTION 'usage_events_api_key_spend_idx is missing, unusable or differs from its migration: %. Drop it if present (DROP INDEX CONCURRENTLY), build it with CREATE INDEX CONCURRENTLY and retry.', coalesce(definition, 'no valid index');
  END IF;
END $$;
