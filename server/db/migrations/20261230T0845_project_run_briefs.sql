-- Adaptive upload brief state, bounded per-doc candidate deltas, non-cascading
-- provider attempt accounting journal, retention purge fences,
-- and database-enforced worker/tenant/PII integrity triggers.
-- SECURITY INVOKER membership check allowing triggers and cleanup drainers (including worker roles
-- without direct SELECT on `org_memberships`) to verify whether a user ID belongs to an organization
-- without adding any new SECURITY DEFINER function outside Release N-1's runtime allowlist.
-- Workers are prevented by triggers below from mutating organizations.created_by_user_id,
-- projects.(org_id, user_id), or project_runs.(org_id, project_id, user_id), and upload_sessions
-- is SELECT-only for workers.
CREATE OR REPLACE FUNCTION public.docslurp_user_belongs_to_org(p_user_id text, p_org_id text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_user_id IS NULL OR p_org_id IS NULL OR p_user_id = '' OR p_org_id = '' THEN
    RETURN false;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.organizations o
    WHERE o.id = p_org_id
      AND o.created_by_user_id = p_user_id
  ) OR EXISTS (
    SELECT 1
    FROM public.projects p
    WHERE p.org_id = p_org_id
      AND p.user_id = p_user_id
  ) OR EXISTS (
    SELECT 1
    FROM public.upload_sessions us
    WHERE us.org_id = p_org_id
      AND us.user_id = p_user_id
  ) THEN
    RETURN true;
  END IF;
  IF has_table_privilege(current_user, 'public.org_memberships', 'SELECT') THEN
    RETURN EXISTS (
      SELECT 1
      FROM public.org_memberships m
      WHERE m.org_id = p_org_id
        AND m.user_id = p_user_id
    );
  END IF;
  RETURN false;
END;
$$;
--> statement-breakpoint
-- Freeze organizations.(id, created_by_user_id) and projects.(id, org_id, user_id) against worker role mutations
-- so a compromised worker cannot forge org-membership roots or collide primary-key identities.
CREATE OR REPLACE FUNCTION public.enforce_org_owner_immutable_for_worker()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id THEN
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.organizations'::regclass;
    IF NOT coalesce(is_table_owner, false)
       AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
      RAISE EXCEPTION 'worker role cannot mutate organizations identity or creator columns (id, created_by_user_id)'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_project_owner_immutable_for_worker()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.artifact_retention_days IS DISTINCT FROM OLD.artifact_retention_days
     OR NEW.run_retention_days IS DISTINCT FROM OLD.run_retention_days THEN
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.projects'::regclass;
    IF NOT coalesce(is_table_owner, false)
       AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
      RAISE EXCEPTION 'worker role cannot mutate projects identity, tenant ownership, or retention policy columns'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_org_owner_immutable_for_worker'
      AND tgrelid = 'public.organizations'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_org_owner_immutable_for_worker
      BEFORE UPDATE ON public.organizations
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_org_owner_immutable_for_worker();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_project_owner_immutable_for_worker'
      AND tgrelid = 'public.projects'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_project_owner_immutable_for_worker
      BEFORE UPDATE ON public.projects
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_project_owner_immutable_for_worker();
  END IF;
END;
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS organizations_creator_id_idx
  ON public.organizations (created_by_user_id, id)
  WHERE created_by_user_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS projects_user_org_idx
  ON public.projects (user_id, org_id)
  WHERE user_id IS NOT NULL AND org_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_runs_user_org_idx
  ON public.project_runs (user_id, org_id)
  WHERE user_id IS NOT NULL AND org_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS upload_sessions_user_org_idx
  ON public.upload_sessions (user_id, org_id)
  WHERE user_id IS NOT NULL AND org_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_run_org_idx
  ON public.documents (run_id, org_id)
  WHERE run_id IS NOT NULL AND org_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_user_org_idx
  ON public.documents (user_id, org_id)
  WHERE user_id IS NOT NULL AND org_id IS NOT NULL;
--> statement-breakpoint
-- SECURITY INVOKER tenant-namespace and cross-org storage-key validator shared by all document,
-- stage-state, run-artifact, and retention-queue triggers (zero new SECURITY DEFINER functions).
-- Uses strict `<` / `>` btree range probes on composite `(run_id, org_id)` and `(user_id, org_id)`
-- indexes so all-same-org runs scan 0 rows instead of rescanning the run, and gates key-level /
-- embedded-docId / artifact-ref checks strictly on unverified second segments (and non-`raw` kinds).
CREATE OR REPLACE FUNCTION public.docslurp_storage_key_owned_by_org(
  p_raw_key text,
  p_org_id text,
  p_user_id text,
  p_own_run_id text,
  p_own_storage_prefix text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  norm_key text;
  root_seg text;
  second_seg text;
  third_seg text;
  fourth_seg text;
  embedded_doc_id text;
  has_positive_same_org_seg2 boolean := false;
  is_shared_user boolean := false;
BEGIN
  IF p_org_id IS NULL OR length(btrim(p_org_id)) = 0 THEN
    RETURN false;
  END IF;
  IF p_raw_key IS NULL THEN
    RETURN true;
  END IF;
  norm_key := public.docslurp_normalize_storage_key(p_raw_key);
  IF norm_key IS NULL OR position('/' in norm_key) = 0 THEN
    RETURN true;
  END IF;
  IF norm_key ~* '^(lancedb|system|exports)/' THEN
    RETURN false;
  END IF;

  root_seg := split_part(norm_key, '/', 1);
  second_seg := split_part(norm_key, '/', 2);
  third_seg := split_part(norm_key, '/', 3);
  fourth_seg := split_part(norm_key, '/', 4);

  IF lower(root_seg) = 'extracts' THEN
    RETURN root_seg = 'extracts'
       AND second_seg = p_org_id
       AND third_seg ~ '^ext_[0-9a-f]{32}$'
       AND fourth_seg <> '';
  END IF;

  -- Foreign organization-ID root check (mirrors `classifyCleanupKeyOwnership` so org-ID-rooted
  -- keys belonging to another organization always fail closed even after run/document deletion).
  IF root_seg <> p_org_id
     AND EXISTS (
       SELECT 1
       FROM public.organizations o
       WHERE o.id = root_seg
     ) THEN
    RETURN false;
  END IF;

  -- 1. Root segment must affirmatively belong to p_org_id.
  IF NOT (
    (root_seg = p_org_id AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = p_org_id))
    OR (p_user_id IS NOT NULL AND root_seg = p_user_id)
    OR (p_own_storage_prefix IS NOT NULL AND split_part(p_own_storage_prefix, '/', 1) = root_seg)
    OR public.docslurp_user_belongs_to_org(root_seg, p_org_id)
    OR EXISTS (
      SELECT 1 FROM public.project_runs pr
      WHERE pr.user_id = root_seg AND pr.org_id = p_org_id
    )
    OR (
      second_seg <> ''
      AND (
        EXISTS (
          SELECT 1
          FROM public.project_runs pr
          LEFT JOIN LATERAL (
            SELECT p.org_id FROM public.projects p WHERE pr.org_id IS NULL AND p.id = pr.project_id OFFSET 0
          ) prp ON pr.org_id IS NULL
          WHERE pr.id = second_seg
            AND pr.user_id = root_seg
            AND coalesce(pr.org_id, prp.org_id) = p_org_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.documents d
          LEFT JOIN LATERAL (
            SELECT p.org_id FROM public.projects p WHERE d.org_id IS NULL AND p.id = d.project_id OFFSET 0
          ) dp ON d.org_id IS NULL
          WHERE d.run_id = second_seg
            AND d.user_id = root_seg
            AND coalesce(d.org_id, dp.org_id) = p_org_id
        )
      )
    )
  ) THEN
    RETURN false;
  END IF;

  -- 2. Check fast PK-indexed positive same-org ownership of second_seg first, then reject any
  --    foreign-org ownership of second_seg (checking `documents.run_id` only when not positively
  --    owned in `project_runs`, using strict `< / >` range probes on `(run_id, org_id)`).
  IF second_seg <> '' THEN
    has_positive_same_org_seg2 := (
      (p_own_run_id IS NOT NULL AND second_seg = p_own_run_id)
      OR EXISTS (
        SELECT 1 FROM public.project_runs sr
        LEFT JOIN public.projects sp ON sp.id = sr.project_id
        WHERE sr.id = second_seg
          AND coalesce(sr.org_id, sp.org_id) = p_org_id
      )
      OR EXISTS (
        SELECT 1 FROM public.upload_sessions sus
        WHERE sus.id = second_seg AND sus.org_id = p_org_id
      )
    );

    IF EXISTS (
         SELECT 1 FROM public.project_runs fr
         LEFT JOIN public.projects fp ON fp.id = fr.project_id
         WHERE fr.id = second_seg
           AND coalesce(fr.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fr.org_id, fp.org_id) <> p_org_id
       )
       OR EXISTS (
         SELECT 1 FROM public.upload_sessions fus
         WHERE fus.id = second_seg
           AND fus.org_id IS NOT NULL
           AND fus.org_id <> p_org_id
       )
       OR (
        NOT has_positive_same_org_seg2
        AND (
          (SELECT fdr.org_id FROM public.documents fdr WHERE fdr.run_id = second_seg AND fdr.org_id IS NOT NULL AND fdr.org_id < p_org_id ORDER BY fdr.org_id DESC LIMIT 1) IS NOT NULL
          OR (SELECT fdr.org_id FROM public.documents fdr WHERE fdr.run_id = second_seg AND fdr.org_id IS NOT NULL AND fdr.org_id > p_org_id ORDER BY fdr.org_id ASC LIMIT 1) IS NOT NULL
        )
      )
      OR EXISTS (
        SELECT 1 FROM public.run_artifact_cleanup_queue fracq
        WHERE fracq.run_id = second_seg
          AND fracq.org_id <> p_org_id
      )
      OR (
        NOT has_positive_same_org_seg2
        AND EXISTS (
          SELECT 1 FROM public.storage_cleanup_queue fscq
          WHERE fscq.kind = 'storage_prefix'
            AND fscq.target = root_seg || '/' || second_seg || '/'
            AND (fscq.org_id IS NULL OR fscq.org_id <> p_org_id)
        )
      )
      OR EXISTS (
        SELECT 1 FROM public.purged_source_keys fpsk
        WHERE fpsk.source_run_id = second_seg
          AND fpsk.org_id <> p_org_id
      ) THEN
      RETURN false;
    END IF;

    -- 3. When second_seg is not positively owned in project_runs/upload_sessions, check if
    --    root_seg is shared across multiple orgs (including `documents.user_id` for invited
    --    members) via ordered scalar btree index seeks (`ORDER BY org_id DESC/ASC LIMIT 1`).
    IF NOT has_positive_same_org_seg2 AND root_seg <> p_org_id THEN
      is_shared_user := (
        (SELECT o.id FROM public.organizations o WHERE o.created_by_user_id = root_seg AND o.id < p_org_id ORDER BY o.id DESC LIMIT 1) IS NOT NULL
        OR (SELECT o.id FROM public.organizations o WHERE o.created_by_user_id = root_seg AND o.id > p_org_id ORDER BY o.id ASC LIMIT 1) IS NOT NULL
        OR (SELECT p.org_id FROM public.projects p WHERE p.user_id = root_seg AND p.org_id IS NOT NULL AND p.org_id < p_org_id ORDER BY p.org_id DESC LIMIT 1) IS NOT NULL
        OR (SELECT p.org_id FROM public.projects p WHERE p.user_id = root_seg AND p.org_id IS NOT NULL AND p.org_id > p_org_id ORDER BY p.org_id ASC LIMIT 1) IS NOT NULL
        OR (SELECT us.org_id FROM public.upload_sessions us WHERE us.user_id = root_seg AND us.org_id IS NOT NULL AND us.org_id < p_org_id ORDER BY us.org_id DESC LIMIT 1) IS NOT NULL
        OR (SELECT us.org_id FROM public.upload_sessions us WHERE us.user_id = root_seg AND us.org_id IS NOT NULL AND us.org_id > p_org_id ORDER BY us.org_id ASC LIMIT 1) IS NOT NULL
        OR (SELECT pr.org_id FROM public.project_runs pr WHERE pr.user_id = root_seg AND pr.org_id IS NOT NULL AND pr.org_id < p_org_id ORDER BY pr.org_id DESC LIMIT 1) IS NOT NULL
        OR (SELECT pr.org_id FROM public.project_runs pr WHERE pr.user_id = root_seg AND pr.org_id IS NOT NULL AND pr.org_id > p_org_id ORDER BY pr.org_id ASC LIMIT 1) IS NOT NULL
        OR (SELECT fd.org_id FROM public.documents fd WHERE fd.user_id = root_seg AND fd.org_id IS NOT NULL AND fd.org_id < p_org_id ORDER BY fd.org_id DESC LIMIT 1) IS NOT NULL
        OR (SELECT fd.org_id FROM public.documents fd WHERE fd.user_id = root_seg AND fd.org_id IS NOT NULL AND fd.org_id > p_org_id ORDER BY fd.org_id ASC LIMIT 1) IS NOT NULL
      );
      IF is_shared_user AND NOT (
        EXISTS (
          SELECT 1 FROM public.documents sd
          WHERE sd.run_id = second_seg AND sd.org_id = p_org_id
        )
        OR EXISTS (
          SELECT 1 FROM public.storage_cleanup_queue sscq
          WHERE sscq.kind = 'storage_prefix'
            AND sscq.target = root_seg || '/' || second_seg || '/'
            AND sscq.org_id = p_org_id
            AND sscq.seg2_verified = true
        )
        OR EXISTS (
          SELECT 1 FROM public.run_artifact_cleanup_queue sracq
          WHERE sracq.run_id = second_seg AND sracq.org_id = p_org_id
        )
        OR EXISTS (
          SELECT 1 FROM public.purged_source_keys spsk
          WHERE spsk.source_run_id = second_seg AND spsk.org_id = p_org_id
        )
      ) THEN
        RETURN false;
      END IF;
    END IF;
  END IF;

  -- 4. Unverified-seg2 key-level, artifact-ref, stage-URI, upload-session, and path-anchored
  --    Doppler/summary-tree foreign ownership checks (never unanchored docId collisions).
  IF NOT has_positive_same_org_seg2 THEN
    IF EXISTS (
         SELECT 1
         FROM (
           SELECT fd.org_id, fd.project_id
           FROM public.documents fd
           WHERE public.docslurp_normalize_storage_key(fd.source_key) = norm_key
           OFFSET 0
         ) fd
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM (
           SELECT fd.org_id, fd.project_id
           FROM public.documents fd
           WHERE fd.parse_source_key IS NOT NULL
             AND public.docslurp_normalize_storage_key(fd.parse_source_key) = norm_key
           OFFSET 0
         ) fd
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM public.document_artifact_refs ar
         JOIN public.documents fd ON fd.id = ar.document_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE ar.active
           AND public.docslurp_normalize_storage_key(ar.uri) = norm_key
           AND coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM public.document_run_stage_states st
         JOIN public.documents fd ON fd.id = st.document_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE st.artifact_uri IS NOT NULL
           AND public.docslurp_normalize_storage_key(st.artifact_uri) = norm_key
           AND coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM public.project_run_stage_states pst
         JOIN public.project_runs pr ON pr.id = pst.run_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE pr.org_id IS NULL AND p.id = pr.project_id OFFSET 0
         ) pp ON pr.org_id IS NULL
         WHERE pst.artifact_uri IS NOT NULL
           AND public.docslurp_normalize_storage_key(pst.artifact_uri) = norm_key
           AND coalesce(pr.org_id, pp.org_id) IS NOT NULL
           AND coalesce(pr.org_id, pp.org_id) <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM (
           SELECT usf.session_id
           FROM public.upload_session_files usf
           WHERE usf.status NOT IN ('aborted', 'rejected')
             AND public.docslurp_normalize_storage_key(usf.source_key) = norm_key
           OFFSET 0
         ) usf
         JOIN LATERAL (
           SELECT us.org_id, us.status
           FROM public.upload_sessions us
           WHERE us.id = usf.session_id
           OFFSET 0
         ) us ON true
         WHERE us.status IN ('initializing', 'pending', 'uploading', 'ingesting')
           AND us.org_id IS NOT NULL
           AND us.org_id <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM (
           SELECT uco.org_id
           FROM public.upload_cleanup_owners uco
           WHERE public.docslurp_normalize_storage_key(uco.original_key) = norm_key
           OFFSET 0
         ) uco
         WHERE uco.org_id IS NULL OR uco.org_id <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM (
           SELECT uco.org_id
           FROM public.upload_cleanup_owners uco
           WHERE public.docslurp_normalize_storage_key(uco.sealed_key) = norm_key
           OFFSET 0
         ) uco
         WHERE uco.org_id IS NULL OR uco.org_id <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM (
           SELECT pr.org_id, pr.project_id
           FROM public.project_runs pr
           WHERE pr.artifacts_purged_at IS NULL
             AND cardinality(pr.creation_source_keys) > 0
             AND public.docslurp_normalized_key_array(pr.creation_source_keys) @> ARRAY[norm_key]
           OFFSET 0
         ) pr
         LEFT JOIN LATERAL (
           SELECT p.org_id
           FROM public.projects p
           WHERE pr.org_id IS NULL AND p.id = pr.project_id
           OFFSET 0
         ) p ON pr.org_id IS NULL
         WHERE coalesce(pr.org_id, p.org_id) IS NOT NULL
           AND coalesce(pr.org_id, p.org_id) <> p_org_id
       )
       OR EXISTS (
         SELECT 1
         FROM (
           SELECT pr.org_id, pr.project_id
           FROM public.project_runs pr
           WHERE pr.artifacts_purged_at IS NULL
             AND jsonb_typeof(pr.artifacts) = 'object'
             AND pr.artifacts <> '{}'::jsonb
             AND public.docslurp_normalized_artifact_uris(pr.artifacts) @> ARRAY[norm_key]
           OFFSET 0
         ) pr
         LEFT JOIN LATERAL (
           SELECT p.org_id
           FROM public.projects p
           WHERE pr.org_id IS NULL AND p.id = pr.project_id
           OFFSET 0
         ) p ON pr.org_id IS NULL
         WHERE coalesce(pr.org_id, p.org_id) IS NOT NULL
           AND coalesce(pr.org_id, p.org_id) <> p_org_id
       ) THEN
      RETURN false;
    END IF;

    IF third_seg = 'doppler' AND fourth_seg <> '' THEN
      embedded_doc_id := split_part(fourth_seg, '.', 1);
      IF embedded_doc_id <> '' AND (
        EXISTS (
          SELECT 1
          FROM public.document_assets da
          JOIN public.documents fd ON fd.id = da.document_id
          WHERE da.document_id = embedded_doc_id
            AND public.docslurp_normalize_storage_key(da.storage_key) = norm_key
            AND fd.org_id IS NOT NULL
            AND fd.org_id <> p_org_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.document_extraction_levels dl
          JOIN public.documents fd ON fd.id = dl.document_id
          WHERE dl.document_id = embedded_doc_id
            AND dl.manifest_key IS NOT NULL
            AND public.docslurp_normalize_storage_key(dl.manifest_key) = norm_key
            AND fd.org_id IS NOT NULL
            AND fd.org_id <> p_org_id
        )
        OR EXISTS (
          SELECT 1
          FROM public.document_extraction_shards ds
          JOIN public.documents fd ON fd.id = ds.document_id
          WHERE ds.document_id = embedded_doc_id
            AND public.docslurp_normalize_storage_key(ds.manifest_key) = norm_key
            AND fd.org_id IS NOT NULL
            AND fd.org_id <> p_org_id
        )
      ) THEN
        RETURN false;
      END IF;
    ELSIF third_seg = 'summary-tree' AND fourth_seg <> '' THEN
      embedded_doc_id := split_part(fourth_seg, '.', 1);
      IF embedded_doc_id <> '' AND EXISTS (
        SELECT 1
        FROM public.document_summary_trees st
        JOIN public.documents fd ON fd.id = st.document_id
        WHERE st.document_id = embedded_doc_id
          AND st.status <> 'skipped'
          AND fd.org_id IS NOT NULL
          AND fd.org_id <> p_org_id
      ) THEN
        RETURN false;
      END IF;
    END IF;
  END IF;

  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_purged_run_no_revive()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
  effective_org_id text;
BEGIN
  -- Unconditionally freeze `artifacts` on an already artifact-purged run (even via SECURITY DEFINER
  -- helpers such as `write_run_artifacts` that run as the table owner) unless the marker itself is cleared.
  IF OLD.artifacts_purged_at IS NOT NULL
     AND NEW.artifacts_purged_at IS NOT NULL
     AND NEW.artifacts IS DISTINCT FROM OLD.artifacts THEN
    RAISE EXCEPTION 'cannot mutate artifacts on an artifact-purged project_runs row'
      USING ERRCODE = '55000';
  END IF;

  -- Unconditionally validate newly written path-like values in `project_runs.artifacts` against
  -- reserved namespaces, foreign-org roots, foreign second segments, and detached foreign owners
  -- (covers both direct worker UPDATE and SECURITY DEFINER `write_run_artifacts`).
  IF NEW.artifacts IS DISTINCT FROM OLD.artifacts
     AND jsonb_typeof(NEW.artifacts) = 'object' THEN
    effective_org_id := coalesce(
      NEW.org_id,
      (SELECT p.org_id FROM public.projects p WHERE p.id = NEW.project_id)
    );
    IF effective_org_id IS NULL OR length(btrim(effective_org_id)) = 0 THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.project_runs'::regclass;
      IF NOT coalesce(is_table_owner, false)
         AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
        RAISE EXCEPTION 'worker role cannot mutate artifacts on a run without organization scope'
          USING ERRCODE = '55000';
      END IF;
    ELSIF EXISTS (
      SELECT 1
      FROM jsonb_each_text(NEW.artifacts) AS a(k, val)
      CROSS JOIN LATERAL (
        SELECT public.docslurp_trim_storage_text(a.val) AS trimmed
      ) t
      WHERE (
        OLD.artifacts IS NULL
        OR jsonb_typeof(OLD.artifacts) <> 'object'
        OR (OLD.artifacts ->> a.k) IS DISTINCT FROM a.val
      )
        AND (
          t.trimmed ~* '^s3://'
          OR t.trimmed ~* '^(lancedb|system|exports|extracts)/'
          OR (
            position('/' in t.trimmed) > 0
            AND position('/' in substr(t.trimmed, position('/' in t.trimmed) + 1)) > 0
          )
        )
        AND NOT public.docslurp_storage_key_owned_by_org(
          a.val, effective_org_id, NEW.user_id, NEW.id, NEW.storage_prefix
        )
    ) THEN
      RAISE EXCEPTION 'project_runs.artifacts cannot reference reserved or cross-organization storage keys'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF OLD.artifacts_purged_at IS NOT NULL
     OR (OLD.artifacts_purged_at IS NULL AND NEW.artifacts_purged_at IS NOT NULL)
     OR (coalesce(OLD.status, '') NOT IN ('queued', 'processing') AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.lease_expires_at IS NOT NULL))
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.storage_prefix IS DISTINCT FROM OLD.storage_prefix
     OR NEW.extract_id IS DISTINCT FROM OLD.extract_id
     OR NEW.pipeline IS DISTINCT FROM OLD.pipeline
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.creation_source_keys IS DISTINCT FROM OLD.creation_source_keys THEN
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.project_runs'::regclass;

    IF NOT coalesce(is_table_owner, false) THEN
      -- Once a run leaves active status (`queued`/`processing`), freeze `status` and unconditionally
      -- clear `NEW.lease_expires_at` on worker updates so a previously-committed terminal run can
      -- never be bounced (`completed -> cancelled -> completed`, etc.) or refreshed to masquerade as
      -- an in-transaction Release N-1 `completeRun` (`processing -> completed`) transition.
      IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
         AND coalesce(OLD.status, '') NOT IN ('queued', 'processing') THEN
        IF NEW.status IS DISTINCT FROM OLD.status THEN
          RAISE EXCEPTION 'worker role cannot mutate project_runs.status once terminal'
            USING ERRCODE = '55000';
        END IF;
        IF NEW.lease_expires_at IS NOT NULL THEN
          NEW.lease_expires_at := NULL;
        END IF;
      END IF;
      IF NEW.id IS DISTINCT FROM OLD.id
         OR NEW.org_id IS DISTINCT FROM OLD.org_id
         OR NEW.project_id IS DISTINCT FROM OLD.project_id
         OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
        RAISE EXCEPTION 'runtime role cannot mutate project_runs identity or tenant ownership columns (id, org_id, project_id, user_id)'
          USING ERRCODE = '55000';
      END IF;
      -- Worker roles cannot mutate created_at or prematurely stamp artifacts_purged_at on
      -- non-terminal or non-expired runs.
      IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
        IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
          RAISE EXCEPTION 'worker role cannot mutate project_runs.created_at'
            USING ERRCODE = '55000';
        END IF;
        IF OLD.artifacts_purged_at IS NULL
           AND NEW.artifacts_purged_at IS NOT NULL THEN
          IF OLD.status NOT IN ('completed', 'failed')
             OR NEW.status NOT IN ('completed', 'failed')
             OR NOT EXISTS (
               SELECT 1
               FROM public.projects p
               WHERE p.id = OLD.project_id
                 AND p.artifact_retention_days IS NOT NULL
                 AND OLD.created_at < now() - make_interval(days => p.artifact_retention_days)
             ) THEN
            RAISE EXCEPTION 'worker role can mark artifacts_purged_at only on terminal runs past project artifact_retention_days'
              USING ERRCODE = '55000';
          END IF;
        END IF;
      END IF;
      -- Worker roles never write `creation_source_keys`, `pipeline`, `storage_prefix`, or `extract_id`
      -- (all are API-configured run properties); freezing them unconditionally blocks cross-org
      -- retention holds, namespace redirection, and PII-policy bypass on unpurged runs.
      IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
        IF NEW.creation_source_keys IS DISTINCT FROM OLD.creation_source_keys THEN
          RAISE EXCEPTION 'worker role cannot mutate project_runs.creation_source_keys'
            USING ERRCODE = '55000';
        END IF;
        IF NEW.pipeline IS DISTINCT FROM OLD.pipeline THEN
          RAISE EXCEPTION 'worker role cannot mutate project_runs.pipeline'
            USING ERRCODE = '55000';
        END IF;
        IF NEW.storage_prefix IS DISTINCT FROM OLD.storage_prefix THEN
          RAISE EXCEPTION 'worker role cannot mutate project_runs.storage_prefix'
            USING ERRCODE = '55000';
        END IF;
        IF NEW.extract_id IS DISTINCT FROM OLD.extract_id THEN
          RAISE EXCEPTION 'worker role cannot mutate project_runs.extract_id'
            USING ERRCODE = '55000';
        END IF;
      END IF;
      IF OLD.storage_prefix IS NOT NULL AND NEW.storage_prefix IS DISTINCT FROM OLD.storage_prefix THEN
        RAISE EXCEPTION 'runtime role cannot mutate project_runs.storage_prefix once set'
          USING ERRCODE = '55000';
      END IF;
      IF OLD.storage_prefix IS NULL
         AND NEW.storage_prefix IS NOT NULL
         AND OLD.artifacts_purged_at IS NULL THEN
        effective_org_id := coalesce(
          NEW.org_id,
          (SELECT p.org_id FROM public.projects p WHERE p.id = NEW.project_id)
        );
        IF NOT public.docslurp_storage_key_owned_by_org(
          NEW.storage_prefix || '/x', effective_org_id, NEW.user_id, NEW.id, NULL
        ) THEN
          RAISE EXCEPTION 'project_runs.storage_prefix must belong to the run organization'
            USING ERRCODE = '55000';
        END IF;
      END IF;
      IF OLD.artifacts_purged_at IS NOT NULL THEN
        -- Once a run is marked artifact-purged, non-owner runtime roles cannot clear the marker,
        -- revive/rotate the run, or poison its artifact map, prefix, manifest, or scope columns.
        IF NEW.artifacts_purged_at IS NULL THEN
          RAISE EXCEPTION 'runtime role cannot clear artifacts_purged_at once committed'
            USING ERRCODE = '55000';
        END IF;
        IF NEW.status IS DISTINCT FROM OLD.status
           OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation
           OR NEW.artifacts IS DISTINCT FROM OLD.artifacts
           OR NEW.storage_prefix IS DISTINCT FROM OLD.storage_prefix
           OR NEW.extract_id IS DISTINCT FROM OLD.extract_id
           OR NEW.creation_source_keys IS DISTINCT FROM OLD.creation_source_keys
           OR NEW.control_state IS DISTINCT FROM OLD.control_state
           OR NEW.pipeline IS DISTINCT FROM OLD.pipeline THEN
          RAISE EXCEPTION 'cannot revive, mutate artifacts/scope, or rotate an artifact-purged project_runs row'
            USING ERRCODE = '55000';
        END IF;
      END IF;
    ELSIF OLD.artifacts_purged_at IS NOT NULL
       AND NEW.artifacts_purged_at IS NOT NULL
       AND (NEW.status NOT IN ('completed', 'failed')
         OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation) THEN
      RAISE EXCEPTION 'cannot revive or rotate an artifact-purged project_runs row'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_new_run_not_pre_purged()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.project_runs'::regclass;

  IF NOT coalesce(is_table_owner, false) THEN
    IF NEW.artifacts_purged_at IS NOT NULL THEN
      RAISE EXCEPTION 'runtime role cannot insert a pre-purged project_runs row'
        USING ERRCODE = '55000';
    END IF;
    -- Worker roles (denied project_run_brief_attempts SELECT) never create project_runs rows;
    -- blocking worker INSERT closes run-id / upload_session collision and run_creation poisoning.
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
      RAISE EXCEPTION 'worker role cannot insert project_runs rows'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_purged_run_no_revive'
      AND tgrelid = 'public.project_runs'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_purged_run_no_revive
      BEFORE UPDATE ON public.project_runs
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_purged_run_no_revive();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_new_run_not_pre_purged'
      AND tgrelid = 'public.project_runs'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_new_run_not_pre_purged
      BEFORE INSERT ON public.project_runs
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_new_run_not_pre_purged();
  END IF;
END;
$$;
--> statement-breakpoint
-- Enforce `run_retention_days` on worker DELETE of `project_runs` and `documents` (named `a_*`
-- so these BEFORE DELETE guards always fire alphabetically ahead of `documents_enqueue_cleanup`
-- and `workspace_runs_enqueue_storage_cleanup`, preventing unauthorized worker row deletion or
-- cleanup-queue smuggling on live un-expired runs).
CREATE OR REPLACE FUNCTION public.enforce_worker_delete_project_run_retention()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.project_runs'::regclass;

  IF NOT coalesce(is_table_owner, false)
     AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
    IF OLD.status NOT IN ('completed', 'failed')
       OR NOT EXISTS (
         SELECT 1
         FROM public.projects p
         WHERE p.id = OLD.project_id
           AND p.run_retention_days IS NOT NULL
           AND OLD.created_at < now() - make_interval(days => p.run_retention_days)
       ) THEN
      RAISE EXCEPTION 'worker role can delete project_runs only for terminal runs past project run_retention_days'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_worker_delete_document_retention()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  -- Cascaded deletes from an already-validated parent delete (`DELETE FROM project_runs`) run at depth > 1.
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;

  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.documents'::regclass;

  IF NOT coalesce(is_table_owner, false)
     AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
    IF OLD.run_id IS NULL
       OR NOT EXISTS (
         SELECT 1
         FROM public.project_runs r
         JOIN public.projects p ON p.id = r.project_id
         WHERE r.id = OLD.run_id
           AND r.status IN ('completed', 'failed')
           AND p.run_retention_days IS NOT NULL
           AND r.created_at < now() - make_interval(days => p.run_retention_days)
       ) THEN
      RAISE EXCEPTION 'worker role can delete documents only for terminal runs past project run_retention_days'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN OLD;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'a_enforce_worker_delete_project_run_retention'
      AND tgrelid = 'public.project_runs'::regclass
  ) THEN
    CREATE TRIGGER a_enforce_worker_delete_project_run_retention
      BEFORE DELETE ON public.project_runs
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_worker_delete_project_run_retention();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'a_enforce_worker_delete_document_retention'
      AND tgrelid = 'public.documents'::regclass
  ) THEN
    CREATE TRIGGER a_enforce_worker_delete_document_retention
      BEFORE DELETE ON public.documents
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_worker_delete_document_retention();
  END IF;
END;
$$;
--> statement-breakpoint
-- Block non-owner runtime roles from attaching stage state artifacts to an already artifact-purged run.
CREATE OR REPLACE FUNCTION public.enforce_stage_state_run_not_purged()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
  is_worker_role boolean;
  run_org_id text;
  run_user_id text;
  run_storage_prefix text;
  run_purged_at timestamptz;
  old_run_purged_at timestamptz;
  doc_org_id text;
  doc_exists boolean;
BEGIN
  -- Freeze `run_id` (both stage tables) and `document_id` (`document_run_stage_states`) on UPDATE
  -- for non-owner runtime roles so stage rows cannot be stolen across orgs or detached from purged runs.
  IF TG_OP = 'UPDATE' THEN
    IF NEW.run_id IS DISTINCT FROM OLD.run_id THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = TG_RELID;
      IF NOT coalesce(is_table_owner, false) THEN
        RAISE EXCEPTION 'runtime role cannot reassign stage state run_id'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    IF TG_RELID = 'public.document_run_stage_states'::regclass THEN
      IF NEW.document_id IS DISTINCT FROM OLD.document_id
         OR NEW.stage_name IS DISTINCT FROM OLD.stage_name THEN
        IF is_table_owner IS NULL THEN
          SELECT current_user = r.rolname
            INTO is_table_owner
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
          WHERE c.oid = TG_RELID;
        END IF;
        IF NOT coalesce(is_table_owner, false) THEN
          RAISE EXCEPTION 'runtime role cannot reassign document_run_stage_states.document_id or stage_name'
            USING ERRCODE = '55000';
        END IF;
      END IF;
    END IF;
  END IF;

  SELECT coalesce(r.org_id, p.org_id), r.user_id, r.storage_prefix, r.artifacts_purged_at
    INTO run_org_id, run_user_id, run_storage_prefix, run_purged_at
  FROM public.project_runs r
  LEFT JOIN public.projects p ON p.id = r.project_id
  WHERE r.id = NEW.run_id;

  IF TG_OP = 'UPDATE' AND NEW.run_id IS DISTINCT FROM OLD.run_id THEN
    SELECT r.artifacts_purged_at INTO old_run_purged_at
    FROM public.project_runs r
    WHERE r.id = OLD.run_id;
  END IF;

  IF run_purged_at IS NOT NULL OR old_run_purged_at IS NOT NULL THEN
    IF is_table_owner IS NULL THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = TG_RELID;
    END IF;
    IF NOT coalesce(is_table_owner, false) THEN
      RAISE EXCEPTION 'runtime role cannot write stage states for an artifact-purged run'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  -- Enforce tenant ownership on BOTH `document_run_stage_states` AND `project_run_stage_states`:
  --   - For `document_run_stage_states`, verify an EXISTING `NEW.document_id` belongs to `NEW.run_id`'s
  --     org (if the document was genuinely deleted mid-run, let PostgreSQL's FK raise 23503 for N-1 parity).
  --   - For both tables, validate newly written `NEW.artifact_uri` (or any run_id change) via
  --     `docslurp_storage_key_owned_by_org`.
  IF TG_RELID = 'public.document_run_stage_states'::regclass
     OR (NEW.artifact_uri IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.artifact_uri IS DISTINCT FROM OLD.artifact_uri OR NEW.run_id IS DISTINCT FROM OLD.run_id)) THEN
    IF is_table_owner IS NULL THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = TG_RELID;
    END IF;
    is_worker_role := NOT coalesce(is_table_owner, false)
      AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT');

    IF is_worker_role THEN
      IF TG_RELID = 'public.document_run_stage_states'::regclass THEN
        SELECT true, coalesce(d.org_id, dp.org_id)
          INTO doc_exists, doc_org_id
        FROM public.documents d
        LEFT JOIN public.projects dp ON dp.id = d.project_id
        WHERE d.id = NEW.document_id;
        -- If the document row is genuinely gone, allow the INSERT to proceed to PostgreSQL's
        -- `document_run_stage_states_document_id_fkey` constraint so `23503` is raised as expected.
        IF coalesce(doc_exists, false) THEN
          IF run_org_id IS NULL OR length(btrim(run_org_id)) = 0 OR doc_org_id IS DISTINCT FROM run_org_id THEN
            RAISE EXCEPTION 'worker role cannot link document_run_stage_states across organizations or missing org scope'
              USING ERRCODE = '55000';
          END IF;
        END IF;
      END IF;

      IF NEW.artifact_uri IS NOT NULL
         AND (TG_OP = 'INSERT' OR NEW.artifact_uri IS DISTINCT FROM OLD.artifact_uri OR NEW.run_id IS DISTINCT FROM OLD.run_id) THEN
        IF run_org_id IS NULL OR length(btrim(run_org_id)) = 0 THEN
          RAISE EXCEPTION 'worker role cannot write artifact_uri on a run without organization scope'
            USING ERRCODE = '55000';
        END IF;
        IF NOT public.docslurp_storage_key_owned_by_org(
          NEW.artifact_uri, run_org_id, run_user_id, NEW.run_id, run_storage_prefix
        ) THEN
          RAISE EXCEPTION 'worker role cannot write reserved or cross-organization artifact_uri in stage states'
            USING ERRCODE = '55000';
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_project_run_stage_not_purged'
      AND tgrelid = 'public.project_run_stage_states'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_project_run_stage_not_purged
      BEFORE INSERT OR UPDATE ON public.project_run_stage_states
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_stage_state_run_not_purged();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_document_run_stage_not_purged'
      AND tgrelid = 'public.document_run_stage_states'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_document_run_stage_not_purged
      BEFORE INSERT OR UPDATE ON public.document_run_stage_states
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_stage_state_run_not_purged();
  END IF;
