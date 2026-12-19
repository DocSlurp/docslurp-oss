-- The file proxy finds every document whose raw source is a key: those in the caller's projects decide it, and one in
-- another organization refuses it. On large live tables prebuild this same index with CREATE INDEX CONCURRENTLY and
-- verify it is valid before running the transactional migration.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_source_key_idx ON documents (source_key);
