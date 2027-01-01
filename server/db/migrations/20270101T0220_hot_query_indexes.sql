-- Indexes for queries that still scanned whole tables. Every missing index is built with a plain CREATE INDEX in one
-- transaction, so each table's writes wait from its build until the migration commits; usage_events, the largest,
-- comes last. On a large live database, first create these indexes with CREATE INDEX CONCURRENTLY under the same names
-- and definitions. The migration skips those by name, without the table lock that CREATE INDEX IF NOT EXISTS takes even
-- when the index is there (which would wait behind long cleanup transactions).
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

-- IF NOT EXISTS would keep an unusable index that an interrupted concurrent build left behind.
DO $$
DECLARE broken text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO broken
  FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND NOT (i.indisvalid AND i.indisready) AND c.relname IN (
    'usage_events_created_at_idx', 'storage_cleanup_queue_not_before_idx', 'compute_price_observations_offer_idx',
    'kg_nodes_run_id_idx', 'kg_edges_run_id_idx', 'kg_edges_source_node_id_idx', 'kg_edges_target_node_id_idx',
    'chunk_entities_run_id_idx', 'chunk_entities_node_id_idx');
  IF broken IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid index left by an interrupted build: %. Drop it with DROP INDEX CONCURRENTLY and retry.', broken;
  END IF;
END $$;
--> statement-breakpoint

-- The cleanup drain's claim: due rows of any attempt count (storage_cleanup_queue_due_idx covers attempts < 10 only, so
-- the OR in the claim read the whole queue for every row it took).
DO $$ BEGIN IF to_regclass('public.storage_cleanup_queue_not_before_idx') IS NULL THEN
  CREATE INDEX storage_cleanup_queue_not_before_idx ON public.storage_cleanup_queue (not_before);
END IF; END $$;
--> statement-breakpoint

-- The newest valid price per offer, read for every compute admission.
DO $$ BEGIN IF to_regclass('public.compute_price_observations_offer_idx') IS NULL THEN
  CREATE INDEX compute_price_observations_offer_idx ON public.compute_price_observations (offer_id, observed_at DESC, id DESC);
END IF; END $$;
--> statement-breakpoint

-- Foreign keys without an index on the child column: each deleted run or graph node scanned these tables once per key.
DO $$ BEGIN IF to_regclass('public.kg_nodes_run_id_idx') IS NULL THEN
  CREATE INDEX kg_nodes_run_id_idx ON public.kg_nodes (run_id) WHERE run_id IS NOT NULL;
END IF; END $$;
--> statement-breakpoint
DO $$ BEGIN IF to_regclass('public.kg_edges_run_id_idx') IS NULL THEN
  CREATE INDEX kg_edges_run_id_idx ON public.kg_edges (run_id) WHERE run_id IS NOT NULL;
END IF; END $$;
--> statement-breakpoint
DO $$ BEGIN IF to_regclass('public.kg_edges_source_node_id_idx') IS NULL THEN
  CREATE INDEX kg_edges_source_node_id_idx ON public.kg_edges (source_node_id);
END IF; END $$;
--> statement-breakpoint
DO $$ BEGIN IF to_regclass('public.kg_edges_target_node_id_idx') IS NULL THEN
  CREATE INDEX kg_edges_target_node_id_idx ON public.kg_edges (target_node_id);
END IF; END $$;
--> statement-breakpoint
DO $$ BEGIN IF to_regclass('public.chunk_entities_run_id_idx') IS NULL THEN
  CREATE INDEX chunk_entities_run_id_idx ON public.chunk_entities (run_id) WHERE run_id IS NOT NULL;
END IF; END $$;
--> statement-breakpoint
DO $$ BEGIN IF to_regclass('public.chunk_entities_node_id_idx') IS NULL THEN
  CREATE INDEX chunk_entities_node_id_idx ON public.chunk_entities (node_id);
END IF; END $$;
--> statement-breakpoint

-- It expands and normalizes a whole artifact map, which the default cost hides: the planner then reads every run's map
-- instead of using project_runs_live_artifact_uris_gin_idx. A cost changes plans only, never results.
ALTER FUNCTION public.docslurp_normalized_artifact_uris(jsonb) COST 10000;
--> statement-breakpoint

-- Time windows over all usage (provider cost loss, settled totals, cost mix, budget sweeps). The BRIN index from 0198
-- expected rows in created_at order, but updates (document_id set null on delete) move old rows into recent pages, so a
-- few hours' window read several times as many rows as it returned.
DO $$ BEGIN IF to_regclass('public.usage_events_created_at_idx') IS NULL THEN
  CREATE INDEX usage_events_created_at_idx ON public.usage_events (created_at);
END IF; END $$;
