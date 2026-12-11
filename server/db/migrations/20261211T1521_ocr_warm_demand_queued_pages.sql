-- Every migration must be safe to run twice and must keep the previous release working
-- (AGENTS.md, docs/releases.md#schema-changes-expand-and-contract).
-- Scanned PDF pages the fleet's workers still hold for OCR (later batches of documents already started, not yet sent),
-- reported once a minute per worker, so a shared warm OCR pool can start a host before that work is dispatched. Nullable:
-- the previous release writes no value and a null minute is read as unknown. A count only: no organization or content.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE ocr_warm_demand ADD COLUMN IF NOT EXISTS queued_pages integer CHECK (queued_pages >= 0);
