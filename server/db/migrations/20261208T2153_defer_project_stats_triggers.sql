-- Project stats writes move to commit time.
--
-- project_corpus_stats has one row per project, and four row triggers write it: a document completing or leaving
-- the live corpus (documents_corpus_stats), a run completing (project_runs_corpus_stats_*), and a summary being
-- written (project_auto_title_evidence_changed). Each took the project's row lock where the statement ran and held
-- it until its transaction ended. A transaction that then ran long, or waited for another lock, kept every other
-- completion, deletion and summary of that project waiting behind it, each holding its own document and run row
-- locks. Many concurrent runs into one project queued for minutes that way.
--
-- The same triggers are now constraint triggers, DEFERRABLE INITIALLY DEFERRED: they run at COMMIT, after the
-- transaction has taken every other lock it needs, so the stats row is locked only for the commit itself. The
-- counters stay exact and commit or roll back with the row they count. Two things follow:
--   - inside a transaction, the stats row does not yet show that transaction's own changes;
--   - the row a deferred insert counts may be gone by commit (its project deleted in the same transaction), so the
--     two counting functions add to a project only while it exists.
-- The auto-title sweep still serializes with summaries and completions on the row lock: they now wait for it (or it
-- skips them) at their commit instead of mid-transaction.
--
-- Release N-1 keeps working: same tables, same functions, same counters.
--
-- Locks: CREATE TRIGGER takes SHARE ROW EXCLUSIVE on documents, project_runs and document_summaries until this
-- migration commits; writes to them wait, reads do not.
CREATE OR REPLACE FUNCTION apply_project_corpus_stats() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  old_live boolean := TG_OP <> 'INSERT' AND OLD.status = 'completed' AND OLD.superseded_at IS NULL;
  new_live boolean := TG_OP <> 'DELETE' AND NEW.status = 'completed' AND NEW.superseded_at IS NULL;
BEGIN
  IF old_live AND new_live
    AND OLD.project_id = NEW.project_id
    AND OLD.page_count = NEW.page_count
    AND OLD.file_size = NEW.file_size THEN
    RETURN NULL;
  END IF;
  IF old_live THEN
    UPDATE project_corpus_stats
    SET document_count = document_count - 1,
        page_count = page_count - OLD.page_count,
        source_bytes = source_bytes - OLD.file_size,
        updated_at = now()
    WHERE project_id = OLD.project_id;
  END IF;
  IF new_live THEN
    INSERT INTO project_corpus_stats AS s (project_id, document_count, page_count, source_bytes)
    SELECT NEW.project_id, 1, NEW.page_count, NEW.file_size
    WHERE EXISTS (SELECT 1 FROM projects WHERE id = NEW.project_id)
    ON CONFLICT (project_id) DO UPDATE
    SET document_count = s.document_count + 1,
        page_count = s.page_count + EXCLUDED.page_count,
        source_bytes = s.source_bytes + EXCLUDED.source_bytes,
        updated_at = now();
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION apply_project_run_stats() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  old_done boolean := TG_OP <> 'INSERT' AND OLD.status = 'completed';
  new_done boolean := TG_OP <> 'DELETE' AND NEW.status = 'completed';
BEGIN
  IF old_done THEN
    UPDATE public.project_corpus_stats
    SET completed_run_pages_processed = completed_run_pages_processed - OLD.pages_processed,
        completed_run_runtime_ms = completed_run_runtime_ms - greatest(0, extract(epoch from (OLD.updated_at - OLD.created_at)) * 1000)
    WHERE project_id = OLD.project_id;
  END IF;
  IF new_done THEN
    INSERT INTO public.project_corpus_stats AS s (project_id, completed_run_pages_processed, completed_run_runtime_ms)
    SELECT NEW.project_id, NEW.pages_processed, greatest(0, extract(epoch from (NEW.updated_at - NEW.created_at)) * 1000)
    WHERE EXISTS (SELECT 1 FROM public.projects WHERE id = NEW.project_id)
    ON CONFLICT (project_id) DO UPDATE
    SET completed_run_pages_processed = s.completed_run_pages_processed + EXCLUDED.completed_run_pages_processed,
        completed_run_runtime_ms = s.completed_run_runtime_ms + EXCLUDED.completed_run_runtime_ms;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- CREATE CONSTRAINT TRIGGER has no OR REPLACE, so each trigger is replaced only while it is not yet deferred
-- (pg_trigger.tginitdeferred): a second run changes nothing. A disabled or replica-only trigger keeps its mode.
DO $$
DECLARE
  mode "char";
