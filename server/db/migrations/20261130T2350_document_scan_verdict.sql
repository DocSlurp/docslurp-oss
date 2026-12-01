-- Concurrent quarantine (performance/quarantine-latency-2026-11-11/results.md, Q3). A run recorded with
-- quarantineConcurrent inspects each upload first (sniff, verified file facts, archive checks) and runs the malware scan
-- beside extraction. While that scan has not passed, the document's extraction outputs exist but must not be served:
--   'pending'  inspection accepted the file; the scan has not recorded a clean verdict yet. Nothing is served.
--   'clean'    the scan passed. Served as usual.
--   'refused'  the scan refused the file (or errored, or never answered). Nothing is served; outputs are purged.
-- NULL (every existing row, every run without the flag) is today's ordering: the scan passed before any extraction.
-- Readers serve a document's outputs only when scan_verdict IS NULL OR scan_verdict = 'clean'
-- (@docslurp/shared scanVerdictServable). Nullable with no default: no table rewrite.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS scan_verdict text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_scan_verdict_check' AND conrelid = 'documents'::regclass) THEN
    ALTER TABLE documents ADD CONSTRAINT documents_scan_verdict_check
      CHECK (scan_verdict IS NULL OR scan_verdict IN ('pending', 'clean', 'refused')) NOT VALID;
  END IF;
END $$;
