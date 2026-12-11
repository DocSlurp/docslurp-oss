-- Every migration must be safe to run twice and must keep the previous release working
-- (AGENTS.md, docs/releases.md#schema-changes-expand-and-contract).
-- The shared warm OCR pool's drain rate: OCR pages the fleet's workers finished per minute (a flow, summed like pages),
-- and the OCR jobs they held in flight with their queue report (a level, like queued_pages). The decider divides the
-- queue (now including pages in flight) by the finished-page rate, floored by the lanes in flight, instead of the routed
-- rate. Nullable: the previous release writes neither and a null minute is read as unknown. Counts only: no
-- organization or content.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE ocr_warm_demand ADD COLUMN IF NOT EXISTS completed_pages integer CHECK (completed_pages >= 0);
--> statement-breakpoint
ALTER TABLE ocr_warm_demand ADD COLUMN IF NOT EXISTS queue_lanes integer CHECK (queue_lanes >= 0);
