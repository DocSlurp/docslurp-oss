-- Live runtime role grants for tables introduced in 20261230T0845_project_run_briefs.sql.
-- Live roles must work immediately at migration commit before reconcileRoleGrants runs;
-- reconciliation (server/db/roles.mjs) re-applies the identical grant matrix after migrate.
DO $$
DECLARE
  cleanup_seq text;
  candidate_seq text;
BEGIN
  REVOKE ALL ON public.purged_source_keys FROM PUBLIC;
  REVOKE ALL ON public.project_run_brief_attempts FROM PUBLIC;

  cleanup_seq := pg_catalog.pg_get_serial_sequence('public.run_artifact_cleanup_queue', 'id');
  candidate_seq := pg_catalog.pg_get_serial_sequence('public.project_run_brief_candidates', 'candidate_seq');

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_worker') THEN
    REVOKE ALL ON public.purged_source_keys FROM docslurp_worker;
    GRANT SELECT, INSERT ON public.purged_source_keys TO docslurp_worker;

    REVOKE ALL ON public.run_artifact_cleanup_queue FROM docslurp_worker;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.run_artifact_cleanup_queue TO docslurp_worker;
    IF cleanup_seq IS NOT NULL THEN
      EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE ' || cleanup_seq || ' TO docslurp_worker';
    END IF;

    REVOKE ALL ON public.project_run_briefs FROM docslurp_worker;
    GRANT SELECT (
      run_id, org_id, project_id, execution_generation, enrolled,
      work_status, pending_dirty, source_version, delivery_revision
    ) ON public.project_run_briefs TO docslurp_worker;
    GRANT UPDATE (
      pending_dirty, last_dirty_at, next_due_at, run_completed_at,
      work_status, brief, contributing_sources, scan_telemetry,
      source_version, delivery_revision, claim_token, claimed_until, updated_at
    ) ON public.project_run_briefs TO docslurp_worker;

    REVOKE ALL ON public.project_run_brief_candidates FROM docslurp_worker;
    IF candidate_seq IS NOT NULL THEN
      EXECUTE 'REVOKE ALL ON SEQUENCE ' || candidate_seq || ' FROM docslurp_worker';
    END IF;
    GRANT DELETE ON public.project_run_brief_candidates TO docslurp_worker;
    GRANT SELECT (
      run_id, execution_generation, document_id, slot, page_id
    ) ON public.project_run_brief_candidates TO docslurp_worker;
    GRANT INSERT (
      run_id, execution_generation, document_id, slot, page_id, page_number,
      text_sha256, materialization_generation, policy_fingerprint, pii_proof
    ) ON public.project_run_brief_candidates TO docslurp_worker;

    REVOKE ALL ON public.project_run_brief_attempts FROM docslurp_worker;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'docslurp_app') THEN
    REVOKE ALL ON public.purged_source_keys FROM docslurp_app;
    GRANT SELECT, INSERT ON public.purged_source_keys TO docslurp_app;

    REVOKE ALL ON public.project_run_brief_attempts FROM docslurp_app;
    GRANT SELECT, INSERT ON public.project_run_brief_attempts TO docslurp_app;
    GRANT UPDATE (status, provider_request_id, updated_at) ON public.project_run_brief_attempts TO docslurp_app;
  END IF;
END
$$;