BEGIN
  SELECT t.tgenabled INTO mode FROM pg_catalog.pg_trigger t
  WHERE t.tgrelid = 'public.documents'::regclass AND t.tgname = 'documents_corpus_stats' AND NOT t.tgisinternal;
  IF FOUND AND (SELECT t.tginitdeferred FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = 'public.documents'::regclass AND t.tgname = 'documents_corpus_stats' AND NOT t.tgisinternal) THEN
    RETURN;
  END IF;
  -- contract: recreated on the next line under the same name, deferred; no code names this trigger
  DROP TRIGGER IF EXISTS documents_corpus_stats ON public.documents;
  CREATE CONSTRAINT TRIGGER documents_corpus_stats
    AFTER INSERT OR DELETE OR UPDATE OF status, superseded_at, page_count, file_size, project_id ON public.documents
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION public.apply_project_corpus_stats();
  IF mode = 'D' THEN
    ALTER TABLE public.documents DISABLE TRIGGER documents_corpus_stats;
  ELSIF mode = 'R' THEN
    ALTER TABLE public.documents ENABLE REPLICA TRIGGER documents_corpus_stats;
  ELSIF mode = 'A' THEN
    ALTER TABLE public.documents ENABLE ALWAYS TRIGGER documents_corpus_stats;
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  mode "char";
BEGIN
  SELECT t.tgenabled INTO mode FROM pg_catalog.pg_trigger t
  WHERE t.tgrelid = 'public.project_runs'::regclass AND t.tgname = 'project_runs_corpus_stats_insert_delete' AND NOT t.tgisinternal;
  IF FOUND AND (SELECT t.tginitdeferred FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = 'public.project_runs'::regclass AND t.tgname = 'project_runs_corpus_stats_insert_delete' AND NOT t.tgisinternal) THEN
    RETURN;
  END IF;
  -- contract: recreated on the next line under the same name, deferred; no code names this trigger
  DROP TRIGGER IF EXISTS project_runs_corpus_stats_insert_delete ON public.project_runs;
  CREATE CONSTRAINT TRIGGER project_runs_corpus_stats_insert_delete
    AFTER INSERT OR DELETE ON public.project_runs
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION public.apply_project_run_stats();
  IF mode = 'D' THEN
    ALTER TABLE public.project_runs DISABLE TRIGGER project_runs_corpus_stats_insert_delete;
  ELSIF mode = 'R' THEN
    ALTER TABLE public.project_runs ENABLE REPLICA TRIGGER project_runs_corpus_stats_insert_delete;
  ELSIF mode = 'A' THEN
    ALTER TABLE public.project_runs ENABLE ALWAYS TRIGGER project_runs_corpus_stats_insert_delete;
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  mode "char";
BEGIN
  SELECT t.tgenabled INTO mode FROM pg_catalog.pg_trigger t
  WHERE t.tgrelid = 'public.project_runs'::regclass AND t.tgname = 'project_runs_corpus_stats_update' AND NOT t.tgisinternal;
  IF FOUND AND (SELECT t.tginitdeferred FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = 'public.project_runs'::regclass AND t.tgname = 'project_runs_corpus_stats_update' AND NOT t.tgisinternal) THEN
    RETURN;
  END IF;
  -- contract: recreated on the next line under the same name, deferred; no code names this trigger
  DROP TRIGGER IF EXISTS project_runs_corpus_stats_update ON public.project_runs;
  CREATE CONSTRAINT TRIGGER project_runs_corpus_stats_update
    AFTER UPDATE OF status, pages_processed, created_at, updated_at, project_id ON public.project_runs
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (OLD.status = 'completed' OR NEW.status = 'completed')
    EXECUTE FUNCTION public.apply_project_run_stats();
  IF mode = 'D' THEN
    ALTER TABLE public.project_runs DISABLE TRIGGER project_runs_corpus_stats_update;
  ELSIF mode = 'R' THEN
    ALTER TABLE public.project_runs ENABLE REPLICA TRIGGER project_runs_corpus_stats_update;
  ELSIF mode = 'A' THEN
    ALTER TABLE public.project_runs ENABLE ALWAYS TRIGGER project_runs_corpus_stats_update;
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  mode "char";
BEGIN
  SELECT t.tgenabled INTO mode FROM pg_catalog.pg_trigger t
  WHERE t.tgrelid = 'public.document_summaries'::regclass AND t.tgname = 'project_auto_title_evidence_changed' AND NOT t.tgisinternal;
  IF FOUND AND (SELECT t.tginitdeferred FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = 'public.document_summaries'::regclass AND t.tgname = 'project_auto_title_evidence_changed' AND NOT t.tgisinternal) THEN
    RETURN;
  END IF;
  -- contract: recreated on the next line under the same name, deferred; no code names this trigger
  DROP TRIGGER IF EXISTS project_auto_title_evidence_changed ON public.document_summaries;
  CREATE CONSTRAINT TRIGGER project_auto_title_evidence_changed
    AFTER INSERT OR UPDATE OF summary ON public.document_summaries
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
    EXECUTE FUNCTION public.project_auto_title_evidence_changed();
  IF mode = 'D' THEN
    ALTER TABLE public.document_summaries DISABLE TRIGGER project_auto_title_evidence_changed;
  ELSIF mode = 'R' THEN
    ALTER TABLE public.document_summaries ENABLE REPLICA TRIGGER project_auto_title_evidence_changed;
  ELSIF mode = 'A' THEN
    ALTER TABLE public.document_summaries ENABLE ALWAYS TRIGGER project_auto_title_evidence_changed;
  END IF;
END $$;
