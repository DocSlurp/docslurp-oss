-- The file proxy refuses a URI any document of the caller's projects lists as withheld (documentWithholdsUri: `?|` on
-- the list). On large live tables prebuild this same index with CREATE INDEX CONCURRENTLY and verify it is valid
-- before running the transactional migration.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_withheld_artifact_uris_idx ON documents
  USING gin ((metadata -> 'pii' -> 'withheldArtifactUris'))
  WHERE jsonb_typeof(metadata -> 'pii' -> 'withheldArtifactUris') = 'array';
