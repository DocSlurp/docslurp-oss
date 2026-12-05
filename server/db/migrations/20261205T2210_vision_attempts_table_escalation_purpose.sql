-- Let the vision attempt ledger count table escalations. A page whose first vision read held a complex table may be read once
-- more by the table page reader (worker/src/lib/table-escalation.ts), admitted with purpose `table-escalation` and a
-- per-document distinct-page cap counted from these rows, so activity retries and worker restarts cannot widen it.
--
-- As 20261119T1648: the new CHECK is added NOT VALID (every existing row satisfies it; the old CHECK allowed a subset), and
-- only vision_run_attempts is locked.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
LOCK TABLE vision_run_attempts IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
ALTER TABLE vision_run_attempts DROP CONSTRAINT IF EXISTS vision_run_attempts_purpose_check;
--> statement-breakpoint
ALTER TABLE vision_run_attempts ADD CONSTRAINT vision_run_attempts_purpose_check
  CHECK (purpose IN ('page', 'region', 'map-ocr', 'critique', 'ocr', 'table-rescue', 'encoding-read', 'table-escalation')) NOT VALID;
