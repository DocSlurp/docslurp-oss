-- Backfill document_artifact_refs from stage outputs (document_run_stage_states.artifact_uri). Reads only, as the
-- run-slot backfill before it; ON CONFLICT keeps it idempotent.
INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
SELECT s.document_id, 'stage:' || s.stage_name, s.artifact_uri, s.run_id
FROM document_run_stage_states s
JOIN documents d ON d.id = s.document_id
WHERE s.artifact_uri IS NOT NULL AND left(s.artifact_uri, 5) = 's3://'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Fresh statistics for the table just filled: until autovacuum analyzes it, the planner would treat it as empty and
-- could scan it in full per row in the delete trigger and the file proxy guard.
ANALYZE document_artifact_refs;
