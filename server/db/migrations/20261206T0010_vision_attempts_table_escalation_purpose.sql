-- Let the vision attempt ledger count table escalations. A page whose first vision read held a complex table may be read once
-- more by the table page reader (worker/src/lib/table-escalation.ts), admitted with purpose `table-escalation` and a
-- per-document distinct-page cap counted from these rows, so activity retries and worker restarts cannot widen it.
--
-- Ships one release after the worker stopped naming this constraint (its startup guard reads every CHECK on the table),
-- so replacing it is compatible with the running release. As 20261119T1648: the new CHECK is added NOT VALID (every
-- existing row satisfies it; the old CHECK allowed a subset), and only vision_run_attempts is locked.
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
LOCK TABLE vision_run_attempts IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- contract: replaced below in the same transaction by a superset CHECK; the running release no longer names it
ALTER TABLE vision_run_attempts DROP CONSTRAINT IF EXISTS vision_run_attempts_purpose_check;
--> statement-breakpoint
-- contract-compatible: 110ee140f721a3c20376a08febd6d427b2c0ec1f the running release writes only purposes the widened CHECK admits
-- contract: widens the purpose CHECK (NOT VALID); every value the old CHECK allowed still passes
ALTER TABLE vision_run_attempts ADD CONSTRAINT vision_run_attempts_purpose_check
  CHECK (purpose IN ('page', 'region', 'map-ocr', 'critique', 'ocr', 'table-rescue', 'encoding-read', 'table-escalation')) NOT VALID;