END;
$$;
--> statement-breakpoint
-- Locale-independent trim helper matching the exact ECMAScript `String.prototype.trim()` whitespace set
-- (including ASCII controls 0x09-0x0D, space 0x20, NBSP U+00A0, U+1680, U+2000-U+200A, U+2028/U+2029,
-- U+202F, U+205F, U+3000, and BOM U+FEFF).
CREATE OR REPLACE FUNCTION public.docslurp_trim_storage_text(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT regexp_replace(
    p_raw,
    E'^[\\x09-\\x0d\\x20\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+|[\\x09-\\x0d\\x20\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]+$',
    '',
    'g'
  );
$$;
--> statement-breakpoint
-- Normalize a raw storage key or s3://<bucket>/<key> URI to its trimmed bucket-relative key,
-- matching ECMAScript `.trim()` and case-insensitive `s3://`.
CREATE OR REPLACE FUNCTION public.docslurp_normalize_storage_key(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT nullif(
    regexp_replace(
      public.docslurp_trim_storage_text(p_raw),
      '^s3://[^/]+/',
      '',
      'i'
    ),
    ''
  );
$$;
--> statement-breakpoint
-- Normalize a storage key/URI only when it is a relative key or matches exact `p_bucket`
-- (case-insensitive `s3://` scheme, exact bucket equality matching `@docslurp/shared` `keyFromArtifactUri`).
CREATE OR REPLACE FUNCTION public.docslurp_normalize_storage_key_for_bucket(p_raw text, p_bucket text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_raw IS NULL THEN NULL
    ELSE (
      SELECT CASE
        WHEN t ~* '^s3://' THEN
          CASE
            WHEN p_bucket IS NOT NULL
                 AND p_bucket <> ''
                 AND position('/' in substr(t, 6)) = length(p_bucket) + 1
                 AND split_part(substr(t, 6), '/', 1) = p_bucket
              THEN nullif(substr(t, 6 + length(p_bucket) + 1), '')
            ELSE NULL
          END
        ELSE nullif(t, '')
      END
      FROM (SELECT public.docslurp_trim_storage_text(p_raw) AS t) s
    )
  END;
$$;
--> statement-breakpoint
-- Segment-level storage key validator aligned with `worker/src/tools/storage.ts:validateStorageKey`
-- and `unsafeCleanupKey`: permits embedded dots (e.g. `MVIDIA..Manifest.pdf`) while rejecting
-- empty/dot/dot-dot segments, backslashes, control chars, schemes, ECMAScript surrounding whitespace,
-- non-path metadata values (e.g. `pdf`/`simple`), and reserved namespaces (`lancedb/`, `system/`, `exports/`, `extracts/`).
CREATE OR REPLACE FUNCTION public.docslurp_is_run_deletable_key(p_key text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT p_key IS NOT NULL
     AND p_key <> ''
     AND p_key = public.docslurp_trim_storage_text(p_key)
     AND NOT (p_key ~* '^s3://')
     AND position('/' in p_key) > 0
     AND left(p_key, 1) <> '/'
     AND right(p_key, 1) <> '/'
     AND position('//' in p_key) = 0
     AND position(E'\\' in p_key) = 0
     AND NOT (p_key ~ E'[\\x00-\\x1f\\x7f]')
     AND NOT EXISTS (
       SELECT 1
       FROM unnest(string_to_array(p_key, '/')) AS seg
       WHERE seg IN ('', '.', '..')
     )
     AND NOT (p_key ~* '^(lancedb|system|exports|extracts)/');
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_blocked_norm_source_key_idx
  ON public.documents (public.docslurp_normalize_storage_key(source_key))
  WHERE source_materialization_blocked;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_blocked_norm_parse_key_idx
  ON public.documents (public.docslurp_normalize_storage_key(parse_source_key))
  WHERE source_materialization_blocked AND parse_source_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_norm_source_key_idx
  ON public.documents (public.docslurp_normalize_storage_key(source_key));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS documents_norm_parse_key_idx
  ON public.documents (public.docslurp_normalize_storage_key(parse_source_key))
  WHERE parse_source_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS upload_cleanup_owners_norm_orig_idx
  ON public.upload_cleanup_owners (public.docslurp_normalize_storage_key(original_key));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS upload_cleanup_owners_norm_sealed_idx
  ON public.upload_cleanup_owners (public.docslurp_normalize_storage_key(sealed_key));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS document_artifact_refs_norm_uri_idx
  ON public.document_artifact_refs (public.docslurp_normalize_storage_key(uri))
  WHERE active;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS document_artifact_refs_run_id_idx
  ON public.document_artifact_refs (run_id)
  WHERE run_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS document_run_stage_states_norm_uri_idx
  ON public.document_run_stage_states (public.docslurp_normalize_storage_key(artifact_uri))
  WHERE artifact_uri IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_stage_states_norm_uri_idx
  ON public.project_run_stage_states (public.docslurp_normalize_storage_key(artifact_uri))
  WHERE artifact_uri IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS upload_session_files_norm_source_key_idx
  ON public.upload_session_files (public.docslurp_normalize_storage_key(source_key))
  WHERE status NOT IN ('aborted', 'rejected');
--> statement-breakpoint
-- Immutable normalized key-array helpers and partial GIN indexes so unpurged foreign-org
-- `project_runs.creation_source_keys` and `project_runs.artifacts` probes execute in O(log N)
-- via GIN Bitmap Index Scans instead of scanning all live runs per write.
CREATE OR REPLACE FUNCTION public.docslurp_normalized_key_array(p_keys text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(
    array_agg(DISTINCT norm_k) FILTER (WHERE norm_k IS NOT NULL),
    '{}'::text[]
  )
  FROM (
    SELECT public.docslurp_normalize_storage_key(k) AS norm_k
    FROM unnest(coalesce(p_keys, '{}'::text[])) AS k
    WHERE k IS NOT NULL
  ) s;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.docslurp_normalized_artifact_uris(p_artifacts jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(
    array_agg(DISTINCT norm_k) FILTER (WHERE norm_k IS NOT NULL),
    '{}'::text[]
  )
  FROM (
    SELECT public.docslurp_normalize_storage_key(a.val) AS norm_k
    FROM jsonb_each_text(
      CASE WHEN jsonb_typeof(p_artifacts) = 'object' THEN p_artifacts ELSE '{}'::jsonb END
    ) AS a(key, val)
    WHERE a.val IS NOT NULL
      AND (a.val ~* '^s3://' OR position('/' in a.val) > 0)
  ) s;
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_runs_live_creation_keys_gin_idx
  ON public.project_runs USING gin (public.docslurp_normalized_key_array(creation_source_keys))
  WITH (fastupdate = off)
  WHERE artifacts_purged_at IS NULL AND cardinality(creation_source_keys) > 0;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_runs_live_artifact_uris_gin_idx
  ON public.project_runs USING gin (public.docslurp_normalized_artifact_uris(artifacts))
  WITH (fastupdate = off)
  WHERE artifacts_purged_at IS NULL
    AND jsonb_typeof(artifacts) = 'object'
    AND artifacts <> '{}'::jsonb;
--> statement-breakpoint
ALTER INDEX public.project_runs_live_creation_keys_gin_idx SET (fastupdate = off);
--> statement-breakpoint
ALTER INDEX public.project_runs_live_artifact_uris_gin_idx SET (fastupdate = off);
--> statement-breakpoint
-- Durable append-only ledger of artifact-purged / superseded-purged normalized source keys.
-- Both runtime roles (docslurp_worker AND docslurp_app) have SELECT + INSERT only (never UPDATE
-- or DELETE), and worker direct inserts (outside retention triggers) are rejected by trigger.
-- Deliberately carries NO foreign keys onto organizations/projects so trigger inserts never
-- acquire parent FOR KEY SHARE locks after locking documents/project_runs (preventing 40P01
-- deadlocks with concurrent DELETE FROM projects / DELETE FROM organizations).
CREATE TABLE IF NOT EXISTS purged_source_keys (
  normalized_key text NOT NULL,
  org_id text NOT NULL,
  project_id text,
  source_run_id text,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (normalized_key, org_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS purged_source_keys_project_idx
  ON purged_source_keys (project_id)
  WHERE project_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS purged_source_keys_run_idx
  ON purged_source_keys (source_run_id)
  WHERE source_run_id IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_purged_source_keys_trigger_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  IF pg_trigger_depth() <= 1 THEN
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.purged_source_keys'::regclass;
    IF NOT coalesce(is_table_owner, false)
       AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
      RAISE EXCEPTION 'worker role cannot directly insert into purged_source_keys'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.cleanup_purged_source_keys_on_project_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_direct_table_owner boolean;
BEGIN
  SELECT current_user = r.rolname AND session_user = r.rolname
    INTO is_direct_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.purged_source_keys'::regclass;
  IF coalesce(is_direct_table_owner, false) THEN
    DELETE FROM public.purged_source_keys
    WHERE project_id = OLD.id
      AND (OLD.org_id IS NULL OR org_id = OLD.org_id);
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
-- Repair any pre-existing blank-org document_cleanup_queue rows enqueued by older workers for legacy null-org runs
-- BEFORE computing `user_root_authorized`, so a single migration pass reaches the exact idempotent steady state.
UPDATE public.document_cleanup_queue dcq
SET org_id = coalesce(d.org_id, r.org_id, p.org_id)
FROM public.documents d
LEFT JOIN public.project_runs r ON r.id = d.run_id
LEFT JOIN public.projects p ON p.id = coalesce(d.project_id, r.project_id)
WHERE dcq.document_id = d.id
  AND coalesce(btrim(dcq.org_id), '') = ''
  AND coalesce(d.org_id, r.org_id, p.org_id) IS NOT NULL;
--> statement-breakpoint
-- Persist per-row DB-verified user-root authorization on `document_cleanup_queue` at enqueue time
-- so offboarded users' legitimate document cleanup still authorizes ONLY that originating row
-- without ever pooling unverified queue `user_id` values across an organization's batch.
ALTER TABLE public.document_cleanup_queue
  ADD COLUMN IF NOT EXISTS user_root_authorized boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE public.document_cleanup_queue q
SET user_root_authorized = true
WHERE NOT q.user_root_authorized
  AND q.org_id IS NOT NULL
  AND length(btrim(q.org_id)) > 0
  AND q.user_id IS NOT NULL
  AND length(btrim(q.user_id)) > 0
  AND (
    public.docslurp_user_belongs_to_org(q.user_id, q.org_id)
    OR EXISTS (
      SELECT 1 FROM public.project_runs r
      WHERE r.org_id = q.org_id AND r.user_id = q.user_id
    )
  );
--> statement-breakpoint
-- Keep `enqueue_document_cleanup` aligned so ON CONFLICT DO UPDATE always replaces any
-- pre-existing vector-only row's `user_id`, `org_id`, and `user_root_authorized` from `OLD`.
CREATE OR REPLACE FUNCTION public.enqueue_document_cleanup()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  own_uris text[];
  old_eff_org_id text;
BEGIN
  old_eff_org_id := coalesce(OLD.org_id, (SELECT w.org_id FROM projects w WHERE w.id = OLD.project_id));
  own_uris := ARRAY(
    SELECT mine.uri FROM document_artifact_refs mine
    WHERE mine.document_id = OLD.id
      AND (strpos(mine.uri, '/' || OLD.id || '.') > 0 OR strpos(mine.uri, '/' || OLD.id || '/') > 0)
  );
  INSERT INTO document_cleanup_queue (
    document_id, org_id, user_id, project_id, run_id, source_key,
    delete_source, keep_shared_artifacts, shares_vectors, vector_targets, artifact_uris, kg_node_ids, not_before
  )
  SELECT
    OLD.id,
    coalesce(old_eff_org_id, ''),
    OLD.user_id,
    OLD.project_id,
    OLD.run_id,
    OLD.source_key,
    true,
    EXISTS (
      SELECT 1 FROM documents copy
      LEFT JOIN projects cp ON cp.id = copy.project_id
      WHERE copy.deduped_from_document_id = OLD.id
        AND copy.id <> OLD.id
        AND (old_eff_org_id IS NULL OR coalesce(copy.org_id, cp.org_id) = old_eff_org_id)
    )
      OR EXISTS (
        SELECT 1 FROM documents copy
        LEFT JOIN projects cp ON cp.id = copy.project_id
        WHERE copy.reused_from_document_id = OLD.id
          AND copy.id <> OLD.id
          AND (old_eff_org_id IS NULL OR coalesce(copy.org_id, cp.org_id) = old_eff_org_id)
      )
      OR (cardinality(own_uris) > 0 AND EXISTS (
        SELECT 1 FROM document_artifact_refs other
        JOIN documents other_doc ON other_doc.id = other.document_id
        LEFT JOIN projects op ON op.id = other_doc.project_id
        WHERE other.uri = ANY (own_uris)
          AND other.document_id <> OLD.id
          AND other.active
          AND (old_eff_org_id IS NULL OR coalesce(other_doc.org_id, op.org_id) = old_eff_org_id)
      )),
    EXISTS (
      SELECT 1 FROM documents copy
      LEFT JOIN projects cp ON cp.id = copy.project_id
      WHERE copy.deduped_from_document_id = OLD.id
        AND copy.id <> OLD.id
        AND copy.project_id = OLD.project_id
        AND (old_eff_org_id IS NULL OR coalesce(copy.org_id, cp.org_id) = old_eff_org_id)
    ),
    coalesce((
      SELECT jsonb_agg(DISTINCT jsonb_build_object(
        'backend', vi.backend, 'embeddingModel', vi.embedding_model, 'dimension', vi.dimension))
      FROM vector_indexes vi WHERE vi.document_id = OLD.id
    ), '[]'::jsonb) || coalesce((
      SELECT jsonb_agg(DISTINCT jsonb_build_object('backend', 'lancedb', 'uri', o.lance_uri, 'table', o.lance_table))
      FROM vector_index_outbox o WHERE o.document_id = OLD.id
    ), '[]'::jsonb),
    coalesce((
      SELECT array_agg(DISTINCT stage.artifact_uri)
      FROM document_run_stage_states stage
      WHERE stage.document_id = OLD.id AND stage.artifact_uri IS NOT NULL
    ), '{}'::text[]),
    coalesce((
      SELECT array_agg(DISTINCT supported.node_id)
      FROM (
        SELECT ce.node_id
        FROM chunk_entities ce
        JOIN document_chunks c ON c.id = ce.chunk_id
        WHERE c.document_id = OLD.id
        UNION
        SELECT unnest(ARRAY[e.source_node_id, e.target_node_id])
        FROM kg_edge_evidence ev
        JOIN kg_edges e ON e.id = ev.edge_id
        WHERE ev.document_id = OLD.id
      ) supported
    ), '{}'::text[]),
    now() + CASE WHEN OLD.status IN ('queued', 'processing') THEN interval '15 minutes' ELSE interval '0' END
  ON CONFLICT (document_id) DO UPDATE SET
    org_id = coalesce(nullif(excluded.org_id, ''), document_cleanup_queue.org_id),
    user_id = excluded.user_id,
    project_id = excluded.project_id,
    run_id = coalesce(excluded.run_id, document_cleanup_queue.run_id),
    source_key = coalesce(excluded.source_key, document_cleanup_queue.source_key),
    delete_source = document_cleanup_queue.delete_source OR excluded.delete_source,
    keep_shared_artifacts = document_cleanup_queue.keep_shared_artifacts OR excluded.keep_shared_artifacts,
    shares_vectors = document_cleanup_queue.shares_vectors OR excluded.shares_vectors,
    vector_targets = (
      SELECT coalesce(jsonb_agg(DISTINCT target), '[]'::jsonb)
      FROM jsonb_array_elements(document_cleanup_queue.vector_targets || excluded.vector_targets) AS target
    ),
    artifact_uris = ARRAY(SELECT DISTINCT unnest(document_cleanup_queue.artifact_uris || excluded.artifact_uris)),
    kg_node_ids = ARRAY(SELECT DISTINCT unnest(document_cleanup_queue.kg_node_ids || excluded.kg_node_ids)),
    user_root_authorized = excluded.user_root_authorized,
    not_before = least(
      greatest(document_cleanup_queue.not_before, excluded.not_before),
      now() + interval '15 minutes'
    ),
    attempts = 0,
    last_error = NULL;

  DELETE FROM vector_index_outbox WHERE document_id = OLD.id;
  RETURN OLD;
END;
$function$;
--> statement-breakpoint
-- Guard `document_cleanup_queue` against direct worker fabrication or tampering:
-- Direct worker inserts (`pg_trigger_depth() <= 1`) are permitted ONLY for vector-only retention
-- cleanup (`delete_source = false`, `keep_shared_artifacts = false`, empty `artifact_uris`, and
-- exact identity match against the live `documents` row, including legacy null-org documents
-- whose effective org is `coalesce(d.org_id, r.org_id, '')`). Always stamps `user_root_authorized`
-- from independent DB membership evidence and freezes authorization fields against worker updates.
CREATE OR REPLACE FUNCTION public.enforce_document_cleanup_queue_auth()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
  is_worker_role boolean;
  resolved_org text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF pg_trigger_depth() <= 1 THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.document_cleanup_queue'::regclass;

      is_worker_role := NOT coalesce(is_table_owner, false)
        AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT');

      IF is_worker_role THEN
        IF NEW.delete_source IS DISTINCT FROM false
           OR NEW.keep_shared_artifacts IS DISTINCT FROM false
           OR NEW.shares_vectors IS DISTINCT FROM false
           OR cardinality(coalesce(NEW.artifact_uris, '{}'::text[])) > 0
           OR cardinality(coalesce(NEW.kg_node_ids, '{}'::text[])) > 0
           OR NEW.not_before > now() + interval '15 minutes'
           OR jsonb_typeof(coalesce(NEW.vector_targets, '[]'::jsonb)) <> 'array'
           OR jsonb_array_length(coalesce(NEW.vector_targets, '[]'::jsonb)) = 0
           OR EXISTS (
             SELECT 1
             FROM jsonb_array_elements(coalesce(NEW.vector_targets, '[]'::jsonb)) AS vt(elem)
             WHERE jsonb_typeof(vt.elem) <> 'object'
                OR vt.elem ? 'uri'
                OR NOT EXISTS (
                  SELECT 1
                  FROM public.vector_indexes vi
                  WHERE vi.document_id = NEW.document_id
                    AND vi.backend = vt.elem->>'backend'
                    AND vi.embedding_model = vt.elem->>'embeddingModel'
                    AND vi.dimension::text = vt.elem->>'dimension'
                    AND (NOT (vt.elem ? 'table') OR vt.elem->>'table' IN ('chunks', 'summaries'))
                )
           ) THEN
          RAISE EXCEPTION 'worker role direct document_cleanup_queue insert must be vector-only, bounded, and backed by an artifact-purged or expired terminal run'
            USING ERRCODE = '55000';
        END IF;

        SELECT coalesce(d.org_id, r.org_id, p.org_id)
          INTO resolved_org
        FROM public.documents d
        LEFT JOIN public.project_runs r ON r.id = d.run_id
        LEFT JOIN public.projects p ON p.id = coalesce(d.project_id, r.project_id)
        WHERE d.id = NEW.document_id
          AND (
            r.artifacts_purged_at IS NOT NULL
            OR (
              r.status IN ('completed', 'failed')
              AND p.artifact_retention_days IS NOT NULL
              AND r.created_at < now() - make_interval(days => p.artifact_retention_days)
            )
          )
          AND d.user_id IS NOT DISTINCT FROM NEW.user_id
          AND d.project_id IS NOT DISTINCT FROM NEW.project_id
          AND d.run_id IS NOT DISTINCT FROM NEW.run_id
          AND d.source_key IS NOT DISTINCT FROM NEW.source_key;

        IF NOT FOUND OR resolved_org IS NULL OR length(btrim(resolved_org)) = 0 THEN
          RAISE EXCEPTION 'worker role direct document_cleanup_queue insert must be vector-only, bounded, and backed by an artifact-purged or expired terminal run'
            USING ERRCODE = '55000';
        END IF;

        -- Normalize blank org_id written by Release N-1 workers for legacy null-org runs/documents
        -- before deriving user_root_authorized, while rejecting any mismatched explicit org_id.
        IF coalesce(btrim(NEW.org_id), '') = '' THEN
          NEW.org_id := resolved_org;
        ELSIF NEW.org_id <> resolved_org THEN
          RAISE EXCEPTION 'worker role direct document_cleanup_queue insert org_id does not match owning organization'
            USING ERRCODE = '55000';
        END IF;
      END IF;
    END IF;

    -- Always derive per-row `user_root_authorized` from independent DB authority (never caller input).
    NEW.user_root_authorized := (
      NEW.org_id IS NOT NULL
      AND length(btrim(NEW.org_id)) > 0
      AND NEW.user_id IS NOT NULL
      AND length(btrim(NEW.user_id)) > 0
      AND (
        public.docslurp_user_belongs_to_org(NEW.user_id, NEW.org_id)
        OR EXISTS (
          SELECT 1 FROM public.project_runs r
          WHERE r.org_id = NEW.org_id AND r.user_id = NEW.user_id
        )
      )
    );
    RETURN NEW;
  END IF;

  -- Trigger-originated UPDATE (e.g. `enqueue_document_cleanup` ON CONFLICT DO UPDATE):
  -- recompute `user_root_authorized` from independent DB authority for the updated identity.
  IF pg_trigger_depth() > 1 THEN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.org_id IS DISTINCT FROM OLD.org_id THEN
      NEW.user_root_authorized := (
        NEW.org_id IS NOT NULL
        AND length(btrim(NEW.org_id)) > 0
        AND NEW.user_id IS NOT NULL
        AND length(btrim(NEW.user_id)) > 0
        AND (
          public.docslurp_user_belongs_to_org(NEW.user_id, NEW.org_id)
          OR EXISTS (
            SELECT 1 FROM public.project_runs r
            WHERE r.org_id = NEW.org_id AND r.user_id = NEW.user_id
          )
        )
      );
    ELSE
      NEW.user_root_authorized := OLD.user_root_authorized OR (
        NEW.org_id IS NOT NULL
        AND length(btrim(NEW.org_id)) > 0
        AND NEW.user_id IS NOT NULL
        AND length(btrim(NEW.user_id)) > 0
        AND (
          public.docslurp_user_belongs_to_org(NEW.user_id, NEW.org_id)
          OR EXISTS (
            SELECT 1 FROM public.project_runs r
            WHERE r.org_id = NEW.org_id AND r.user_id = NEW.user_id
          )
        )
      );
    END IF;
    RETURN NEW;
  END IF;

  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.document_cleanup_queue'::regclass;

  is_worker_role := NOT coalesce(is_table_owner, false)
    AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT');

  IF NOT is_worker_role THEN
    RETURN NEW;
  END IF;

  -- UPDATE by worker at trigger depth 1: allow only scheduling/progress fields (`not_before`,
  -- `attempts`, `last_error`, `kg_node_ids`) and one-way clearing of `vector_targets` to `[]`.
  IF NEW.document_id IS DISTINCT FROM OLD.document_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.source_key IS DISTINCT FROM OLD.source_key
     OR NEW.delete_source IS DISTINCT FROM OLD.delete_source
     OR NEW.keep_shared_artifacts IS DISTINCT FROM OLD.keep_shared_artifacts
     OR NEW.shares_vectors IS DISTINCT FROM OLD.shares_vectors
     OR (NEW.vector_targets IS DISTINCT FROM OLD.vector_targets AND NEW.vector_targets <> '[]'::jsonb)
     OR (NEW.kg_node_ids IS DISTINCT FROM OLD.kg_node_ids AND cardinality(coalesce(NEW.kg_node_ids, '{}'::text[])) > 0)
     OR NEW.not_before > now() + interval '1 day' + interval '5 minutes'
     OR NEW.artifact_uris IS DISTINCT FROM OLD.artifact_uris
     OR NEW.user_root_authorized IS DISTINCT FROM OLD.user_root_authorized THEN
    RAISE EXCEPTION 'worker role cannot mutate document_cleanup_queue authorization fields'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_document_cleanup_queue_auth'
      AND tgrelid = 'public.document_cleanup_queue'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_document_cleanup_queue_auth
      BEFORE INSERT OR UPDATE ON public.document_cleanup_queue
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_document_cleanup_queue_auth();
  END IF;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_purged_source_keys_trigger_only'
      AND tgrelid = 'public.purged_source_keys'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_purged_source_keys_trigger_only
      BEFORE INSERT ON public.purged_source_keys
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_purged_source_keys_trigger_only();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_cleanup_purged_source_keys_on_project_delete'
      AND tgrelid = 'public.projects'::regclass
  ) THEN
    CREATE TRIGGER trg_cleanup_purged_source_keys_on_project_delete
      AFTER DELETE ON public.projects
      FOR EACH ROW
      EXECUTE FUNCTION public.cleanup_purged_source_keys_on_project_delete();
  END IF;
END;
$$;
--> statement-breakpoint
-- Persist DB-verified authorization on legacy `storage_prefix` cleanup rows at enqueue time
-- (while the owning run/project/membership still exists), so offboarding and non-creator
-- project deletions drain cleanly as `docslurp_worker` after supporting rows disappear,
-- while direct worker forging, unverified legacy rows, or null-org prefix rows fail closed.
-- Separately record `seg2_verified` ONLY when the second segment (run/session id) itself was
-- affirmatively proven to belong to `org_id` at enqueue time, preventing circular self-verification
-- of moved-user or backfilled shared-user prefixes.
ALTER TABLE public.storage_cleanup_queue
  ADD COLUMN IF NOT EXISTS prefix_authorized boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS seg2_verified boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Before a project is deleted (including multi-project DELETE statements), enqueue storage cleanup
-- for any legacy `project_runs` row with `org_id IS NULL` while `OLD` is still present in `projects`
-- (zero spoofable session GUCs and zero migration-time `UPDATE project_runs` policy-trigger aborts).
CREATE OR REPLACE FUNCTION public.record_deleting_project_org() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.org_id IS NOT NULL AND length(btrim(OLD.org_id)) > 0 THEN
    INSERT INTO public.storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
    SELECT 'storage_prefix', OLD.org_id, owners.user_id || '/' || r.id || '/',
      jsonb_build_object('projectId', r.project_id),
      CASE WHEN owners.user_id = r.user_id THEN coalesce((
        SELECT array_agg(DISTINCT uri) FROM (
          SELECT artifact.value AS uri FROM jsonb_each_text(coalesce(r.artifacts, '{}'::jsonb)) AS artifact(key, value)
          UNION
          SELECT stage.artifact_uri FROM public.project_run_stage_states stage WHERE stage.run_id = r.id
        ) uris WHERE uri IS NOT NULL AND uri <> ''
      ), '{}'::text[]) ELSE '{}'::text[] END,
      'run_deleted',
      now() + CASE WHEN r.status IN ('queued', 'processing') THEN interval '15 minutes' ELSE interval '0' END
    FROM public.project_runs r
    CROSS JOIN LATERAL (
      SELECT r.user_id AS user_id
      UNION
      SELECT d.user_id FROM public.documents d WHERE d.run_id = r.id
    ) AS owners
    WHERE r.project_id = OLD.id
      AND r.org_id IS NULL
      AND owners.user_id IS NOT NULL
    ON CONFLICT (kind, target) DO UPDATE SET
      org_id = excluded.org_id,
      payload = excluded.payload,
      reason = CASE
        WHEN storage_cleanup_queue.org_id IS NOT DISTINCT FROM excluded.org_id
             AND storage_cleanup_queue.reason = 'run_creation'
        THEN storage_cleanup_queue.reason
        ELSE excluded.reason
      END,
      artifact_uris = CASE
        WHEN storage_cleanup_queue.org_id IS DISTINCT FROM excluded.org_id THEN excluded.artifact_uris
        ELSE ARRAY(SELECT DISTINCT unnest(storage_cleanup_queue.artifact_uris || excluded.artifact_uris))
      END,
      not_before = least(
        greatest(storage_cleanup_queue.not_before, excluded.not_before),
        now() + interval '15 minutes'
      ),
      attempts = 0,
      last_error = NULL;
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_record_deleting_project_org'
      AND tgrelid = 'public.projects'::regclass
  ) THEN
    CREATE TRIGGER trg_record_deleting_project_org
      BEFORE DELETE ON public.projects
      FOR EACH ROW
      EXECUTE FUNCTION public.record_deleting_project_org();
  END IF;
END;
$$;
--> statement-breakpoint
-- Redefine `enqueue_run_storage_cleanup()` so ON CONFLICT updates `org_id` and `payload` from the
-- actually deleting run, preserves `run_creation` reason on same-org conflict, skips overwriting
-- a verified row already enqueued by `trg_record_deleting_project_org` when `eff_org_id IS NULL`,
-- and resets `reason`/`artifact_uris` when `org_id` changes.
CREATE OR REPLACE FUNCTION public.enqueue_run_storage_cleanup() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  grace interval := CASE WHEN OLD.status IN ('queued', 'processing') THEN interval '15 minutes' ELSE interval '0' END;
  eff_org_id text := coalesce(OLD.org_id, (SELECT p.org_id FROM public.projects p WHERE p.id = OLD.project_id));
BEGIN
  INSERT INTO public.storage_cleanup_queue (kind, org_id, target, payload, artifact_uris, reason, not_before)
  SELECT 'storage_prefix', eff_org_id, owners.user_id || '/' || OLD.id || '/',
    jsonb_build_object('projectId', OLD.project_id),
    CASE WHEN owners.user_id = OLD.user_id THEN coalesce((
      SELECT array_agg(DISTINCT uri) FROM (
        SELECT artifact.value AS uri FROM jsonb_each_text(coalesce(OLD.artifacts, '{}'::jsonb)) AS artifact(key, value)
        UNION
        SELECT stage.artifact_uri FROM public.project_run_stage_states stage WHERE stage.run_id = OLD.id
      ) uris WHERE uri IS NOT NULL AND uri <> ''
    ), '{}'::text[]) ELSE '{}'::text[] END,
    'run_deleted',
    now() + grace
  FROM (
    SELECT OLD.user_id
    UNION
    SELECT d.user_id FROM public.documents d WHERE d.run_id = OLD.id
  ) AS owners(user_id)
  WHERE owners.user_id IS NOT NULL
    AND (
      eff_org_id IS NOT NULL
      OR NOT EXISTS (
        SELECT 1
        FROM public.storage_cleanup_queue q
        WHERE q.kind = 'storage_prefix'
          AND q.target = owners.user_id || '/' || OLD.id || '/'
          AND q.org_id IS NOT NULL
          AND q.seg2_verified = true
      )
    )
  ON CONFLICT (kind, target) DO UPDATE SET
    org_id = excluded.org_id,
    payload = excluded.payload,
    reason = CASE
      WHEN storage_cleanup_queue.org_id IS NOT DISTINCT FROM excluded.org_id
           AND storage_cleanup_queue.reason = 'run_creation'
      THEN storage_cleanup_queue.reason
      ELSE excluded.reason
    END,
    artifact_uris = CASE
      WHEN storage_cleanup_queue.org_id IS DISTINCT FROM excluded.org_id THEN excluded.artifact_uris
      ELSE ARRAY(SELECT DISTINCT unnest(storage_cleanup_queue.artifact_uris || excluded.artifact_uris))
    END,
    not_before = least(
      greatest(storage_cleanup_queue.not_before, excluded.not_before),
      now() + interval '15 minutes'
    ),
    attempts = 0,
    last_error = NULL;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
-- Validate `<runRoot>/summary-tree/<documentId>` format matching `safeSummaryTreeArtifactRoot`
-- in `worker/src/db/superseded-purge.ts` (4 or 5 safe segments, `-2 = 'summary-tree'`, `-1 = documentId`).
CREATE OR REPLACE FUNCTION public.docslurp_is_safe_summary_tree_root(p_root text, p_document_id text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  segs text[];
  seg_count integer;
  seg text;
BEGIN
  IF p_root IS NULL OR p_document_id IS NULL OR p_document_id = '' THEN
    RETURN false;
  END IF;
  segs := string_to_array(p_root, '/');
  seg_count := coalesce(array_length(segs, 1), 0);
  IF seg_count NOT IN (4, 5) THEN
    RETURN false;
  END IF;
  FOREACH seg IN ARRAY segs LOOP
    IF seg IS NULL OR seg = '' OR seg = '.' OR seg = '..' OR seg !~ '^[A-Za-z0-9_.@-]+$' THEN
      RETURN false;
    END IF;
  END LOOP;
  RETURN segs[seg_count - 1] = 'summary-tree' AND segs[seg_count] = p_document_id;
END;
$$;
--> statement-breakpoint
-- Affirmative live root-to-organization attribution helper (SECURITY INVOKER) shared by
-- `storage_cleanup_queue` triggers, migration backfills, and drain-time defense-in-depth.
CREATE OR REPLACE FUNCTION public.docslurp_root_belongs_to_org(p_root text, p_org_id text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_root IS NULL OR p_org_id IS NULL OR length(btrim(p_root)) = 0 OR length(btrim(p_org_id)) = 0 THEN
    RETURN false;
  END IF;
  RETURN (
    (p_root = p_org_id AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = p_org_id))
    OR public.docslurp_user_belongs_to_org(p_root, p_org_id)
    OR EXISTS (SELECT 1 FROM public.project_runs r WHERE r.org_id = p_org_id AND r.user_id = p_root)
    OR EXISTS (SELECT 1 FROM public.documents d WHERE d.org_id = p_org_id AND d.user_id = p_root)
  );
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_storage_prefix_queue_auth()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
  is_worker_role boolean;
  target_root text;
  target_seg2 text;
  root_verified boolean;
  seg2_is_verified boolean;
  non_prefix_verified boolean;
  old_roots_is_array boolean;
  old_spaces_is_array boolean;
  roots_valid boolean;
  new_gen bigint;
  old_gen bigint;
BEGIN
  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.storage_cleanup_queue'::regclass;

  is_worker_role := NOT coalesce(is_table_owner, false)
    AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT');

  IF (TG_OP = 'INSERT' AND NEW.kind <> 'storage_prefix')
     OR (TG_OP = 'UPDATE' AND OLD.kind <> 'storage_prefix' AND NEW.kind <> 'storage_prefix') THEN
    -- Release N-1 compatibility: unparenthesized `watchSummaryTreeArtifact` conflict merges produce
    -- JSON `null` for `artifactRoots`; preserve `OLD.payload->'artifactRoots'` when `OLD` held a
    -- valid array so mixed-version rollouts never wipe roots or abort builds.
    IF TG_OP = 'UPDATE'
       AND OLD.kind = 'summary_tree_document'
       AND NEW.kind = 'summary_tree_document'
       AND OLD.payload->'artifactWatch' = 'true'::jsonb
       AND NEW.payload->'artifactRoots' = 'null'::jsonb
       AND jsonb_typeof(OLD.payload->'artifactRoots') = 'array' THEN
      NEW.payload := jsonb_set(NEW.payload, '{artifactRoots}', OLD.payload->'artifactRoots');
    END IF;

    -- Preserve unconditional erasure semantics on legacy 0169 / null-generation `summary_tree_document` rows:
    -- both current and Release N-1 `enqueueSummaryTreeCleanup` ON CONFLICT writers emit `generation`;
    -- stripping `generation` whenever `OLD` lacks a valid non-negative integer `generation` keeps the row
    -- unconditional so neither PII withdrawal nor N-1 merges abort, and no caller can convert an
    -- unconditional or null-generation cleanup row into a generation-gated row.
    IF TG_OP = 'UPDATE'
       AND OLD.kind = 'summary_tree_document'
       AND NEW.kind = 'summary_tree_document'
       AND OLD.payload->'artifactWatch' IS DISTINCT FROM 'true'::jsonb
       AND (
         NOT (OLD.payload ? 'generation')
         OR jsonb_typeof(OLD.payload->'generation') <> 'number'
         OR (OLD.payload->>'generation') !~ '^[0-9]{1,18}$'
       )
       AND (NEW.payload ? 'generation') THEN
      NEW.payload := NEW.payload - 'generation';
    END IF;

    -- Recover quarantined malformed watch once a caller repairs `artifactRoots` to a non-empty array:
    IF TG_OP = 'UPDATE'
       AND OLD.kind = 'summary_tree_document'
       AND NEW.kind = 'summary_tree_document'
       AND OLD.payload->'artifactWatch' = 'true'::jsonb
       AND OLD.not_before = 'infinity'::timestamptz
       AND OLD.payload ? 'artifactRoots'
       AND jsonb_typeof(OLD.payload->'artifactRoots') <> 'array'
       AND jsonb_typeof(NEW.payload->'artifactRoots') = 'array'
       AND jsonb_array_length(NEW.payload->'artifactRoots') > 0
       AND NEW.not_before = 'infinity'::timestamptz THEN
      NEW.not_before := now() + interval '1 day';
      NEW.attempts := 0;
      NEW.last_error := NULL;
    END IF;

    IF is_worker_role AND pg_trigger_depth() <= 1 THEN
      IF TG_OP = 'INSERT' THEN
        IF NEW.kind IN ('vector_table', 'vector_prefix', 'upload_original', 'upload_skipped') THEN
          RAISE EXCEPTION 'worker role cannot directly enqueue % cleanup rows', NEW.kind
            USING ERRCODE = '55000';
        END IF;
        -- Match legitimate producer windows and target/generation invariants per kind while keeping
        -- all worker inserts strictly bounded using JSONB type-preserving `->` comparisons:
        -- * summary_tree_document artifactWatch tombstones: exact `org|project|doc|artifact-watch` target, 1 day (+5m skew),
        -- * summary_tree_document cleanup rows: exact `org|project|doc` target, 15m grace, valid integer `generation`
        --   bounded by `build_generation` and never targeting a live non-withdrawn `ready` summary tree,
        -- * doppler_folder superseded-run grace: 1 hour (+5m skew),
        -- * all other worker-enqueued kinds (vector_rows): 15 minutes.
        IF NEW.kind = 'summary_tree_document' THEN
          IF jsonb_typeof(NEW.payload->'projectId') <> 'string'
             OR length(btrim(NEW.payload->>'projectId')) = 0
             OR jsonb_typeof(NEW.payload->'documentId') <> 'string'
             OR length(btrim(NEW.payload->>'documentId')) = 0
             OR jsonb_typeof(coalesce(NEW.payload->'artifactRoots', '[]'::jsonb)) <> 'array'
             OR jsonb_typeof(coalesce(NEW.payload->'spaces', '[]'::jsonb)) <> 'array' THEN
            RAISE EXCEPTION 'worker role summary_tree_document insert requires valid projectId, documentId, artifactRoots, and spaces'
              USING ERRCODE = '55000';
          END IF;
          IF NEW.payload->'artifactWatch' = 'true'::jsonb THEN
            IF NEW.target IS DISTINCT FROM (NEW.org_id || '|' || (NEW.payload->>'projectId') || '|' || (NEW.payload->>'documentId') || '|artifact-watch') THEN
              RAISE EXCEPTION 'worker role summary_tree_document artifactWatch target must match org|project|document|artifact-watch'
                USING ERRCODE = '55000';
            END IF;
            IF NEW.not_before > now() + interval '1 day' + interval '5 minutes' THEN
              RAISE EXCEPTION 'worker role summary_tree_document watch not_before exceeds maximum window'
                USING ERRCODE = '55000';
            END IF;
          ELSE
            IF (NEW.payload ? 'artifactWatch' AND NEW.payload->'artifactWatch' IS DISTINCT FROM 'false'::jsonb)
               OR NEW.target IS DISTINCT FROM (NEW.org_id || '|' || (NEW.payload->>'projectId') || '|' || (NEW.payload->>'documentId')) THEN
              RAISE EXCEPTION 'worker role summary_tree_document cleanup target must match org|project|document'
                USING ERRCODE = '55000';
            END IF;
            IF NEW.not_before > now() + interval '15 minutes' THEN
              RAISE EXCEPTION 'worker role storage_cleanup_queue insert not_before exceeds maximum grace window'
                USING ERRCODE = '55000';
            END IF;
            IF NOT (NEW.payload ? 'generation')
               OR jsonb_typeof(NEW.payload->'generation') <> 'number'
               OR (NEW.payload->>'generation') !~ '^[0-9]{1,18}$' THEN
              RAISE EXCEPTION 'worker role summary_tree_document cleanup insert requires non-negative integer generation'
                USING ERRCODE = '55000';
            END IF;
            new_gen := (NEW.payload->>'generation')::bigint;
            IF new_gen > coalesce((
                 SELECT t.build_generation
                 FROM public.document_summary_trees t
                 WHERE t.document_id = NEW.payload->>'documentId'
                   AND t.org_id = NEW.org_id
                   AND t.project_id = NEW.payload->>'projectId'
               ), 0)
               OR EXISTS (
                 SELECT 1
                 FROM public.document_summary_trees t
                 JOIN public.documents d ON d.id = t.document_id
                 WHERE t.document_id = NEW.payload->>'documentId'
                   AND t.org_id = NEW.org_id
                   AND t.project_id = NEW.payload->>'projectId'
                   AND (new_gen >= t.build_generation OR t.status IS DISTINCT FROM 'ready')
                   AND NOT (t.status IS NOT DISTINCT FROM 'skipped' AND t.skip_reason IS NOT DISTINCT FROM 'corrected')
                   AND NOT (t.status IS NOT DISTINCT FROM 'partial' AND t.error IS NOT DISTINCT FROM 'pii-withheld')
                   AND d.superseded_at IS NULL
                   AND d.purged_at IS NULL
                   AND d.archived_at IS NULL
                   AND (d.metadata->'pii'->'blocked') IS DISTINCT FROM 'true'::jsonb
                   AND (d.metadata->'pii'->'redacted') IS DISTINCT FROM 'true'::jsonb
               ) THEN
              RAISE EXCEPTION 'worker role cannot insert summary_tree_document cleanup targeting a live ready tree or future generation'
                USING ERRCODE = '55000';
            END IF;
          END IF;
        ELSIF NEW.kind = 'doppler_folder' THEN
          IF NEW.not_before > now() + interval '1 hour' + interval '5 minutes' THEN
            RAISE EXCEPTION 'worker role doppler_folder not_before exceeds maximum grace window'
              USING ERRCODE = '55000';
          END IF;
        ELSIF NEW.not_before > now() + interval '15 minutes' THEN
          RAISE EXCEPTION 'worker role storage_cleanup_queue insert not_before exceeds maximum grace window'
            USING ERRCODE = '55000';
        END IF;
      ELSE
        -- Freeze kind, org_id, target, artifact_uris, prefix_authorized, and seg2_verified on all
        -- non-storage_prefix worker updates.
        IF NEW.kind IS DISTINCT FROM OLD.kind
           OR NEW.org_id IS DISTINCT FROM OLD.org_id
           OR NEW.target IS DISTINCT FROM OLD.target
           OR NEW.artifact_uris IS DISTINCT FROM OLD.artifact_uris
           OR NEW.prefix_authorized IS DISTINCT FROM OLD.prefix_authorized
           OR NEW.seg2_verified IS DISTINCT FROM OLD.seg2_verified
           OR (
             NEW.reason IS DISTINCT FROM OLD.reason
             AND NOT (
               OLD.kind = 'summary_tree_document'
               AND OLD.payload->'artifactWatch' IS DISTINCT FROM 'true'::jsonb
               AND NEW.payload->'artifactWatch' IS DISTINCT FROM 'true'::jsonb
             )
           )
           OR (
             NEW.not_before > now() + interval '1 day' + interval '5 minutes'
             AND NOT (
               OLD.kind = 'upload_original'
               AND NEW.last_error IS NOT DISTINCT FROM 'Original upload ownership cannot be verified'
               AND NEW.not_before = 'infinity'::timestamptz
               AND NOT EXISTS (
                 SELECT 1
                 FROM public.upload_cleanup_owners uco
                 WHERE uco.original_key = OLD.target
                   AND uco.sealed_key IS NOT DISTINCT FROM (OLD.payload->>'sealedKey')
                   AND uco.org_id = OLD.org_id
               )
             )
             AND NOT (
               OLD.kind = 'summary_tree_document'
               AND OLD.payload->'artifactWatch' = 'true'::jsonb
               AND OLD.not_before = 'infinity'::timestamptz
               AND NEW.not_before = 'infinity'::timestamptz
               AND OLD.payload ? 'artifactRoots'
               AND jsonb_typeof(OLD.payload->'artifactRoots') <> 'array'
               AND NEW.payload ? 'artifactRoots'
               AND jsonb_typeof(NEW.payload->'artifactRoots') <> 'array'
             )
           ) THEN
          RAISE EXCEPTION 'worker role cannot mutate storage_cleanup_queue authorization fields or set unbounded not_before'
            USING ERRCODE = '55000';
        END IF;

        IF NEW.payload IS DISTINCT FROM OLD.payload THEN
          IF OLD.kind <> 'summary_tree_document'
             OR NEW.payload->'projectId' IS DISTINCT FROM OLD.payload->'projectId'
             OR NEW.payload->'documentId' IS DISTINCT FROM OLD.payload->'documentId'
             OR NEW.payload->'artifactWatch' IS DISTINCT FROM OLD.payload->'artifactWatch'
             OR jsonb_typeof(NEW.payload->'projectId') <> 'string'
             OR jsonb_typeof(NEW.payload->'documentId') <> 'string'
             OR jsonb_typeof(coalesce(NEW.payload->'artifactRoots', '[]'::jsonb)) <> 'array'
             OR jsonb_typeof(coalesce(NEW.payload->'spaces', '[]'::jsonb)) <> 'array' THEN
            RAISE EXCEPTION 'worker role cannot mutate storage_cleanup_queue authorization fields or set unbounded not_before'
              USING ERRCODE = '55000';
          END IF;

          old_roots_is_array := jsonb_typeof(coalesce(OLD.payload->'artifactRoots', '[]'::jsonb)) = 'array';
          old_spaces_is_array := jsonb_typeof(coalesce(OLD.payload->'spaces', '[]'::jsonb)) = 'array';
          -- Linear O(M + N) HashSetOp `EXCEPT` membership checks (replaces quadratic JSONB `@>`).
          IF (
               OLD.payload->'artifactWatch' = 'true'::jsonb
               AND (NEW.payload - 'artifactRoots') IS DISTINCT FROM (OLD.payload - 'artifactRoots')
             )
             OR (
               old_roots_is_array
               AND EXISTS (
                 SELECT 1
                 FROM (
                   SELECT o.val
                   FROM jsonb_array_elements(coalesce(OLD.payload->'artifactRoots', '[]'::jsonb)) AS o(val)
                   EXCEPT
                   SELECT n.val
                   FROM jsonb_array_elements(coalesce(NEW.payload->'artifactRoots', '[]'::jsonb)) AS n(val)
                 ) removed_roots
               )
             )
             OR (
               old_spaces_is_array
               AND EXISTS (
                 SELECT 1
                 FROM (
                   SELECT o.val
                   FROM jsonb_array_elements(coalesce(OLD.payload->'spaces', '[]'::jsonb)) AS o(val)
                   EXCEPT
                   SELECT n.val
                   FROM jsonb_array_elements(coalesce(NEW.payload->'spaces', '[]'::jsonb)) AS n(val)
                 ) removed_spaces
               )
             ) THEN
            RAISE EXCEPTION 'worker role cannot shrink summary_tree_document cleanup payload or alter watch metadata'
              USING ERRCODE = '55000';
          END IF;

          -- Non-watch `generation` immutability/bounds (generation-less / null-generation rows already stripped above):
          -- * Never strip, lower, or pass non-integer/overflow values for `generation`,
          -- * Never raise `generation` above `document_summary_trees.build_generation` or against
          --   a live `ready` non-withdrawn summary tree.
          IF OLD.payload->'artifactWatch' IS DISTINCT FROM 'true'::jsonb
             AND (OLD.payload ? 'generation')
             AND jsonb_typeof(OLD.payload->'generation') = 'number'
             AND (OLD.payload->>'generation') ~ '^[0-9]{1,18}$' THEN
            IF NOT (NEW.payload ? 'generation')
               OR jsonb_typeof(NEW.payload->'generation') <> 'number'
               OR (NEW.payload->>'generation') !~ '^[0-9]{1,18}$' THEN
              RAISE EXCEPTION 'worker role cannot strip or corrupt summary_tree_document generation'
                USING ERRCODE = '55000';
            END IF;
            new_gen := (NEW.payload->>'generation')::bigint;
            old_gen := (OLD.payload->>'generation')::bigint;
            IF new_gen < old_gen THEN
              RAISE EXCEPTION 'worker role cannot lower summary_tree_document generation'
                USING ERRCODE = '55000';
            END IF;
            IF new_gen > old_gen THEN
              IF new_gen > coalesce((
                   SELECT t.build_generation
                   FROM public.document_summary_trees t
                   WHERE t.document_id = OLD.payload->>'documentId'
                     AND t.org_id = OLD.org_id
                     AND t.project_id = OLD.payload->>'projectId'
                 ), 0)
                 OR EXISTS (
                   SELECT 1
                   FROM public.document_summary_trees t
                   JOIN public.documents d ON d.id = t.document_id
                   WHERE t.document_id = OLD.payload->>'documentId'
                     AND t.org_id = OLD.org_id
                     AND t.project_id = OLD.payload->>'projectId'
                     AND (new_gen >= t.build_generation OR t.status IS DISTINCT FROM 'ready')
                     AND NOT (t.status IS NOT DISTINCT FROM 'skipped' AND t.skip_reason IS NOT DISTINCT FROM 'corrected')
                     AND NOT (t.status IS NOT DISTINCT FROM 'partial' AND t.error IS NOT DISTINCT FROM 'pii-withheld')
                     AND d.superseded_at IS NULL
                     AND d.purged_at IS NULL
                     AND d.archived_at IS NULL
                     AND (d.metadata->'pii'->'blocked') IS DISTINCT FROM 'true'::jsonb
                     AND (d.metadata->'pii'->'redacted') IS DISTINCT FROM 'true'::jsonb
                 ) THEN
                RAISE EXCEPTION 'worker role cannot raise summary_tree_document generation to bypass live rebuilt tree protection'
                  USING ERRCODE = '55000';
              END IF;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;

    -- Compute/verify affirmative durable `prefix_authorized` for `doppler_folder` and `summary_tree_document`:
    -- * On INSERT: verify live ownership & format for ALL roles; worker fails closed (55000), while owner/app
    --   unverified rows stamp `prefix_authorized = false` so drain-time checks fail closed too.
    -- * On UPDATE: bookkeeping-only updates (`NEW.payload IS NOT DISTINCT FROM OLD.payload` and same org/target)
    --   preserve `OLD.prefix_authorized` WITHOUT requiring live org rows (survives organization deletion!).
    --   Payload-changing updates validate format + live org ownership strictly on newly added `artifactRoots`.
    IF NEW.kind = 'doppler_folder' THEN
      IF TG_OP = 'INSERT'
         OR NEW.org_id IS DISTINCT FROM OLD.org_id
         OR NEW.target IS DISTINCT FROM OLD.target
         OR NEW.payload IS DISTINCT FROM OLD.payload THEN
        target_root := split_part(coalesce(NEW.target, ''), '/', 1);
        non_prefix_verified := NEW.org_id IS NOT NULL
          AND length(btrim(NEW.org_id)) > 0
          AND target_root <> ''
          AND coalesce(public.docslurp_is_run_deletable_key(coalesce(NEW.target, '') || 'x'), false)
          AND coalesce(public.docslurp_storage_key_owned_by_org(coalesce(NEW.target, '') || 'x', NEW.org_id, NULL, NULL, NULL), false)
          AND public.docslurp_root_belongs_to_org(target_root, NEW.org_id)
          AND NOT (
            NEW.payload ? 'documentId'
            AND EXISTS (
              SELECT 1
              FROM public.documents d
              LEFT JOIN public.projects p ON p.id = d.project_id
              WHERE d.id = NEW.payload->>'documentId'
                AND coalesce(d.org_id, p.org_id) IS DISTINCT FROM NEW.org_id
            )
          );
        IF is_worker_role AND pg_trigger_depth() <= 1 AND NOT non_prefix_verified THEN
          RAISE EXCEPTION 'worker role doppler_folder cleanup row requires verified owning organization scope'
            USING ERRCODE = '55000';
        END IF;
        NEW.prefix_authorized := non_prefix_verified;
      ELSIF NOT coalesce(is_table_owner, false) THEN
        NEW.prefix_authorized := OLD.prefix_authorized;
      END IF;
    ELSIF NEW.kind = 'summary_tree_document' THEN
      IF TG_OP = 'INSERT'
         OR NEW.org_id IS DISTINCT FROM OLD.org_id
         OR NEW.target IS DISTINCT FROM OLD.target
         OR NEW.payload IS DISTINCT FROM OLD.payload THEN
        non_prefix_verified := NEW.org_id IS NOT NULL
          AND length(btrim(NEW.org_id)) > 0
          AND jsonb_typeof(NEW.payload->'projectId') = 'string'
          AND jsonb_typeof(NEW.payload->'documentId') = 'string'
          AND jsonb_typeof(coalesce(NEW.payload->'artifactRoots', '[]'::jsonb)) = 'array'
          AND jsonb_typeof(coalesce(NEW.payload->'spaces', '[]'::jsonb)) = 'array'
          AND NOT EXISTS (
            SELECT 1
            FROM public.documents d
            LEFT JOIN public.projects p ON p.id = d.project_id
            WHERE d.id = NEW.payload->>'documentId'
              AND (
                coalesce(d.org_id, p.org_id) IS DISTINCT FROM NEW.org_id
                OR d.project_id IS DISTINCT FROM (NEW.payload->>'projectId')
              )
          );
        IF non_prefix_verified THEN
          -- Validate newly added roots via O(M + N) HashSetOp `EXCEPT` instead of O(M * N) `@>`.
          IF TG_OP = 'INSERT'
             OR NEW.org_id IS DISTINCT FROM OLD.org_id
             OR jsonb_typeof(coalesce(OLD.payload->'artifactRoots', '[]'::jsonb)) <> 'array' THEN
            roots_valid := NOT EXISTS (
              SELECT 1
              FROM (
                SELECT DISTINCT ar.val
                FROM jsonb_array_elements(coalesce(NEW.payload->'artifactRoots', '[]'::jsonb)) AS ar(val)
              ) added
              WHERE jsonb_typeof(added.val) <> 'string'
                 OR NOT public.docslurp_is_safe_summary_tree_root(added.val #>> '{}', NEW.payload->>'documentId')
                 OR NOT coalesce(public.docslurp_is_run_deletable_key((added.val #>> '{}') || '/x'), false)
                 OR NOT coalesce(public.docslurp_storage_key_owned_by_org((added.val #>> '{}') || '/x', NEW.org_id, NULL, NULL, NULL), false)
                 OR NOT public.docslurp_root_belongs_to_org(split_part(added.val #>> '{}', '/', 1), NEW.org_id)
            );
          ELSE
            roots_valid := NOT EXISTS (
              SELECT 1
              FROM (
                SELECT n.val
                FROM jsonb_array_elements(coalesce(NEW.payload->'artifactRoots', '[]'::jsonb)) AS n(val)
                EXCEPT
                SELECT o.val
                FROM jsonb_array_elements(coalesce(OLD.payload->'artifactRoots', '[]'::jsonb)) AS o(val)
              ) added
              WHERE jsonb_typeof(added.val) <> 'string'
                 OR NOT public.docslurp_is_safe_summary_tree_root(added.val #>> '{}', NEW.payload->>'documentId')
                 OR NOT coalesce(public.docslurp_is_run_deletable_key((added.val #>> '{}') || '/x'), false)
                 OR NOT coalesce(public.docslurp_storage_key_owned_by_org((added.val #>> '{}') || '/x', NEW.org_id, NULL, NULL, NULL), false)
                 OR NOT public.docslurp_root_belongs_to_org(split_part(added.val #>> '{}', '/', 1), NEW.org_id)
            );
          END IF;
          non_prefix_verified := roots_valid;
        END IF;
        IF is_worker_role AND pg_trigger_depth() <= 1 AND NOT non_prefix_verified THEN
          RAISE EXCEPTION 'worker role summary_tree_document cleanup row requires verified owning organization scope and safe artifactRoots'
            USING ERRCODE = '55000';
        END IF;
        IF TG_OP = 'INSERT' OR NEW.org_id IS DISTINCT FROM OLD.org_id THEN
          NEW.prefix_authorized := non_prefix_verified;
        ELSE
          -- Same-org payload merge: preserve authorization iff previously authorized (or repairing pre-migration non-array roots) and all new roots verified.
          NEW.prefix_authorized := non_prefix_verified AND (
            OLD.prefix_authorized
            OR (OLD.payload ? 'artifactRoots' AND jsonb_typeof(OLD.payload->'artifactRoots') <> 'array')
          );
        END IF;
      ELSIF NOT coalesce(is_table_owner, false) THEN
        -- Unchanged payload/org/target bookkeeping update (e.g. post-org-deletion watch reschedule): preserve durable authorization.
        NEW.prefix_authorized := OLD.prefix_authorized;
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  target_root := split_part(coalesce(NEW.target, ''), '/', 1);
  target_seg2 := split_part(coalesce(NEW.target, ''), '/', 2);
  -- Always verify prefix ownership independently via DB evidence (no blind `pg_trigger_depth() > 1`
  -- shortcut: `enqueue_run_storage_cleanup` is BEFORE DELETE, so the deleting run still exists in `project_runs`).
  root_verified := NEW.kind = 'storage_prefix'
    AND NEW.org_id IS NOT NULL
    AND length(btrim(NEW.org_id)) > 0
    AND target_root <> ''
    AND public.docslurp_is_run_deletable_key(NEW.target || 'x')
    AND (
      (
        target_root = NEW.org_id
        AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = NEW.org_id)
      )
      OR public.docslurp_user_belongs_to_org(target_root, NEW.org_id)
      OR EXISTS (
        SELECT 1 FROM public.project_runs r
        WHERE r.org_id = NEW.org_id AND r.user_id = target_root
      )
      OR EXISTS (
        SELECT 1 FROM public.documents d
        WHERE d.org_id = NEW.org_id AND d.user_id = target_root
      )
      OR (
        target_seg2 <> ''
        AND (
          EXISTS (
            SELECT 1 FROM public.project_runs r
            LEFT JOIN public.projects rp ON rp.id = r.project_id
            WHERE r.id = target_seg2
              AND r.user_id = target_root
              AND coalesce(r.org_id, rp.org_id) = NEW.org_id
          )
          OR EXISTS (
            SELECT 1 FROM public.documents d
            LEFT JOIN public.projects dp ON dp.id = d.project_id
            WHERE d.run_id = target_seg2
              AND d.user_id = target_root
              AND coalesce(d.org_id, dp.org_id) = NEW.org_id
          )
        )
      )
    )
    AND public.docslurp_storage_key_owned_by_org(NEW.target || 'x', NEW.org_id, NULL, NULL, NULL);

  seg2_is_verified := root_verified
    AND target_seg2 <> ''
    AND (
      (
        target_root = NEW.org_id
        AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = NEW.org_id)
      )
      OR EXISTS (
        SELECT 1 FROM public.project_runs sr
        LEFT JOIN public.projects sp ON sp.id = sr.project_id
        WHERE sr.id = target_seg2
          AND coalesce(sr.org_id, sp.org_id) = NEW.org_id
      )
      OR EXISTS (
        SELECT 1 FROM public.upload_sessions sus
        WHERE sus.id = target_seg2 AND sus.org_id = NEW.org_id
      )
      OR EXISTS (
        SELECT 1 FROM public.run_artifact_cleanup_queue sracq
        WHERE sracq.run_id = target_seg2 AND sracq.org_id = NEW.org_id
      )
      OR EXISTS (
        SELECT 1 FROM public.purged_source_keys spsk
        WHERE spsk.source_run_id = target_seg2 AND spsk.org_id = NEW.org_id
      )
    );

  IF TG_OP = 'INSERT' THEN
    IF is_worker_role THEN
      IF pg_trigger_depth() <= 1 THEN
        RAISE EXCEPTION 'worker role cannot directly enqueue storage_prefix cleanup rows'
          USING ERRCODE = '55000';
      END IF;
      IF NOT root_verified OR NEW.reason IS DISTINCT FROM 'run_deleted' THEN
        RAISE EXCEPTION 'triggered storage_prefix cleanup row requires verified org scope and run_deleted reason'
          USING ERRCODE = '55000';
      END IF;
      -- Filter worker-triggered artifact_uris strictly to keys inside NEW.target.
      NEW.artifact_uris := coalesce((
        SELECT array_agg(u)
        FROM unnest(coalesce(NEW.artifact_uris, '{}'::text[])) AS u
        WHERE left(coalesce(public.docslurp_normalize_storage_key(u), ''), length(NEW.target)) = NEW.target
      ), '{}'::text[]);
      NEW.prefix_authorized := true;
      NEW.seg2_verified := seg2_is_verified;
    ELSE
      NEW.prefix_authorized := root_verified;
      NEW.seg2_verified := seg2_is_verified;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE
  IF is_worker_role THEN
    IF pg_trigger_depth() <= 1 THEN
      IF NEW.kind IS DISTINCT FROM OLD.kind
         OR NEW.org_id IS DISTINCT FROM OLD.org_id
         OR NEW.target IS DISTINCT FROM OLD.target
         OR NEW.payload IS DISTINCT FROM OLD.payload
         OR NEW.artifact_uris IS DISTINCT FROM OLD.artifact_uris
         OR NEW.reason IS DISTINCT FROM OLD.reason
         OR NEW.prefix_authorized IS DISTINCT FROM OLD.prefix_authorized
         OR NEW.seg2_verified IS DISTINCT FROM OLD.seg2_verified
         OR NEW.not_before > now() + interval '1 day' + interval '5 minutes' THEN
        RAISE EXCEPTION 'worker role cannot mutate storage_prefix cleanup authorization fields or set unbounded not_before'
          USING ERRCODE = '55000';
      END IF;
    ELSE
      IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
        -- Org ownership switched on conflict: discard OLD's URIs and flags, verify strictly for NEW.org_id.
        NEW.artifact_uris := coalesce((
          SELECT array_agg(DISTINCT u)
          FROM unnest(coalesce(NEW.artifact_uris, '{}'::text[])) AS u
          WHERE left(coalesce(public.docslurp_normalize_storage_key(u), ''), length(NEW.target)) = NEW.target
        ), '{}'::text[]);
        NEW.prefix_authorized := root_verified;
        NEW.seg2_verified := seg2_is_verified;
      ELSE
        -- Same-org worker-triggered ON CONFLICT merge: keep OLD.artifact_uris intact and allow ONLY new URIs strictly inside NEW.target.
        NEW.artifact_uris := coalesce((
          SELECT array_agg(DISTINCT u)
          FROM (
            SELECT unnest(coalesce(OLD.artifact_uris, '{}'::text[])) AS u
            UNION
            SELECT u
            FROM unnest(coalesce(NEW.artifact_uris, '{}'::text[])) AS u
            WHERE left(coalesce(public.docslurp_normalize_storage_key(u), ''), length(NEW.target)) = NEW.target
          ) merged
        ), '{}'::text[]);
        NEW.prefix_authorized := OLD.prefix_authorized OR root_verified;
        NEW.seg2_verified := OLD.seg2_verified OR seg2_is_verified;
      END IF;
    END IF;
  ELSIF NEW.kind = 'storage_prefix' THEN
    IF pg_trigger_depth() > 1 THEN
      -- Trigger-originated ON CONFLICT merge by docslurp_app or owner (e.g. project/run deletion
      -- colliding with a pre-existing unverified same-org row): upgrade flags from live DB evidence.
      IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
        NEW.prefix_authorized := root_verified;
        NEW.seg2_verified := seg2_is_verified;
      ELSE
        NEW.prefix_authorized := OLD.prefix_authorized OR root_verified;
        NEW.seg2_verified := OLD.seg2_verified OR seg2_is_verified;
      END IF;
    ELSIF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.target IS DISTINCT FROM OLD.target
       OR OLD.kind IS DISTINCT FROM 'storage_prefix'
       OR (NOT coalesce(is_table_owner, false)
         AND (NEW.prefix_authorized IS DISTINCT FROM OLD.prefix_authorized
           OR NEW.seg2_verified IS DISTINCT FROM OLD.seg2_verified)) THEN
      NEW.prefix_authorized := root_verified;
      NEW.seg2_verified := seg2_is_verified;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_storage_prefix_queue_auth'
      AND tgrelid = 'public.storage_cleanup_queue'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_storage_prefix_queue_auth
      BEFORE INSERT OR UPDATE ON public.storage_cleanup_queue
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_storage_prefix_queue_auth();
  END IF;
END;
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_runs_artifacts_purged_idx
  ON public.project_runs (id)
  WHERE artifacts_purged_at IS NOT NULL;
--> statement-breakpoint
-- Statement-level INSERT fence preventing newly admitted documents (including full reprocesses,
-- s3:// URI forms, Unicode/ASCII whitespace padding, cross-project copies, parse_source_key reuses,
-- and multi-row self-authorization) from pointing at a source key whose owning run was artifact-purged
-- with no pre-existing live owner, and blocking non-owners from attaching new documents to purged runs.
CREATE OR REPLACE FUNCTION public.enforce_document_source_not_purged_ins()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
  batch_size integer;
  has_violation boolean;
BEGIN
  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.documents'::regclass;

  IF NOT coalesce(is_table_owner, false) THEN
    IF EXISTS (
      SELECT 1
      FROM new_rows n
      JOIN public.project_runs r ON r.id = n.run_id
      WHERE r.artifacts_purged_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'runtime role cannot insert documents into an artifact-purged run'
        USING ERRCODE = '55000';
    END IF;
    -- Worker roles must supply a non-null org_id, match project_id and run_id to that org_id,
    -- and cannot attribute inserted documents to a user_id outside the owning org/run.
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT 1
         FROM new_rows n
         LEFT JOIN public.projects p ON p.id = n.project_id
         LEFT JOIN public.project_runs r ON r.id = n.run_id
         LEFT JOIN public.projects rp ON rp.id = r.project_id
         WHERE n.org_id IS NULL
            OR length(btrim(n.org_id)) = 0
            OR (p.id IS NOT NULL AND p.org_id IS DISTINCT FROM n.org_id)
            OR (
              n.run_id IS NOT NULL
              AND (
                r.id IS NULL
                OR coalesce(r.org_id, rp.org_id) IS DISTINCT FROM n.org_id
                OR coalesce(r.status, '') NOT IN ('queued', 'processing')
              )
            )
            OR (
              n.user_id IS NOT NULL
              AND (r.id IS NULL OR n.user_id IS DISTINCT FROM r.user_id)
              AND NOT public.docslurp_user_belongs_to_org(n.user_id, n.org_id)
              AND NOT EXISTS (
                SELECT 1
                FROM public.project_runs er
                WHERE er.user_id = n.user_id
                  AND er.org_id = n.org_id
              )
            )
       ) THEN
      RAISE EXCEPTION 'worker role cannot insert documents with missing/mismatched org_id, project_id, run_id, or user_id'
        USING ERRCODE = '55000';
    END IF;
    -- Worker roles cannot forge canonical version chains, reindex links, pre-superseded/pre-purged
    -- documents, or pre-completed/pre-blocked documents on INSERT.
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT 1
         FROM new_rows n
         WHERE n.canonical_id IS NOT NULL
            OR n.reindex_of IS NOT NULL
            OR n.reused_from_document_id IS NOT NULL
            OR n.superseded_at IS NOT NULL
            OR n.archived_at IS NOT NULL
            OR n.purged_at IS NOT NULL
            OR n.status IN ('completed', 'pii_blocked')
            OR (n.metadata IS NOT NULL AND jsonb_typeof(n.metadata) <> 'object')
            OR coalesce(n.metadata ? 'pii', false)
       ) THEN
      RAISE EXCEPTION 'worker role cannot insert documents with canonical_id, reindex_of, reused_from_document_id, superseded_at, purged_at, non-object/pii metadata, or terminal/blocked status'
        USING ERRCODE = '55000';
    END IF;
    -- Worker roles cannot link inserted documents to cross-org documents via reuse/dedup/version columns.
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT 1
         FROM new_rows n
         CROSS JOIN LATERAL (
           VALUES (n.reused_from_document_id), (n.deduped_from_document_id),
                  (n.previous_version_id), (n.superseded_by_document_id), (n.reindex_of)
         ) AS ref(target_id)
         LEFT JOIN public.documents td ON td.id = ref.target_id
         LEFT JOIN public.projects tp ON tp.id = td.project_id
         WHERE ref.target_id IS NOT NULL
           AND (td.id IS NULL OR coalesce(td.org_id, tp.org_id) IS DISTINCT FROM n.org_id)
       ) THEN
      RAISE EXCEPTION 'worker role cannot insert documents linking to cross-organization documents'
        USING ERRCODE = '55000';
    END IF;
    -- Set-based tenant-namespace & foreign-owner check on worker-inserted source_key / parse_source_key:
    -- collapses scope checks to distinct (org_id, root, second_seg) tuples, uses strict `< / >` btree
    -- range probes on `(run_id, org_id)` and `(user_id, org_id)`, and gates key-level / artifact-ref /
    -- non-`raw` embedded-docId LATERAL probes strictly on unverified second segments.
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         WITH distinct_keys AS (
           SELECT DISTINCT
             n.org_id,
             n.user_id,
             n.run_id,
             public.docslurp_normalize_storage_key(k.raw_key) AS norm_key
           FROM new_rows n
           CROSS JOIN LATERAL (
             VALUES (n.source_key), (n.parse_source_key)
           ) AS k(raw_key)
           WHERE k.raw_key IS NOT NULL
         ),
         distinct_scopes AS (
           SELECT DISTINCT
             dk.org_id,
             dk.user_id,
             dk.run_id,
             split_part(dk.norm_key, '/', 1) AS root_seg,
             split_part(dk.norm_key, '/', 2) AS second_seg,
             (dk.norm_key ~* '^(lancedb|system|exports)/') AS is_reserved,
             (lower(split_part(dk.norm_key, '/', 1)) = 'extracts') AS is_extract,
             (
               split_part(dk.norm_key, '/', 1) = 'extracts'
               AND split_part(dk.norm_key, '/', 2) = dk.org_id
               AND split_part(dk.norm_key, '/', 3) ~ '^ext_[0-9a-f]{32}$'
               AND split_part(dk.norm_key, '/', 4) <> ''
             ) AS is_valid_extract
           FROM distinct_keys dk
           WHERE dk.norm_key IS NOT NULL
             AND position('/' in dk.norm_key) > 0
         ),
         evaluated_scopes AS (
           SELECT
             ds.*,
             own_run.storage_prefix AS run_storage_prefix,
             (
               ds.second_seg <> ''
               AND (
                 (ds.run_id IS NOT NULL AND ds.second_seg = ds.run_id)
                 OR EXISTS (
                   SELECT 1 FROM public.project_runs sr
                   LEFT JOIN public.projects sp ON sp.id = sr.project_id
                   WHERE sr.id = ds.second_seg AND coalesce(sr.org_id, sp.org_id) = ds.org_id
                 )
                 OR EXISTS (
                   SELECT 1 FROM public.upload_sessions sus
                   WHERE sus.id = ds.second_seg AND sus.org_id = ds.org_id
                 )
               )
             ) AS has_positive_same_org_seg2
           FROM distinct_scopes ds
           LEFT JOIN public.project_runs own_run
             ON own_run.id = ds.run_id
            AND own_run.org_id = ds.org_id
         ),
         unverified_keys AS (
           SELECT
             dk.org_id,
             dk.norm_key,
             split_part(dk.norm_key, '/', 3) AS third_seg,
             split_part(dk.norm_key, '/', 4) AS fourth_seg
           FROM distinct_keys dk
           JOIN evaluated_scopes es
             ON es.org_id = dk.org_id
            AND es.user_id IS NOT DISTINCT FROM dk.user_id
            AND es.run_id IS NOT DISTINCT FROM dk.run_id
            AND es.root_seg = split_part(dk.norm_key, '/', 1)
            AND es.second_seg = split_part(dk.norm_key, '/', 2)
           WHERE dk.norm_key IS NOT NULL
             AND position('/' in dk.norm_key) > 0
             AND NOT es.is_extract
             AND NOT es.has_positive_same_org_seg2
         )
         SELECT 1
         FROM evaluated_scopes ds
         WHERE ds.is_reserved
            OR (ds.is_extract AND NOT ds.is_valid_extract)
            OR (
              NOT ds.is_extract
              AND (
                NOT (
                  (ds.root_seg = ds.org_id AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = ds.org_id))
                  OR (ds.user_id IS NOT NULL AND ds.root_seg = ds.user_id)
                  OR (ds.run_storage_prefix IS NOT NULL AND split_part(ds.run_storage_prefix, '/', 1) = ds.root_seg)
                  OR public.docslurp_user_belongs_to_org(ds.root_seg, ds.org_id)
                  OR EXISTS (
                    SELECT 1 FROM public.project_runs pr
                    WHERE pr.user_id = ds.root_seg AND pr.org_id = ds.org_id
                  )
                )
                OR (
                  ds.second_seg <> ''
                  AND (
                    EXISTS (
                      SELECT 1 FROM public.project_runs fr
                      LEFT JOIN public.projects fp ON fp.id = fr.project_id
                      WHERE fr.id = ds.second_seg
                        AND coalesce(fr.org_id, fp.org_id) IS NOT NULL
                        AND coalesce(fr.org_id, fp.org_id) <> ds.org_id
                    )
                    OR EXISTS (
                      SELECT 1 FROM public.upload_sessions fus
                      WHERE fus.id = ds.second_seg
                        AND fus.org_id IS NOT NULL
                        AND fus.org_id <> ds.org_id
                    )
                    OR (
                      NOT ds.has_positive_same_org_seg2
                      AND (
                        (SELECT fdr.org_id FROM public.documents fdr WHERE fdr.run_id = ds.second_seg AND fdr.org_id IS NOT NULL AND fdr.org_id < ds.org_id ORDER BY fdr.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT fdr.org_id FROM public.documents fdr WHERE fdr.run_id = ds.second_seg AND fdr.org_id IS NOT NULL AND fdr.org_id > ds.org_id ORDER BY fdr.org_id ASC LIMIT 1) IS NOT NULL
                      )
                    )
                    OR EXISTS (
                      SELECT 1 FROM public.run_artifact_cleanup_queue fracq
                      WHERE fracq.run_id = ds.second_seg
                        AND fracq.org_id <> ds.org_id
                    )
                    OR (
                      NOT ds.has_positive_same_org_seg2
                      AND EXISTS (
                        SELECT 1 FROM public.storage_cleanup_queue fscq
                        WHERE fscq.kind = 'storage_prefix'
                          AND fscq.target = ds.root_seg || '/' || ds.second_seg || '/'
                          AND (fscq.org_id IS NULL OR fscq.org_id <> ds.org_id)
                      )
                    )
                    OR EXISTS (
                      SELECT 1 FROM public.purged_source_keys fpsk
                      WHERE fpsk.source_run_id = ds.second_seg
                        AND fpsk.org_id <> ds.org_id
                    )
                    -- Shared-user positive same-org seg2 requirement via ordered scalar btree index seeks
                    OR (
                      NOT ds.has_positive_same_org_seg2
                      AND ds.root_seg <> ds.org_id
                      AND (
                        (SELECT o.id FROM public.organizations o WHERE o.created_by_user_id = ds.root_seg AND o.id < ds.org_id ORDER BY o.id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT o.id FROM public.organizations o WHERE o.created_by_user_id = ds.root_seg AND o.id > ds.org_id ORDER BY o.id ASC LIMIT 1) IS NOT NULL
                        OR (SELECT p.org_id FROM public.projects p WHERE p.user_id = ds.root_seg AND p.org_id IS NOT NULL AND p.org_id < ds.org_id ORDER BY p.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT p.org_id FROM public.projects p WHERE p.user_id = ds.root_seg AND p.org_id IS NOT NULL AND p.org_id > ds.org_id ORDER BY p.org_id ASC LIMIT 1) IS NOT NULL
                        OR (SELECT us.org_id FROM public.upload_sessions us WHERE us.user_id = ds.root_seg AND us.org_id IS NOT NULL AND us.org_id < ds.org_id ORDER BY us.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT us.org_id FROM public.upload_sessions us WHERE us.user_id = ds.root_seg AND us.org_id IS NOT NULL AND us.org_id > ds.org_id ORDER BY us.org_id ASC LIMIT 1) IS NOT NULL
                        OR (SELECT pr.org_id FROM public.project_runs pr WHERE pr.user_id = ds.root_seg AND pr.org_id IS NOT NULL AND pr.org_id < ds.org_id ORDER BY pr.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT pr.org_id FROM public.project_runs pr WHERE pr.user_id = ds.root_seg AND pr.org_id IS NOT NULL AND pr.org_id > ds.org_id ORDER BY pr.org_id ASC LIMIT 1) IS NOT NULL
                        OR (SELECT fd.org_id FROM public.documents fd WHERE fd.user_id = ds.root_seg AND fd.org_id IS NOT NULL AND fd.org_id < ds.org_id ORDER BY fd.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT fd.org_id FROM public.documents fd WHERE fd.user_id = ds.root_seg AND fd.org_id IS NOT NULL AND fd.org_id > ds.org_id ORDER BY fd.org_id ASC LIMIT 1) IS NOT NULL
                      )
                      AND NOT (
                        EXISTS (SELECT 1 FROM public.documents sd WHERE sd.run_id = ds.second_seg AND sd.org_id = ds.org_id)
                        OR EXISTS (
                          SELECT 1 FROM public.storage_cleanup_queue sscq
                          WHERE sscq.kind = 'storage_prefix'
                            AND sscq.target = ds.root_seg || '/' || ds.second_seg || '/'
                            AND sscq.org_id = ds.org_id
                            AND sscq.seg2_verified = true
                        )
                        OR EXISTS (SELECT 1 FROM public.run_artifact_cleanup_queue sracq WHERE sracq.run_id = ds.second_seg AND sracq.org_id = ds.org_id)
                        OR EXISTS (SELECT 1 FROM public.purged_source_keys spsk WHERE spsk.source_run_id = ds.second_seg AND spsk.org_id = ds.org_id)
                      )
                    )
                  )
                )
              )
            )
         UNION ALL
         -- Indexed key-level, artifact-ref, stage-URI, upload-session, and path-anchored probes (unverified_keys only).
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT fd.org_id, fd.project_id
           FROM public.documents fd
           WHERE public.docslurp_normalize_storage_key(fd.source_key) = uk.norm_key
           OFFSET 0
         ) fd
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT fd.org_id, fd.project_id
           FROM public.documents fd
           WHERE fd.parse_source_key IS NOT NULL
             AND public.docslurp_normalize_storage_key(fd.parse_source_key) = uk.norm_key
           OFFSET 0
         ) fd
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT ar.document_id
           FROM public.document_artifact_refs ar
           WHERE ar.active
             AND public.docslurp_normalize_storage_key(ar.uri) = uk.norm_key
           OFFSET 0
         ) ar
         JOIN public.documents fd ON fd.id = ar.document_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT st.document_id
           FROM public.document_run_stage_states st
           WHERE st.artifact_uri IS NOT NULL
             AND public.docslurp_normalize_storage_key(st.artifact_uri) = uk.norm_key
           OFFSET 0
         ) st
         JOIN public.documents fd ON fd.id = st.document_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT pst.run_id
           FROM public.project_run_stage_states pst
           WHERE pst.artifact_uri IS NOT NULL
             AND public.docslurp_normalize_storage_key(pst.artifact_uri) = uk.norm_key
           OFFSET 0
         ) pst
         JOIN public.project_runs pr ON pr.id = pst.run_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE pr.org_id IS NULL AND p.id = pr.project_id OFFSET 0
         ) pp ON pr.org_id IS NULL
         WHERE coalesce(pr.org_id, pp.org_id) IS NOT NULL
           AND coalesce(pr.org_id, pp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT usf.session_id
           FROM public.upload_session_files usf
           WHERE usf.status NOT IN ('aborted', 'rejected')
             AND public.docslurp_normalize_storage_key(usf.source_key) = uk.norm_key
           OFFSET 0
         ) usf
         JOIN LATERAL (
           SELECT us.org_id, us.status
           FROM public.upload_sessions us
           WHERE us.id = usf.session_id
           OFFSET 0
         ) us ON true
         WHERE us.status IN ('initializing', 'pending', 'uploading', 'ingesting')
           AND us.org_id IS NOT NULL
           AND us.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT uco.org_id
           FROM public.upload_cleanup_owners uco
           WHERE public.docslurp_normalize_storage_key(uco.original_key) = uk.norm_key
           OFFSET 0
         ) uco
         WHERE uco.org_id IS NULL OR uco.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT uco.org_id
           FROM public.upload_cleanup_owners uco
           WHERE public.docslurp_normalize_storage_key(uco.sealed_key) = uk.norm_key
           OFFSET 0
         ) uco
         WHERE uco.org_id IS NULL OR uco.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT pr.org_id, pr.project_id
           FROM public.project_runs pr
           WHERE pr.artifacts_purged_at IS NULL
             AND cardinality(pr.creation_source_keys) > 0
             AND public.docslurp_normalized_key_array(pr.creation_source_keys) @> ARRAY[uk.norm_key]
           OFFSET 0
         ) pr
         LEFT JOIN LATERAL (
           SELECT p.org_id
           FROM public.projects p
           WHERE pr.org_id IS NULL AND p.id = pr.project_id
           OFFSET 0
         ) p ON pr.org_id IS NULL
         WHERE coalesce(pr.org_id, p.org_id) IS NOT NULL
           AND coalesce(pr.org_id, p.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT pr.org_id, pr.project_id
           FROM public.project_runs pr
           WHERE pr.artifacts_purged_at IS NULL
             AND jsonb_typeof(pr.artifacts) = 'object'
             AND pr.artifacts <> '{}'::jsonb
             AND public.docslurp_normalized_artifact_uris(pr.artifacts) @> ARRAY[uk.norm_key]
           OFFSET 0
         ) pr
         LEFT JOIN LATERAL (
           SELECT p.org_id
           FROM public.projects p
           WHERE pr.org_id IS NULL AND p.id = pr.project_id
           OFFSET 0
         ) p ON pr.org_id IS NULL
         WHERE coalesce(pr.org_id, p.org_id) IS NOT NULL
           AND coalesce(pr.org_id, p.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT da.document_id
           FROM public.document_assets da
           WHERE da.document_id = split_part(uk.fourth_seg, '.', 1)
             AND public.docslurp_normalize_storage_key(da.storage_key) = uk.norm_key
           OFFSET 0
         ) da
         JOIN public.documents fd ON fd.id = da.document_id
         WHERE uk.third_seg = 'doppler'
           AND uk.fourth_seg <> ''
           AND fd.org_id IS NOT NULL
           AND fd.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT dl.document_id
           FROM public.document_extraction_levels dl
           WHERE dl.document_id = split_part(uk.fourth_seg, '.', 1)
             AND dl.manifest_key IS NOT NULL
             AND public.docslurp_normalize_storage_key(dl.manifest_key) = uk.norm_key
           OFFSET 0
         ) dl
         JOIN public.documents fd ON fd.id = dl.document_id
         WHERE uk.third_seg = 'doppler'
           AND uk.fourth_seg <> ''
           AND fd.org_id IS NOT NULL
           AND fd.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT dsh.document_id
           FROM public.document_extraction_shards dsh
           WHERE dsh.document_id = split_part(uk.fourth_seg, '.', 1)
             AND public.docslurp_normalize_storage_key(dsh.manifest_key) = uk.norm_key
           OFFSET 0
         ) dsh
         JOIN public.documents fd ON fd.id = dsh.document_id
         WHERE uk.third_seg = 'doppler'
           AND uk.fourth_seg <> ''
           AND fd.org_id IS NOT NULL
           AND fd.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT dst.document_id
           FROM public.document_summary_trees dst
           WHERE dst.document_id = split_part(uk.fourth_seg, '.', 1)
             AND dst.status <> 'skipped'
           OFFSET 0
         ) dst
         JOIN public.documents fd ON fd.id = dst.document_id
         WHERE uk.third_seg = 'summary-tree'
           AND uk.fourth_seg <> ''
           AND fd.org_id IS NOT NULL
           AND fd.org_id <> uk.org_id
       ) THEN
      RAISE EXCEPTION 'worker role cannot insert documents referencing reserved or cross-organization storage keys'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  -- Split small (<= 64 rows) vs bulk (> 64 rows) into distinct PL/pgSQL statements so a cached
  -- 10,000-row bulk Hash Join plan never forces subsequent single-row inserts to scan purged runs.
  SELECT count(*) INTO batch_size FROM (SELECT 1 FROM new_rows LIMIT 65) s;

  IF batch_size <= 64 THEN
    SELECT EXISTS (
      WITH incoming AS (
        SELECT DISTINCT key_val, org_id
        FROM (
          SELECT public.docslurp_normalize_storage_key(n.source_key) AS key_val, n.org_id
          FROM new_rows n
          WHERE n.source_key IS NOT NULL
            AND n.purged_at IS NULL
            AND NOT n.source_materialization_blocked
          UNION ALL
          SELECT public.docslurp_normalize_storage_key(n.parse_source_key) AS key_val, n.org_id
          FROM new_rows n
          WHERE n.parse_source_key IS NOT NULL
            AND n.purged_at IS NULL
            AND NOT n.source_materialization_blocked
        ) raw_in
        WHERE key_val IS NOT NULL
      ),
      purged_matches AS (
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.purged_source_keys psk
          ON psk.normalized_key = i.key_val
         AND (i.org_id IS NULL OR psk.org_id = i.org_id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (src.source_materialization_blocked OR src.purged_at IS NOT NULL)
         AND (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
        WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (src.source_materialization_blocked OR src.purged_at IS NOT NULL)
         AND (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND src.parse_source_key IS NOT NULL
         AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
        WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
        JOIN public.project_runs src_run
          ON src_run.id = src.run_id
         AND src_run.artifacts_purged_at IS NOT NULL
        WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND src.parse_source_key IS NOT NULL
         AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
        JOIN public.project_runs src_run
          ON src_run.id = src.run_id
         AND src_run.artifacts_purged_at IS NOT NULL
        WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
      )
      SELECT 1
      FROM purged_matches pm
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.documents live_doc
        LEFT JOIN public.project_runs live_run ON live_run.id = live_doc.run_id
        WHERE live_doc.purged_at IS NULL
          AND NOT live_doc.source_materialization_blocked
          AND (live_run.id IS NULL OR live_run.artifacts_purged_at IS NULL)
          AND (pm.org_id IS NULL OR live_doc.org_id = pm.org_id)
          AND NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = live_doc.id)
          AND (
            public.docslurp_normalize_storage_key(live_doc.source_key) = pm.key_val
            OR (live_doc.parse_source_key IS NOT NULL AND public.docslurp_normalize_storage_key(live_doc.parse_source_key) = pm.key_val)
          )
      )
    ) INTO has_violation;
  ELSE
    SELECT EXISTS (
      WITH incoming AS (
        SELECT DISTINCT key_val, org_id
        FROM (
          SELECT public.docslurp_normalize_storage_key(n.source_key) AS key_val, n.org_id
          FROM new_rows n
          WHERE n.source_key IS NOT NULL
            AND n.purged_at IS NULL
            AND NOT n.source_materialization_blocked
          UNION ALL
          SELECT public.docslurp_normalize_storage_key(n.parse_source_key) AS key_val, n.org_id
          FROM new_rows n
          WHERE n.parse_source_key IS NOT NULL
            AND n.purged_at IS NULL
            AND NOT n.source_materialization_blocked
        ) raw_in
        WHERE key_val IS NOT NULL
      ),
      purged_matches AS (
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.purged_source_keys psk
          ON psk.normalized_key = i.key_val
         AND (i.org_id IS NULL OR psk.org_id = i.org_id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (src.source_materialization_blocked OR src.purged_at IS NOT NULL)
         AND (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
        WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (src.source_materialization_blocked OR src.purged_at IS NOT NULL)
         AND (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND src.parse_source_key IS NOT NULL
         AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
        WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
        JOIN public.project_runs src_run
          ON src_run.id = src.run_id
         AND src_run.artifacts_purged_at IS NOT NULL
        WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND src.parse_source_key IS NOT NULL
         AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
        JOIN public.project_runs src_run
          ON src_run.id = src.run_id
         AND src_run.artifacts_purged_at IS NOT NULL
        WHERE NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = src.id)
      )
      SELECT 1
      FROM purged_matches pm
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.documents live_doc
        LEFT JOIN public.project_runs live_run ON live_run.id = live_doc.run_id
        WHERE live_doc.purged_at IS NULL
          AND NOT live_doc.source_materialization_blocked
          AND (live_run.id IS NULL OR live_run.artifacts_purged_at IS NULL)
          AND (pm.org_id IS NULL OR live_doc.org_id = pm.org_id)
          AND NOT EXISTS (SELECT 1 FROM new_rows nr WHERE nr.id = live_doc.id)
          AND (
            public.docslurp_normalize_storage_key(live_doc.source_key) = pm.key_val
            OR (live_doc.parse_source_key IS NOT NULL AND public.docslurp_normalize_storage_key(live_doc.parse_source_key) = pm.key_val)
          )
      )
    ) INTO has_violation;
  END IF;

  IF has_violation THEN
    RAISE EXCEPTION 'cannot reuse source_key or parse_source_key from an artifact-purged run'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- Statement-level UPDATE fence using set-difference (`EXCEPT`) so ordinary bulk updates
-- (e.g. page_count/status) exit in O(N) without cached transition-table nested loops, and
-- small-vs-bulk cardinality split so bulk writes never pollute single-row index plans, while
-- closing mixed-UPDATE hiding, 1-step/2-step unblock/unpurge bypasses, and purged-run mutations.
CREATE OR REPLACE FUNCTION public.enforce_document_source_not_purged_upd()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
  batch_size integer;
  has_violation boolean;
  retiring_runs_verified boolean := false;
BEGIN
  -- Fast O(N) status state-machine guard BEFORE the column-diff fast-exit:
  -- runs ONLY when `status` actually changed, using bounded `LATERAL ... LIMIT 1` indexed PK probes
  -- on distinct runs so bulk `processing -> completed` updates scan `project_runs` zero times (1 PK hit/run)
  -- and normal non-status updates exit cleanly without entering the full body.
  IF pg_trigger_depth() <= 1
     AND EXISTS (
       SELECT o.id, o.status FROM old_rows o
       EXCEPT
       SELECT n.id, n.status FROM new_rows n
     ) THEN
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.documents'::regclass;

    IF NOT coalesce(is_table_owner, false)
       AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
      -- 1. Out of `completed`: permitted ONLY to `pii_blocked` with explicit blocked PII metadata
      --    on a run with `piiPolicy.enabled = true`, and either on a deferred-mode document (irreversible
      --    deferred PII withdrawal) or while an active `pii-detect` stage is running on an active run.
      IF EXISTS (
        SELECT o.id FROM old_rows o WHERE o.status = 'completed'
        INTERSECT
        SELECT n.id FROM new_rows n WHERE n.status IS DISTINCT FROM 'completed'
      ) THEN
        IF (
          SELECT count(*)
          FROM old_rows o
          JOIN new_rows n ON n.id = o.id
          LEFT JOIN LATERAL (
            SELECT r.id, r.status, r.pipeline
            FROM public.project_runs r
            WHERE r.id = o.run_id
            LIMIT 1
          ) own_run ON true
          LEFT JOIN LATERAL (
            SELECT 1 AS ok
            FROM public.document_run_stage_states s
            WHERE s.document_id = o.id
              AND s.run_id = o.run_id
              AND s.stage_name = 'pii-detect'
              AND s.status = 'processing'
            LIMIT 1
          ) active_scan ON true
          WHERE o.status = 'completed'
            AND n.status IS DISTINCT FROM 'completed'
            AND NOT (
              n.status IS NOT DISTINCT FROM 'pii_blocked'
              AND (n.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
              AND own_run.id IS NOT NULL
              AND (own_run.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
              AND (
                o.indexing_mode IS DISTINCT FROM 'full'
                OR (own_run.status IN ('queued', 'processing') AND active_scan.ok IS NOT NULL)
              )
            )
        ) > 0 THEN
          RAISE EXCEPTION 'worker role cannot transition completed documents except to pii_blocked under an enabled PII policy'
            USING ERRCODE = '55000';
        END IF;
      END IF;

      -- 2. Never transition directly from terminal/blocked states into `completed`, and never mark
      --    a document `completed` while its metadata still declares `pii.blocked = true`.
      IF EXISTS (
        SELECT o.id FROM old_rows o WHERE o.status IN ('failed', 'cancelled', 'pii_blocked')
        INTERSECT
        SELECT n.id FROM new_rows n WHERE n.status = 'completed'
      ) OR (
        SELECT count(*)
        FROM old_rows o
        JOIN new_rows n ON n.id = o.id
        WHERE o.status IS DISTINCT FROM 'completed'
          AND n.status = 'completed'
          AND (n.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
      ) > 0 THEN
        RAISE EXCEPTION 'worker role cannot transition failed, cancelled, or pii_blocked documents directly to completed'
          USING ERRCODE = '55000';
      END IF;

      -- 3. Out of `pii_blocked`: permitted ONLY to `processing` for full-mode documents on an active
      --    run with `piiPolicy.enabled = true` and an active processing `pii-detect` stage.
      IF EXISTS (
        SELECT o.id FROM old_rows o WHERE o.status = 'pii_blocked'
        INTERSECT
        SELECT n.id FROM new_rows n WHERE n.status IS DISTINCT FROM 'pii_blocked'
      ) THEN
        IF (
          SELECT count(*)
          FROM old_rows o
          JOIN new_rows n ON n.id = o.id
          LEFT JOIN LATERAL (
            SELECT r.id
            FROM public.project_runs r
            WHERE r.id = o.run_id
              AND r.status IN ('queued', 'processing')
              AND (r.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
            LIMIT 1
          ) active_run ON true
          LEFT JOIN LATERAL (
            SELECT 1 AS ok
            FROM public.document_run_stage_states s
            WHERE s.document_id = o.id
              AND s.run_id = o.run_id
              AND s.stage_name = 'pii-detect'
              AND s.status = 'processing'
            LIMIT 1
          ) active_scan ON true
          WHERE o.status = 'pii_blocked'
            AND n.status IS DISTINCT FROM 'pii_blocked'
            AND NOT (
              n.status IS NOT DISTINCT FROM 'processing'
              AND o.indexing_mode = 'full'
              AND active_run.id IS NOT NULL
              AND active_scan.ok IS NOT NULL
            )
        ) > 0 THEN
          RAISE EXCEPTION 'worker role can lift pii_blocked only to processing during an active pii-detect stage on an active full-mode run'
            USING ERRCODE = '55000';
        END IF;
      END IF;

      -- 4. Transitions out of `failed`/`cancelled` or into `completed` require an active owning run
      --    (or an unforgeable in-transaction Release N-1 `completeRun` transition where this exact
      --    xid flipped `processing -> completed` with `lease_expires_at IS NOT NULL`), deduplicated
      --    per distinct run_id via `LATERAL ... LIMIT 1` -> 1 PK probe per run, zero seq scans.
      IF (
        WITH status_runs AS MATERIALIZED (
          SELECT DISTINCT o.run_id
          FROM old_rows o
          JOIN new_rows n ON n.id = o.id
          WHERE o.status IS DISTINCT FROM n.status
            AND (o.status IN ('failed', 'cancelled') OR n.status = 'completed')
        )
        SELECT count(*)
        FROM status_runs sr
        LEFT JOIN LATERAL (
          SELECT r.id
          FROM public.project_runs r
          WHERE r.id = sr.run_id
            AND (
              r.status IN ('queued', 'processing')
              OR (
                r.status = 'completed'
                AND r.lease_expires_at IS NOT NULL
                AND r.artifacts_purged_at IS NULL
                AND r.xmin::text = pg_current_xact_id()::text
              )
            )
          LIMIT 1
        ) active_run ON true
        WHERE sr.run_id IS NULL OR active_run.id IS NULL
      ) > 0 THEN
        RAISE EXCEPTION 'worker role status transitions out of failed/cancelled or into completed require an active run'
          USING ERRCODE = '55000';
      END IF;

      -- 5. Completing a document requires that no `pii-detect` stage row is incomplete, and when the
      --    owning run enables `piiPolicy` on a full-mode document, requires a completed `pii-detect` row.
      IF EXISTS (
        SELECT o.id FROM old_rows o WHERE o.status IS DISTINCT FROM 'completed'
        INTERSECT
        SELECT n.id FROM new_rows n WHERE n.status = 'completed'
      ) THEN
        IF (
          WITH completing_docs AS MATERIALIZED (
            SELECT o.id, o.run_id, o.indexing_mode
            FROM old_rows o
            JOIN new_rows n ON n.id = o.id
            WHERE o.status IS DISTINCT FROM 'completed'
              AND n.status = 'completed'
          ),
          completing_runs AS MATERIALIZED (
            SELECT DISTINCT cd.run_id
            FROM completing_docs cd
            WHERE cd.run_id IS NOT NULL
          ),
          run_pii AS MATERIALIZED (
            SELECT cr.run_id,
              ((r.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb) AS pii_enabled
            FROM completing_runs cr
            JOIN LATERAL (
              SELECT pr.pipeline
              FROM public.project_runs pr
              WHERE pr.id = cr.run_id
              LIMIT 1
            ) r ON true
          )
          SELECT count(*)
          FROM completing_docs cd
          LEFT JOIN run_pii rp ON rp.run_id = cd.run_id
          LEFT JOIN LATERAL (
            SELECT s.status
            FROM public.document_run_stage_states s
            WHERE s.run_id = cd.run_id
              AND s.document_id = cd.id
              AND s.stage_name = 'pii-detect'
            LIMIT 1
          ) pii_stage ON true
          WHERE (pii_stage.status IS NOT NULL AND pii_stage.status IS DISTINCT FROM 'completed')
             OR (
               coalesce(rp.pii_enabled, false)
               AND cd.indexing_mode = 'full'
               AND pii_stage.status IS DISTINCT FROM 'completed'
             )
        ) > 0 THEN
          RAISE EXCEPTION 'worker role cannot mark a document completed while pii-detect is incomplete or missing under an enabled PII policy'
            USING ERRCODE = '55000';
        END IF;
      END IF;
    END IF;
  END IF;

  -- Guard worker mutations of `documents.metadata` / `documents.metadata->'pii'` across all statuses
  -- (including non-object fail-closed metadata, removal on completed documents, deferred initial
  -- creation, and pre-seeding on processing rows; closes 2E-5, 2M-1, 2M-2, 2N-1, 2N-2, 3E-2, 3F-5,
  -- R32-ADV-1, R33-ADV-1, R33-ADV-2, R34-ADV-1, R34-ADV-3, and R34-ADV-4).
  -- Exits immediately in O(N) when all transition rows carry object/null metadata without `pii`.
  IF pg_trigger_depth() <= 1
     AND (
       EXISTS (
         SELECT 1 FROM new_rows n
         WHERE (n.metadata IS NOT NULL AND jsonb_typeof(n.metadata) <> 'object')
            OR coalesce(n.metadata ? 'pii', false)
       )
       OR EXISTS (
         SELECT 1 FROM old_rows o
         WHERE (o.metadata IS NOT NULL AND jsonb_typeof(o.metadata) <> 'object')
            OR coalesce(o.metadata ? 'pii', false)
       )
     )
     AND EXISTS (
       SELECT o.id, o.status, jsonb_typeof(o.metadata), (o.metadata->'pii') FROM old_rows o
       EXCEPT
       SELECT n.id, n.status, jsonb_typeof(n.metadata), (n.metadata->'pii') FROM new_rows n
     ) THEN
    IF is_table_owner IS NULL THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.documents'::regclass;
    END IF;
    IF NOT coalesce(is_table_owner, false)
       AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
      IF (
        SELECT count(*)
        FROM old_rows o
        JOIN new_rows n ON n.id = o.id
        LEFT JOIN LATERAL (
          SELECT r.id, r.status, r.pipeline
          FROM public.project_runs r
          WHERE r.id = o.run_id
          LIMIT 1
        ) own_run ON true
        LEFT JOIN LATERAL (
          SELECT 1 AS ok
          FROM public.document_run_stage_states s
          WHERE s.document_id = o.id
            AND s.run_id = o.run_id
            AND s.stage_name = 'pii-detect'
            AND s.status = 'processing'
          LIMIT 1
        ) active_scan ON (o.metadata->'pii') IS DISTINCT FROM (n.metadata->'pii')
                      OR (o.metadata IS NOT NULL AND jsonb_typeof(o.metadata) <> 'object')
        WHERE (
            (n.metadata IS NOT NULL AND jsonb_typeof(n.metadata) <> 'object')
            OR (o.metadata IS NOT NULL AND jsonb_typeof(o.metadata) <> 'object')
            OR coalesce(n.metadata ? 'pii', false)
            OR coalesce(o.metadata ? 'pii', false)
          )
          AND (
            o.status IS DISTINCT FROM n.status
            OR jsonb_typeof(o.metadata) IS DISTINCT FROM jsonb_typeof(n.metadata)
            OR (o.metadata->'pii') IS DISTINCT FROM (n.metadata->'pii')
          )
          AND (
            -- Non-object `documents.metadata` is fail-closed whole-document withheld (`R34-ADV-4`):
            -- workers may never write non-object metadata, nor clear/replace existing non-object
            -- metadata outside an active `pii-detect` stage on an active PII-enabled run.
            (n.metadata IS NOT NULL AND jsonb_typeof(n.metadata) <> 'object')
            OR (
              o.metadata IS NOT NULL
              AND jsonb_typeof(o.metadata) <> 'object'
              AND o.metadata IS DISTINCT FROM n.metadata
              AND NOT (
                own_run.id IS NOT NULL
                AND (own_run.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
                AND own_run.status IN ('queued', 'processing')
                AND active_scan.ok IS NOT NULL
              )
            )
            -- Shape validation whenever `metadata->'pii'` is present in the resulting row.
            OR (
              coalesce(n.metadata ? 'pii', false)
              AND (
                jsonb_typeof(n.metadata->'pii') <> 'object'
                OR (
                  (n.metadata->'pii' ? 'blocked')
                  AND (
                    jsonb_typeof(n.metadata->'pii'->'blocked') <> 'boolean'
                    OR (
                      n.status = 'completed'
                      AND (n.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
                    )
                  )
                )
                OR (
                  (n.metadata->'pii' ? 'redacted')
                  AND jsonb_typeof(n.metadata->'pii'->'redacted') <> 'boolean'
                )
                OR (
                  (n.metadata->'pii' ? 'reviewRequired')
                  AND jsonb_typeof(n.metadata->'pii'->'reviewRequired') NOT IN ('boolean', 'null')
                )
                OR (
                  (n.metadata->'pii' ? 'scanPending')
                  AND jsonb_typeof(n.metadata->'pii'->'scanPending') NOT IN ('boolean', 'null')
                )
                OR (
                  (n.metadata->'pii' ? 'scanComplete')
                  AND jsonb_typeof(n.metadata->'pii'->'scanComplete') NOT IN ('boolean', 'null')
                )
                OR (
                  (n.metadata->'pii' ? 'scope')
                  AND jsonb_typeof(n.metadata->'pii'->'scope') NOT IN ('string', 'null')
                )
              )
            )
            -- Any completed row carrying `metadata->'pii'` (even if pre-seeded prior to completion)
            -- MUST belong to a PII-enabled run (closes 2N-2).
            OR (
              n.status = 'completed'
              AND coalesce(n.metadata ? 'pii', false)
              AND (
                own_run.id IS NULL
                OR (own_run.pipeline->'piiPolicy'->'enabled') IS DISTINCT FROM 'true'::jsonb
              )
            )
            -- Any mutation (add, modify, or remove) of `metadata->'pii'` requires an enabled PII
            -- policy on the owning run; outside an active `pii-detect` stage on an active PII run,
            -- stripping, `pii_blocked` mutation, fail-closed downgrades, and any weakening of existing
            -- PII withholding are forbidden across ALL indexing modes (closes 2N-1, 2N-2, Security R31
            -- BLOCKER 1, R32-ADV-1, R33-ADV-1, R33-ADV-2, and preserves Architect R33 #1/#2).
            OR (
              (o.metadata->'pii') IS DISTINCT FROM (n.metadata->'pii')
              AND (
                own_run.id IS NULL
                OR (own_run.pipeline->'piiPolicy'->'enabled') IS DISTINCT FROM 'true'::jsonb
                OR (
                  NOT (
                    own_run.status IN ('queued', 'processing')
                    AND active_scan.ok IS NOT NULL
                  )
                  AND (
                    -- Never strip `metadata->'pii'` or mutate a `pii_blocked` doc outside an active scan.
                    NOT coalesce(n.metadata ? 'pii', false)
                    OR o.status IS NOT DISTINCT FROM 'pii_blocked'
                    -- Never weaken any existing PII withholding or rewrite fail-closed states (R32-ADV-1, R33-ADV-2).
                    OR (
                      coalesce(o.metadata ? 'pii', false)
                      AND (
                        -- Fail-closed old shapes (`PROBE-P2`, `PROBE-P3a/b`, `PROBE-P4`, `PROBE-P7`):
                        -- treated as document-wide withheld; only upgrading to `scope='document'` or `blocked=true` is allowed.
                        (
                          (
                            jsonb_typeof(o.metadata->'pii') IS DISTINCT FROM 'object'
                            OR ((o.metadata->'pii' ? 'scanPending') AND jsonb_typeof(o.metadata->'pii'->'scanPending') NOT IN ('boolean', 'null'))
                            OR ((o.metadata->'pii' ? 'scanComplete') AND jsonb_typeof(o.metadata->'pii'->'scanComplete') NOT IN ('boolean', 'null'))
                            OR ((o.metadata->'pii' ? 'scope') AND jsonb_typeof(o.metadata->'pii'->'scope') NOT IN ('string', 'null'))
                            OR (
                              coalesce(o.metadata->'pii'->>'scope', 'none') = 'none'
                              AND (o.metadata->'pii' ? 'withheldPages')
                            )
                            OR (
                              coalesce(o.metadata->'pii'->>'scope', 'none') = 'pages'
                              AND (
                                NOT (o.metadata->'pii' ? 'withheldPages')
                                OR jsonb_typeof(o.metadata->'pii'->'withheldPages') IS DISTINCT FROM 'array'
                                OR jsonb_array_length(o.metadata->'pii'->'withheldPages') = 0
                                OR EXISTS (
                                  SELECT 1
                                  FROM jsonb_array_elements(o.metadata->'pii'->'withheldPages') AS oe(val)
                                  WHERE jsonb_typeof(oe.val) IS DISTINCT FROM 'number'
                                     OR oe.val::text !~ '^[1-9][0-9]{0,8}$'
                                )
                              )
                            )
                          )
                          AND NOT (
                            coalesce(n.metadata->'pii'->>'scope', 'none') = 'document'
                            OR (n.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
                          )
                        )
                        -- Unmarked deferred docs (`PROBE-P1`, `R33-ADV-1` Repro 1): cannot flip `scanPending`
                        -- or `scanComplete` to true outside an active `pii-detect` stage, EXCEPT:
                        -- (a) legacy unmarked completed docs on a terminal run with NO pre-existing
                        --     `scanPending`/`scanComplete`/`scannedPages` keys starting deferred tracking
                        --     (`materialize-pages.ts`, Architect R34 #1), or
                        -- (b) an active `document-map` stage on a non-completed deferred document.
                        OR (
                          coalesce(o.indexing_mode, 'full') <> 'full'
                          AND (o.metadata->'pii'->'scanPending') IS DISTINCT FROM 'true'::jsonb
                          AND (o.metadata->'pii'->'scanComplete') IS DISTINCT FROM 'true'::jsonb
                          AND (
                            (n.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                            OR (n.metadata->'pii'->'scanComplete') IS NOT DISTINCT FROM 'true'::jsonb
                          )
                          AND NOT (
                            coalesce(n.metadata->'pii'->>'scope', 'none') = 'document'
                            OR (n.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
                          )
                          AND NOT (
                            o.status = 'completed'
                            AND own_run.status IN ('completed', 'failed', 'cancelled')
                            AND NOT (o.metadata->'pii' ? 'scanPending')
                            AND NOT (o.metadata->'pii' ? 'scanComplete')
                            AND NOT (o.metadata->'pii' ? 'scannedPages')
                          )
                          AND NOT (
                            o.status IS DISTINCT FROM 'completed'
                            AND own_run.status IN ('queued', 'processing')
                            AND EXISTS (
                              SELECT 1
                              FROM public.document_run_stage_states dm
                              WHERE dm.document_id = o.id
                                AND dm.run_id = o.run_id
                                AND dm.stage_name = 'document-map'
                                AND dm.status = 'processing'
                            )
                          )
                        )
                        OR (
                          (o.metadata->'pii' ? 'blocked')
                          AND (o.metadata->'pii'->'blocked') IS DISTINCT FROM 'false'::jsonb
                          AND (o.metadata->'pii'->'blocked') IS DISTINCT FROM 'null'::jsonb
                          AND (n.metadata->'pii'->'blocked') IS DISTINCT FROM 'true'::jsonb
                        )
                        OR (
                          (o.metadata->'pii' ? 'redacted')
                          AND (o.metadata->'pii'->'redacted') IS DISTINCT FROM 'false'::jsonb
                          AND (o.metadata->'pii'->'redacted') IS DISTINCT FROM 'null'::jsonb
                          AND (n.metadata->'pii'->'redacted') IS DISTINCT FROM 'true'::jsonb
                        )
                        OR (
                          -- `redactedPages` monotonicity (`E2E-3`): never shrink `redactedPages`, and never
                          -- narrow an unknown/omitted `redactedPages` on an already-redacted document.
                          (o.metadata->'pii'->'redacted') IS NOT DISTINCT FROM 'true'::jsonb
                          AND NOT (
                            coalesce(n.metadata->'pii'->>'scope', 'none') = 'document'
                            OR (n.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
                          )
                          AND (
                            (
                              (NOT (o.metadata->'pii' ? 'redactedPages') OR jsonb_typeof(o.metadata->'pii'->'redactedPages') IS DISTINCT FROM 'array')
                              AND (n.metadata->'pii' ? 'redactedPages')
                            )
                            OR (
                              jsonb_typeof(o.metadata->'pii'->'redactedPages') = 'array'
                              AND (
                                jsonb_typeof(n.metadata->'pii'->'redactedPages') IS DISTINCT FROM 'array'
                                OR EXISTS (
                                  SELECT oe.val
                                  FROM jsonb_array_elements(o.metadata->'pii'->'redactedPages') AS oe(val)
                                  EXCEPT
                                  SELECT ne.val
                                  FROM jsonb_array_elements(n.metadata->'pii'->'redactedPages') AS ne(val)
                                )
                              )
                            )
                          )
                        )
                        OR (
                          (o.metadata->'pii' ? 'reviewRequired')
                          AND (o.metadata->'pii'->'reviewRequired') IS DISTINCT FROM 'false'::jsonb
                          AND (o.metadata->'pii'->'reviewRequired') IS DISTINCT FROM 'null'::jsonb
                          AND (n.metadata->'pii'->'reviewRequired') IS DISTINCT FROM 'true'::jsonb
                        )
                        OR (
                          coalesce(o.metadata->'pii'->>'scope', 'none') = 'document'
                          AND coalesce(n.metadata->'pii'->>'scope', 'none') IS DISTINCT FROM 'document'
                        )
                        OR (
                          coalesce(o.metadata->'pii'->>'scope', 'none') = 'sections'
                          AND coalesce(n.metadata->'pii'->>'scope', 'none') NOT IN ('sections', 'document')
                        )
                        OR (
                          coalesce(o.metadata->'pii'->>'scope', 'none') = 'pages'
                          AND coalesce(n.metadata->'pii'->>'scope', 'none') NOT IN ('pages', 'sections', 'document')
                        )
                        OR (
                          coalesce(o.metadata->'pii'->>'scope', 'none') NOT IN ('none', 'pages', 'sections', 'document')
                          AND coalesce(n.metadata->'pii'->>'scope', 'none') IS DISTINCT FROM coalesce(o.metadata->'pii'->>'scope', 'none')
                          AND coalesce(n.metadata->'pii'->>'scope', 'none') IS DISTINCT FROM 'document'
                        )
                        OR (
                          jsonb_typeof(o.metadata->'pii'->'withheldPages') = 'array'
                          AND coalesce(n.metadata->'pii'->>'scope', 'none') IS DISTINCT FROM 'document'
                          AND (
                            jsonb_typeof(n.metadata->'pii'->'withheldPages') IS DISTINCT FROM 'array'
                            OR EXISTS (
                              SELECT oe.val
                              FROM jsonb_array_elements(o.metadata->'pii'->'withheldPages') AS oe(val)
                              EXCEPT
                              SELECT ne.val
                              FROM jsonb_array_elements(n.metadata->'pii'->'withheldPages') AS ne(val)
                            )
                          )
                        )
                        OR (
                          jsonb_typeof(o.metadata->'pii'->'withheldArtifactUris') = 'array'
                          AND (
                            jsonb_typeof(n.metadata->'pii'->'withheldArtifactUris') IS DISTINCT FROM 'array'
                            OR EXISTS (
                              SELECT oe.val
                              FROM jsonb_array_elements(o.metadata->'pii'->'withheldArtifactUris') AS oe(val)
                              EXCEPT
                              SELECT ne.val
                              FROM jsonb_array_elements(n.metadata->'pii'->'withheldArtifactUris') AS ne(val)
                            )
                          )
                        )
                        OR (
                          -- Advancing `scanPending`/`scanComplete`/`scannedPages` outside an active `pii-detect`
                          -- stage is permitted ONLY for:
                          -- (1) whole-document blocking (`scope='document'` or `blocked=true`),
                          -- (2) active `document-map` stage retry (including `scanComplete -> scanPending`
                          --     on `reset: true`, Architect R34 #2) on a non-completed deferred document,
                          -- (3) on-demand deferred materialization (`materialize-pages.ts`, Architect R33 #1 & R34 #1)
                          --     on a completed deferred doc whose upload run is terminal (`completed`/`failed`/`cancelled`)
                          --     and either already marked `scanPending=true` or legacy unmarked without `scannedPages`, or
                          -- (4) validated partial-backfill adoption (`adoptBackfillVersions`) backed by a live
                          --     app-created same-org, same-project, `full-index` `stageSubset` temp doc whose
                          --     own scan fields strictly prove `n.metadata.pii` (`R33-ADV-1` & `R34-ADV-3`).
                          (
                            (n.metadata->'pii'->'scanPending') IS DISTINCT FROM (o.metadata->'pii'->'scanPending')
                            OR (n.metadata->'pii'->'scanComplete') IS DISTINCT FROM (o.metadata->'pii'->'scanComplete')
                            OR (n.metadata->'pii'->'scannedPages') IS DISTINCT FROM (o.metadata->'pii'->'scannedPages')
                          )
                          AND NOT (
                            coalesce(n.metadata->'pii'->>'scope', 'none') = 'document'
                            OR (n.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
                          )
                          AND NOT (
                            coalesce(o.indexing_mode, 'full') <> 'full'
                            AND (
                              -- Branch (2): Active `document-map` stage retry on non-completed deferred doc
                              -- (supports `reset: true` reducing `scanComplete -> scanPending`).
                              (
                                o.status IS DISTINCT FROM 'completed'
                                AND own_run.status IN ('queued', 'processing')
                                AND EXISTS (
                                  SELECT 1
                                  FROM public.document_run_stage_states dm
                                  WHERE dm.document_id = o.id
                                    AND dm.run_id = o.run_id
                                    AND dm.stage_name = 'document-map'
                                    AND dm.status = 'processing'
                                )
                              )
                              -- Branch (3a): Already `scanPending=true` completed deferred doc on terminal upload run.
                              OR (
                                o.status = 'completed'
                                AND own_run.status IN ('completed', 'failed', 'cancelled')
                                AND (o.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                                AND (
                                  (
                                    (n.metadata->'pii'->'scanComplete') IS NOT DISTINCT FROM 'true'::jsonb
                                    AND (n.metadata->'pii'->'scanPending') IS DISTINCT FROM 'true'::jsonb
                                  )
                                  OR (
                                    (n.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                                    AND (n.metadata->'pii'->'scanComplete') IS DISTINCT FROM 'true'::jsonb
                                    AND jsonb_typeof(n.metadata->'pii'->'scannedPages') IS NOT DISTINCT FROM 'array'
                                    AND NOT EXISTS (
                                      SELECT 1
                                      FROM jsonb_array_elements(n.metadata->'pii'->'scannedPages') AS ne(val)
                                      WHERE jsonb_typeof(ne.val) IS DISTINCT FROM 'number'
                                         OR ne.val::text !~ '^[1-9][0-9]{0,8}$'
                                         OR (coalesce(o.page_count, 0) > 0 AND (ne.val::text)::integer > o.page_count)
                                    )
                                    AND (
                                      jsonb_typeof(o.metadata->'pii'->'scannedPages') IS DISTINCT FROM 'array'
                                      OR NOT EXISTS (
                                        SELECT oe.val
                                        FROM jsonb_array_elements(o.metadata->'pii'->'scannedPages') AS oe(val)
                                        EXCEPT
                                        SELECT ne.val
                                        FROM jsonb_array_elements(n.metadata->'pii'->'scannedPages') AS ne(val)
                                      )
                                    )
                                  )
                                )
                              )
                              -- Branch (3b): Legacy unmarked completed deferred doc (no scanPending/scanComplete/scannedPages)
                              -- on a terminal upload run starting or completing deferred scan tracking
                              -- (Architect R34 #1 & R35 #1: first batch may cover all pages in one write).
                              OR (
                                o.status = 'completed'
                                AND own_run.status IN ('completed', 'failed', 'cancelled')
                                AND NOT (o.metadata->'pii' ? 'scanPending')
                                AND NOT (o.metadata->'pii' ? 'scanComplete')
                                AND NOT (o.metadata->'pii' ? 'scannedPages')
                                AND (
                                  (
                                    (n.metadata->'pii'->'scanComplete') IS NOT DISTINCT FROM 'true'::jsonb
                                    AND (n.metadata->'pii'->'scanPending') IS DISTINCT FROM 'true'::jsonb
                                  )
                                  OR (
                                    (n.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                                    AND (n.metadata->'pii'->'scanComplete') IS DISTINCT FROM 'true'::jsonb
                                    AND jsonb_typeof(n.metadata->'pii'->'scannedPages') IS NOT DISTINCT FROM 'array'
                                    AND NOT EXISTS (
                                      SELECT 1
                                      FROM jsonb_array_elements(n.metadata->'pii'->'scannedPages') AS ne(val)
                                      WHERE jsonb_typeof(ne.val) IS DISTINCT FROM 'number'
                                         OR ne.val::text !~ '^[1-9][0-9]{0,8}$'
                                         OR (coalesce(o.page_count, 0) > 0 AND (ne.val::text)::integer > o.page_count)
                                    )
                                  )
                                )
                              )
                              -- Branch (4): Validated partial-backfill adoption (`adoptBackfillVersions`, `R34-ADV-3` & `R35-ADV-1`):
                              -- requires clean, well-formed `td.metadata->'pii'` and strictly verifies `n.metadata.pii`
                              -- scan fields against `o.scannedPages ∪ td.scannedPages` (only when `td.scanPending=true`)
                              -- or `td.scanComplete=true` (when `td.scanPending<>true`).
                              OR (
                                o.status = 'completed'
                                AND (o.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                                AND EXISTS (
                                  SELECT 1
                                  FROM public.documents td
                                  JOIN public.project_runs tr ON tr.id = td.run_id
                                  WHERE td.reused_from_document_id = o.id
                                    AND td.org_id = o.org_id
                                    AND td.project_id = o.project_id
                                    AND td.superseded_at IS NULL
                                    AND td.purged_at IS NULL
                                    AND coalesce(td.indexing_mode, 'full') <> 'full'
                                    AND td.status NOT IN ('failed', 'cancelled', 'pii_blocked')
                                    AND tr.status IN ('queued', 'processing')
                                    AND tr.kind = 'full-index'
                                    AND jsonb_typeof(tr.pipeline->'stageSubset') IS NOT DISTINCT FROM 'array'
                                    AND jsonb_array_length(tr.pipeline->'stageSubset') > 0
                                    AND (tr.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
                                    AND public.docslurp_run_brief_pii_policy_fingerprint(tr.pipeline)
                                        = public.docslurp_run_brief_pii_policy_fingerprint(own_run.pipeline)
                                    AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.document_run_stage_states st
                                      WHERE st.document_id = td.id
                                        AND st.run_id = td.run_id
                                        AND st.status = 'failed'
                                    )
                                    -- Strict fail-closed validation of `td.metadata` & `td.metadata->'pii'` (`R35-ADV-1`).
                                    AND jsonb_typeof(td.metadata) IS NOT DISTINCT FROM 'object'
                                    AND jsonb_typeof(td.metadata->'pii') IS NOT DISTINCT FROM 'object'
                                    AND (
                                      NOT (td.metadata->'pii' ? 'blocked')
                                      OR (td.metadata->'pii'->'blocked') IN ('false'::jsonb, 'null'::jsonb)
                                    )
                                    AND (
                                      NOT (td.metadata->'pii' ? 'redacted')
                                      OR (td.metadata->'pii'->'redacted') IN ('false'::jsonb, 'null'::jsonb)
                                    )
                                    AND (
                                      NOT (td.metadata->'pii' ? 'reviewRequired')
                                      OR (td.metadata->'pii'->'reviewRequired') IN ('false'::jsonb, 'null'::jsonb)
                                    )
                                    AND (
                                      NOT (td.metadata->'pii' ? 'scope')
                                      OR jsonb_typeof(td.metadata->'pii'->'scope') IN ('string', 'null')
                                    )
                                    AND coalesce(td.metadata->'pii'->>'scope', 'none') = 'none'
                                    AND NOT (td.metadata->'pii' ? 'withheldPages')
                                    AND (
                                      NOT (td.metadata->'pii' ? 'redactedPages')
                                      OR (
                                        jsonb_typeof(td.metadata->'pii'->'redactedPages') IS NOT DISTINCT FROM 'array'
                                        AND jsonb_array_length(td.metadata->'pii'->'redactedPages') = 0
                                      )
                                    )
                                    AND (
                                      NOT (td.metadata->'pii' ? 'scanPending')
                                      OR jsonb_typeof(td.metadata->'pii'->'scanPending') IN ('boolean', 'null')
                                    )
                                    AND (
                                      NOT (td.metadata->'pii' ? 'scanComplete')
                                      OR jsonb_typeof(td.metadata->'pii'->'scanComplete') IN ('boolean', 'null')
                                    )
                                    AND (
                                      -- Carrying scanComplete=true requires clean td.scanComplete=true (with scanPending<>true)
                                      -- OR combined valid scanned pages covering all `o.page_count` pages (gating td.scannedPages
                                      -- strictly on `td.scanPending = true`).
                                      (
                                        (n.metadata->'pii'->'scanComplete') IS NOT DISTINCT FROM 'true'::jsonb
                                        AND (n.metadata->'pii'->'scanPending') IS DISTINCT FROM 'true'::jsonb
                                        AND (
                                          (
                                            (td.metadata->'pii'->'scanComplete') IS NOT DISTINCT FROM 'true'::jsonb
                                            AND (td.metadata->'pii'->'scanPending') IS DISTINCT FROM 'true'::jsonb
                                          )
                                          OR (
                                            coalesce(o.page_count, 0) > 0
                                            AND (
                                              SELECT count(DISTINCT (u.val::text)::integer)
                                              FROM (
                                                SELECT oe.val
                                                FROM jsonb_array_elements(
                                                  CASE WHEN jsonb_typeof(o.metadata->'pii'->'scannedPages') = 'array'
                                                    THEN o.metadata->'pii'->'scannedPages' ELSE '[]'::jsonb END
                                                ) AS oe(val)
                                                UNION ALL
                                                SELECT te.val
                                                FROM jsonb_array_elements(
                                                  CASE WHEN (td.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                                                        AND jsonb_typeof(td.metadata->'pii'->'scannedPages') = 'array'
                                                    THEN td.metadata->'pii'->'scannedPages' ELSE '[]'::jsonb END
                                                ) AS te(val)
                                              ) u
                                              WHERE jsonb_typeof(u.val) = 'number'
                                                AND u.val::text ~ '^[1-9][0-9]{0,8}$'
                                                AND (u.val::text)::integer <= o.page_count
                                            ) >= o.page_count
                                          )
                                        )
                                      )
                                      -- Carrying pending scannedPages requires valid [1..page_count] ints that
                                      -- form a superset of `o.scannedPages` and a subset of `o.scannedPages ∪ td.scannedPages`
                                      -- (with `td.scannedPages` authoritative ONLY when `td.scanPending = true`).
                                      OR (
                                        (n.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                                        AND (n.metadata->'pii'->'scanComplete') IS DISTINCT FROM 'true'::jsonb
                                        AND jsonb_typeof(n.metadata->'pii'->'scannedPages') IS NOT DISTINCT FROM 'array'
                                        AND NOT EXISTS (
                                          SELECT 1
                                          FROM jsonb_array_elements(n.metadata->'pii'->'scannedPages') AS ne(val)
                                          WHERE jsonb_typeof(ne.val) IS DISTINCT FROM 'number'
                                             OR ne.val::text !~ '^[1-9][0-9]{0,8}$'
                                             OR (coalesce(o.page_count, 0) > 0 AND (ne.val::text)::integer > o.page_count)
                                        )
                                        AND (
                                          jsonb_typeof(o.metadata->'pii'->'scannedPages') IS DISTINCT FROM 'array'
                                          OR NOT EXISTS (
                                            SELECT oe.val
                                            FROM jsonb_array_elements(o.metadata->'pii'->'scannedPages') AS oe(val)
                                            WHERE jsonb_typeof(oe.val) = 'number'
                                              AND oe.val::text ~ '^[1-9][0-9]{0,8}$'
                                              AND (coalesce(o.page_count, 0) <= 0 OR (oe.val::text)::integer <= o.page_count)
                                            EXCEPT
                                            SELECT ne.val
                                            FROM jsonb_array_elements(n.metadata->'pii'->'scannedPages') AS ne(val)
                                          )
                                        )
                                        AND NOT EXISTS (
                                          SELECT ne.val
                                          FROM jsonb_array_elements(n.metadata->'pii'->'scannedPages') AS ne(val)
                                          EXCEPT
                                          (
                                            SELECT oe.val
                                            FROM jsonb_array_elements(
                                              CASE WHEN jsonb_typeof(o.metadata->'pii'->'scannedPages') = 'array'
                                                THEN o.metadata->'pii'->'scannedPages' ELSE '[]'::jsonb END
                                            ) AS oe(val)
                                            UNION
                                            SELECT te.val
                                            FROM jsonb_array_elements(
                                              CASE WHEN (td.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                                                    AND jsonb_typeof(td.metadata->'pii'->'scannedPages') = 'array'
                                                THEN td.metadata->'pii'->'scannedPages' ELSE '[]'::jsonb END
                                            ) AS te(val)
                                          )
                                        )
                                      )
                                    )
                                )
                              )
                            )
                          )
                        )
                      )
                    )
                    -- Deferred documents starting with NO `metadata->'pii'` key (`R34-ADV-1` & Architect R35 #1):
                    -- outside an active `pii-detect` stage, creating `metadata->'pii'` is permitted ONLY for:
                    -- (a) an active `document-map` stage on a non-completed doc,
                    -- (b) whole-document withholding (`scope='document'` or `blocked=true`), or
                    -- (c) terminal-run on-demand deferred materialization (`materialize-pages.ts`, including
                    --     first-batch full-document completion to `scanComplete=true`).
                    OR (
                      NOT coalesce(o.metadata ? 'pii', false)
                      AND coalesce(o.indexing_mode, 'full') <> 'full'
                      AND NOT (
                        coalesce(n.metadata->'pii'->>'scope', 'none') = 'document'
                        OR (n.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
                      )
                      AND NOT (
                        o.status IS DISTINCT FROM 'completed'
                        AND own_run.status IN ('queued', 'processing')
                        AND EXISTS (
                          SELECT 1
                          FROM public.document_run_stage_states dm
                          WHERE dm.document_id = o.id
                            AND dm.run_id = o.run_id
                            AND dm.stage_name = 'document-map'
                            AND dm.status = 'processing'
                        )
                      )
                      AND NOT (
                        o.status = 'completed'
                        AND own_run.status IN ('completed', 'failed', 'cancelled')
                        AND (
                          (
                            (n.metadata->'pii'->'scanComplete') IS NOT DISTINCT FROM 'true'::jsonb
                            AND (n.metadata->'pii'->'scanPending') IS DISTINCT FROM 'true'::jsonb
                          )
                          OR (
                            (n.metadata->'pii'->'scanPending') IS NOT DISTINCT FROM 'true'::jsonb
                            AND (n.metadata->'pii'->'scanComplete') IS DISTINCT FROM 'true'::jsonb
                            AND jsonb_typeof(n.metadata->'pii'->'scannedPages') IS NOT DISTINCT FROM 'array'
                            AND NOT EXISTS (
                              SELECT 1
                              FROM jsonb_array_elements(n.metadata->'pii'->'scannedPages') AS ne(val)
                              WHERE jsonb_typeof(ne.val) IS DISTINCT FROM 'number'
                                 OR ne.val::text !~ '^[1-9][0-9]{0,8}$'
                                 OR (coalesce(o.page_count, 0) > 0 AND (ne.val::text)::integer > o.page_count)
                            )
                          )
                          OR (
                            (n.metadata->'pii'->'scanPending') IS DISTINCT FROM 'true'::jsonb
                            AND (n.metadata->'pii'->'scanComplete') IS DISTINCT FROM 'true'::jsonb
                            AND (
                              coalesce(n.metadata->'pii'->>'scope', 'none') IN ('pages', 'sections', 'document')
                              OR (n.metadata->'pii'->'redacted') IS NOT DISTINCT FROM 'true'::jsonb
                              OR (n.metadata->'pii'->'reviewRequired') IS NOT DISTINCT FROM 'true'::jsonb
                            )
                          )
                        )
                      )
                    )
                    -- On `full`-mode documents outside an active `pii-detect` stage, ONLY allow either:
                    -- (a) strictly monotonic withholding during an active run while non-completed, or
                    -- (b) `figure-resume-runner.ts` (`withholdUris`) monotonic `withheldArtifactUris`
                    --     append on an already-withheld completed document.
                    OR (
                      o.indexing_mode = 'full'
                      AND NOT (
                        o.status IS DISTINCT FROM 'completed'
                        AND n.status IS DISTINCT FROM 'completed'
                        AND own_run.status IN ('queued', 'processing')
                      )
                      AND NOT (
                        o.status = 'completed'
                        AND n.status = 'completed'
                        AND jsonb_typeof(o.metadata->'pii') = 'object'
                        AND jsonb_typeof(n.metadata->'pii') = 'object'
                        AND (
                          (o.metadata->'pii'->'redacted') IS NOT DISTINCT FROM 'true'::jsonb
                          OR (o.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
                          OR coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(o.metadata->'pii'->'withheldPages') = 'array' THEN o.metadata->'pii'->'withheldPages' ELSE '[]'::jsonb END), 0) > 0
                          OR coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(o.metadata->'pii'->'withheldArtifactUris') = 'array' THEN o.metadata->'pii'->'withheldArtifactUris' ELSE '[]'::jsonb END), 0) > 0
                        )
                        AND ((n.metadata->'pii') - 'withheldArtifactUris') IS NOT DISTINCT FROM ((o.metadata->'pii') - 'withheldArtifactUris')
                        AND jsonb_typeof(n.metadata->'pii'->'withheldArtifactUris') IS NOT DISTINCT FROM 'array'
                        AND NOT EXISTS (
                          SELECT oe.val
                          FROM jsonb_array_elements(
                            CASE WHEN jsonb_typeof(o.metadata->'pii'->'withheldArtifactUris') = 'array'
                              THEN o.metadata->'pii'->'withheldArtifactUris'
                              ELSE '[]'::jsonb
                            END
                          ) AS oe(val)
                          EXCEPT
                          SELECT ne.val
                          FROM jsonb_array_elements(n.metadata->'pii'->'withheldArtifactUris') AS ne(val)
                        )
                      )
                    )
                  )
                )
              )
            )
          )
      ) > 0 THEN
        RAISE EXCEPTION 'worker role cannot mutate metadata.pii on completed documents outside an enabled PII policy'
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;

  -- Guard `documents.archived_at` BEFORE the main column-diff fast exit so archive-only updates
  -- (`archiveDocument`) exit in O(N) without touching `projects` or source-key checks, and skip
  -- both INTERSECT hash joins entirely when neither transition table carries any archived timestamp.
  IF pg_trigger_depth() <= 1
     AND (
       EXISTS (SELECT 1 FROM old_rows o WHERE o.archived_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM new_rows n WHERE n.archived_at IS NOT NULL)
     )
     AND (
       EXISTS (
         SELECT o.id FROM old_rows o WHERE o.archived_at IS NOT NULL
         INTERSECT
         SELECT n.id FROM new_rows n WHERE n.archived_at IS NULL
       )
       OR EXISTS (
         SELECT o.id FROM old_rows o WHERE o.archived_at IS NULL AND o.superseded_at IS NULL
         INTERSECT
         SELECT n.id FROM new_rows n WHERE n.archived_at IS NOT NULL
       )
     ) THEN
    IF is_table_owner IS NULL THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.documents'::regclass;
    END IF;
    IF NOT coalesce(is_table_owner, false) THEN
      IF EXISTS (
        SELECT o.id FROM old_rows o WHERE o.archived_at IS NOT NULL
        INTERSECT
        SELECT n.id FROM new_rows n WHERE n.archived_at IS NULL
      ) THEN
        RAISE EXCEPTION 'runtime role cannot clear documents.archived_at once set'
          USING ERRCODE = '55000';
      END IF;
      IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
         AND EXISTS (
           SELECT o.id FROM old_rows o WHERE o.archived_at IS NULL AND o.superseded_at IS NULL
           INTERSECT
           SELECT n.id FROM new_rows n WHERE n.archived_at IS NOT NULL
         ) THEN
        RAISE EXCEPTION 'worker role cannot set documents.archived_at on non-superseded documents'
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;

  -- Fast O(N) exit via HashSetOp Except when no source/parse/ownership/link/version/superseded column changed.
  IF NOT EXISTS (
    SELECT n.id, n.org_id, n.user_id, n.project_id, n.source_key, n.parse_source_key,
           n.canonical_id, n.indexing_mode, n.created_at, n.superseded_at, n.purged_at,
           n.source_materialization_blocked, n.run_id,
           n.reused_from_document_id, n.deduped_from_document_id, n.previous_version_id,
           n.superseded_by_document_id, n.reindex_of
    FROM new_rows n
    EXCEPT
    SELECT o.id, o.org_id, o.user_id, o.project_id, o.source_key, o.parse_source_key,
           o.canonical_id, o.indexing_mode, o.created_at, o.superseded_at, o.purged_at,
           o.source_materialization_blocked, o.run_id,
           o.reused_from_document_id, o.deduped_from_document_id, o.previous_version_id,
           o.superseded_by_document_id, o.reindex_of
    FROM old_rows o
  ) THEN
    RETURN NULL;
  END IF;

  IF is_table_owner IS NULL THEN
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.documents'::regclass;
  END IF;

  -- Allow the table owner's test-harness reset of `source_materialization_blocked` when no key/run/purged_at/owner changed,
  -- while enforcing the full fence against every runtime role (`docslurp_app`, `docslurp_worker`) and
  -- against any key, purged_at, or run reassignment even by the owner.
  IF coalesce(is_table_owner, false)
     AND NOT EXISTS (
       SELECT n.id, n.org_id, n.user_id, n.project_id, n.source_key, n.parse_source_key,
              n.canonical_id, n.indexing_mode, n.created_at, n.superseded_at, n.purged_at, n.run_id,
              n.reused_from_document_id, n.deduped_from_document_id, n.previous_version_id,
              n.superseded_by_document_id, n.reindex_of
       FROM new_rows n
       EXCEPT
       SELECT o.id, o.org_id, o.user_id, o.project_id, o.source_key, o.parse_source_key,
              o.canonical_id, o.indexing_mode, o.created_at, o.superseded_at, o.purged_at, o.run_id,
              o.reused_from_document_id, o.deduped_from_document_id, o.previous_version_id,
              o.superseded_by_document_id, o.reindex_of
       FROM old_rows o
     ) THEN
    RETURN NULL;
  END IF;

  -- Block non-owners from detaching, attaching, unblocking, or mutating keys on any document
  -- whose OLD or NEW run is already artifact-purged (while permitting legitimate one-way
  -- `purged_at: NULL -> NOT NULL` tombstoning by superseded-version purge when run, keys, and
  -- blocking state remain unchanged). Also unconditionally forbid non-owner `purged_at`/`archived_at`
  -- clears, worker `archived_at` stamping on non-superseded documents, and `source_materialization_blocked: true -> false` clears.
  IF NOT coalesce(is_table_owner, false) THEN
    IF EXISTS (
      SELECT o.id FROM old_rows o WHERE o.purged_at IS NOT NULL
      INTERSECT
      SELECT n.id FROM new_rows n WHERE n.purged_at IS NULL
    ) THEN
      RAISE EXCEPTION 'runtime role cannot clear documents.purged_at once set'
        USING ERRCODE = '23514';
    END IF;

    -- Worker roles cannot forge, backdate, or clear documents.superseded_at:
    -- direct worker writes (`pg_trigger_depth() <= 1`) are limited strictly to:
    -- (a) retiring temporary partial-backfill versions (`adoptBackfillDocuments`), or
    -- (b) retiring queued/processing documents that have already been superseded by a newer
    --     completed canonical replacement in the same org & project (`0076` / `completeRun`).
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT o.id, o.superseded_at FROM old_rows o
         EXCEPT
         SELECT n.id, n.superseded_at FROM new_rows n
       ) THEN
      IF EXISTS (
        SELECT o.id, o.superseded_at FROM old_rows o WHERE o.superseded_at IS NOT NULL
        EXCEPT
        SELECT n.id, n.superseded_at FROM new_rows n WHERE n.superseded_at IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'worker role cannot clear or mutate documents.superseded_at once set'
          USING ERRCODE = '55000';
      END IF;

      IF pg_trigger_depth() <= 1 THEN
        IF (
          SELECT count(*)
          FROM old_rows o
          JOIN new_rows n ON n.id = o.id
          LEFT JOIN LATERAL (
            SELECT rep.id
            FROM public.documents rep
            WHERE rep.id = n.superseded_by_document_id
              AND rep.org_id = o.org_id
              AND rep.project_id = o.project_id
              AND rep.canonical_id = o.canonical_id
              AND rep.status = 'completed'
              AND (rep.created_at, rep.id) > (o.created_at, o.id)
            LIMIT 1
          ) canonical_rep ON (
            n.superseded_by_document_id IS NOT NULL
            AND o.canonical_id IS NOT NULL
            AND o.org_id IS NOT NULL
          )
          WHERE o.superseded_at IS NULL
            AND n.superseded_at IS NOT NULL
            AND NOT (
              n.superseded_at >= now() - interval '5 minutes'
              AND n.superseded_at <= now() + interval '5 minutes'
              AND (
                (
                  n.canonical_id IS NULL
                  AND o.indexing_mode IS DISTINCT FROM 'full'
                  AND o.run_id IS NOT NULL
                )
                OR (
                  o.status IN ('queued', 'processing')
                  AND n.status = 'cancelled'
                  AND o.canonical_id IS NOT NULL
                  AND n.canonical_id IS NOT DISTINCT FROM o.canonical_id
                  AND o.org_id IS NOT NULL
                  AND canonical_rep.id IS NOT NULL
                )
              )
            )
        ) > 0 THEN
          RAISE EXCEPTION 'worker role can directly set documents.superseded_at only when retiring a partial-backfill temporary document or a replaced pending canonical document'
            USING ERRCODE = '55000';
        END IF;

        IF (
          WITH retiring_runs AS MATERIALIZED (
            SELECT DISTINCT o.run_id
            FROM old_rows o
            JOIN new_rows n ON n.id = o.id
            WHERE o.superseded_at IS NULL
              AND n.superseded_at IS NOT NULL
              AND n.canonical_id IS NULL
          )
          SELECT count(*)
          FROM retiring_runs rr
          LEFT JOIN LATERAL (
            SELECT r.id
            FROM public.project_runs r
            WHERE r.id = rr.run_id
              AND r.kind = 'full-index'
              AND jsonb_typeof(r.pipeline -> 'stageSubset') = 'array'
              AND jsonb_array_length(r.pipeline -> 'stageSubset') > 0
            LIMIT 1
          ) ok ON true
          WHERE ok.id IS NULL
        ) > 0 THEN
          RAISE EXCEPTION 'worker role can directly set documents.superseded_at only when retiring a partial-backfill temporary document'
            USING ERRCODE = '55000';
        END IF;

        retiring_runs_verified := true;
      END IF;
    END IF;

    -- Worker roles can only stamp documents.purged_at on already-superseded documents
    -- (blocking premature live-document tombstoning and vector-cleanup bypasses).
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT o.id FROM old_rows o WHERE o.purged_at IS NULL AND o.superseded_at IS NULL
         INTERSECT
         SELECT n.id FROM new_rows n WHERE n.purged_at IS NOT NULL
       ) THEN
      RAISE EXCEPTION 'worker role can stamp documents.purged_at only on superseded documents'
        USING ERRCODE = '55000';
    END IF;

    IF EXISTS (
      SELECT o.id FROM old_rows o WHERE o.source_materialization_blocked
      INTERSECT
      SELECT n.id FROM new_rows n WHERE NOT n.source_materialization_blocked
    ) THEN
      RAISE EXCEPTION 'runtime role cannot clear documents.source_materialization_blocked once set'
        USING ERRCODE = '55000';
    END IF;

    -- Unconditionally freeze source_key and parse_source_key on ANY blocked or purged document
    -- (even when detached with run_id IS NULL or on an unpurged run) so purge provenance cannot be wiped.
    IF EXISTS (
      SELECT o.id, o.source_key, o.parse_source_key
      FROM old_rows o
      WHERE o.source_materialization_blocked OR o.purged_at IS NOT NULL
      EXCEPT
      SELECT n.id, n.source_key, n.parse_source_key
      FROM new_rows n
    ) THEN
      RAISE EXCEPTION 'runtime role cannot mutate source_key or parse_source_key on a blocked or purged document'
        USING ERRCODE = '55000';
    END IF;

    -- Worker roles cannot reassign documents.org_id, user_id, project_id, run_id, reindex_of,
    -- reused_from_document_id, or created_at (`reused_from_document_id` is set only by the app
    -- server on INSERT; FK ON DELETE SET NULL runs at pg_trigger_depth() > 1).
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT o.id, o.org_id, o.user_id, o.project_id, o.run_id, o.reindex_of, o.reused_from_document_id, o.created_at FROM old_rows o
         EXCEPT
         SELECT n.id, n.org_id, n.user_id, n.project_id, n.run_id, n.reindex_of, n.reused_from_document_id, n.created_at FROM new_rows n
       ) THEN
      RAISE EXCEPTION 'worker role cannot mutate documents ownership, run_id, reindex_of, reused_from_document_id, or created_at columns'
        USING ERRCODE = '55000';
    END IF;

    -- Worker roles cannot mutate documents.indexing_mode EXCEPT validated deferred partial-backfill
    -- adoption (`adoptBackfillDocuments`: e.g. `map -> visual`, both non-`full`, backed by a live
    -- app-created same-org, same-project `full-index` `stageSubset` temp document; Architect R33 #2).
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT o.id, o.indexing_mode FROM old_rows o
         EXCEPT
         SELECT n.id, n.indexing_mode FROM new_rows n
       ) THEN
      IF (
        SELECT count(*)
        FROM old_rows o
        JOIN new_rows n ON n.id = o.id
        LEFT JOIN LATERAL (
          SELECT r.id, r.pipeline
          FROM public.project_runs r
          WHERE r.id = o.run_id
          LIMIT 1
        ) own_run ON true
        WHERE o.indexing_mode IS DISTINCT FROM n.indexing_mode
          AND NOT (
            o.status = 'completed'
            AND o.superseded_at IS NULL
            AND o.purged_at IS NULL
            AND o.archived_at IS NULL
            AND coalesce(o.indexing_mode, 'full') <> 'full'
            AND coalesce(n.indexing_mode, 'full') <> 'full'
            AND EXISTS (
              SELECT 1
              FROM public.documents td
              JOIN public.project_runs tr ON tr.id = td.run_id
              WHERE td.reused_from_document_id = o.id
                AND td.org_id = o.org_id
                AND td.project_id = o.project_id
                AND td.superseded_at IS NULL
                AND td.purged_at IS NULL
                AND td.indexing_mode IS NOT DISTINCT FROM n.indexing_mode
                AND td.status NOT IN ('failed', 'cancelled', 'pii_blocked')
                AND tr.status IN ('queued', 'processing')
                AND tr.kind = 'full-index'
                AND jsonb_typeof(tr.pipeline->'stageSubset') = 'array'
                AND jsonb_array_length(tr.pipeline->'stageSubset') > 0
                AND public.docslurp_pipeline_policy_covers(own_run.pipeline, tr.pipeline) IS TRUE
                AND NOT EXISTS (
                  SELECT 1
                  FROM public.document_run_stage_states st
                  WHERE st.document_id = td.id
                    AND st.run_id = td.run_id
                    AND st.status = 'failed'
                )
            )
          )
      ) > 0 THEN
        RAISE EXCEPTION 'worker role cannot mutate documents.indexing_mode outside validated partial-backfill adoption'
          USING ERRCODE = '55000';
      END IF;
    END IF;

    -- Worker roles cannot mutate documents.canonical_id except clearing it to NULL while retiring an
    -- existing non-full partial-backfill temporary document (`adoptBackfillDocuments`).
    -- Shares run validation with the supersession check above and uses `LATERAL ... LIMIT 1` on
    -- distinct `run_id`s so bulk retirement never sequentially scans `project_runs`.
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT o.id, o.canonical_id FROM old_rows o
         EXCEPT
         SELECT n.id, n.canonical_id FROM new_rows n
       ) THEN
      IF (
        SELECT count(*)
        FROM old_rows o
        JOIN new_rows n ON n.id = o.id
        WHERE o.canonical_id IS DISTINCT FROM n.canonical_id
          AND NOT (
            n.canonical_id IS NULL
            AND o.superseded_at IS NULL
            AND n.superseded_at IS NOT NULL
            AND o.indexing_mode IS DISTINCT FROM 'full'
            AND o.run_id IS NOT NULL
          )
      ) > 0 THEN
        RAISE EXCEPTION 'worker role cannot mutate documents.canonical_id outside partial-backfill retirement'
          USING ERRCODE = '55000';
      END IF;

      IF NOT retiring_runs_verified THEN
        IF (
          WITH retiring_runs AS MATERIALIZED (
            SELECT DISTINCT o.run_id
            FROM old_rows o
            JOIN new_rows n ON n.id = o.id
            WHERE o.canonical_id IS DISTINCT FROM n.canonical_id
          )
          SELECT count(*)
          FROM retiring_runs rr
          LEFT JOIN LATERAL (
            SELECT r.id
            FROM public.project_runs r
            WHERE r.id = rr.run_id
              AND r.kind = 'full-index'
              AND jsonb_typeof(r.pipeline -> 'stageSubset') = 'array'
              AND jsonb_array_length(r.pipeline -> 'stageSubset') > 0
            LIMIT 1
          ) ok ON true
          WHERE ok.id IS NULL
        ) > 0 THEN
          RAISE EXCEPTION 'worker role cannot mutate documents.canonical_id outside partial-backfill retirement'
            USING ERRCODE = '55000';
        END IF;
      END IF;
    END IF;

    -- Worker roles cannot link updated documents to cross-org documents via reuse/dedup/version columns.
    -- Short-circuit via HashSetOp Except before probing `projects`/`documents` so updates that do not
    -- change any reference column (such as `source_materialization_blocked` or `purged_at`) perform
    -- zero `projects` scans; changed non-null links use indexed `LATERAL ... LIMIT 1` PK lookups.
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         SELECT o.id, o.org_id, o.project_id,
                o.reused_from_document_id, o.deduped_from_document_id,
                o.previous_version_id, o.superseded_by_document_id, o.reindex_of
         FROM old_rows o
         EXCEPT
         SELECT n.id, n.org_id, n.project_id,
                n.reused_from_document_id, n.deduped_from_document_id,
                n.previous_version_id, n.superseded_by_document_id, n.reindex_of
         FROM new_rows n
       ) THEN
      IF (
        WITH changed_links AS MATERIALIZED (
          SELECT n.org_id, n.project_id, ref.new_target_id
          FROM new_rows n
          JOIN old_rows o ON o.id = n.id
          CROSS JOIN LATERAL (
            VALUES
              (n.reused_from_document_id, o.reused_from_document_id),
              (n.deduped_from_document_id, o.deduped_from_document_id),
              (n.previous_version_id, o.previous_version_id),
              (n.superseded_by_document_id, o.superseded_by_document_id),
              (n.reindex_of, o.reindex_of)
          ) AS ref(new_target_id, old_target_id)
          WHERE ref.new_target_id IS NOT NULL
            AND (
              ref.new_target_id IS DISTINCT FROM ref.old_target_id
              OR n.org_id IS DISTINCT FROM o.org_id
              OR n.project_id IS DISTINCT FROM o.project_id
            )
        )
        SELECT count(*)
        FROM changed_links cl
        LEFT JOIN LATERAL (
          SELECT p.org_id
          FROM public.projects p
          WHERE p.id = cl.project_id
          LIMIT 1
        ) p ON cl.org_id IS NULL
        LEFT JOIN LATERAL (
          SELECT td.id, td.org_id, td.project_id
          FROM public.documents td
          WHERE td.id = cl.new_target_id
          LIMIT 1
        ) td ON true
        LEFT JOIN LATERAL (
          SELECT tp.org_id
          FROM public.projects tp
          WHERE tp.id = td.project_id
          LIMIT 1
        ) tp ON td.id IS NOT NULL AND td.org_id IS NULL
        WHERE td.id IS NULL
           OR coalesce(cl.org_id, p.org_id) IS NULL
           OR coalesce(td.org_id, tp.org_id) IS DISTINCT FROM coalesce(cl.org_id, p.org_id)
      ) > 0 THEN
        RAISE EXCEPTION 'worker role cannot link documents to cross-organization documents'
          USING ERRCODE = '55000';
      END IF;
    END IF;

    -- Worker roles cannot point updated source_key / parse_source_key at reserved or cross-org namespaces,
    -- nor mutate keys on legacy documents whose effective org_id cannot be resolved.
    IF NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND EXISTS (
         WITH changed_docs AS (
           SELECT n.id, n.org_id, n.user_id, n.project_id, n.run_id, n.source_key, n.parse_source_key
           FROM new_rows n
           EXCEPT
           SELECT o.id, o.org_id, o.user_id, o.project_id, o.run_id, o.source_key, o.parse_source_key
           FROM old_rows o
         ),
         resolved_docs AS (
           SELECT
             cd.user_id,
             cd.run_id,
             coalesce(cd.org_id, own_run.org_id, p.org_id) AS eff_org_id,
             own_run.storage_prefix AS run_storage_prefix,
             cd.source_key,
             cd.parse_source_key
           FROM changed_docs cd
           LEFT JOIN public.project_runs own_run ON own_run.id = cd.run_id
           LEFT JOIN public.projects p ON p.id = cd.project_id
         ),
         distinct_keys AS (
           SELECT DISTINCT
             rd.eff_org_id AS org_id,
             rd.user_id,
             rd.run_id,
             rd.run_storage_prefix,
             public.docslurp_normalize_storage_key(k.raw_key) AS norm_key
           FROM resolved_docs rd
           CROSS JOIN LATERAL (
             VALUES (rd.source_key), (rd.parse_source_key)
           ) AS k(raw_key)
           WHERE k.raw_key IS NOT NULL
         ),
         distinct_scopes AS (
           SELECT DISTINCT
             dk.org_id,
             dk.user_id,
             dk.run_id,
             dk.run_storage_prefix,
             split_part(dk.norm_key, '/', 1) AS root_seg,
             split_part(dk.norm_key, '/', 2) AS second_seg,
             (dk.norm_key ~* '^(lancedb|system|exports)/') AS is_reserved,
             (lower(split_part(dk.norm_key, '/', 1)) = 'extracts') AS is_extract,
             (
               split_part(dk.norm_key, '/', 1) = 'extracts'
               AND split_part(dk.norm_key, '/', 2) = dk.org_id
               AND split_part(dk.norm_key, '/', 3) ~ '^ext_[0-9a-f]{32}$'
               AND split_part(dk.norm_key, '/', 4) <> ''
             ) AS is_valid_extract
           FROM distinct_keys dk
           WHERE dk.norm_key IS NOT NULL
             AND position('/' in dk.norm_key) > 0
         ),
         evaluated_scopes AS (
           SELECT
             ds.*,
             (
               ds.org_id IS NOT NULL
               AND ds.second_seg <> ''
               AND (
                 (ds.run_id IS NOT NULL AND ds.second_seg = ds.run_id)
                 OR EXISTS (
                   SELECT 1 FROM public.project_runs sr
                   LEFT JOIN public.projects sp ON sp.id = sr.project_id
                   WHERE sr.id = ds.second_seg AND coalesce(sr.org_id, sp.org_id) = ds.org_id
                 )
                 OR EXISTS (
                   SELECT 1 FROM public.upload_sessions sus
                   WHERE sus.id = ds.second_seg AND sus.org_id = ds.org_id
                 )
               )
             ) AS has_positive_same_org_seg2
           FROM distinct_scopes ds
         ),
         unverified_keys AS (
           SELECT
             dk.org_id,
             dk.norm_key,
             split_part(dk.norm_key, '/', 3) AS third_seg,
             split_part(dk.norm_key, '/', 4) AS fourth_seg
           FROM distinct_keys dk
           JOIN evaluated_scopes es
             ON es.org_id = dk.org_id
            AND es.user_id IS NOT DISTINCT FROM dk.user_id
            AND es.run_id IS NOT DISTINCT FROM dk.run_id
            AND es.root_seg = split_part(dk.norm_key, '/', 1)
            AND es.second_seg = split_part(dk.norm_key, '/', 2)
           WHERE dk.org_id IS NOT NULL
             AND dk.norm_key IS NOT NULL
             AND position('/' in dk.norm_key) > 0
             AND NOT es.is_extract
             AND NOT es.has_positive_same_org_seg2
         )
         SELECT 1
         FROM evaluated_scopes ds
         WHERE ds.org_id IS NULL
            OR length(btrim(ds.org_id)) = 0
            OR ds.is_reserved
            OR (ds.is_extract AND NOT ds.is_valid_extract)
            OR (
              NOT ds.is_extract
              AND (
                NOT (
                  (ds.root_seg = ds.org_id AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = ds.org_id))
                  OR (ds.user_id IS NOT NULL AND ds.root_seg = ds.user_id)
                  OR (ds.run_storage_prefix IS NOT NULL AND split_part(ds.run_storage_prefix, '/', 1) = ds.root_seg)
                  OR public.docslurp_user_belongs_to_org(ds.root_seg, ds.org_id)
                  OR EXISTS (
                    SELECT 1 FROM public.project_runs pr
                    WHERE pr.user_id = ds.root_seg AND pr.org_id = ds.org_id
                  )
                )
                OR (
                  ds.second_seg <> ''
                  AND (
                    EXISTS (
                      SELECT 1 FROM public.project_runs fr
                      LEFT JOIN public.projects fp ON fp.id = fr.project_id
                      WHERE fr.id = ds.second_seg
                        AND coalesce(fr.org_id, fp.org_id) IS NOT NULL
                        AND coalesce(fr.org_id, fp.org_id) <> ds.org_id
                    )
                    OR EXISTS (
                      SELECT 1 FROM public.upload_sessions fus
                      WHERE fus.id = ds.second_seg
                        AND fus.org_id IS NOT NULL
                        AND fus.org_id <> ds.org_id
                    )
                    OR (
                      NOT ds.has_positive_same_org_seg2
                      AND (
                        (SELECT fdr.org_id FROM public.documents fdr WHERE fdr.run_id = ds.second_seg AND fdr.org_id IS NOT NULL AND fdr.org_id < ds.org_id ORDER BY fdr.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT fdr.org_id FROM public.documents fdr WHERE fdr.run_id = ds.second_seg AND fdr.org_id IS NOT NULL AND fdr.org_id > ds.org_id ORDER BY fdr.org_id ASC LIMIT 1) IS NOT NULL
                      )
                    )
                    OR EXISTS (
                      SELECT 1 FROM public.run_artifact_cleanup_queue fracq
                      WHERE fracq.run_id = ds.second_seg
                        AND fracq.org_id <> ds.org_id
                    )
                    OR (
                      NOT ds.has_positive_same_org_seg2
                      AND EXISTS (
                        SELECT 1 FROM public.storage_cleanup_queue fscq
                        WHERE fscq.kind = 'storage_prefix'
                          AND fscq.target = ds.root_seg || '/' || ds.second_seg || '/'
                          AND (fscq.org_id IS NULL OR fscq.org_id <> ds.org_id)
                      )
                    )
                    OR EXISTS (
                      SELECT 1 FROM public.purged_source_keys fpsk
                      WHERE fpsk.source_run_id = ds.second_seg
                        AND fpsk.org_id <> ds.org_id
                    )
                    OR (
                      NOT ds.has_positive_same_org_seg2
                      AND ds.root_seg <> ds.org_id
                      AND (
                        (SELECT o.id FROM public.organizations o WHERE o.created_by_user_id = ds.root_seg AND o.id < ds.org_id ORDER BY o.id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT o.id FROM public.organizations o WHERE o.created_by_user_id = ds.root_seg AND o.id > ds.org_id ORDER BY o.id ASC LIMIT 1) IS NOT NULL
                        OR (SELECT p.org_id FROM public.projects p WHERE p.user_id = ds.root_seg AND p.org_id IS NOT NULL AND p.org_id < ds.org_id ORDER BY p.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT p.org_id FROM public.projects p WHERE p.user_id = ds.root_seg AND p.org_id IS NOT NULL AND p.org_id > ds.org_id ORDER BY p.org_id ASC LIMIT 1) IS NOT NULL
                        OR (SELECT us.org_id FROM public.upload_sessions us WHERE us.user_id = ds.root_seg AND us.org_id IS NOT NULL AND us.org_id < ds.org_id ORDER BY us.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT us.org_id FROM public.upload_sessions us WHERE us.user_id = ds.root_seg AND us.org_id IS NOT NULL AND us.org_id > ds.org_id ORDER BY us.org_id ASC LIMIT 1) IS NOT NULL
                        OR (SELECT pr.org_id FROM public.project_runs pr WHERE pr.user_id = ds.root_seg AND pr.org_id IS NOT NULL AND pr.org_id < ds.org_id ORDER BY pr.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT pr.org_id FROM public.project_runs pr WHERE pr.user_id = ds.root_seg AND pr.org_id IS NOT NULL AND pr.org_id > ds.org_id ORDER BY pr.org_id ASC LIMIT 1) IS NOT NULL
                        OR (SELECT fd.org_id FROM public.documents fd WHERE fd.user_id = ds.root_seg AND fd.org_id IS NOT NULL AND fd.org_id < ds.org_id ORDER BY fd.org_id DESC LIMIT 1) IS NOT NULL
                        OR (SELECT fd.org_id FROM public.documents fd WHERE fd.user_id = ds.root_seg AND fd.org_id IS NOT NULL AND fd.org_id > ds.org_id ORDER BY fd.org_id ASC LIMIT 1) IS NOT NULL
                      )
                      AND NOT (
                        EXISTS (SELECT 1 FROM public.documents sd WHERE sd.run_id = ds.second_seg AND sd.org_id = ds.org_id)
                        OR EXISTS (
                          SELECT 1 FROM public.storage_cleanup_queue sscq
                          WHERE sscq.kind = 'storage_prefix'
                            AND sscq.target = ds.root_seg || '/' || ds.second_seg || '/'
                            AND sscq.org_id = ds.org_id
                            AND sscq.seg2_verified = true
                        )
                        OR EXISTS (SELECT 1 FROM public.run_artifact_cleanup_queue sracq WHERE sracq.run_id = ds.second_seg AND sracq.org_id = ds.org_id)
                        OR EXISTS (SELECT 1 FROM public.purged_source_keys spsk WHERE spsk.source_run_id = ds.second_seg AND spsk.org_id = ds.org_id)
                      )
                    )
                  )
                )
              )
            )
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT fd.org_id, fd.project_id
           FROM public.documents fd
           WHERE public.docslurp_normalize_storage_key(fd.source_key) = uk.norm_key
           OFFSET 0
         ) fd
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT fd.org_id, fd.project_id
           FROM public.documents fd
           WHERE fd.parse_source_key IS NOT NULL
             AND public.docslurp_normalize_storage_key(fd.parse_source_key) = uk.norm_key
           OFFSET 0
         ) fd
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT ar.document_id
           FROM public.document_artifact_refs ar
           WHERE ar.active
             AND public.docslurp_normalize_storage_key(ar.uri) = uk.norm_key
           OFFSET 0
         ) ar
         JOIN public.documents fd ON fd.id = ar.document_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT st.document_id
           FROM public.document_run_stage_states st
           WHERE st.artifact_uri IS NOT NULL
             AND public.docslurp_normalize_storage_key(st.artifact_uri) = uk.norm_key
           OFFSET 0
         ) st
         JOIN public.documents fd ON fd.id = st.document_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE fd.org_id IS NULL AND p.id = fd.project_id OFFSET 0
         ) fp ON fd.org_id IS NULL
         WHERE coalesce(fd.org_id, fp.org_id) IS NOT NULL
           AND coalesce(fd.org_id, fp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT pst.run_id
           FROM public.project_run_stage_states pst
           WHERE pst.artifact_uri IS NOT NULL
             AND public.docslurp_normalize_storage_key(pst.artifact_uri) = uk.norm_key
           OFFSET 0
         ) pst
         JOIN public.project_runs pr ON pr.id = pst.run_id
         LEFT JOIN LATERAL (
           SELECT p.org_id FROM public.projects p WHERE pr.org_id IS NULL AND p.id = pr.project_id OFFSET 0
         ) pp ON pr.org_id IS NULL
         WHERE coalesce(pr.org_id, pp.org_id) IS NOT NULL
           AND coalesce(pr.org_id, pp.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT usf.session_id
           FROM public.upload_session_files usf
           WHERE usf.status NOT IN ('aborted', 'rejected')
             AND public.docslurp_normalize_storage_key(usf.source_key) = uk.norm_key
           OFFSET 0
         ) usf
         JOIN LATERAL (
           SELECT us.org_id, us.status
           FROM public.upload_sessions us
           WHERE us.id = usf.session_id
           OFFSET 0
         ) us ON true
         WHERE us.status IN ('initializing', 'pending', 'uploading', 'ingesting')
           AND us.org_id IS NOT NULL
           AND us.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT uco.org_id
           FROM public.upload_cleanup_owners uco
           WHERE public.docslurp_normalize_storage_key(uco.original_key) = uk.norm_key
           OFFSET 0
         ) uco
         WHERE uco.org_id IS NULL OR uco.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT uco.org_id
           FROM public.upload_cleanup_owners uco
           WHERE public.docslurp_normalize_storage_key(uco.sealed_key) = uk.norm_key
           OFFSET 0
         ) uco
         WHERE uco.org_id IS NULL OR uco.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT pr.org_id, pr.project_id
           FROM public.project_runs pr
           WHERE pr.artifacts_purged_at IS NULL
             AND cardinality(pr.creation_source_keys) > 0
             AND public.docslurp_normalized_key_array(pr.creation_source_keys) @> ARRAY[uk.norm_key]
           OFFSET 0
         ) pr
         LEFT JOIN LATERAL (
           SELECT p.org_id
           FROM public.projects p
           WHERE pr.org_id IS NULL AND p.id = pr.project_id
           OFFSET 0
         ) p ON pr.org_id IS NULL
         WHERE coalesce(pr.org_id, p.org_id) IS NOT NULL
           AND coalesce(pr.org_id, p.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT pr.org_id, pr.project_id
           FROM public.project_runs pr
           WHERE pr.artifacts_purged_at IS NULL
             AND jsonb_typeof(pr.artifacts) = 'object'
             AND pr.artifacts <> '{}'::jsonb
             AND public.docslurp_normalized_artifact_uris(pr.artifacts) @> ARRAY[uk.norm_key]
           OFFSET 0
         ) pr
         LEFT JOIN LATERAL (
           SELECT p.org_id
           FROM public.projects p
           WHERE pr.org_id IS NULL AND p.id = pr.project_id
           OFFSET 0
         ) p ON pr.org_id IS NULL
         WHERE coalesce(pr.org_id, p.org_id) IS NOT NULL
           AND coalesce(pr.org_id, p.org_id) <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT da.document_id
           FROM public.document_assets da
           WHERE da.document_id = split_part(uk.fourth_seg, '.', 1)
             AND public.docslurp_normalize_storage_key(da.storage_key) = uk.norm_key
           OFFSET 0
         ) da
         JOIN public.documents fd ON fd.id = da.document_id
         WHERE uk.third_seg = 'doppler'
           AND uk.fourth_seg <> ''
           AND fd.org_id IS NOT NULL
           AND fd.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT dl.document_id
           FROM public.document_extraction_levels dl
           WHERE dl.document_id = split_part(uk.fourth_seg, '.', 1)
             AND dl.manifest_key IS NOT NULL
             AND public.docslurp_normalize_storage_key(dl.manifest_key) = uk.norm_key
           OFFSET 0
         ) dl
         JOIN public.documents fd ON fd.id = dl.document_id
         WHERE uk.third_seg = 'doppler'
           AND uk.fourth_seg <> ''
           AND fd.org_id IS NOT NULL
           AND fd.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT dsh.document_id
           FROM public.document_extraction_shards dsh
           WHERE dsh.document_id = split_part(uk.fourth_seg, '.', 1)
             AND public.docslurp_normalize_storage_key(dsh.manifest_key) = uk.norm_key
           OFFSET 0
         ) dsh
         JOIN public.documents fd ON fd.id = dsh.document_id
         WHERE uk.third_seg = 'doppler'
           AND uk.fourth_seg <> ''
           AND fd.org_id IS NOT NULL
           AND fd.org_id <> uk.org_id
         UNION ALL
         SELECT 1
         FROM unverified_keys uk
         CROSS JOIN LATERAL (
           SELECT dst.document_id
           FROM public.document_summary_trees dst
           WHERE dst.document_id = split_part(uk.fourth_seg, '.', 1)
             AND dst.status <> 'skipped'
           OFFSET 0
         ) dst
         JOIN public.documents fd ON fd.id = dst.document_id
         WHERE uk.third_seg = 'summary-tree'
           AND uk.fourth_seg <> ''
           AND fd.org_id IS NOT NULL
           AND fd.org_id <> uk.org_id
       ) THEN
      RAISE EXCEPTION 'worker role cannot update documents to reference reserved or cross-organization storage keys'
        USING ERRCODE = '55000';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM (
        SELECT n.id, n.run_id, n.source_key, n.parse_source_key
        FROM new_rows n
        EXCEPT
        SELECT o.id, o.run_id, o.source_key, o.parse_source_key
        FROM old_rows o
      ) ch
      JOIN public.project_runs r ON r.id = ch.run_id
      WHERE r.artifacts_purged_at IS NOT NULL
    ) OR EXISTS (
      SELECT 1
      FROM (
        SELECT o.id, o.run_id, o.source_key, o.parse_source_key
        FROM old_rows o
        EXCEPT
        SELECT n.id, n.run_id, n.source_key, n.parse_source_key
        FROM new_rows n
      ) ch_old
      JOIN public.project_runs r ON r.id = ch_old.run_id
      WHERE r.artifacts_purged_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'runtime role cannot attach, detach, unblock, or mutate document keys on an artifact-purged run'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  SELECT count(*) INTO batch_size FROM (SELECT 1 FROM new_rows LIMIT 65) s;

  IF batch_size <= 64 THEN
    SELECT EXISTS (
      WITH new_recipients AS (
        SELECT id, key_val, org_id
        FROM (
          SELECT n.id, public.docslurp_normalize_storage_key(n.source_key) AS key_val, n.org_id
          FROM new_rows n
          WHERE n.source_key IS NOT NULL
            AND n.purged_at IS NULL
            AND NOT n.source_materialization_blocked
          UNION
          SELECT n.id, public.docslurp_normalize_storage_key(n.parse_source_key) AS key_val, n.org_id
          FROM new_rows n
          WHERE n.parse_source_key IS NOT NULL
            AND n.purged_at IS NULL
            AND NOT n.source_materialization_blocked
        ) new_live
        WHERE key_val IS NOT NULL
        EXCEPT
        SELECT id, key_val, org_id
        FROM (
          SELECT o.id, public.docslurp_normalize_storage_key(o.source_key) AS key_val, o.org_id
          FROM old_rows o
          LEFT JOIN public.project_runs old_run ON old_run.id = o.run_id
          WHERE o.source_key IS NOT NULL
            AND o.purged_at IS NULL
            AND NOT o.source_materialization_blocked
            AND (old_run.id IS NULL OR old_run.artifacts_purged_at IS NULL)
          UNION
          SELECT o.id, public.docslurp_normalize_storage_key(o.parse_source_key) AS key_val, o.org_id
          FROM old_rows o
          LEFT JOIN public.project_runs old_run ON old_run.id = o.run_id
          WHERE o.parse_source_key IS NOT NULL
            AND o.purged_at IS NULL
            AND NOT o.source_materialization_blocked
            AND (old_run.id IS NULL OR old_run.artifacts_purged_at IS NULL)
        ) old_live
        WHERE key_val IS NOT NULL
      ),
      incoming AS (
        SELECT DISTINCT key_val, org_id FROM new_recipients
      ),
      purged_matches AS (
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.purged_source_keys psk
          ON psk.normalized_key = i.key_val
         AND (i.org_id IS NULL OR psk.org_id = i.org_id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (src.source_materialization_blocked OR src.purged_at IS NOT NULL)
         AND (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (src.source_materialization_blocked OR src.purged_at IS NOT NULL)
         AND (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND src.parse_source_key IS NOT NULL
         AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
        JOIN public.project_runs src_run
          ON src_run.id = src.run_id
         AND src_run.artifacts_purged_at IS NOT NULL
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND src.parse_source_key IS NOT NULL
         AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
        JOIN public.project_runs src_run
          ON src_run.id = src.run_id
         AND src_run.artifacts_purged_at IS NOT NULL
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN (
          SELECT public.docslurp_normalize_storage_key(o.source_key) AS k, o.org_id
          FROM old_rows o
          LEFT JOIN public.project_runs old_run ON old_run.id = o.run_id
          WHERE o.source_key IS NOT NULL
            AND (o.source_materialization_blocked OR o.purged_at IS NOT NULL OR old_run.artifacts_purged_at IS NOT NULL)
          UNION ALL
          SELECT public.docslurp_normalize_storage_key(o.parse_source_key) AS k, o.org_id
          FROM old_rows o
          LEFT JOIN public.project_runs old_run ON old_run.id = o.run_id
          WHERE o.parse_source_key IS NOT NULL
            AND (o.source_materialization_blocked OR o.purged_at IS NOT NULL OR old_run.artifacts_purged_at IS NOT NULL)
        ) prev_purged
          ON prev_purged.k = i.key_val
         AND (i.org_id IS NULL OR prev_purged.org_id IS NULL OR prev_purged.org_id = i.org_id)
      )
      SELECT 1
      FROM purged_matches pm
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.documents live_doc
        LEFT JOIN public.project_runs live_run ON live_run.id = live_doc.run_id
        WHERE live_doc.purged_at IS NULL
          AND NOT live_doc.source_materialization_blocked
          AND (live_run.id IS NULL OR live_run.artifacts_purged_at IS NULL)
          AND (pm.org_id IS NULL OR live_doc.org_id = pm.org_id)
          AND (
            public.docslurp_normalize_storage_key(live_doc.source_key) = pm.key_val
            OR (live_doc.parse_source_key IS NOT NULL AND public.docslurp_normalize_storage_key(live_doc.parse_source_key) = pm.key_val)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM new_recipients nr
            WHERE nr.id = live_doc.id
              AND nr.key_val = pm.key_val
          )
      )
    ) INTO has_violation;
  ELSE
    SELECT EXISTS (
      WITH new_recipients AS (
        SELECT id, key_val, org_id
        FROM (
          SELECT n.id, public.docslurp_normalize_storage_key(n.source_key) AS key_val, n.org_id
          FROM new_rows n
          WHERE n.source_key IS NOT NULL
            AND n.purged_at IS NULL
            AND NOT n.source_materialization_blocked
          UNION
          SELECT n.id, public.docslurp_normalize_storage_key(n.parse_source_key) AS key_val, n.org_id
          FROM new_rows n
          WHERE n.parse_source_key IS NOT NULL
            AND n.purged_at IS NULL
            AND NOT n.source_materialization_blocked
        ) new_live
        WHERE key_val IS NOT NULL
        EXCEPT
        SELECT id, key_val, org_id
        FROM (
          SELECT o.id, public.docslurp_normalize_storage_key(o.source_key) AS key_val, o.org_id
          FROM old_rows o
          LEFT JOIN public.project_runs old_run ON old_run.id = o.run_id
          WHERE o.source_key IS NOT NULL
            AND o.purged_at IS NULL
            AND NOT o.source_materialization_blocked
            AND (old_run.id IS NULL OR old_run.artifacts_purged_at IS NULL)
          UNION
          SELECT o.id, public.docslurp_normalize_storage_key(o.parse_source_key) AS key_val, o.org_id
          FROM old_rows o
          LEFT JOIN public.project_runs old_run ON old_run.id = o.run_id
          WHERE o.parse_source_key IS NOT NULL
            AND o.purged_at IS NULL
            AND NOT o.source_materialization_blocked
            AND (old_run.id IS NULL OR old_run.artifacts_purged_at IS NULL)
        ) old_live
        WHERE key_val IS NOT NULL
      ),
      incoming AS (
        SELECT DISTINCT key_val, org_id FROM new_recipients
      ),
      purged_matches AS (
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.purged_source_keys psk
          ON psk.normalized_key = i.key_val
         AND (i.org_id IS NULL OR psk.org_id = i.org_id)
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (src.source_materialization_blocked OR src.purged_at IS NOT NULL)
         AND (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (src.source_materialization_blocked OR src.purged_at IS NOT NULL)
         AND (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND src.parse_source_key IS NOT NULL
         AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND public.docslurp_normalize_storage_key(src.source_key) = i.key_val
        JOIN public.project_runs src_run
          ON src_run.id = src.run_id
         AND src_run.artifacts_purged_at IS NOT NULL
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN public.documents src
          ON (i.org_id IS NULL OR src.org_id IS NULL OR src.org_id = i.org_id)
         AND src.parse_source_key IS NOT NULL
         AND public.docslurp_normalize_storage_key(src.parse_source_key) = i.key_val
        JOIN public.project_runs src_run
          ON src_run.id = src.run_id
         AND src_run.artifacts_purged_at IS NOT NULL
        UNION
        SELECT i.key_val, i.org_id
        FROM incoming i
        JOIN (
          SELECT public.docslurp_normalize_storage_key(o.source_key) AS k, o.org_id
          FROM old_rows o
          LEFT JOIN public.project_runs old_run ON old_run.id = o.run_id
          WHERE o.source_key IS NOT NULL
            AND (o.source_materialization_blocked OR o.purged_at IS NOT NULL OR old_run.artifacts_purged_at IS NOT NULL)
          UNION ALL
          SELECT public.docslurp_normalize_storage_key(o.parse_source_key) AS k, o.org_id
          FROM old_rows o
          LEFT JOIN public.project_runs old_run ON old_run.id = o.run_id
          WHERE o.parse_source_key IS NOT NULL
            AND (o.source_materialization_blocked OR o.purged_at IS NOT NULL OR old_run.artifacts_purged_at IS NOT NULL)
        ) prev_purged
          ON prev_purged.k = i.key_val
         AND (i.org_id IS NULL OR prev_purged.org_id IS NULL OR prev_purged.org_id = i.org_id)
      )
      SELECT 1
      FROM purged_matches pm
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.documents live_doc
        LEFT JOIN public.project_runs live_run ON live_run.id = live_doc.run_id
        WHERE live_doc.purged_at IS NULL
          AND NOT live_doc.source_materialization_blocked
          AND (live_run.id IS NULL OR live_run.artifacts_purged_at IS NULL)
          AND (pm.org_id IS NULL OR live_doc.org_id = pm.org_id)
          AND (
            public.docslurp_normalize_storage_key(live_doc.source_key) = pm.key_val
            OR (live_doc.parse_source_key IS NOT NULL AND public.docslurp_normalize_storage_key(live_doc.parse_source_key) = pm.key_val)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM new_recipients nr
            WHERE nr.id = live_doc.id
              AND nr.key_val = pm.key_val
          )
      )
    ) INTO has_violation;
  END IF;

  IF has_violation THEN
    RAISE EXCEPTION 'cannot reuse source_key or parse_source_key from an artifact-purged run'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_document_source_not_purged_ins'
      AND tgrelid = 'public.documents'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_document_source_not_purged_ins
      AFTER INSERT ON public.documents
      REFERENCING NEW TABLE AS new_rows
      FOR EACH STATEMENT
      EXECUTE FUNCTION public.enforce_document_source_not_purged_ins();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_document_source_not_purged_upd'
      AND tgrelid = 'public.documents'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_document_source_not_purged_upd
      AFTER UPDATE ON public.documents
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
      FOR EACH STATEMENT
      EXECUTE FUNCTION public.enforce_document_source_not_purged_upd();
  END IF;
END;
$$;
--> statement-breakpoint
-- Record purged source keys durably into append-only `purged_source_keys` when an artifact-purged
-- run is stamped or deleted, or when a blocked/purged document is deleted (including legitimate
-- `Maintenance.deleteExpiredRuns` in both current and Release N-1 workers).
-- Table-owner test harness resets (`DELETE FROM documents` / `DELETE FROM project_runs` as owner)
-- clear rows owned by those deleted runs/documents rather than polluting subsequent test cases,
-- while runtime roles (`docslurp_worker`, `docslurp_app`) always append durably and never delete.
CREATE OR REPLACE FUNCTION public.record_purged_document_source_keys_on_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_direct_table_owner boolean;
BEGIN
  -- Require BOTH current_user AND session_user to be the table owner so Postgres FK ON DELETE CASCADE
  -- initiated by docslurp_app (where current_user is table owner but session_user is docslurp_app)
  -- never enters the test-harness reset branch.
  SELECT current_user = r.rolname AND session_user = r.rolname
    INTO is_direct_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.documents'::regclass;

  IF coalesce(is_direct_table_owner, false) THEN
    DELETE FROM public.purged_source_keys psk
    USING (
      SELECT DISTINCT
        public.docslurp_normalize_storage_key(o.source_key) AS norm_key,
        o.org_id
      FROM old_rows o
      WHERE o.source_key IS NOT NULL AND o.org_id IS NOT NULL
      UNION
      SELECT DISTINCT
        public.docslurp_normalize_storage_key(o.parse_source_key) AS norm_key,
        o.org_id
      FROM old_rows o
      WHERE o.parse_source_key IS NOT NULL AND o.org_id IS NOT NULL
    ) d
    WHERE psk.normalized_key = d.norm_key
      AND psk.org_id = d.org_id;
    RETURN NULL;
  END IF;

  INSERT INTO public.purged_source_keys (normalized_key, org_id, project_id, source_run_id)
  SELECT DISTINCT k.norm_key, k.org_id, k.project_id, k.run_id
  FROM (
    SELECT
      public.docslurp_normalize_storage_key(o.source_key) AS norm_key,
      coalesce(o.org_id, r.org_id, (SELECT p.org_id FROM public.projects p WHERE p.id = o.project_id)) AS org_id,
      o.project_id,
      o.run_id
    FROM old_rows o
    LEFT JOIN public.project_runs r ON r.id = o.run_id
    WHERE o.source_key IS NOT NULL
      AND (o.source_materialization_blocked OR o.purged_at IS NOT NULL OR r.artifacts_purged_at IS NOT NULL)
    UNION ALL
    SELECT
      public.docslurp_normalize_storage_key(o.parse_source_key) AS norm_key,
      coalesce(o.org_id, r.org_id, (SELECT p.org_id FROM public.projects p WHERE p.id = o.project_id)) AS org_id,
      o.project_id,
      o.run_id
    FROM old_rows o
    LEFT JOIN public.project_runs r ON r.id = o.run_id
    WHERE o.parse_source_key IS NOT NULL
      AND (o.source_materialization_blocked OR o.purged_at IS NOT NULL OR r.artifacts_purged_at IS NOT NULL)
  ) k
  WHERE k.norm_key IS NOT NULL
    AND k.org_id IS NOT NULL
  ON CONFLICT (normalized_key, org_id) DO NOTHING;

  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.record_purged_run_source_keys()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_direct_table_owner boolean;
  target_run_id text;
  target_org_id text;
  target_project_id text;
  target_creation_keys text[];
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT current_user = r.rolname AND session_user = r.rolname
      INTO is_direct_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.project_runs'::regclass;

    IF coalesce(is_direct_table_owner, false) THEN
      DELETE FROM public.purged_source_keys
      WHERE source_run_id = OLD.id
        AND (OLD.org_id IS NULL OR org_id = OLD.org_id);
      RETURN OLD;
    END IF;

    IF OLD.artifacts_purged_at IS NULL THEN
      RETURN OLD;
    END IF;
    target_run_id := OLD.id;
    target_org_id := coalesce(OLD.org_id, (SELECT p.org_id FROM public.projects p WHERE p.id = OLD.project_id));
    IF target_org_id IS NULL THEN
      RETURN OLD;
    END IF;
    target_project_id := OLD.project_id;
    target_creation_keys := OLD.creation_source_keys;

    -- Mark any remaining unblocked child documents blocked BEFORE FK ON DELETE SET NULL
    -- detaches them, so a detached child of an artifact-purged run can never masquerade as live_doc.
    UPDATE public.documents
    SET source_materialization_blocked = true
    WHERE run_id = OLD.id
      AND NOT source_materialization_blocked;
  ELSE
    IF OLD.artifacts_purged_at IS NOT NULL OR NEW.artifacts_purged_at IS NULL THEN
      RETURN NEW;
    END IF;
    target_run_id := NEW.id;
    target_org_id := coalesce(NEW.org_id, (SELECT p.org_id FROM public.projects p WHERE p.id = NEW.project_id));
    IF target_org_id IS NULL THEN
      RETURN NEW;
    END IF;
    target_project_id := NEW.project_id;
    target_creation_keys := NEW.creation_source_keys;
  END IF;

  INSERT INTO public.purged_source_keys (normalized_key, org_id, project_id, source_run_id)
  SELECT DISTINCT norm_key, target_org_id, target_project_id, target_run_id
  FROM (
    SELECT public.docslurp_normalize_storage_key(d.source_key) AS norm_key
    FROM public.documents d
    WHERE d.run_id = target_run_id AND d.source_key IS NOT NULL
    UNION ALL
    SELECT public.docslurp_normalize_storage_key(d.parse_source_key) AS norm_key
    FROM public.documents d
    WHERE d.run_id = target_run_id AND d.parse_source_key IS NOT NULL
    UNION ALL
    SELECT public.docslurp_normalize_storage_key(ck) AS norm_key
    FROM unnest(coalesce(target_creation_keys, '{}'::text[])) AS ck
  ) keys
  WHERE norm_key IS NOT NULL
  ON CONFLICT (normalized_key, org_id) DO NOTHING;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_record_purged_document_source_keys_del'
      AND tgrelid = 'public.documents'::regclass
  ) THEN
    CREATE TRIGGER trg_record_purged_document_source_keys_del
      AFTER DELETE ON public.documents
      REFERENCING OLD TABLE AS old_rows
      FOR EACH STATEMENT
      EXECUTE FUNCTION public.record_purged_document_source_keys_on_delete();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_record_purged_run_source_keys_del'
      AND tgrelid = 'public.project_runs'::regclass
  ) THEN
    CREATE TRIGGER trg_record_purged_run_source_keys_del
      BEFORE DELETE ON public.project_runs
      FOR EACH ROW
      EXECUTE FUNCTION public.record_purged_run_source_keys();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_record_purged_run_source_keys_upd'
      AND tgrelid = 'public.project_runs'::regclass
  ) THEN
    CREATE TRIGGER trg_record_purged_run_source_keys_upd
      AFTER UPDATE OF artifacts_purged_at ON public.project_runs
      FOR EACH ROW
      EXECUTE FUNCTION public.record_purged_run_source_keys();
  END IF;
END;
$$;
--> statement-breakpoint
-- Dedicated, DB-authorized manifest queue for single-transaction artifact retention recovery and
-- temporary upload/creation holds. Survives run deletion (no ON DELETE CASCADE) and stays completely
-- separate from legacy `storage_cleanup_queue` so older release drainers never touch or exhaust it.
-- Set containment (`pending_keys` subset of `authorized_keys` / `OLD.pending_keys`) is enforced in O(N)
-- via `HashSetOp Except` in the trigger rather than a quadratic `<@` array table CHECK.
CREATE TABLE IF NOT EXISTS run_artifact_cleanup_queue (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL CHECK (org_id <> ''),
  project_id text NOT NULL CHECK (project_id <> ''),
  run_id text NOT NULL CHECK (run_id <> ''),
  storage_bucket text NOT NULL CHECK (storage_bucket <> ''),
  authorized_keys text[] NOT NULL CHECK (cardinality(authorized_keys) > 0),
  pending_keys text[] NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  not_before timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT run_artifact_cleanup_queue_run_bucket_uniq UNIQUE (run_id, storage_bucket),
  CONSTRAINT run_artifact_cleanup_queue_pending_keys_check CHECK (cardinality(pending_keys) > 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS run_artifact_cleanup_queue_due_idx
  ON run_artifact_cleanup_queue (not_before ASC, id ASC);
--> statement-breakpoint
-- Only backfill pre-existing `storage_prefix` rows after `run_artifact_cleanup_queue` exists so
-- `docslurp_storage_key_owned_by_org` and positive `seg2` lookups run cleanly on fresh and replayed DBs.
UPDATE public.storage_cleanup_queue q
SET prefix_authorized = true,
    seg2_verified = q.seg2_verified OR (
      split_part(q.target, '/', 2) <> ''
      AND (
        (
          split_part(q.target, '/', 1) = q.org_id
          AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = q.org_id)
        )
        OR EXISTS (
          SELECT 1 FROM public.project_runs sr
          LEFT JOIN public.projects sp ON sp.id = sr.project_id
          WHERE sr.id = split_part(q.target, '/', 2)
            AND coalesce(sr.org_id, sp.org_id) = q.org_id
        )
        OR EXISTS (
          SELECT 1 FROM public.upload_sessions sus
          WHERE sus.id = split_part(q.target, '/', 2)
            AND sus.org_id = q.org_id
        )
        OR EXISTS (
          SELECT 1 FROM public.run_artifact_cleanup_queue sracq
          WHERE sracq.run_id = split_part(q.target, '/', 2)
            AND sracq.org_id = q.org_id
        )
        OR EXISTS (
          SELECT 1 FROM public.purged_source_keys spsk
          WHERE spsk.source_run_id = split_part(q.target, '/', 2)
            AND spsk.org_id = q.org_id
        )
      )
    )
WHERE q.kind = 'storage_prefix'
  AND NOT q.prefix_authorized
  AND q.org_id IS NOT NULL
  AND length(btrim(q.org_id)) > 0
  AND split_part(q.target, '/', 1) <> ''
  AND public.docslurp_is_run_deletable_key(q.target || 'x')
  AND (
    (
      split_part(q.target, '/', 1) = q.org_id
      AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = q.org_id)
    )
    OR public.docslurp_user_belongs_to_org(split_part(q.target, '/', 1), q.org_id)
    OR EXISTS (
      SELECT 1 FROM public.project_runs r
      WHERE r.org_id = q.org_id AND r.user_id = split_part(q.target, '/', 1)
    )
    OR EXISTS (
      SELECT 1 FROM public.documents d
      WHERE d.org_id = q.org_id AND d.user_id = split_part(q.target, '/', 1)
    )
  )
  AND public.docslurp_storage_key_owned_by_org(q.target || 'x', q.org_id, NULL, NULL, NULL);
--> statement-breakpoint
-- Repair pre-existing `summary_tree_document` rows whose `payload->'artifactRoots'` was corrupted to JSON `null`
-- by Release N-1's unparenthesized conflict merge: reconstruct authoritative roots from surviving DB rows,
-- and quarantine unrecoverable malformed rows (`attempts >= 10`) without silently discarding unknown roots.
UPDATE public.storage_cleanup_queue q
SET payload = jsonb_set(
      q.payload,
      '{artifactRoots}',
      reconstructed.roots
    )
FROM (
  SELECT q2.id,
    jsonb_agg(DISTINCT root ORDER BY root) AS roots
  FROM public.storage_cleanup_queue q2
  JOIN public.documents d
    ON d.id = q2.payload->>'documentId'
   AND coalesce(d.org_id, (SELECT p.org_id FROM public.projects p WHERE p.id = d.project_id)) = q2.org_id
  JOIN public.project_runs r
    ON r.id = d.run_id
    OR r.id IN (
      SELECT s.run_id
      FROM public.document_run_stage_states s
      WHERE s.document_id = d.id AND s.stage_name = 'summary-tree'
    )
  CROSS JOIN LATERAL (
    SELECT coalesce(r.storage_prefix, d.user_id || '/' || r.id) || '/summary-tree/' || d.id AS root
  ) computed
  WHERE q2.kind = 'summary_tree_document'
    AND q2.payload ? 'artifactRoots'
    AND jsonb_typeof(q2.payload->'artifactRoots') <> 'array'
    AND jsonb_typeof(q2.payload->'documentId') = 'string'
    AND public.docslurp_is_safe_summary_tree_root(computed.root, d.id)
  GROUP BY q2.id
) reconstructed
WHERE q.id = reconstructed.id
  AND jsonb_typeof(reconstructed.roots) = 'array'
  AND jsonb_array_length(reconstructed.roots) > 0;
--> statement-breakpoint
UPDATE public.storage_cleanup_queue q
SET attempts = greatest(q.attempts, 10),
    last_error = coalesce(q.last_error, 'Quarantined malformed summary_tree_document artifactRoots pending reconciliation'),
    not_before = 'infinity'::timestamptz
WHERE q.kind = 'summary_tree_document'
  AND q.payload ? 'artifactRoots'
  AND jsonb_typeof(q.payload->'artifactRoots') <> 'array'
  AND (q.attempts < 10 OR q.not_before IS DISTINCT FROM 'infinity'::timestamptz);
--> statement-breakpoint
-- Backfill durable `prefix_authorized = true` on pre-existing verified `doppler_folder` and
-- `summary_tree_document` rows so legitimate post-org-deletion cleanup succeeds while unresolved rows fail closed.
UPDATE public.storage_cleanup_queue q
SET prefix_authorized = true
WHERE q.kind = 'doppler_folder'
  AND NOT q.prefix_authorized
  AND q.org_id IS NOT NULL
  AND length(btrim(q.org_id)) > 0
  AND coalesce(public.docslurp_is_run_deletable_key(coalesce(q.target, '') || 'x'), false)
  AND coalesce(public.docslurp_storage_key_owned_by_org(coalesce(q.target, '') || 'x', q.org_id, NULL, NULL, NULL), false)
  AND public.docslurp_root_belongs_to_org(split_part(coalesce(q.target, ''), '/', 1), q.org_id)
  AND NOT (
    q.payload ? 'documentId'
    AND EXISTS (
      SELECT 1
      FROM public.documents d
      LEFT JOIN public.projects p ON p.id = d.project_id
      WHERE d.id = q.payload->>'documentId'
        AND coalesce(d.org_id, p.org_id) IS DISTINCT FROM q.org_id
    )
  );
--> statement-breakpoint
UPDATE public.storage_cleanup_queue q
SET prefix_authorized = true
WHERE q.kind = 'summary_tree_document'
  AND NOT q.prefix_authorized
  AND q.org_id IS NOT NULL
  AND length(btrim(q.org_id)) > 0
  AND jsonb_typeof(q.payload->'projectId') = 'string'
  AND jsonb_typeof(q.payload->'documentId') = 'string'
  AND jsonb_typeof(coalesce(q.payload->'artifactRoots', '[]'::jsonb)) = 'array'
  AND jsonb_typeof(coalesce(q.payload->'spaces', '[]'::jsonb)) = 'array'
  AND NOT EXISTS (
    SELECT 1
    FROM public.documents d
    LEFT JOIN public.projects p ON p.id = d.project_id
    WHERE d.id = q.payload->>'documentId'
      AND coalesce(d.org_id, p.org_id) IS DISTINCT FROM q.org_id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(coalesce(q.payload->'artifactRoots', '[]'::jsonb)) AS ar(val)
    WHERE jsonb_typeof(ar.val) <> 'string'
       OR NOT public.docslurp_is_safe_summary_tree_root(ar.val #>> '{}', q.payload->>'documentId')
       OR NOT coalesce(public.docslurp_is_run_deletable_key((ar.val #>> '{}') || '/x'), false)
       OR NOT coalesce(public.docslurp_storage_key_owned_by_org((ar.val #>> '{}') || '/x', q.org_id, NULL, NULL, NULL), false)
       OR NOT public.docslurp_root_belongs_to_org(split_part(ar.val #>> '{}', '/', 1), q.org_id)
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_run_artifact_cleanup_queue_auth()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  run_artifacts jsonb;
  run_user_id text;
  run_storage_prefix text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.not_before > now() + interval '15 minutes' THEN
      RAISE EXCEPTION 'run_artifact_cleanup_queue not_before exceeds maximum insert grace window'
        USING ERRCODE = '55000';
    END IF;

    SELECT coalesce(r.artifacts, '{}'::jsonb), r.user_id, r.storage_prefix
      INTO run_artifacts, run_user_id, run_storage_prefix
    FROM public.project_runs r
    LEFT JOIN public.projects p ON p.id = r.project_id
    WHERE r.id = NEW.run_id
      AND coalesce(r.org_id, p.org_id) = NEW.org_id
      AND r.project_id = NEW.project_id
      AND r.artifacts_purged_at IS NOT NULL;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'run_artifact_cleanup_queue requires an artifact-purged project_runs row matching (run_id, org_id, project_id)'
        USING ERRCODE = '23514';
    END IF;

    -- Every authorized key must pass segment-level safety, reserved-namespace, AND positive
    -- verified org-membership namespace checks (rejecting cross-org users even if forged on worker-writable rows).
    IF EXISTS (
      WITH allowed_roots AS (
        SELECT NEW.org_id AS root
        UNION
        -- run_user_id is trustworthy because workers cannot mutate project_runs.user_id or insert
        -- project_runs with an unverified user_id.
        SELECT run_user_id AS root
        WHERE run_user_id IS NOT NULL AND length(btrim(run_user_id)) > 0
        UNION
        SELECT o.created_by_user_id AS root
        FROM public.organizations o
        WHERE o.id = NEW.org_id AND o.created_by_user_id IS NOT NULL
        UNION
        SELECT p.user_id AS root
        FROM public.projects p
        WHERE p.id = NEW.project_id AND p.org_id = NEW.org_id AND p.user_id IS NOT NULL
        UNION
        SELECT DISTINCT d.user_id AS root
        FROM public.documents d
        WHERE d.run_id = NEW.run_id
          AND (d.org_id IS NULL OR d.org_id = NEW.org_id)
          AND d.user_id IS NOT NULL
          AND public.docslurp_user_belongs_to_org(d.user_id, NEW.org_id)
      )
      SELECT 1
      FROM unnest(NEW.authorized_keys) AS k(val)
      WHERE NOT public.docslurp_is_run_deletable_key(k.val)
         OR NOT EXISTS (
           SELECT 1
           FROM allowed_roots ar
           WHERE ar.root = split_part(k.val, '/', 1)
         )
         OR NOT public.docslurp_storage_key_owned_by_org(
           k.val, NEW.org_id, run_user_id, NEW.run_id, run_storage_prefix
         )
         OR (
           run_storage_prefix IS NOT NULL
           AND run_storage_prefix <> ''
           AND left(k.val, length(run_storage_prefix) + 1) = run_storage_prefix || '/'
           AND NOT EXISTS (
             SELECT 1
             FROM allowed_roots ar
             WHERE ar.root = split_part(run_storage_prefix, '/', 1)
           )
         )
    ) THEN
      RAISE EXCEPTION 'run_artifact_cleanup_queue authorized_keys must contain safe tenant-scoped normalized relative keys'
        USING ERRCODE = '23514';
    END IF;

    -- O(N) HashSetOp Except verifying pending_keys subset of authorized_keys (skipping when identical).
    IF NEW.pending_keys IS DISTINCT FROM NEW.authorized_keys THEN
      IF EXISTS (
        SELECT k FROM unnest(NEW.pending_keys) AS k
        EXCEPT
        SELECT k FROM unnest(NEW.authorized_keys) AS k
      ) THEN
        RAISE EXCEPTION 'run_artifact_cleanup_queue pending_keys must be a subset of authorized_keys'
          USING ERRCODE = '23514';
      END IF;
    END IF;

    -- O(N) HashSetOp Except verifying every authorized key is actually owned by this purged run,
    -- using separate indexed UNION branches (zero sequential scans on stage states or artifact refs).
    IF EXISTS (
      WITH run_docs AS (
        SELECT d.id, d.source_key, d.parse_source_key
        FROM public.documents d
        WHERE d.run_id = NEW.run_id
          AND (d.org_id IS NULL OR d.org_id = NEW.org_id)
      )
      SELECT req.k
      FROM unnest(NEW.authorized_keys) AS req(k)
      EXCEPT
      (
        SELECT public.docslurp_normalize_storage_key_for_bucket(d.source_key, NEW.storage_bucket) AS k
        FROM run_docs d
        WHERE d.source_key IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(d.parse_source_key, NEW.storage_bucket) AS k
        FROM run_docs d
        WHERE d.parse_source_key IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(a.value, NEW.storage_bucket) AS k
        FROM jsonb_each_text(CASE WHEN jsonb_typeof(run_artifacts) = 'object' THEN run_artifacts ELSE '{}'::jsonb END) AS a(key, value)
        WHERE a.value ~* '^s3://' OR position('/' in a.value) > 0
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(ps.artifact_uri, NEW.storage_bucket) AS k
        FROM public.project_run_stage_states ps
        WHERE ps.run_id = NEW.run_id AND ps.artifact_uri IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(ds.artifact_uri, NEW.storage_bucket) AS k
        FROM public.document_run_stage_states ds
        WHERE ds.run_id = NEW.run_id AND ds.artifact_uri IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(ds.artifact_uri, NEW.storage_bucket) AS k
        FROM run_docs rd
        JOIN public.document_run_stage_states ds ON ds.document_id = rd.id
        WHERE ds.artifact_uri IS NOT NULL
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(ar.uri, NEW.storage_bucket) AS k
        FROM public.document_artifact_refs ar
        WHERE ar.run_id = NEW.run_id
        UNION
        SELECT public.docslurp_normalize_storage_key_for_bucket(ar.uri, NEW.storage_bucket) AS k
        FROM run_docs rd
        JOIN public.document_artifact_refs ar ON ar.document_id = rd.id
      )
    ) THEN
      RAISE EXCEPTION 'run_artifact_cleanup_queue authorized_keys contains a key not owned by purged run %', NEW.run_id
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE: freeze identity, tenant scope, bucket, and authorized_keys; allow pending_keys only to shrink
  -- and bound not_before to the maximum retry backoff window.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.storage_bucket IS DISTINCT FROM OLD.storage_bucket
     OR NEW.authorized_keys IS DISTINCT FROM OLD.authorized_keys
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'run_artifact_cleanup_queue authorization fields are immutable'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.not_before > now() + interval '1 hour' + interval '5 minutes' THEN
    RAISE EXCEPTION 'run_artifact_cleanup_queue not_before exceeds maximum retry backoff'
      USING ERRCODE = '55000';
  END IF;

  -- Skip set-diff entirely on timestamp/attempt-only deferrals; otherwise validate shrink in O(N) via HashSetOp Except.
  IF NEW.pending_keys IS DISTINCT FROM OLD.pending_keys THEN
    IF EXISTS (
      SELECT k FROM unnest(NEW.pending_keys) AS k
      EXCEPT
      SELECT k FROM unnest(OLD.pending_keys) AS k
    ) THEN
      RAISE EXCEPTION 'run_artifact_cleanup_queue pending_keys may only shrink'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'run_artifact_cleanup_queue attempts cannot decrease'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_run_artifact_cleanup_queue_auth'
      AND tgrelid = 'public.run_artifact_cleanup_queue'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_run_artifact_cleanup_queue_auth
      BEFORE INSERT OR UPDATE ON public.run_artifact_cleanup_queue
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_run_artifact_cleanup_queue_auth();
  END IF;
END;
$$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_run_briefs (
  run_id text PRIMARY KEY REFERENCES project_runs(id) ON DELETE CASCADE,
  org_id text NOT NULL,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  execution_generation text NOT NULL,
  enrolled boolean NOT NULL DEFAULT false,
  work_status text NOT NULL DEFAULT 'idle'
    CHECK (work_status IN ('idle','claimed','settled','skipped_policy','skipped_budget','withdrawn','failed')),
  pass_completed text NOT NULL DEFAULT 'none'
    CHECK (pass_completed IN ('none','initial','settled')),
  pending_dirty boolean NOT NULL DEFAULT false,
  last_dirty_at timestamptz,
  next_due_at timestamptz NOT NULL DEFAULT now(),
  run_completed_at timestamptz,
  claim_token uuid,
  claim_fence bigint NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  physical_attempts_used integer NOT NULL DEFAULT 0,
  max_physical_attempts integer NOT NULL DEFAULT 2,
  initial_candidate_count integer,
  last_evaluated_at timestamptz,
  source_version bigint NOT NULL DEFAULT 0,
  delivery_revision bigint NOT NULL DEFAULT 0,
  visible_version integer NOT NULL DEFAULT 0,
  type_buckets jsonb NOT NULL DEFAULT '[]'::jsonb,
  scan_telemetry jsonb NOT NULL DEFAULT '{}'::jsonb,
  contributing_sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  brief jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_run_briefs_run_gen_uniq UNIQUE (run_id, execution_generation)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_run_brief_candidates (
  run_id text NOT NULL,
  execution_generation text NOT NULL,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  slot smallint NOT NULL CHECK (slot IN (1, 2)),
  page_id text NOT NULL,
  page_number integer NOT NULL CHECK (page_number >= 1),
  text_sha256 text NOT NULL,
  materialization_generation integer NOT NULL DEFAULT 0,
  policy_fingerprint text NOT NULL,
  pii_proof jsonb NOT NULL,
  processed_at timestamptz,
  evaluated_pass text CHECK (evaluated_pass IN ('initial','settled')),
  candidate_seq bigint GENERATED ALWAYS AS IDENTITY,
  committed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, execution_generation, document_id, slot),
  CONSTRAINT project_run_brief_candidates_run_gen_fkey
    FOREIGN KEY (run_id, execution_generation)
    REFERENCES project_run_briefs (run_id, execution_generation)
    ON DELETE CASCADE,
  CONSTRAINT project_run_brief_candidates_run_gen_page_uniq
    UNIQUE (run_id, execution_generation, page_id)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS project_run_brief_attempts (
  attempt_id uuid PRIMARY KEY,
  run_id text NOT NULL,
  org_id text NOT NULL,
  project_id text NOT NULL,
  execution_generation text NOT NULL,
  pass_kind text NOT NULL CHECK (pass_kind IN ('initial','settled')),
  user_id text NOT NULL,
  api_key_id text,
  estimated_max_provider_cents numeric(12,4) NOT NULL
    CHECK (estimated_max_provider_cents >= 0 AND estimated_max_provider_cents <> 'NaN'::numeric),
  status text NOT NULL CHECK (status IN ('dispatched','usage_recorded','ambiguous','failed')),
  provider_request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT project_run_brief_attempts_run_gen_pass_uniq
    UNIQUE (run_id, execution_generation, pass_kind)
);
--> statement-breakpoint
-- Enforce immutable attribution, monotonic settlement transitions, write-once provider_request_id,
-- and terminal freeze on `project_run_brief_attempts` (allowing identical idempotent retries).
CREATE OR REPLACE FUNCTION public.enforce_project_run_brief_attempt_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.attempt_id IS DISTINCT FROM OLD.attempt_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation
     OR NEW.pass_kind IS DISTINCT FROM OLD.pass_kind
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.api_key_id IS DISTINCT FROM OLD.api_key_id
     OR NEW.estimated_max_provider_cents IS DISTINCT FROM OLD.estimated_max_provider_cents
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'project_run_brief_attempts attribution columns are immutable'
      USING ERRCODE = '55000';
  END IF;

  -- Finalized rows (`usage_recorded` or `failed`) are frozen; only exact idempotent no-ops pass.
  IF OLD.status IN ('usage_recorded', 'failed') THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.provider_request_id IS DISTINCT FROM OLD.provider_request_id
       OR NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
      RAISE EXCEPTION 'finalized project_run_brief_attempts row (%) is immutable', OLD.status
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  -- Once ambiguous, an attempt may reconcile to usage_recorded or failed, never regress to dispatched.
  IF OLD.status = 'ambiguous' AND NEW.status NOT IN ('ambiguous', 'usage_recorded', 'failed') THEN
    RAISE EXCEPTION 'ambiguous project_run_brief_attempts row cannot transition to %', NEW.status
      USING ERRCODE = '55000';
  END IF;

  -- provider_request_id is write-once once populated.
  IF OLD.provider_request_id IS NOT NULL AND NEW.provider_request_id IS DISTINCT FROM OLD.provider_request_id THEN
    RAISE EXCEPTION 'project_run_brief_attempts provider_request_id is immutable once set'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.updated_at < OLD.updated_at THEN
    RAISE EXCEPTION 'project_run_brief_attempts updated_at cannot move backward'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_project_run_brief_attempt_immutability'
      AND tgrelid = 'public.project_run_brief_attempts'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_project_run_brief_attempt_immutability
      BEFORE UPDATE ON public.project_run_brief_attempts
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_project_run_brief_attempt_immutability();
  END IF;
END;
$$;
--> statement-breakpoint
-- Deterministic canonical PII policy fingerprint matching `@docslurp/shared` `runBriefPiiPolicyFingerprint`.
CREATE OR REPLACE FUNCTION public.docslurp_run_brief_pii_policy_fingerprint(p_pipeline jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  default_patterns constant jsonb := '["ssn","credit-card","openai-api-key","anthropic-api-key","github-token","generic-api-key","aws-access-key","stripe-api-key","private-key"]'::jsonb;
  pol jsonb;
  act text;
  pat_arr jsonb;
  pats text;
  allows text;
  canonical text;
BEGIN
  pol := CASE WHEN jsonb_typeof(p_pipeline) = 'object' THEN p_pipeline->'piiPolicy' ELSE NULL END;
  IF jsonb_typeof(pol) = 'object' AND pol->'enabled' = 'true'::jsonb THEN
    act := CASE WHEN jsonb_typeof(pol->'action') = 'string' THEN pol->>'action' ELSE 'block_document' END;
    pat_arr := CASE WHEN pol ? 'patterns' THEN pol->'patterns' ELSE default_patterns END;
    IF jsonb_typeof(pat_arr) = 'array' THEN
      SELECT coalesce(string_agg(to_json(val)::text, ',' ORDER BY val COLLATE "C"), '')
        INTO pats
      FROM (
        SELECT DISTINCT (elem #>> '{}') AS val
        FROM jsonb_array_elements(pat_arr) AS elem
        WHERE jsonb_typeof(elem) = 'string'
      ) s;
    ELSE
      pats := '';
    END IF;
    IF jsonb_typeof(pol->'allowlistPatterns') = 'array' THEN
      SELECT coalesce(string_agg(to_json(val)::text, ',' ORDER BY val COLLATE "C"), '')
        INTO allows
      FROM (
        SELECT DISTINCT (elem #>> '{}') AS val
        FROM jsonb_array_elements(pol->'allowlistPatterns') AS elem
        WHERE jsonb_typeof(elem) = 'string'
      ) s;
    ELSE
      allows := '';
    END IF;
    canonical := '{"enabled":true,"action":' || to_json(act)::text || ',"patterns":[' || pats || '],"allowlistPatterns":[' || allows || ']}';
  ELSE
    canonical := '{"enabled":false}';
  END IF;
  RETURN encode(pg_catalog.sha256(convert_to(canonical, 'UTF8')), 'hex');
END;
$$;
--> statement-breakpoint
-- Fail-closed, type-safe check that a document page is cleared under stored `documents.metadata.pii`.
-- Never raises 22P02 on malformed JSONB values; returns false whenever metadata is malformed, withheld,
-- redacted, flagged for review, blocked, or unscanned in deferred mode.
CREATE OR REPLACE FUNCTION public.docslurp_doc_pii_page_clear(
  p_status text,
  p_metadata jsonb,
  p_indexing_mode text,
  p_page_number integer
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  pii jsonb;
  scope_val text;
  is_deferred boolean;
  deferred_unmarked boolean;
  has_malformed boolean;
  is_withheld boolean;
  is_scanned boolean;
BEGIN
  IF p_status = 'pii_blocked' OR p_page_number IS NULL OR p_page_number < 1 THEN
    RETURN false;
  END IF;
  IF p_metadata IS NULL THEN
    RETURN true;
  END IF;
  IF jsonb_typeof(p_metadata) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  pii := p_metadata->'pii';
  IF pii IS NULL OR jsonb_typeof(pii) = 'null' THEN
    RETURN true;
  END IF;
  IF jsonb_typeof(pii) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  IF (pii ? 'blocked' AND pii->'blocked' IS DISTINCT FROM 'false'::jsonb AND pii->'blocked' IS DISTINCT FROM 'null'::jsonb)
     OR (pii ? 'redacted' AND pii->'redacted' IS DISTINCT FROM 'false'::jsonb AND pii->'redacted' IS DISTINCT FROM 'null'::jsonb)
     OR (pii ? 'reviewRequired' AND pii->'reviewRequired' IS DISTINCT FROM 'false'::jsonb AND pii->'reviewRequired' IS DISTINCT FROM 'null'::jsonb) THEN
    RETURN false;
  END IF;

  IF pii ? 'scope' AND jsonb_typeof(pii->'scope') NOT IN ('null', 'string') THEN
    RETURN false;
  END IF;
  scope_val := coalesce(pii->>'scope', 'none');

  IF scope_val = 'none' THEN
    IF pii ? 'withheldPages' THEN
      RETURN false;
    END IF;
  ELSIF scope_val = 'pages' THEN
    -- NULL-safe array check: a missing `withheldPages` key yields NULL jsonb_typeof and MUST fail closed.
    IF NOT (pii ? 'withheldPages')
       OR jsonb_typeof(pii->'withheldPages') IS DISTINCT FROM 'array'
       OR jsonb_array_length(pii->'withheldPages') = 0 THEN
      RETURN false;
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(pii->'withheldPages') AS elem
      WHERE jsonb_typeof(elem) IS DISTINCT FROM 'number' OR elem::text !~ '^[1-9][0-9]{0,8}$'
    ) INTO has_malformed;
    IF has_malformed THEN
      RETURN false;
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(pii->'withheldPages') AS elem
      WHERE (elem::text)::integer = p_page_number
    ) INTO is_withheld;
    IF is_withheld THEN
      RETURN false;
    END IF;
  ELSE
    RETURN false;
  END IF;

  IF (pii ? 'scanPending' AND jsonb_typeof(pii->'scanPending') NOT IN ('boolean', 'null'))
     OR (pii ? 'scanComplete' AND jsonb_typeof(pii->'scanComplete') NOT IN ('boolean', 'null')) THEN
    RETURN false;
  END IF;

  -- Exact parity with `@docslurp/shared` `piiWithholding`:
  -- An unmarked deferred outcome (neither scanPending=true nor scanComplete=true) is treated as
  -- having scanned zero pages (every page is withheld). A raw `scannedPages` list is authoritative
  -- only when `scanPending` is explicitly true.
  is_deferred := coalesce(p_indexing_mode, 'full') <> 'full';
  deferred_unmarked := is_deferred
    AND (pii->'scanPending' IS DISTINCT FROM 'true'::jsonb)
    AND (pii->'scanComplete' IS DISTINCT FROM 'true'::jsonb);
  IF deferred_unmarked THEN
    RETURN false;
  END IF;

  IF pii->'scanPending' = 'true'::jsonb THEN
    IF NOT (pii ? 'scannedPages') OR jsonb_typeof(pii->'scannedPages') IS DISTINCT FROM 'array' THEN
      RETURN false;
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(pii->'scannedPages') AS elem
      WHERE jsonb_typeof(elem) = 'number'
        AND elem::text ~ '^[1-9][0-9]{0,8}$'
        AND (elem::text)::integer = p_page_number
    ) INTO is_scanned;
    IF NOT is_scanned THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_project_run_brief_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  run_row record;
  is_trusted_publisher boolean;
  immutable_cols_unchanged boolean;
  is_completion_wake boolean;
  is_withdrawal boolean;
BEGIN
  SELECT r.id, r.org_id, r.project_id, r.status, r.execution_generation
    INTO run_row
  FROM public.project_runs r
  WHERE r.id = NEW.run_id
    AND r.org_id IS NOT NULL
    AND r.org_id = NEW.org_id
    AND r.project_id = NEW.project_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'project_run_briefs row must match owning project_runs (id, non-null org_id, project_id)'
      USING ERRCODE = '23514';
  END IF;

  -- Only principals permitted to append attempt accounting rows (table owner and API role,
  -- regardless of custom role names) may publish briefs or manage scheduler claims.
  is_trusted_publisher := pg_catalog.has_table_privilege(current_user, 'public.project_run_brief_attempts', 'INSERT');

  IF TG_OP = 'UPDATE' AND NOT is_trusted_publisher THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.execution_generation IS DISTINCT FROM OLD.execution_generation THEN
      RAISE EXCEPTION 'worker role cannot mutate brief ownership or execution generation'
        USING ERRCODE = '42501';
    END IF;

    immutable_cols_unchanged :=
      NEW.enrolled = OLD.enrolled
      AND NEW.pass_completed = OLD.pass_completed
      AND NEW.claim_fence = OLD.claim_fence
      AND NEW.physical_attempts_used = OLD.physical_attempts_used
      AND NEW.max_physical_attempts = OLD.max_physical_attempts
      AND NEW.initial_candidate_count IS NOT DISTINCT FROM OLD.initial_candidate_count
      AND NEW.last_evaluated_at IS NOT DISTINCT FROM OLD.last_evaluated_at
      AND NEW.visible_version = OLD.visible_version
      AND NEW.type_buckets IS NOT DISTINCT FROM OLD.type_buckets
      AND NEW.created_at = OLD.created_at;

    is_completion_wake :=
      immutable_cols_unchanged
      AND OLD.enrolled = true
      AND OLD.work_status NOT IN ('withdrawn', 'settled')
      AND run_row.status = 'completed'
      AND run_row.execution_generation = OLD.execution_generation
      AND NEW.work_status = OLD.work_status
      AND NEW.pending_dirty = true
      AND NEW.run_completed_at IS NOT NULL
      AND NEW.brief IS NOT DISTINCT FROM OLD.brief
      AND NEW.contributing_sources IS NOT DISTINCT FROM OLD.contributing_sources
      AND NEW.scan_telemetry IS NOT DISTINCT FROM OLD.scan_telemetry
      AND NEW.claim_token IS NOT DISTINCT FROM OLD.claim_token
      AND NEW.claimed_until IS NOT DISTINCT FROM OLD.claimed_until
      AND NEW.source_version = OLD.source_version
      AND NEW.delivery_revision = OLD.delivery_revision;

    is_withdrawal :=
      immutable_cols_unchanged
      AND NEW.run_completed_at IS NOT DISTINCT FROM OLD.run_completed_at
      AND NEW.work_status = 'withdrawn'
      AND NEW.pending_dirty = false
      AND NEW.brief IS NULL
      AND NEW.contributing_sources = '[]'::jsonb
      AND NEW.scan_telemetry = '{}'::jsonb
      AND NEW.claim_token IS NULL
      AND NEW.claimed_until IS NULL
      AND NEW.source_version = OLD.source_version + 1
      AND NEW.delivery_revision = OLD.delivery_revision + 1;

    IF NOT (is_completion_wake OR is_withdrawal) THEN
      RAISE EXCEPTION 'worker role may only perform completed-run wake or monotonic null withdrawal'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_project_run_brief_integrity'
      AND tgrelid = 'public.project_run_briefs'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_project_run_brief_integrity
      BEFORE INSERT OR UPDATE ON public.project_run_briefs
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_project_run_brief_integrity();
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.enforce_project_run_brief_candidate_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  parent_row record;
  target_row record;
  proof_mode text;
  proof_coverage text;
  proof_token text;
  policy_enabled boolean;
  expected_fingerprint text;
BEGIN
  IF NEW.processed_at IS NOT NULL OR NEW.evaluated_pass IS NOT NULL THEN
    RAISE EXCEPTION 'candidate inserts must leave processed_at and evaluated_pass null'
      USING ERRCODE = '42501';
  END IF;

  -- Database-managed ordering timestamp: callers cannot spoof committed_at.
  NEW.committed_at := clock_timestamp();

  -- Validate non-empty policy fingerprint and structured pii_proof shape + mode/coverage/token pairing.
  IF length(btrim(coalesce(NEW.policy_fingerprint, ''))) = 0
     OR jsonb_typeof(NEW.pii_proof) IS DISTINCT FROM 'object'
     OR length(btrim(coalesce(NEW.pii_proof->>'clearedAt', ''))) = 0 THEN
    RAISE EXCEPTION 'candidate must supply a valid policy_fingerprint and pii_proof object'
      USING ERRCODE = '23514';
  END IF;

  proof_mode := coalesce(NEW.pii_proof->>'mode', '');
  proof_coverage := coalesce(NEW.pii_proof->>'coverageType', '');
  proof_token := NULLIF(btrim(coalesce(NEW.pii_proof->>'scanToken', '')), '');

  IF NOT (
    (proof_mode = 'none' AND proof_coverage = 'no_policy' AND proof_token IS NULL)
    OR (proof_mode = 'pii-detect' AND proof_coverage = 'full_scan' AND proof_token IS NOT NULL)
    OR (proof_mode = 'deferred-map' AND proof_coverage = 'scanned_pages' AND proof_token IS NULL)
  ) THEN
    RAISE EXCEPTION 'candidate pii_proof mode, coverageType, and scanToken combination is invalid'
      USING ERRCODE = '23514';
  END IF;

  SELECT b.org_id, b.project_id, b.enrolled, b.work_status
    INTO parent_row
  FROM public.project_run_briefs b
  WHERE b.run_id = NEW.run_id
    AND b.execution_generation = NEW.execution_generation
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'candidate parent brief does not exist for (run_id, execution_generation)'
      USING ERRCODE = '23514';
  END IF;

  -- Verify hard ownership, generation, and exact page-digest integrity first (always raises on violation).
  SELECT
    r.status AS run_status,
    r.control_state AS run_control_state,
    r.pipeline AS run_pipeline,
    d.superseded_at AS doc_superseded_at,
    d.purged_at AS doc_purged_at,
    coalesce(d.source_materialization_blocked, false) AS doc_source_blocked,
    d.status AS doc_status,
    d.metadata AS doc_metadata,
    d.indexing_mode AS doc_indexing_mode,
    d.pii_epoch AS doc_pii_epoch
    INTO target_row
  FROM public.project_runs r
  JOIN public.documents d
    ON d.id = NEW.document_id
   AND d.run_id = r.id
   AND d.org_id IS NOT NULL
   AND d.org_id = r.org_id
   AND d.project_id = r.project_id
  JOIN public.document_pages p
    ON p.id = NEW.page_id
   AND p.document_id = d.id
   AND p.run_id = r.id
   AND p.page_number = NEW.page_number
  WHERE r.id = NEW.run_id
    AND r.org_id IS NOT NULL
    AND r.org_id = parent_row.org_id
    AND r.project_id = parent_row.project_id
    AND r.execution_generation = NEW.execution_generation
    AND d.materialization_generation = NEW.materialization_generation
    AND encode(pg_catalog.sha256(convert_to(p.text, 'UTF8')), 'hex') = NEW.text_sha256;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'candidate must reference an owning page with matching tenant scope, generation, and SHA-256 digest'
      USING ERRCODE = '23514';
  END IF;

  -- Verify policy_fingerprint and proof mode against the authoritative run pipeline PII policy.
  expected_fingerprint := public.docslurp_run_brief_pii_policy_fingerprint(target_row.run_pipeline);
  IF NEW.policy_fingerprint IS DISTINCT FROM expected_fingerprint THEN
    RAISE EXCEPTION 'candidate policy_fingerprint does not match owning run PII policy'
      USING ERRCODE = '23514';
  END IF;

  policy_enabled := coalesce(
    jsonb_typeof(target_row.run_pipeline) = 'object'
    AND jsonb_typeof(target_row.run_pipeline->'piiPolicy') = 'object'
    AND (target_row.run_pipeline->'piiPolicy'->'enabled') = 'true'::jsonb,
    false
  );

  IF (policy_enabled AND proof_mode = 'none') OR (NOT policy_enabled AND proof_mode <> 'none') THEN
    RAISE EXCEPTION 'candidate pii_proof mode disagrees with owning run PII policy enabled state'
      USING ERRCODE = '23514';
  END IF;

  -- Reject query-materialized or PII-blocked page ledger rows.
  IF EXISTS (
    SELECT 1
    FROM public.document_page_states ps
    WHERE ps.document_id = NEW.document_id
      AND ps.page_number = NEW.page_number
      AND (ps.materialized_by = 'query' OR ps.state = 'blocked-pii')
  ) THEN
    RAISE EXCEPTION 'candidate cannot reference a query-materialized or PII-blocked page'
      USING ERRCODE = '23514';
  END IF;

  -- Verify stored document PII metadata clears this exact page (fail closed on malformed JSON).
  IF NOT public.docslurp_doc_pii_page_clear(
    target_row.doc_status,
    target_row.doc_metadata,
    target_row.doc_indexing_mode,
    NEW.page_number
  ) THEN
    RAISE EXCEPTION 'candidate page is not cleared by document PII metadata'
      USING ERRCODE = '23514';
  END IF;

  -- Deferred-map proof is permitted ONLY for deferred indexing modes with an actual map row,
  -- non-query page ledger state, and affirmative deferred scan metadata under withholding policies.
  IF proof_mode = 'deferred-map' THEN
    IF coalesce(target_row.doc_indexing_mode, 'full') = 'full' THEN
      RAISE EXCEPTION 'deferred-map candidate proof is not permitted for full-index documents'
        USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.document_maps m
      WHERE m.document_id = NEW.document_id
        AND m.run_id = NEW.run_id
    ) OR NOT EXISTS (
      SELECT 1
      FROM public.document_page_states ps
      WHERE ps.document_id = NEW.document_id
        AND ps.page_number = NEW.page_number
        AND ps.state IN ('parsed', 'indexed')
        AND coalesce(ps.materialized_by, 'ingest') <> 'query'
    ) THEN
      RAISE EXCEPTION 'deferred-map candidate proof requires a persisted document map and non-query parsed/indexed page state'
        USING ERRCODE = '23514';
    END IF;
    IF coalesce(target_row.run_pipeline->'piiPolicy'->>'action', 'block_document') <> 'flag_for_review'
       AND (target_row.run_pipeline->'piiPolicy'->'patterns') IS DISTINCT FROM '[]'::jsonb THEN
      IF jsonb_typeof(target_row.doc_metadata) IS DISTINCT FROM 'object'
         OR jsonb_typeof(target_row.doc_metadata->'pii') IS DISTINCT FROM 'object'
         OR (
           (target_row.doc_metadata->'pii'->'scanComplete') IS DISTINCT FROM 'true'::jsonb
           AND NOT (
             (target_row.doc_metadata->'pii'->'scanPending') = 'true'::jsonb
             AND jsonb_typeof(target_row.doc_metadata->'pii'->'scannedPages') = 'array'
             AND EXISTS (
               SELECT 1
               FROM jsonb_array_elements(target_row.doc_metadata->'pii'->'scannedPages') AS elem
               WHERE jsonb_typeof(elem) = 'number'
                 AND elem::text ~ '^[1-9][0-9]{0,8}$'
                 AND (elem::text)::integer = NEW.page_number
             )
           )
         ) THEN
        RAISE EXCEPTION 'deferred-map candidate proof under withholding policy requires affirmative scanned page metadata'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  -- For full-scan PII proof, verify completed clean pii-detect stage, document pii_epoch,
  -- page-level withholding consistency, and in-flight page-index pii_basis.
  IF proof_mode = 'pii-detect' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.document_run_stage_states s
      WHERE s.run_id = NEW.run_id
        AND s.document_id = NEW.document_id
        AND s.stage_name = 'pii-detect'
        AND s.status = 'completed'
        AND s.attempt_token = proof_token
        AND coalesce(target_row.doc_pii_epoch, '') = proof_token
        AND s.stats->'blocked' = 'false'::jsonb
        AND s.stats->'redacted' = 'false'::jsonb
        AND s.stats->'reviewRequired' = 'false'::jsonb
        AND (
          s.stats->>'withholding' = 'none'
          OR (
            s.stats->>'withholding' = 'pages'
            AND jsonb_typeof(target_row.doc_metadata) = 'object'
            AND jsonb_typeof(target_row.doc_metadata->'pii') = 'object'
            AND target_row.doc_metadata->'pii'->>'scope' = 'pages'
            AND jsonb_typeof(s.stats->'withheldPages') = 'array'
            AND jsonb_array_length(s.stats->'withheldPages') > 0
            AND NOT EXISTS (
              SELECT 1
              FROM jsonb_array_elements(s.stats->'withheldPages') AS wp
              WHERE jsonb_typeof(wp) IS DISTINCT FROM 'number'
                 OR wp::text !~ '^[1-9][0-9]{0,8}$'
                 OR (wp::text)::integer = NEW.page_number
            )
          )
        )
    ) THEN
      RAISE EXCEPTION 'candidate pii-detect proof must match completed clean pii-detect stage and document pii_epoch'
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.document_run_stage_states pi
      WHERE pi.run_id = NEW.run_id
        AND pi.document_id = NEW.document_id
        AND pi.stage_name = 'page-index'
        AND (
          pi.status IN ('processing', 'failed', 'skipped')
          OR (pi.status = 'queued' AND (pi.attempts > 0 OR pi.attempt_token IS NOT NULL OR pi.pii_basis IS NOT NULL))
        )
        AND pi.pii_basis IS DISTINCT FROM proof_token
    ) THEN
      RAISE EXCEPTION 'in-flight page-index pii_basis must match candidate pii-detect scanToken'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Ephemeral scheduling ineligibility (e.g. pause_requested, brief settled concurrently,
  -- unenrolled, terminal run, or document blocked/superseded) silently skips the optional candidate
  -- without aborting the enclosing page write transaction (closes R34-ADV-2).
  IF parent_row.enrolled IS NOT TRUE
     OR parent_row.work_status IN ('withdrawn', 'settled')
     OR target_row.run_control_state IS NOT NULL
     OR target_row.run_status NOT IN ('queued', 'processing')
     OR target_row.doc_superseded_at IS NOT NULL
     OR target_row.doc_purged_at IS NOT NULL
     OR target_row.doc_source_blocked = true
     OR target_row.doc_status IN ('failed', 'cancelled', 'pii_blocked') THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_project_run_brief_candidate_integrity'
      AND tgrelid = 'public.project_run_brief_candidates'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_project_run_brief_candidate_integrity
      BEFORE INSERT ON public.project_run_brief_candidates
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_project_run_brief_candidate_integrity();
  END IF;
END;
$$;
--> statement-breakpoint
-- Prevent in-place forging of `document_run_stage_states.pii_basis` on an already running stage
-- attempt, and require any non-null `pii_basis` to match the completed `pii-detect` epoch for
-- `(run_id, document_id)` (either `<epoch>` or `'pre:' || <epoch>`).
CREATE OR REPLACE FUNCTION public.enforce_stage_state_pii_basis_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  cur_epoch text;
  is_table_owner boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.attempts < OLD.attempts
       OR (OLD.attempt_token IS NOT NULL AND NEW.attempt_token IS NULL) THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.document_run_stage_states'::regclass;
      IF NOT coalesce(is_table_owner, false) THEN
        RAISE EXCEPTION 'runtime role cannot regress document_run_stage_states.attempts or clear attempt_token'
          USING ERRCODE = '23514';
      END IF;
    END IF;

    -- Freeze `stats` in place on already-completed `pii-detect` stage rows for worker roles so a
    -- compromised worker cannot stamp `stats.firstPass` onto an ordinary completed checkpoint.
    IF OLD.stage_name = 'pii-detect'
       AND OLD.status = 'completed'
       AND NEW.status = 'completed'
       AND NEW.stats IS DISTINCT FROM OLD.stats THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.document_run_stage_states'::regclass;
      IF NOT coalesce(is_table_owner, false)
         AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
        RAISE EXCEPTION 'worker role cannot mutate stats on a completed pii-detect stage state'
          USING ERRCODE = '55000';
      END IF;
    END IF;

    -- Allow worker roles to reopen an already-completed `pii-detect` stage ONLY for a fenced
    -- changed-Markdown rescan during active ingestion (active run with `piiPolicy.enabled = true`,
    -- strictly higher attempt count, fresh non-null `attempt_token`, and either an in-flight
    -- non-terminal/non-blocked document OR a provisional `stats.firstPass` checkpoint on a
    -- first-pass-completed document whose Markdown was replaced during the active run).
    IF OLD.stage_name = 'pii-detect'
       AND OLD.status = 'completed'
       AND NEW.status IS DISTINCT FROM 'completed' THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.document_run_stage_states'::regclass;
      IF NOT coalesce(is_table_owner, false)
         AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
         AND NOT (
           NEW.status = 'processing'
           AND NEW.attempts > OLD.attempts
           AND NEW.attempt_token IS NOT NULL
           AND NEW.attempt_token IS DISTINCT FROM OLD.attempt_token
           AND EXISTS (
             SELECT 1
             FROM public.project_runs pr
             JOIN public.documents d
               ON d.id = NEW.document_id
              AND d.run_id = pr.id
             WHERE pr.id = NEW.run_id
               AND pr.status IN ('queued', 'processing')
               AND (pr.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
               AND (
                 coalesce(d.status, '') NOT IN ('completed', 'pii_blocked', 'failed', 'cancelled')
                 OR (
                   d.status = 'completed'
                   AND OLD.stats ? 'firstPass'
                   AND jsonb_typeof(OLD.stats->'firstPass') = 'object'
                 )
               )
           )
         ) THEN
        RAISE EXCEPTION 'worker role cannot reopen a completed pii-detect stage state'
          USING ERRCODE = '55000';
      END IF;
    END IF;

    IF NEW.pii_basis IS DISTINCT FROM OLD.pii_basis THEN
      IF NEW.attempts <= OLD.attempts
         OR (OLD.attempt_token IS NOT NULL AND (NEW.attempt_token IS NULL OR NEW.attempt_token IS NOT DISTINCT FROM OLD.attempt_token)) THEN
        RAISE EXCEPTION 'cannot mutate document_run_stage_states.pii_basis in place without starting a new stage attempt'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  -- Guard worker stamping of `stats.firstPass` on `pii-detect` (prevents forging provisional first-pass
  -- markers on non-first-pass runs, deferred-mode documents, or already-completed/terminal documents).
  IF NEW.stage_name = 'pii-detect'
     AND (NEW.stats ? 'firstPass')
     AND (TG_OP = 'INSERT' OR NOT (OLD.stats ? 'firstPass')) THEN
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.document_run_stage_states'::regclass;
    IF NOT coalesce(is_table_owner, false)
       AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT')
       AND NOT EXISTS (
         SELECT 1
         FROM public.project_runs pr
         JOIN public.documents d
           ON d.id = NEW.document_id
          AND d.run_id = pr.id
         WHERE pr.id = NEW.run_id
           AND pr.status IN ('queued', 'processing')
           AND (pr.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
           AND coalesce(pr.pipeline->>'firstPass', 'on') <> 'off'
           AND d.indexing_mode = 'full'
           AND coalesce(d.status, '') NOT IN ('completed', 'pii_blocked', 'failed', 'cancelled')
       ) THEN
      RAISE EXCEPTION 'worker role cannot stamp stats.firstPass on pii-detect outside an active first-pass full-mode ingestion'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  -- Prevent worker roles from directly inserting a `completed` `pii-detect` row or starting/inserting
  -- any `pii-detect` stage row outside an active PII-enabled run on an eligible document.
  -- Supports both initial reopen and retry of an interrupted provisional `stats.firstPass` rescan
  -- (`ex.status IN ('completed', 'processing', 'failed')` with `stats.firstPass` object).
  IF NEW.stage_name = 'pii-detect'
     AND (
       TG_OP = 'INSERT'
       OR (
         NEW.status = 'processing'
         AND (OLD.stage_name IS DISTINCT FROM 'pii-detect' OR OLD.status IS DISTINCT FROM 'processing')
       )
     ) THEN
    IF is_table_owner IS NULL THEN
      SELECT current_user = r.rolname
        INTO is_table_owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
      WHERE c.oid = 'public.document_run_stage_states'::regclass;
    END IF;
    IF NOT coalesce(is_table_owner, false)
       AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
      IF TG_OP = 'INSERT' AND NEW.status = 'completed' THEN
        RAISE EXCEPTION 'worker role cannot directly insert a completed pii-detect stage state'
          USING ERRCODE = '55000';
      END IF;
      IF NOT EXISTS (
        SELECT 1
        FROM public.project_runs pr
        JOIN public.documents d
          ON d.id = NEW.document_id
         AND d.run_id = pr.id
        WHERE pr.id = NEW.run_id
          AND pr.status IN ('queued', 'processing')
          AND (pr.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
          AND (
            coalesce(d.status, '') NOT IN ('completed', 'pii_blocked', 'failed', 'cancelled')
            OR (
              d.status = 'completed'
              AND (
                (
                  TG_OP = 'UPDATE'
                  AND OLD.stage_name = 'pii-detect'
                  AND OLD.status IN ('completed', 'processing', 'failed')
                  AND OLD.stats ? 'firstPass'
                  AND jsonb_typeof(OLD.stats->'firstPass') = 'object'
                )
                OR (
                  TG_OP = 'INSERT'
                  AND EXISTS (
                    SELECT 1
                    FROM public.document_run_stage_states ex
                    WHERE ex.run_id = NEW.run_id
                      AND ex.document_id = NEW.document_id
                      AND ex.stage_name = 'pii-detect'
                      AND ex.status IN ('completed', 'processing', 'failed')
                      AND ex.stats ? 'firstPass'
                      AND jsonb_typeof(ex.stats->'firstPass') = 'object'
                  )
                )
              )
            )
          )
      ) THEN
        RAISE EXCEPTION 'worker role cannot set processing pii-detect stage state outside an active PII-enabled run on an eligible document'
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;

  IF NEW.pii_basis IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.pii_basis IS DISTINCT FROM OLD.pii_basis) THEN
    SELECT coalesce(p.attempt_token, '')
      INTO cur_epoch
    FROM public.document_run_stage_states p
    WHERE p.run_id = NEW.run_id
      AND p.document_id = NEW.document_id
      AND p.stage_name = 'pii-detect'
      AND p.status = 'completed';

    IF NOT FOUND OR (NEW.pii_basis <> cur_epoch AND NEW.pii_basis <> ('pre:' || cur_epoch)) THEN
      RAISE EXCEPTION 'document_run_stage_states.pii_basis must match completed pii-detect epoch'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_stage_state_pii_basis_integrity'
      AND tgrelid = 'public.document_run_stage_states'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_stage_state_pii_basis_integrity
      BEFORE INSERT OR UPDATE ON public.document_run_stage_states
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_stage_state_pii_basis_integrity();
  END IF;
END;
$$;
--> statement-breakpoint
-- Prevent worker roles from directly deleting `pii-detect` stage state rows (cascade deletes
-- from document/run retention run at `pg_trigger_depth() > 1` and remain permitted; direct worker
-- deletes of non-PII rows such as `extract-markdown` in resume-runner remain permitted).
CREATE OR REPLACE FUNCTION public.enforce_stage_state_worker_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  IF OLD.stage_name = 'pii-detect' AND pg_trigger_depth() <= 1 THEN
    SELECT current_user = r.rolname
      INTO is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE c.oid = 'public.document_run_stage_states'::regclass;
    IF NOT coalesce(is_table_owner, false)
       AND NOT has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
      RAISE EXCEPTION 'worker role cannot delete pii-detect stage state rows'
        USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger
    WHERE tgname = 'trg_enforce_stage_state_worker_delete_guard'
      AND tgrelid = 'public.document_run_stage_states'::regclass
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_enforce_stage_state_worker_delete_guard
      BEFORE DELETE ON public.document_run_stage_states
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_stage_state_worker_delete_guard();
  END IF;
END;
$$;
--> statement-breakpoint
-- Protect `document_summary_trees` from compromised-worker tampering (status flips, fake
-- `pii-withheld`/`corrected` stamps, arbitrary `build_generation` jumps, or live-tree deletes)
-- while preserving all legitimate worker operations (`writeSummaryTreeState`, `touchSummaryTreeBuild`,
-- `withdrawSummaryTreeForPii`, `skipSummaryTree`, `removeDocumentSummaryTree`, and retention purge).
CREATE OR REPLACE FUNCTION public.enforce_document_summary_trees_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
  pii_withdrawal_allowed boolean;
  build_authorized boolean;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.document_summary_trees'::regclass;

  IF coalesce(is_table_owner, false)
     OR has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.documents d
      WHERE d.id = NEW.document_id
        AND d.org_id = NEW.org_id
        AND d.project_id = NEW.project_id
        AND d.run_id IS NOT DISTINCT FROM NEW.run_id
    ) THEN
      RAISE EXCEPTION 'worker role document_summary_trees insert must match owning document org_id, project_id, and run_id'
        USING ERRCODE = '55000';
    END IF;
    -- Permit `INSERT ... ON CONFLICT (document_id) DO UPDATE` publishing `ready` when a row already
    -- exists (`BEFORE UPDATE` enforces `OLD.status = 'building'`), while rejecting brand-new direct
    -- `ready` inserts (closes Architect R32 #1 for both HEAD and N-1 `writeSummaryTreeState`).
    IF NEW.status IS NOT DISTINCT FROM 'ready'
       AND NOT EXISTS (
         SELECT 1
         FROM public.document_summary_trees existing
         WHERE existing.document_id = NEW.document_id
       ) THEN
      RAISE EXCEPTION 'worker role cannot insert document_summary_trees directly in ready status'
        USING ERRCODE = '55000';
    END IF;
    IF coalesce(NEW.build_generation, -1) NOT IN (0, 1) THEN
      RAISE EXCEPTION 'worker role cannot insert document_summary_trees with arbitrary build_generation'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.skip_reason IS NOT DISTINCT FROM 'corrected' THEN
      RAISE EXCEPTION 'worker role cannot stamp document_summary_trees.skip_reason = corrected'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.status IS NOT DISTINCT FROM 'building' THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.documents d
        JOIN public.project_runs pr
          ON pr.id = d.run_id
         AND pr.org_id = NEW.org_id
         AND pr.project_id = NEW.project_id
        WHERE d.id = NEW.document_id
          AND pr.status IN ('queued', 'processing')
      )
      OR EXISTS (
        SELECT 1
        FROM public.summary_tree_jobs j
        WHERE j.project_id = NEW.project_id
          AND j.org_id = NEW.org_id
          -- Keep the broader predicate so PostgreSQL always matches partial index `summary_tree_jobs_one_active_per_project`.
          AND j.status IN ('queued', 'running', 'blocked')
          AND j.status IN ('queued', 'running')
      ) INTO build_authorized;
      IF NOT coalesce(build_authorized, false) THEN
        RAISE EXCEPTION 'worker role cannot start a summary tree build without an active owning run or active summary_tree_jobs row'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    IF NEW.error IS NOT DISTINCT FROM 'pii-withheld' THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.documents d
        LEFT JOIN public.project_runs r ON r.id = d.run_id
        WHERE d.id = NEW.document_id
          AND (
            d.status IS NOT DISTINCT FROM 'pii_blocked'
            OR (d.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
            OR (d.metadata->'pii'->'redacted') IS NOT DISTINCT FROM 'true'::jsonb
            OR coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(d.metadata->'pii'->'withheldArtifactUris') = 'array' THEN d.metadata->'pii'->'withheldArtifactUris' ELSE '[]'::jsonb END), 0) > 0
            OR EXISTS (SELECT 1 FROM public.pii_detections pd WHERE pd.document_id = d.id AND pd.redacted)
            OR (
              r.id IS NOT NULL
              AND r.status IN ('queued', 'processing')
              AND (r.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
              AND EXISTS (
                SELECT 1
                FROM public.document_run_stage_states s
                WHERE s.run_id = r.id
                  AND s.document_id = d.id
                  AND s.stage_name = 'pii-detect'
                  AND s.status = 'processing'
              )
            )
          )
      ) INTO pii_withdrawal_allowed;
      IF NOT coalesce(pii_withdrawal_allowed, false) THEN
        RAISE EXCEPTION 'worker role cannot stamp document_summary_trees.error = pii-withheld without an active PII scan or PII withholding'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.document_id IS DISTINCT FROM OLD.document_id
       OR NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR (
         NEW.run_id IS DISTINCT FROM OLD.run_id
         AND NOT (
           OLD.run_id IS NULL
           AND EXISTS (
             SELECT 1
             FROM public.documents d
             WHERE d.id = OLD.document_id
               AND d.org_id = OLD.org_id
               AND d.project_id = OLD.project_id
               AND d.run_id IS NOT DISTINCT FROM NEW.run_id
           )
         )
       ) THEN
      RAISE EXCEPTION 'worker role cannot mutate document_summary_trees identity or tenant scope columns'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.status IS NOT DISTINCT FROM 'ready'
       AND OLD.status IS DISTINCT FROM 'ready'
       AND OLD.status IS DISTINCT FROM 'building' THEN
      RAISE EXCEPTION 'worker role can only transition document_summary_trees to ready from building'
        USING ERRCODE = '55000';
    END IF;
    -- Freeze live `ready` trees against in-place substantive mutation (`1h`).
    IF OLD.status IS NOT DISTINCT FROM 'ready'
       AND NEW.status IS NOT DISTINCT FROM 'ready'
       AND (
         NEW.root_node_id IS DISTINCT FROM OLD.root_node_id
         OR NEW.node_count IS DISTINCT FROM OLD.node_count
         OR NEW.level_count IS DISTINCT FROM OLD.level_count
         OR NEW.leaf_count IS DISTINCT FROM OLD.leaf_count
         OR NEW.built_at IS DISTINCT FROM OLD.built_at
         OR NEW.embedding_model IS DISTINCT FROM OLD.embedding_model
         OR NEW.dimension IS DISTINCT FROM OLD.dimension
         OR NEW.config_hash IS DISTINCT FROM OLD.config_hash
         OR NEW.error IS DISTINCT FROM OLD.error
         OR NEW.skip_reason IS DISTINCT FROM OLD.skip_reason
         OR NEW.build_owner IS DISTINCT FROM OLD.build_owner
         OR NEW.tree_key_version IS DISTINCT FROM OLD.tree_key_version
       )
       AND EXISTS (
         SELECT 1
         FROM public.documents d
         WHERE d.id = OLD.document_id
           AND d.superseded_at IS NULL
           AND d.purged_at IS NULL
           AND d.archived_at IS NULL
       ) THEN
      RAISE EXCEPTION 'worker role cannot mutate fields of a live ready document_summary_trees row in place'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.build_generation IS NULL
       OR NEW.build_generation < OLD.build_generation
       OR (
         NEW.build_generation > OLD.build_generation
         AND NOT (
           NEW.build_generation = OLD.build_generation + 1
           AND NEW.status IS NOT DISTINCT FROM 'building'
           AND NEW.build_owner IS NOT NULL
         )
       ) THEN
      RAISE EXCEPTION 'worker role can only advance document_summary_trees.build_generation by 1 when starting a build'
        USING ERRCODE = '55000';
    END IF;
    IF (NEW.status IS NOT DISTINCT FROM 'building' AND OLD.status IS DISTINCT FROM 'building')
       OR (NEW.status IS NOT DISTINCT FROM 'skipped' AND OLD.status IS DISTINCT FROM 'skipped')
       OR NEW.build_generation > OLD.build_generation THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.documents d
        JOIN public.project_runs pr
          ON pr.id = d.run_id
         AND pr.org_id = OLD.org_id
         AND pr.project_id = OLD.project_id
        WHERE d.id = OLD.document_id
          AND pr.status IN ('queued', 'processing')
      )
      OR EXISTS (
        SELECT 1
        FROM public.summary_tree_jobs j
        WHERE j.project_id = OLD.project_id
          AND j.org_id = OLD.org_id
          -- Keep the broader predicate so PostgreSQL always matches partial index `summary_tree_jobs_one_active_per_project`.
          AND j.status IN ('queued', 'running', 'blocked')
          AND j.status IN ('queued', 'running')
      ) INTO build_authorized;
      IF NOT coalesce(build_authorized, false) THEN
        RAISE EXCEPTION 'worker role cannot start a summary tree build or skip transition without an active owning run or active summary_tree_jobs row'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    IF NEW.skip_reason IS NOT DISTINCT FROM 'corrected' AND OLD.skip_reason IS DISTINCT FROM 'corrected' THEN
      RAISE EXCEPTION 'worker role cannot stamp document_summary_trees.skip_reason = corrected'
        USING ERRCODE = '55000';
    END IF;
    -- Guard `error = 'rows-removed'` from ANY prior status (closes 1g-1 & 1g-2), while preserving
    -- cleanup of abandoned `building` or generic unfinished `partial` trees (`summary-tree-purge.test.ts`).
    IF NEW.error IS NOT DISTINCT FROM 'rows-removed' AND OLD.error IS DISTINCT FROM 'rows-removed' THEN
      IF NOT (
        EXISTS (
          SELECT 1
          FROM public.storage_cleanup_queue q
          WHERE q.kind = 'summary_tree_document'
            AND q.target = OLD.org_id || '|' || OLD.project_id || '|' || OLD.document_id
            AND (
              NOT (q.payload ? 'generation')
              OR jsonb_typeof(q.payload->'generation') <> 'number'
              OR (q.payload->>'generation') !~ '^[0-9]{1,18}$'
              OR (q.payload->>'generation')::bigint >= OLD.build_generation
              OR (
                OLD.status IS NOT DISTINCT FROM 'building'
                AND OLD.updated_at <= now() - interval '10 minutes'
              )
              OR (
                OLD.status IS NOT DISTINCT FROM 'partial'
                AND coalesce(OLD.error, '') NOT IN ('leaf-vectors-unusable', 'embedding-space-mismatch', 'node-cap')
              )
            )
        )
        OR NOT EXISTS (
          SELECT 1
          FROM public.documents d
          WHERE d.id = OLD.document_id
            AND d.superseded_at IS NULL
            AND d.purged_at IS NULL
            AND d.archived_at IS NULL
        )
      ) THEN
        RAISE EXCEPTION 'worker role cannot stamp document_summary_trees.error = rows-removed without a qualifying summary_tree_document cleanup row'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    -- Protect pre-build `partial` (`leaf-vectors-unusable`, `embedding-space-mismatch`, `node-cap`)
    -- from unauthorized error clearing/rewriting into generic `partial` on an idle run.
    IF OLD.status IS NOT DISTINCT FROM 'partial'
       AND coalesce(OLD.error, '') IN ('leaf-vectors-unusable', 'embedding-space-mismatch', 'node-cap')
       AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.error IS DISTINCT FROM OLD.error) THEN
      IF NOT (
        NEW.status IS NOT DISTINCT FROM 'building'
        OR NEW.status IS NOT DISTINCT FROM 'skipped'
        OR NEW.error IS NOT DISTINCT FROM 'pii-withheld'
        OR NEW.error IS NOT DISTINCT FROM 'rows-removed'
        OR (
          NEW.status IS NOT DISTINCT FROM 'partial'
          AND coalesce(NEW.error, '') IN ('leaf-vectors-unusable', 'embedding-space-mismatch', 'node-cap')
          AND (
            EXISTS (
              SELECT 1
              FROM public.documents d
              JOIN public.project_runs pr
                ON pr.id = d.run_id
               AND pr.org_id = OLD.org_id
               AND pr.project_id = OLD.project_id
              WHERE d.id = OLD.document_id
                AND pr.status IN ('queued', 'processing')
            )
            OR EXISTS (
              SELECT 1
              FROM public.summary_tree_jobs j
              WHERE j.project_id = OLD.project_id
                AND j.org_id = OLD.org_id
                AND j.status IN ('queued', 'running', 'blocked')
                AND j.status IN ('queued', 'running')
            )
          )
        )
        OR NOT EXISTS (
          SELECT 1
          FROM public.documents d
          WHERE d.id = OLD.document_id
            AND d.superseded_at IS NULL
            AND d.purged_at IS NULL
            AND d.archived_at IS NULL
        )
      ) THEN
        RAISE EXCEPTION 'worker role cannot clear or rewrite a pre-build partial document_summary_trees row without an authorized rebuild, PII withdrawal, or cleanup'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    IF NEW.error IS NOT DISTINCT FROM 'pii-withheld' AND OLD.error IS DISTINCT FROM 'pii-withheld' THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.documents d
        LEFT JOIN public.project_runs r ON r.id = d.run_id
        WHERE d.id = OLD.document_id
          AND (
            d.status IS NOT DISTINCT FROM 'pii_blocked'
            OR (d.metadata->'pii'->'blocked') IS NOT DISTINCT FROM 'true'::jsonb
            OR (d.metadata->'pii'->'redacted') IS NOT DISTINCT FROM 'true'::jsonb
            OR coalesce(jsonb_array_length(CASE WHEN jsonb_typeof(d.metadata->'pii'->'withheldArtifactUris') = 'array' THEN d.metadata->'pii'->'withheldArtifactUris' ELSE '[]'::jsonb END), 0) > 0
            OR EXISTS (SELECT 1 FROM public.pii_detections pd WHERE pd.document_id = d.id AND pd.redacted)
            OR (
              r.id IS NOT NULL
              AND r.status IN ('queued', 'processing')
              AND (r.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
              AND EXISTS (
                SELECT 1
                FROM public.document_run_stage_states s
                WHERE s.run_id = r.id
                  AND s.document_id = d.id
                  AND s.stage_name = 'pii-detect'
                  AND s.status = 'processing'
              )
            )
          )
      ) INTO pii_withdrawal_allowed;
      IF NOT coalesce(pii_withdrawal_allowed, false) THEN
        RAISE EXCEPTION 'worker role cannot stamp document_summary_trees.error = pii-withheld without an active PII scan or PII withholding'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    IF OLD.status IS NOT DISTINCT FROM 'ready' AND NEW.status IS DISTINCT FROM 'ready' THEN
      IF NOT (
        (
          NEW.status IS NOT DISTINCT FROM 'building'
          AND NEW.build_owner IS NOT NULL
          AND NEW.build_generation = OLD.build_generation + 1
          AND coalesce(build_authorized, false)
        )
        OR (
          NEW.status IS NOT DISTINCT FROM 'partial'
          AND NEW.build_generation = OLD.build_generation
          AND coalesce(NEW.error, '') IN ('leaf-vectors-unusable', 'embedding-space-mismatch', 'node-cap')
          AND (
            EXISTS (
              SELECT 1
              FROM public.documents d
              JOIN public.project_runs pr
                ON pr.id = d.run_id
               AND pr.org_id = OLD.org_id
               AND pr.project_id = OLD.project_id
              WHERE d.id = OLD.document_id
                AND pr.status IN ('queued', 'processing')
            )
            OR EXISTS (
              SELECT 1
              FROM public.summary_tree_jobs j
              WHERE j.project_id = OLD.project_id
                AND j.org_id = OLD.org_id
                -- Keep the broader predicate so PostgreSQL always matches partial index `summary_tree_jobs_one_active_per_project`.
                AND j.status IN ('queued', 'running', 'blocked')
                AND j.status IN ('queued', 'running')
            )
          )
        )
        OR (NEW.status IS NOT DISTINCT FROM 'partial' AND NEW.error IS NOT DISTINCT FROM 'pii-withheld')
        OR (
          NEW.status IS NOT DISTINCT FROM 'partial'
          AND NEW.error IS NOT DISTINCT FROM 'rows-removed'
          AND EXISTS (
            SELECT 1
            FROM public.storage_cleanup_queue q
            WHERE q.kind = 'summary_tree_document'
              AND q.target = OLD.org_id || '|' || OLD.project_id || '|' || OLD.document_id
              AND (
                NOT (q.payload ? 'generation')
                OR jsonb_typeof(q.payload->'generation') <> 'number'
                OR (q.payload->>'generation') !~ '^[0-9]{1,18}$'
                OR (q.payload->>'generation')::bigint >= OLD.build_generation
              )
          )
        )
        OR NOT EXISTS (
          SELECT 1
          FROM public.documents d
          WHERE d.id = OLD.document_id
            AND d.superseded_at IS NULL
            AND d.purged_at IS NULL
            AND d.archived_at IS NULL
        )
      ) THEN
        RAISE EXCEPTION 'worker role cannot downgrade a live ready document_summary_trees row without an authorized rebuild, PII withdrawal, or cleanup'
          USING ERRCODE = '55000';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'DELETE' (direct worker delete, pg_trigger_depth() <= 1):
  -- Permitted only when the document is absent/retired or its owning run is terminal and past `artifact_retention_days`.
  IF EXISTS (
    SELECT 1
    FROM public.documents d
    LEFT JOIN public.project_runs r ON r.id = d.run_id
    LEFT JOIN public.projects p ON p.id = coalesce(r.project_id, d.project_id)
    WHERE d.id = OLD.document_id
      AND d.superseded_at IS NULL
      AND d.purged_at IS NULL
      AND d.archived_at IS NULL
      AND NOT (
        r.id IS NOT NULL
        AND r.status IN ('completed', 'failed', 'cancelled')
        AND p.artifact_retention_days IS NOT NULL
        AND r.created_at < now() - make_interval(days => p.artifact_retention_days)
      )
  ) THEN
    RAISE EXCEPTION 'worker role cannot directly delete document_summary_trees for a live non-expired document'
      USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger
    WHERE tgname = 'trg_enforce_document_summary_trees_worker_guard'
      AND tgrelid = 'public.document_summary_trees'::regclass
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_enforce_document_summary_trees_worker_guard
      BEFORE INSERT OR UPDATE OR DELETE ON public.document_summary_trees
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_document_summary_trees_worker_guard();
  END IF;
END;
$$;
--> statement-breakpoint
-- Protect `document_summary_tree_nodes` from worker tampering on INSERT, UPDATE, and DELETE
-- (closes 3G-5, 3H-1a, and 3H-4).
CREATE OR REPLACE FUNCTION public.enforce_summary_tree_nodes_worker_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.document_summary_tree_nodes'::regclass;

  IF coalesce(is_table_owner, false)
     OR has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.document_summary_trees t
      WHERE t.document_id = NEW.document_id
        AND t.org_id = NEW.org_id
        AND t.project_id = NEW.project_id
        AND t.run_id IS NOT DISTINCT FROM NEW.run_id
        AND t.status IS NOT DISTINCT FROM 'building'
    ) THEN
      RAISE EXCEPTION 'worker role can only insert document_summary_tree_nodes for a matching building summary tree'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.document_id IS DISTINCT FROM OLD.document_id
       OR NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.run_id IS DISTINCT FROM OLD.run_id THEN
      RAISE EXCEPTION 'worker role cannot mutate document_summary_tree_nodes identity or tenant scope columns'
        USING ERRCODE = '55000';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.document_summary_trees t
      WHERE t.document_id = OLD.document_id
        AND t.org_id = OLD.org_id
        AND t.project_id = OLD.project_id
        AND t.status IS NOT DISTINCT FROM 'building'
    ) THEN
      RAISE EXCEPTION 'worker role can only update document_summary_tree_nodes while the owning summary tree is building'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'DELETE': forbid deleting nodes of any live non-expired document unless the tree is
  -- actively building, explicitly withdrawn/removed/corrected, or backed by a qualifying cleanup row.
  IF EXISTS (
    SELECT 1
    FROM public.document_summary_trees t
    JOIN public.documents d ON d.id = t.document_id
    LEFT JOIN public.project_runs r ON r.id = d.run_id
    LEFT JOIN public.projects p ON p.id = coalesce(r.project_id, d.project_id)
    WHERE t.document_id = OLD.document_id
      AND t.status IS DISTINCT FROM 'building'
      AND NOT (t.status IS NOT DISTINCT FROM 'partial' AND coalesce(t.error, '') IN ('rows-removed', 'pii-withheld'))
      AND NOT (t.status IS NOT DISTINCT FROM 'skipped' AND t.skip_reason IS NOT DISTINCT FROM 'corrected')
      AND NOT EXISTS (
        SELECT 1
        FROM public.storage_cleanup_queue q
        WHERE q.kind = 'summary_tree_document'
          AND q.target = t.org_id || '|' || t.project_id || '|' || t.document_id
          AND (
            NOT (q.payload ? 'generation')
            OR jsonb_typeof(q.payload->'generation') <> 'number'
            OR (q.payload->>'generation') !~ '^[0-9]{1,18}$'
            OR (q.payload->>'generation')::bigint >= t.build_generation
            -- Older cleanup rows preserve only servable `ready` trees across both HEAD and N-1
            -- `removeDocumentSummaryTree`; non-ready trees allow leftover node removal when a
            -- qualifying cleanup queue entry already exists (Architect R32 #2 & R33 #3).
            OR t.status IS DISTINCT FROM 'ready'
          )
      )
      AND d.superseded_at IS NULL
      AND d.purged_at IS NULL
      AND d.archived_at IS NULL
      AND NOT (
        r.id IS NOT NULL
        AND r.status IN ('completed', 'failed', 'cancelled')
        AND p.artifact_retention_days IS NOT NULL
        AND r.created_at < now() - make_interval(days => p.artifact_retention_days)
      )
  ) THEN
    RAISE EXCEPTION 'worker role cannot directly delete document_summary_tree_nodes of a live non-building tree'
      USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_summary_tree_nodes_worker_delete_guard'
      AND tgrelid = 'public.document_summary_tree_nodes'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_summary_tree_nodes_worker_delete_guard
      BEFORE INSERT OR UPDATE OR DELETE ON public.document_summary_tree_nodes
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_summary_tree_nodes_worker_delete_guard();
  END IF;
END;
$$;
--> statement-breakpoint
-- Protect `summary_tree_jobs` from direct worker INSERT, DELETE, cross-org/budget-cap mutation,
-- or terminal-status revival (API enqueues jobs; worker only claims and advances active jobs).
CREATE OR REPLACE FUNCTION public.enforce_summary_tree_jobs_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.summary_tree_jobs'::regclass;

  IF coalesce(is_table_owner, false)
     OR has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'worker role cannot directly insert summary_tree_jobs'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'worker role cannot directly delete summary_tree_jobs'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.max_cost_cents IS DISTINCT FROM OLD.max_cost_cents
     OR NEW.documents_total IS DISTINCT FROM OLD.documents_total
     OR NEW.estimate IS DISTINCT FROM OLD.estimate
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.cancel_requested_at IS DISTINCT FROM OLD.cancel_requested_at THEN
    RAISE EXCEPTION 'worker role cannot mutate summary_tree_jobs identity, scope, budget cap, estimate, or cancellation'
      USING ERRCODE = '55000';
  END IF;

  IF NEW.cost_cents < OLD.cost_cents
     OR NEW.input_tokens < OLD.input_tokens
     OR NEW.output_tokens < OLD.output_tokens
     OR NEW.model_calls < OLD.model_calls
     OR NEW.documents_ready < OLD.documents_ready
     OR NEW.documents_skipped < OLD.documents_skipped
     OR NEW.documents_partial < OLD.documents_partial
     OR NEW.nodes_built < OLD.nodes_built THEN
    RAISE EXCEPTION 'worker role cannot decrement monotonic summary_tree_jobs spend or progress counters'
      USING ERRCODE = '55000';
  END IF;

  IF coalesce(OLD.status, '') NOT IN ('queued', 'running', 'blocked') THEN
    -- Once terminal, only late settlement of an already-reserved outstanding call is permitted.
    IF NOT (
      OLD.outstanding_calls > 0
      AND NEW.outstanding_calls < OLD.outstanding_calls
      AND NEW.status IS NOT DISTINCT FROM OLD.status
      AND NEW.error IS NOT DISTINCT FROM OLD.error
      AND NEW.documents_ready IS NOT DISTINCT FROM OLD.documents_ready
      AND NEW.documents_skipped IS NOT DISTINCT FROM OLD.documents_skipped
      AND NEW.documents_partial IS NOT DISTINCT FROM OLD.documents_partial
      AND NEW.nodes_built IS NOT DISTINCT FROM OLD.nodes_built
      AND NEW.cursor IS NOT DISTINCT FROM OLD.cursor
      AND NEW.blocked_reason IS NOT DISTINCT FROM OLD.blocked_reason
      AND NEW.resume_after IS NOT DISTINCT FROM OLD.resume_after
      AND NEW.finished_at IS NOT DISTINCT FROM OLD.finished_at
      AND NEW.started_at IS NOT DISTINCT FROM OLD.started_at
      AND NEW.last_attempt_at IS NOT DISTINCT FROM OLD.last_attempt_at
      AND NEW.parked_since IS NOT DISTINCT FROM OLD.parked_since
      AND NEW.park_count IS NOT DISTINCT FROM OLD.park_count
      AND NEW.lease_owner IS NOT DISTINCT FROM OLD.lease_owner
      AND NEW.lease_expires_at IS NOT DISTINCT FROM OLD.lease_expires_at
    ) THEN
      RAISE EXCEPTION 'worker role cannot mutate terminal summary_tree_jobs outside outstanding-call settlement'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_enforce_summary_tree_jobs_worker_guard'
      AND tgrelid = 'public.summary_tree_jobs'::regclass
  ) THEN
    CREATE TRIGGER trg_enforce_summary_tree_jobs_worker_guard
      BEFORE INSERT OR UPDATE OR DELETE ON public.summary_tree_jobs
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_summary_tree_jobs_worker_guard();
  END IF;
END;
$$;
--> statement-breakpoint
-- Protect `pii_detections` from forged worker inserts/updates/deletes outside an active `pii-detect`
-- stage on an active PII-enabled run (or retired/expired document cleanup).
CREATE OR REPLACE FUNCTION public.enforce_pii_detections_worker_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  is_table_owner boolean;
BEGIN
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  SELECT current_user = r.rolname
    INTO is_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.pii_detections'::regclass;

  IF coalesce(is_table_owner, false)
     OR has_table_privilege(current_user, 'public.project_run_brief_attempts', 'SELECT') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.document_id IS DISTINCT FROM OLD.document_id
       OR NEW.run_id IS DISTINCT FROM OLD.run_id THEN
      RAISE EXCEPTION 'worker role cannot reassign pii_detections.document_id or run_id'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.document_id IS NULL OR NEW.run_id IS NULL OR NOT EXISTS (
      SELECT 1
      FROM public.project_runs pr
      JOIN public.documents d
        ON d.id = NEW.document_id
       AND d.run_id = pr.id
      JOIN public.document_run_stage_states s
        ON s.run_id = pr.id
       AND s.document_id = d.id
       AND s.stage_name = 'pii-detect'
       AND s.status = 'processing'
      WHERE pr.id = NEW.run_id
        AND pr.status IN ('queued', 'processing')
        AND (pr.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
    ) THEN
      RAISE EXCEPTION 'worker role can only write pii_detections during an active pii-detect stage on an active PII-enabled run'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  -- TG_OP = 'DELETE' (direct worker delete, pg_trigger_depth() <= 1):
  IF NOT (
    EXISTS (
      SELECT 1
      FROM public.project_runs pr
      JOIN public.documents d
        ON d.id = OLD.document_id
       AND d.run_id = pr.id
      JOIN public.document_run_stage_states s
        ON s.run_id = pr.id
       AND s.document_id = d.id
       AND s.stage_name = 'pii-detect'
       AND s.status = 'processing'
      WHERE pr.id = OLD.run_id
        AND pr.status IN ('queued', 'processing')
        AND (pr.pipeline->'piiPolicy'->'enabled') IS NOT DISTINCT FROM 'true'::jsonb
    )
    OR NOT EXISTS (
      SELECT 1
      FROM public.documents d
      LEFT JOIN public.project_runs r ON r.id = d.run_id
      LEFT JOIN public.projects p ON p.id = coalesce(r.project_id, d.project_id)
      WHERE d.id = OLD.document_id
        AND d.superseded_at IS NULL
        AND d.purged_at IS NULL
        AND d.archived_at IS NULL
        AND NOT (
          r.id IS NOT NULL
          AND r.status IN ('completed', 'failed', 'cancelled')
          AND p.artifact_retention_days IS NOT NULL
          AND r.created_at < now() - make_interval(days => p.artifact_retention_days)
        )
    )
  ) THEN
    RAISE EXCEPTION 'worker role cannot directly delete pii_detections outside an active pii-detect stage or retired/expired cleanup'
      USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger
    WHERE tgname = 'trg_enforce_pii_detections_worker_guard'
      AND tgrelid = 'public.pii_detections'::regclass
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_enforce_pii_detections_worker_guard
      BEFORE INSERT OR UPDATE OR DELETE ON public.pii_detections
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_pii_detections_worker_guard();
  END IF;
END;
$$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS project_run_briefs_org_active_claim_idx
  ON project_run_briefs (org_id)
  WHERE work_status = 'claimed';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_due_idx
  ON project_run_briefs (next_due_at ASC, run_id ASC)
  WHERE enrolled = true AND pending_dirty = true AND work_status = 'idle';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_claimed_expiry_idx
  ON project_run_briefs (claimed_until ASC, run_id ASC)
  WHERE work_status = 'claimed';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_project_id_idx
  ON project_run_briefs (project_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_briefs_org_project_idx
  ON project_run_briefs (org_id, project_id, updated_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_candidates_unprocessed_idx
  ON project_run_brief_candidates (committed_at ASC, run_id ASC)
  WHERE processed_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_candidates_unseen_idx
  ON project_run_brief_candidates (run_id, execution_generation, candidate_seq DESC)
  WHERE evaluated_pass IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_candidates_doc_idx
  ON project_run_brief_candidates (document_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_attempts_open_idx
  ON project_run_brief_attempts (updated_at ASC, attempt_id ASC)
  WHERE status IN ('dispatched', 'ambiguous');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS project_run_brief_attempts_org_daily_idx
  ON project_run_brief_attempts (org_id, created_at DESC);
