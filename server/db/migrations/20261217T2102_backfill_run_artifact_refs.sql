-- Backfill document_artifact_refs from every run's artifact slots (the write path is already installed, so a row
-- written meanwhile is not missed; ON CONFLICT keeps this idempotent). Reads only: no lock beyond ACCESS SHARE on
-- project_runs and documents.
INSERT INTO document_artifact_refs (document_id, slot, uri, run_id)
SELECT d.id, artifact.key, artifact.value, r.id
FROM project_runs r
CROSS JOIN LATERAL jsonb_each_text(CASE WHEN jsonb_typeof(r.artifacts) = 'object' THEN r.artifacts ELSE '{}'::jsonb END) AS artifact(key, value)
JOIN documents d ON d.id = split_part(artifact.key, ':', 1)
WHERE strpos(artifact.key, ':') > 1 AND left(artifact.value, 5) = 's3://'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Fresh statistics for the table just filled: until autovacuum analyzes it, the planner would treat it as empty and
-- could scan it in full per row in the delete trigger and the file proxy guard.
ANALYZE document_artifact_refs;
