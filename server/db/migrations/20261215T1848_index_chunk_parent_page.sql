-- Deleting a page checks the referencing chunks, including when a document
-- deletion cascades to its pages. The document_id indexes cannot serve that
-- lookup. On large live tables prebuild this same index with CREATE INDEX
-- CONCURRENTLY and verify it is valid before running the transactional migration.
CREATE INDEX IF NOT EXISTS document_chunks_parent_page_id_idx ON document_chunks (parent_page_id);
