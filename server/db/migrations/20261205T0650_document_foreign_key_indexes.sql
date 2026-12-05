-- Foreign keys to documents without an index on the child column. Every delete from documents ran one sequential scan
-- of each table below per deleted document: the foreign-key check (or the ON DELETE SET NULL update) filters the child
-- by document_id, and nothing served it. A batch delete of 500 documents scanned each table 500 times, which is what
-- migration 0198 fixed for the other children of documents. document_corrections already has a unique index on
-- document_id, and every other child of documents already leads an index with its document column.
--
-- audit_log and remote_media_jobs hold many rows without a document, so their indexes are partial; the check
-- (document_id = $1) implies the predicate, and the index stays small. chat_run_dependencies and search_index_staleness
-- declare document_id NOT NULL, so theirs are plain.
--
-- Locking: as 0198, each build holds SHARE on its table for one pass (CREATE INDEX CONCURRENTLY cannot run in a
-- transaction, and the runner applies a file in one), blocking that table's writes until the migration commits. Each
-- statement waits at most 5 s for its lock and fails the release instead of queueing writers behind a long-open
-- transaction; a retried deploy finishes the work. statement_timeout bounds the build itself, so a table larger than
-- expected fails the release after 90 s of blocked writes at most, instead of stalling them for as long as the build
-- takes. A deployment with a table that large builds the indexes first, outside the migrator, with the same names:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_log_document_id_idx ON audit_log (document_id) WHERE document_id IS NOT NULL;
-- (likewise for the other three); this migration then finds them and does nothing. An interrupted CONCURRENTLY build
-- leaves an INVALID index of the same name: DROP INDEX CONCURRENTLY it before building again. Every statement is
-- idempotent.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
SET LOCAL statement_timeout = '90s';
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS audit_log_document_id_idx ON audit_log (document_id) WHERE document_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS remote_media_jobs_document_id_idx ON remote_media_jobs (document_id) WHERE document_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS chat_run_dependencies_document_id_idx ON chat_run_dependencies (document_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS search_index_staleness_document_id_idx ON search_index_staleness (document_id);
--> statement-breakpoint
-- The runner may apply several files in one transaction: do not leave this file's build bound on the next one.
RESET statement_timeout;
