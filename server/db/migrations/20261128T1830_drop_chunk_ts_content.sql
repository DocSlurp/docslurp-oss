-- destructive-migration: release N-1 runs with SEARCH_LEXICAL_TS_CONTENT=0 (set on docslurp-app and docslurp-chat-executor
-- 2026-11-28), so its keyword fallbacks read the folded expression index (document_chunks_ts_folded_expr_idx), never
-- ts_content; the worker never names the column (it is generated), and every chunk insert lists its columns.
--
-- document_chunks.ts_content (to_tsvector('english', text), generated) and its GIN index were the English keyword index.
-- Keyword search is served by LanceDB, and its Postgres fallbacks by the folded index. Dropping a generated column is a
-- catalog change (no table rewrite) and takes its indexes with it; the brief exclusive lock waits at most lock_timeout
-- rather than queueing behind chunk writes. Self-hosted deployments: build the folded index first
-- (server/db/folded-search-index.mjs) or Postgres keyword fallbacks scan until it exists.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
ALTER TABLE document_chunks DROP COLUMN IF EXISTS ts_content;
