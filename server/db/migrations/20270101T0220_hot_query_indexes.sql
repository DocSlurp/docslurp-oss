-- Indexes for queries that still scanned whole tables. Every build is a plain CREATE INDEX IF NOT EXISTS and blocks its
-- table's writes for one pass. On a large live database, first create usage_events_created_at_idx with CREATE INDEX
-- CONCURRENTLY under the same name and definition; this migration then skips it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

-- Time windows over all usage (provider cost loss, settled totals, cost mix, budget sweeps). The BRIN index from 0198
-- expected rows in created_at order, but updates (document_id set null on delete) move old rows into recent pages, so a
-- few hours' window read several times as many rows as it returned.
CREATE INDEX IF NOT EXISTS usage_events_created_at_idx ON usage_events (created_at);
--> statement-breakpoint

-- The cleanup drain's claim: due rows of any attempt count (storage_cleanup_queue_due_idx covers attempts < 10 only, so
-- the OR in the claim read the whole queue for every row it took).
CREATE INDEX IF NOT EXISTS storage_cleanup_queue_not_before_idx ON storage_cleanup_queue (not_before);
--> statement-breakpoint

-- The newest valid price per offer, read for every compute admission.
CREATE INDEX IF NOT EXISTS compute_price_observations_offer_idx ON compute_price_observations (offer_id, observed_at DESC, id DESC);
--> statement-breakpoint

-- Foreign keys without an index on the child column: each deleted run or graph node scanned these tables once per key.
CREATE INDEX IF NOT EXISTS kg_nodes_run_id_idx ON kg_nodes (run_id) WHERE run_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS kg_edges_run_id_idx ON kg_edges (run_id) WHERE run_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS kg_edges_source_node_id_idx ON kg_edges (source_node_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS kg_edges_target_node_id_idx ON kg_edges (target_node_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chunk_entities_run_id_idx ON chunk_entities (run_id) WHERE run_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chunk_entities_node_id_idx ON chunk_entities (node_id);
