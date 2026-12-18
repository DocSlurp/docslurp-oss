-- The file proxy finds the documents whose raw source is a key within the caller's projects. On large live tables
-- prebuild this same index with CREATE INDEX CONCURRENTLY and verify it is valid before running the transactional
-- migration.
CREATE INDEX IF NOT EXISTS documents_project_source_key_idx ON documents (project_id, source_key);
