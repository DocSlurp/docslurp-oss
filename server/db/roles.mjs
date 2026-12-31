// Least-privilege Postgres roles (docs/self-host/database-roles.md).
//
//   owner   (docslurp)          owns every object; runs migrations (MIGRATION_DATABASE_URL)
//   app     (docslurp_app)      DML on every table, no DDL, not an owner
//   worker  (docslurp_worker)   DML only on the tables below; denied auth, credential and billing tables
//   backup  (docslurp_backup)   pg_read_all_data (granted by the superuser, see ops scripts)
//
// Runtime login roles are created outside migrations (cluster-wide CREATEROLE).
// Migration 0120 separately provisions its isolated non-login publisher, or
// requires an administrator to provision it for a restricted migration owner. `reconcileRoleGrants` runs as the owner after every migration
// (migrate.mjs) and grants only to the roles that exist, so a database without
// them behaves exactly as before. It is idempotent: the worker's table grants
// are revoked and re-granted from WORKER_TABLES each time, and the app's come
// from schema-wide grants plus default privileges for future objects.
//
// Every relation in schema public must appear in exactly one of WORKER_TABLES or
// WORKER_DENIED_TABLES; server/src/__tests__/db-roles.test.ts fails otherwise,
// so a migration cannot add a table the worker silently can or cannot use.

export const DEFAULT_DB_ROLES = Object.freeze({
  owner: "docslurp",
  app: "docslurp_app",
  worker: "docslurp_worker",
  backup: "docslurp_backup",
});

const DML = ["select", "insert", "update", "delete"];

/**
 * Relations the worker uses, with the privileges it needs and where. Column
 * lists restrict SELECT to the named columns. Rows written by triggers count:
 * most trigger functions are SECURITY INVOKER, so they run with the worker's
 * privileges (foreign-key cascades run as the table owner and need nothing).
 */
export const WORKER_TABLES = Object.freeze({
  api_key_usage: { privileges: DML, evidence: "worker/src/db/store.ts recordApiKeyPageUsage (upsert) and pruneOperationalLogs (delete); metering counters, no key material" },
  audit_log: { privileges: ["insert"], evidence: "worker/src/db/store.ts insert into audit_log" },
  billing_runtime: { privileges: ["select"], evidence: "worker/src/db/store.ts meteringEnforced" },
  chart_export_free_vm_grants: { privileges: ["select", "insert"], evidence: "worker/src/db/chart-export-free-vm-cap.ts per-document grants of the per-org free VM cap" },
  chart_export_free_vm_hours: { privileges: ["select", "insert", "update"], evidence: "worker/src/db/chart-export-free-vm-cap.ts per-org hourly free chart-export VM cap" },
  chunk_entities: { privileges: DML, evidence: "worker/src/db/store.ts graph writes; superseded-purge.ts" },
  credit_debits_pending: { privileges: DML, evidence: "worker/src/db/usage-event-store.ts enqueue_org_credit_debit / apply_pending_org_debits" },
  credit_leases: { privileges: DML, evidence: "worker/src/db/credit-lease.ts; grant_credit_lease(); project_runs lease triggers" },
  credit_ledger: { privileges: ["insert"], evidence: "apply_pending_org_debits() -> debit_org_credits() -> append_credit_ledger() (usage-event-store.ts flush)" },
  document_assets: { privileges: DML, evidence: "worker/src/db/document-asset-ledger.ts writeDocumentAssetLedger (org-scoped upsert and prune)" },
  document_chunks: { privileges: DML, evidence: "worker/src/db/store.ts chunk writes; superseded-purge.ts" },
  // Optional: a release ahead of its migration (20261217T2100) grants it once it exists, as on a rollback.
  document_artifact_refs: { optional: true, privileges: ["select"], evidence: "read by the documents delete trigger (enqueue_document_cleanup); written only by the owner's SECURITY DEFINER functions (write_run_artifacts, which worker/src/db/run-ledger.ts progress checkpoints execute, and the project_runs and document_run_stage_states triggers); rows go with their document by cascade" },
  document_cleanup_queue: { privileges: DML, evidence: "worker/src/db/superseded-purge.ts drainDocumentCleanupQueue; documents delete trigger" },
  document_exports: { privileges: ["select", "update"], evidence: "worker/src/exports/build-document-export.ts claims and finishes zip exports" },
  document_extraction_levels: { privileges: DML, evidence: "worker/src/db/document-asset-ledger.ts writeDocumentAssetLedger and listResumableDocuments" },
  document_extraction_shards: { privileges: DML, evidence: "worker/src/db/document-asset-ledger.ts writeDocumentAssetLedger (per-shard records) and listResumableDocuments" },
  document_maps: { privileges: DML, evidence: "worker/src/deferred/backfill-adoption.ts; document map stage" },
  document_page_extracts: { privileges: ["select", "insert", "update"], evidence: "worker/src/pipeline/page-extracts.ts checkpoint upsert, supersession and tag merge (org-scoped)" },
  document_page_facts: { privileges: DML, evidence: "worker/src/db/store.ts page facts" },
  document_page_renders: { privileges: DML, evidence: "packages/shared/src/worker-autoscale.ts; page render stages" },
  document_page_states: { privileges: DML, evidence: "worker/src/db/page-base-fee.ts; deferred indexing" },
  document_page_vectors: { privileges: DML, evidence: "worker/src/deferred/backfill-adoption.ts" },
  document_pages: { privileges: DML, evidence: "worker/src/db/store.ts page writes" },
  document_propositions: { privileges: DML, evidence: "worker/src/db/store.ts propositions" },
  document_run_stage_states: { privileges: DML, evidence: "worker/src/db/store.ts stage state" },
  document_summaries: { privileges: DML, evidence: "worker/src/db/store.ts summaries" },
  document_summary_tree_nodes: { privileges: DML, evidence: "worker/src/summary-tree/state-store.ts node registry; superseded-purge.ts" },
  document_summary_trees: { privileges: DML, evidence: "worker/src/summary-tree/state-store.ts per-document tree state; backfill-job.ts; superseded-purge.ts" },
  documents: { privileges: DML, evidence: "worker/src/db/store.ts and most stages" },
  embedding_reuse_refs: { privileges: DML, evidence: "worker/src/db/store.ts embedding reuse" },
  graph_jobs: { privileges: DML, evidence: "worker/src/graph/rebuild-job.ts" },
  kg_communities: { privileges: DML, evidence: "worker/src/db/store.ts graph communities" },
  kg_community_members: { privileges: DML, evidence: "worker/src/graph; superseded-purge.ts" },
  kg_document_state: { privileges: DML, evidence: "worker/src/db/store.ts graph state" },
  kg_edge_evidence: { privileges: DML, evidence: "worker/src/db/store.ts graph edges" },
  kg_edges: { privileges: DML, evidence: "worker/src/db/store.ts graph edges" },
  kg_nodes: { privileges: DML, evidence: "worker/src/graph/graph-store.ts" },
  media_reconciliation_actions: { privileges: DML, evidence: "worker/src/media/reconcile.ts" },
  media_video_admissions: { privileges: DML, evidence: "worker/src/media/journal.ts" },
  notification_deliveries: { privileges: ["select", "insert"], evidence: "worker/src/db/store.ts notification emails" },
  notification_prefs: { privileges: ["select"], evidence: "worker/src/db/store.ts run/cost emails" },
  organizations: { privileges: ["select", "update"], evidence: "worker/src/db/store.ts budget alerts; superseded-purge.ts retention_swept_at; debit_org_credits()" },
  org_quarantined_sources: { privileges: ["select", "insert", "update"], evidence: "worker/src/sandbox/source-quarantine.ts per-organization quarantine (find; insert ... on conflict do update returning; noteRefusal update); operators delete rows" },
  org_teardown_failures: { privileges: ["select", "insert"], evidence: "worker/src/sandbox/source-quarantine.ts (recordOrgFailure insert ... returning; orgFailures count); operators delete rows" },
  page_stage_states: { privileges: DML, evidence: "worker/src/db/store.ts page stage state" },
  page_work_tasks: { privileges: DML, evidence: "worker/src/db/page-task-store.ts" },
  run_terminal_receipts: { privileges: ["select", "insert"], evidence: "worker/src/db/store.ts finalizeRun reads and inserts immutable generation receipts" },
  parser_eval_results: { privileges: ["insert"], evidence: "worker/src/db/store.ts parser evaluations" },
  performance_log: { privileges: DML, evidence: "worker/src/db/store.ts perf log and pruning" },
  pii_detections: { privileges: DML, evidence: "worker/src/stages/pii-detect.ts" },
  pii_page_findings: { privileges: ["select", "insert", "delete"], evidence: "worker/src/stages/pii-detect.ts setDocumentOutcome (a rescan replaces the document's rows); operator-only, never read by tenant routes" },
  privacy_audit_log: { privileges: ["insert"], evidence: "worker/src/lib/privacy-guard.ts" },
  quarantined_sources: { privileges: ["select", "insert", "update"], evidence: "release N-1 workers until the contract migration drops it (superseded by org_quarantined_sources, 0184)" },
  remote_capacity_leases: { privileges: DML, evidence: "worker/src/media/capacity, journal.ts" },
  remote_capacity_watchdog: { privileges: DML, evidence: "worker/src/media/capacity/store.ts" },
  remote_media_jobs: { privileges: DML, evidence: "worker/src/media/journal.ts, reconcile.ts" },
  run_fast_page_image_budgets: { privileges: ["select", "insert", "update"], evidence: "worker/src/db/fast-page-image-budget.ts per-run Fast render budget" },
  run_fast_page_image_grants: { privileges: ["select", "insert"], evidence: "worker/src/db/fast-page-image-budget.ts per-document Fast render grants" },
  search_index_staleness: { privileges: DML, evidence: "worker/src/db/superseded-purge.ts DERIVED_TABLES" },
  upload_cleanup_owners: { privileges: ["select"], evidence: "worker/src/db/superseded-purge.ts original-upload ownership verification" },
  summary_tree_jobs: { privileges: DML, evidence: "worker/src/summary-tree/backfill-job.ts" },
  storage_cleanup_queue: { privileges: DML, evidence: "worker/src/db/superseded-purge.ts drainStorageCleanupQueue; project_runs trigger" },
  run_artifact_cleanup_queue: { privileges: DML, evidence: "worker/src/db/maintenance.ts purgeExpiredArtifacts; worker/src/db/superseded-purge.ts drainRunArtifactCleanupQueue (DB trigger enforces run-owned keys & immutable scope)" },
  purged_source_keys: { privileges: ["select", "insert"], evidence: "retention triggers record purged source keys durably; worker never updates or deletes" },
  upload_session_files: { privileges: ["select"], evidence: "worker/src/db/superseded-purge.ts retained source keys" },
  upload_sessions: { privileges: ["select"], evidence: "worker/src/db/superseded-purge.ts" },
  usage_attribution: { privileges: ["select"], evidence: "worker/src/db/store.ts budget alerts; page-base-fee.ts (view)" },
  usage_events: { privileges: ["select", "insert"], evidence: "worker/src/db/usage-event-store.ts (insert ... on conflict do nothing returning id, cost_cents)" },
  user: { privileges: [], columns: { select: ["id", "email"] }, evidence: "worker/src/db/store.ts notification emails (owner email only)" },
  vector_index_outbox: { privileges: DML, evidence: "worker/src/stages/lancedb-write-queue.ts" },
  figure_resume_org_days: { privileges: DML, evidence: "worker/src/figures/resume-runner.ts: per-org daily resume VM budget (select, upsert, prune); counters only" },
  geo_accepted_sources: { privileges: DML, evidence: "structured-extract accepted-source checkpoint" },
  geo_projection_generations: { optional: true, privileges: DML, evidence: "optional PostGIS accepted-source publisher" },
  geo_projection_features: { optional: true, privileges: DML, evidence: "optional PostGIS accepted-source publisher" },
  // Escalation reads are written once per call (insert ... on conflict do nothing) and read back on retry; never updated or
  // deleted by the worker: rows go with their run (ON DELETE CASCADE, as the table owner).
  ocr_escalation_reads: { privileges: ["select", "insert"], evidence: "worker/src/db/store.ts ocrEscalationReads / recordOcrEscalationRead (worker/src/ocr/hosted-reader.ts)" },
  // Page reader org daily spend: admit inserts a ticket, settle updates it, admit purges days older than yesterday.
  ocr_page_reader_org_spend: { privileges: DML, evidence: "worker/src/ocr/page-reader-budget.ts PostgresPageReaderOrgBudget (admit, settle, purge)" },
  ready_geo_projection_generations: { optional: true, privileges: ["select"], evidence: "optional PostGIS readiness" },
  vector_index_tables: { privileges: DML, evidence: "worker/src/stages LanceDB tables; superseded-purge.ts" },
  vector_indexes: { privileges: DML, evidence: "worker/src/db/store.ts vector index rows" },
  vision_admission_tickets: { privileges: ["select", "insert", "delete"], evidence: "worker/src/db/vision-attempt-store.ts (durable admission ticket: overrun owner and retention)" },
  vision_org_attempts: { privileges: DML, evidence: "worker/src/db/vision-attempt-store.ts (vision attempt guard org count); usage-event-store.ts (charged request leaves at checkpoint)" },
  vision_run_attempts: { privileges: ["select", "insert", "update"], evidence: "worker/src/db/vision-attempt-store.ts (vision attempt guard run counts)" },
  vision_route_overruns: { privileges: ["select", "insert", "delete"], evidence: "worker/src/db/vision-attempt-store.ts (per-org route overrun count, route weight correction, retention)" },
  webhook_outbox: { privileges: ["select", "insert"], evidence: "worker/src/db/store.ts enqueueWebhook (insert ... returning id)" },
  // user_id stays for this release only: N-1 workers still check subscriptions by webhooks.user_id during the rollout
  // (docs/rollout-0121-0127.md), and losing it would fail their terminal-checkpoint outbox insert. A later release drops it.
  webhooks: { privileges: [], columns: { select: ["user_id", "org_id", "active", "events"] }, evidence: "worker/src/db/store.ts enqueueWebhookEvent subscription check by organization (no url or signing secret); user_id for N-1 workers during the 0125 rollout" },
  worker_capabilities: { privileges: DML, evidence: "worker/src/db/worker-capabilities.ts" },
  worker_maintenance_leases: { privileges: DML, evidence: "worker/src/db/worker-slot-store.ts" },
  worker_slot_tokens: { privileges: DML, evidence: "worker/src/db/worker-slot-store.ts; acquire/renew/release_worker_slot()" },
  project_corpus_stats: { privileges: DML, evidence: "documents trigger apply_project_corpus_stats()" },
  project_run_briefs: {
    privileges: [],
    columns: {
      select: [
        "run_id",
        "org_id",
        "project_id",
        "execution_generation",
        "enrolled",
        "work_status",
        "pending_dirty",
        "source_version",
        "delivery_revision",
      ],
      update: [
        "pending_dirty",
        "last_dirty_at",
        "next_due_at",
        "run_completed_at",
        "work_status",
        "brief",
        "contributing_sources",
        "scan_telemetry",
        "source_version",
        "delivery_revision",
        "claim_token",
        "claimed_until",
        "updated_at",
      ],
    },
    evidence: "worker/src/db/run-brief-ledger.ts completion wake and transactional withdrawal",
  },
  project_run_brief_candidates: {
    privileges: ["delete"],
    columns: {
      select: ["run_id", "execution_generation", "document_id", "slot", "page_id"],
      insert: [
        "run_id",
        "execution_generation",
        "document_id",
        "slot",
        "page_id",
        "page_number",
        "text_sha256",
        "materialization_generation",
        "policy_fingerprint",
        "pii_proof",
      ],
    },
    grantSequences: false,
    evidence: "worker/src/db/run-brief-ledger.ts per-doc cleared candidate writes (excluding internal candidate_seq/committed_at/processed_at/evaluated_pass) and withdrawal deletes",
  },
  project_run_events: { privileges: ["select", "insert"], evidence: "worker/src/db/run-event-store.ts" },
  project_run_stage_states: { privileges: DML, evidence: "worker/src/db/store.ts run stage state" },
  project_runs: { privileges: DML, evidence: "worker/src/db/store.ts and page-task-store.ts" },
  project_secrets: { privileges: [], columns: { select: ["id", "project_id", "name", "type", "expires_at"] }, evidence: "worker/src/db/store.ts expiring-secret reminders (no encrypted_value)" },
  projects: { privileges: ["select", "update"], evidence: "worker/src/db/store.ts budget alerts; deferred/materialize-activity.ts" },
  // Read only: raised by the table owner through pricing_state_raise() (0131), never by a runtime role.
  pricing_provider_state: { privileges: ["select"], evidence: "packages/shared/src/pricing-loader.ts durableState (pricing provider, migration 0131)" },
  // Route tiers (0136): the worker reads current observations to rank vision hosts and records served latency.
  provider_endpoint_observations: { privileges: ["select", "insert"], evidence: "server/src/services/provider-observations.ts recordServedLatency (traffic rows); tier selection" },
  provider_endpoint_current: { privileges: ["select"], evidence: "server/src/services/provider-observations.ts readProviderObservations (view)" },
  compute_fleets: { privileges: ["select"], columns: { update: ["id"] }, evidence: "operator-owned caps; UPDATE(id) permits a policy row lock, while the identity trigger forbids renaming" },
  compute_allocation_reservations: { privileges: ["select", "insert", "update"], evidence: "worker/src/db/compute-fleet-store.ts durable allocation admission; SQL trigger enforces capacity" },
  compute_job_fleets: { privileges: ["select"], columns: { update: ["id"] }, evidence: "operator-owned job caps; UPDATE(id) permits a policy row lock, while the identity trigger forbids renaming" },
  compute_job_tickets: { privileges: ["select", "insert", "update", "delete"], evidence: "worker/src/db/compute-job-store.ts fleet-wide fair job admission; expired tickets are deleted" },
  compute_price_observations: { privileges: ["select"], evidence: "operator-owned compute prices; runtime lookup only" },
  compute_calibration_observations: { privileges: ["select", "insert"], evidence: "append-only operational compute measurements" },
});

/** Relations the worker must not touch, and why. */
export const WORKER_DENIED_TABLES = Object.freeze({
  account: "Better Auth credentials (password hashes, OAuth tokens)",
  admin_credit_requests: "billing administration",
  admin_stats: "admin dashboard materialized view",
  api_keys: "API key hashes and scopes",
  auth_rate_limits: "authentication budgets: per-recipient email, code checks, SSO",
  budget_alerts: "API-managed budget alert settings",
  chat_answer_evidence_spans: "chat (API only)",
  chat_message_feedback: "chat (API only)",
  chat_sessions: "chat (API only)",
  chat_operations: "first-party chat identity/session/budget metadata (API/native chat executor only)",
  chat_operation_events: "retained chat output (API/native chat executor only)",
  chat_run_dependencies: "authorized chat task discovery links (API only); ingestion publishes through document_page_states",
  realtime_revision_counters: "private numeric publication storage; only validated triggers may write",
  realtime_revisions: "aggregate dashboard revision view (API only); ingestion triggers use realtime_revision_counters",
  realtime_scope_revisions: "per-project/run dashboard revision view (API only, 0153); ingestion triggers use realtime_revision_counters",
  extracts: "extract retention, charges and deletion (API maintenance sweep only); the worker reads runs' storage_prefix",
  chat_turns: "chat (API only)",
  connector_sync_log: "connector administration (API only)",
  credit_grants: "billing: purchased and promotional credit",
  document_corrections: "API-managed review corrections",
  document_tags: "API-managed tags",
  figure_resume_proposal_uses: "single-use chat figure resume proposal tokens (API apply path only)",
  feedback_reports: "support reports filed by users (API only)",
  idempotency_cache: "API request replay cache",
  intake_request_receipts: "durable API intake replay identity and response (API only)",
  pending_monthly_capacity: "API admission capacity view (API only)",
  interactive_spend_holds: "API interactive spend admission",
  mcp_oauth_clients: "MCP OAuth credentials",
  mcp_oauth_device_attempts: "MCP OAuth credentials",
  mcp_oauth_device_codes: "MCP OAuth credentials",
  mcp_oauth_grants: "MCP OAuth credentials",
  mcp_oauth_requests: "MCP OAuth credentials",
  mcp_oauth_tokens: "MCP OAuth credentials",
  mcp_service_connections: "MCP connector credentials",
  mfa_totp_replay: "Better Auth two-factor replay guard",
  oauth_accounts: "OAuth identity links and tokens",
  org_invites: "membership invitations",
  org_memberships: "membership and roles",
  org_memberships_removed_backup: "memberships removed by 0127 (one organization per user); admin recovery only",
  organizations_removed_backup: "empty personal organizations and their empty projects deleted by 0127; admin recovery only",
  parser_eval_fixtures: "evaluation fixtures (admin)",
  passkey: "Better Auth passkey credentials",
  query_suggestions: "search (API only)",
  rateLimit: "Better Auth rate limiting",
  referral_claims: "billing: referral claims and reservations",
  referral_issuers: "billing: organization referral codes",
  schema_migrations: "legacy migration bookkeeping",
  search_eval_fixtures: "search evaluation (admin)",
  search_experiment_results: "search evaluation view (admin)",
  search_experiments: "search evaluation (admin)",
  search_session_results: "search (API only)",
  search_sessions: "search (API only)",
  search_zero_results: "search (API only)",
  session: "Better Auth sessions",
  sso_auth_requests: "SSO",
  sso_domains: "SSO",
  sso_identity_links: "SSO",
  starter_credit_claims: "billing: starter credit claims",
  starter_credit_hash_key: "billing: starter credit HMAC key",
  starter_credit_email_claims: "billing: durable starter credit claims",
  storage_meter_days: "billing: storage meter",
  stripe_credit_grant_voids: "billing: Stripe",
  stripe_webhook_events: "billing: Stripe",
  twoFactor: "Better Auth TOTP secrets and backup codes",
  user_settings: "user preferences",
  project_recommendation_seen_events: "per-user reviewed activity IDs; dashboard only",
  project_recommendation_visits: "per-user project review state; dashboard only",
  project_run_brief_attempts: "brief synthesis provider-cost accounting journal (API only)",
  auth_otp_generations: "Better Auth OTP generation digests and recipient identifiers",
  verification: "Better Auth verification tokens",
  waitlist_signups: "marketing sign-ups (PII)",
  webhook_deliveries: "webhook delivery log, sent by the API",
  worker_slot_leases: "view over worker_slot_tokens for the API",
  project_connectors: "connector credentials",
  project_invites: "membership invitations",
  project_members: "membership and roles",
  project_activity_stats: "search and chat counters (API only): written by triggers on search_sessions, chat_turns and chat_sessions, and removed by a delete trigger on projects, none of which the worker can write or delete",
  project_search_settings: "search (API only)",
  project_settings_publications: "actor-scoped settings retry receipts (API only)",
  project_slugs: "slug history (API only)",
  user_client_surfaces: "admin user directory analytics (API only)",
  user_signup_attribution: "admin user directory analytics (API only)",
});

/** `"name"` with embedded quotes doubled. */
/**
 * SECURITY DEFINER functions a runtime role may reach: the realtime revision triggers and the API's compaction call
 * (0120). Keep equal to @docslurp/shared's RUNTIME_SECURITY_DEFINER_ALLOWLIST (db-roles.test.ts checks); reconcile
 * revokes EXECUTE on every other owner definer function, and the runtime identity rule refuses one a runtime role reaches.
 */
export const RUNTIME_SECURITY_DEFINER_ALLOWLIST = Object.freeze([
  "public.authorize_compute_cohort(pg_catalog.text, pg_catalog.text, pg_catalog.text, pg_catalog.text, pg_catalog.text)",
  "public.realtime_changed()",
  "public.realtime_statement_changed()",
  "public.realtime_search_session_changed()",
  "public.realtime_materialization_changed()",
  "public.realtime_compact_revisions(pg_catalog.text)",
  // document_artifact_refs writers (a later migration): the worker executes write_run_artifacts; the other two fire as
  // triggers. Listed a release ahead of the migration, so the fleet running during that deploy (and a rollback to it)
  // accepts them; until then they do not exist and match nothing.
  "public.write_run_artifacts(pg_catalog.text, pg_catalog.jsonb, pg_catalog.bool, pg_catalog.bool, pg_catalog.text)",
  "public.record_run_artifact_refs()",
  "public.record_stage_artifact_refs()",
  // Trigger-only deploy fence: EXECUTE and its private schema remain revoked from runtime roles.
  "docslurp_deploy.check_ingest_admission()",
]);

export function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

/**
 * The statements that bring grants in schema public to the declared state, for
 * the roles in `present` (role names that exist). Pure: `relations` are the
 * public relation names that exist, `sequences` maps a sequence name to the
 * table that owns it. `migrationsTable` says drizzle.__drizzle_migrations exists
 * (kept current for the previous release); `migrationLedger` says
 * docslurp_migrations.applied (migration-runner.mjs) exists.
 * `columns` (table -> column names), when given, drops worker column grants for
 * columns that do not exist yet.
 */
export function roleGrantStatements({ owner, roles = DEFAULT_DB_ROLES, present, relations, sequences = {}, migrationsTable = false, migrationLedger = false, nativeSchema = false, columns: existingColumns = null, artifactRefWriters = false }) {
  const statements = [];
  const has = (role) => present.includes(role);
  const ownerIdent = quoteIdent(owner);
  // The schema owner (pg_database_owner on PG 15+) keeps CREATE; nobody else needs it.
  statements.push("revoke create on schema public from public");
  if (has(roles.app)) {
    const app = quoteIdent(roles.app);
    statements.push(
      `grant usage on schema public to ${app}`,
      `revoke create on schema public from ${app}`,
      `grant select, insert, update, delete on all tables in schema public to ${app}`,
      `grant usage, select, update on all sequences in schema public to ${app}`,
      `grant execute on all functions in schema public to ${app}`,
      `alter default privileges for role ${ownerIdent} in schema public grant select, insert, update, delete on tables to ${app}`,
      `alter default privileges for role ${ownerIdent} in schema public grant usage, select, update on sequences to ${app}`,
      `alter default privileges for role ${ownerIdent} in schema public grant execute on functions to ${app}`,
    );
    // Keep operator-owned prices and the starter HMAC key read-only. Calibration measurements are append-only.
    for (const table of ["compute_price_observations", "compute_calibration_observations", "starter_credit_hash_key"]) {
      if (!relations.includes(table)) continue;
      const target = `public.${quoteIdent(table)}`;
      statements.push(`revoke all on ${target} from ${app}`, `grant select on ${target} to ${app}`);
      if (table === "compute_calibration_observations") statements.push(`grant insert on ${target} to ${app}`);
    }
    // Brief attempt attribution is immutable: the API role may read, append, and update settlement columns only (no DELETE).
    if (relations.includes("project_run_brief_attempts")) {
      const target = `public.${quoteIdent("project_run_brief_attempts")}`;
      statements.push(
        `revoke all on ${target} from ${app}`,
        `grant select, insert on ${target} to ${app}`,
        `grant update ("status", "provider_request_id", "updated_at") on ${target} to ${app}`,
      );
    }
  }
  if (has(roles.app)) {
    // pii_page_findings is operator-only (detector confidence): the API role reads and writes none of it, after the
    // schema-wide grant above. Rows still go with their document through the foreign-key cascade (run as the owner).
    for (const table of ["compute_fleets", "compute_allocation_reservations", "compute_job_fleets", "compute_job_tickets", "pii_page_findings"]) {
      if (relations.includes(table)) statements.push(`revoke all on public.${quoteIdent(table)} from ${quoteIdent(roles.app)}`);
    }
  }
  if (has(roles.worker)) {
    const worker = quoteIdent(roles.worker);
    statements.push(
      `grant usage on schema public to ${worker}`,
      `revoke create on schema public from ${worker}`,
      // Start from nothing so a table removed from WORKER_TABLES loses its grant.
      `revoke all on all tables in schema public from ${worker}`,
      `revoke all on all sequences in schema public from ${worker}`,
    );
    const existing = new Set(relations);
    for (const [table, spec] of Object.entries(WORKER_TABLES)) {
      if (!existing.has(table)) continue;
      const target = `public.${quoteIdent(table)}`;
      if (spec.privileges.length > 0) statements.push(`grant ${spec.privileges.join(", ")} on ${target} to ${worker}`);
      for (const [privilege, columns] of Object.entries(spec.columns ?? {})) {
        // A database caught between migrations (a test that reconciles, then applies the
        // newest ones) lacks columns the next migration adds; `reconcileRoleGrants` always
        // runs after migrating, so by then they exist and are granted.
        const present = existingColumns?.[table] ? columns.filter((column) => existingColumns[table].includes(column)) : columns;
        if (present.length > 0) statements.push(`grant ${privilege} (${present.map(quoteIdent).join(", ")}) on ${target} to ${worker}`);
      }
    }
    for (const [sequence, table] of Object.entries(sequences)) {
      if (WORKER_TABLES[table]?.privileges.includes("insert") && WORKER_TABLES[table]?.grantSequences !== false) {
        statements.push(`grant usage, select on sequence public.${quoteIdent(sequence)} to ${worker}`);
      }
    }
    if (migrationsTable) {
      // Workers of the previous release read the Drizzle ledger for schema_applied_when; keep the grant until
      // none remain. Current workers read docslurp_migrations.applied (below).
      statements.push(
        `grant usage on schema drizzle to ${worker}`,
        `grant select on drizzle.__drizzle_migrations to ${worker}`,
      );
    }
  }
  if (relations.includes("purged_source_keys")) {
    // Append-only purge evidence ledger: both runtime roles may only read and append via retention triggers,
    // never update or delete recorded keys.
    statements.push("revoke all on public.purged_source_keys from public");
    for (const role of [roles.app, roles.worker].filter(has)) {
      statements.push(
        `revoke all on public.purged_source_keys from ${quoteIdent(role)}`,
        `grant select, insert on public.purged_source_keys to ${quoteIdent(role)}`,
      );
    }
  }
  if (relations.includes("document_artifact_refs")) {
    // Runtime roles only read the table (the cleanup trigger and the file proxy as the API, the worker's probes); the
    // schema-wide DML and default privileges above are taken back. Its only writers are the owner's SECURITY DEFINER
    // functions (20261217T2101, present only once that file has run): the worker executes write_run_artifacts; the
    // triggers need no EXECUTE.
    statements.push("revoke all on public.document_artifact_refs from public");
    for (const role of [roles.app, roles.worker].filter(has)) {
      statements.push(`revoke all on public.document_artifact_refs from ${quoteIdent(role)}`,
        `grant select on public.document_artifact_refs to ${quoteIdent(role)}`);
    }
    if (artifactRefWriters) {
      const writers = "public.write_run_artifacts(text,jsonb,boolean,boolean,text),public.record_run_artifact_refs(),public.record_stage_artifact_refs()";
      statements.push(`revoke all on function ${writers} from public`);
      if (has(roles.app)) statements.push(`revoke all on function ${writers} from ${quoteIdent(roles.app)}`);
      if (has(roles.worker)) statements.push(`revoke all on function public.record_run_artifact_refs(),public.record_stage_artifact_refs() from ${quoteIdent(roles.worker)}`,
        `grant execute on function public.write_run_artifacts(text,jsonb,boolean,boolean,text) to ${quoteIdent(roles.worker)}`);
    }
  }
  if (relations.includes("compute_job_tickets")) {
    // Fair job admission runs as the worker (SECURITY INVOKER); the API has no use for it.
    const signature = "public.compute_job_admit(text,uuid,integer)";
    statements.push(`revoke all on function ${signature} from public`);
    if (has(roles.app)) statements.push(`revoke all on function ${signature} from ${quoteIdent(roles.app)}`);
    if (has(roles.worker)) statements.push(`grant execute on function ${signature} to ${quoteIdent(roles.worker)}`);
  }
  if (existingColumns?.project_runs?.includes("compute_input_manifest_hash")) {
    const signature = "public.authorize_compute_cohort(text,text,text,text,text)";
    statements.push(`revoke all on function ${signature} from public`);
    if (has(roles.app)) statements.push(`revoke all on function ${signature} from ${quoteIdent(roles.app)}`);
    if (has(roles.worker)) statements.push(`grant execute on function ${signature} to ${quoteIdent(roles.worker)}`);
  }
  if (relations.includes("realtime_revision_counters")) {
    // Schema-wide application grants must never expose publication internals.
    // realtime_scope_revisions and realtime_statement_changed() both arrive with 0153: the view is read like
    // realtime_revisions, the function is revoked like the other triggers; both are absent before 0153.
    const scoped = relations.includes("realtime_scope_revisions");
    const functions = `public.realtime_changed(),${scoped ? "public.realtime_statement_changed()," : ""}public.realtime_search_session_changed(),public.realtime_materialization_changed(),public.realtime_record_change(text),public.realtime_fold_committed(text),public.realtime_compact_revisions(text)`;
    const views = scoped ? "public.realtime_revisions,public.realtime_scope_revisions" : "public.realtime_revisions";
    statements.push(`revoke all on function ${functions} from public`,
      `revoke all on public.realtime_revision_counters,${views} from public`);
    for (const role of [roles.app, roles.worker].filter(has)) {
      statements.push(`revoke all on public.realtime_revision_counters,${views} from ${quoteIdent(role)}`,
        `revoke all on function ${functions} from ${quoteIdent(role)}`);
    }
    if (has(roles.app)) statements.push(`grant select on ${views} to ${quoteIdent(roles.app)}`,
      `grant execute on function public.realtime_compact_revisions(text) to ${quoteIdent(roles.app)}`);
  }
  if (relations.includes("pricing_provider_state")) {
    // Monotone pricing-provider state (0131): runtime roles only read it. pricing_state_raise is the table owner's (the
    // operator's activation credential); no runtime role executes it (council J). The app's schema-wide DML and default
    // privileges are taken back here.
    statements.push("revoke all on public.pricing_provider_state from public",
      "revoke all on function public.pricing_state_raise(text, bigint) from public");
    for (const role of [roles.app, roles.worker].filter(has)) {
      statements.push(`revoke all on public.pricing_provider_state from ${quoteIdent(role)}`,
        `grant select on public.pricing_provider_state to ${quoteIdent(role)}`,
        `revoke all on function public.pricing_state_raise(text, bigint) from ${quoteIdent(role)}`);
    }
  }
  if (migrationLedger) {
    // The applied-migration ledger: file names and hashes, no tenant data. The API reads it for readiness and the
    // migrations alert, the worker for schema skew. Read-only for both: only the owner records a migration.
    statements.push("revoke all on schema docslurp_migrations from public",
      "revoke all on all tables in schema docslurp_migrations from public");
    for (const role of [roles.app, roles.worker].filter(has)) {
      statements.push(
        `revoke all on schema docslurp_migrations from ${quoteIdent(role)}`,
        `revoke all on all tables in schema docslurp_migrations from ${quoteIdent(role)}`,
        `grant usage on schema docslurp_migrations to ${quoteIdent(role)}`,
        `grant select on docslurp_migrations.applied to ${quoteIdent(role)}`,
      );
    }
  }
  if (nativeSchema) {
    // Native chat execution is an application service, never the ingestion role.
    statements.push("revoke all on schema docslurp_mastra from public",
      "revoke all on all tables in schema docslurp_mastra from public",
      "revoke all on all sequences in schema docslurp_mastra from public");
    if (has(roles.app)) {
      const app = quoteIdent(roles.app);
      statements.push(`grant usage on schema docslurp_mastra to ${app}`,
        `revoke create on schema docslurp_mastra from ${app}`,
        `grant select, insert, update, delete on all tables in schema docslurp_mastra to ${app}`,
        `grant usage, select, update on all sequences in schema docslurp_mastra to ${app}`,
        `alter default privileges for role ${ownerIdent} in schema docslurp_mastra grant select, insert, update, delete on tables to ${app}`,
        `alter default privileges for role ${ownerIdent} in schema docslurp_mastra grant usage, select, update on sequences to ${app}`);
    }
    if (has(roles.worker)) {
      const worker = quoteIdent(roles.worker);
      statements.push(`revoke all on schema docslurp_mastra from ${worker}`,
        `revoke all on all tables in schema docslurp_mastra from ${worker}`,
        `revoke all on all sequences in schema docslurp_mastra from ${worker}`);
    }
  }
  if (has(roles.backup)) {
    // pg_read_all_data (granted by the superuser) covers reads; usage keeps
    // pg_dump working on clusters older than PostgreSQL 14 when SELECT is granted instead.
    statements.push(`grant usage on schema public to ${quoteIdent(roles.backup)}`);
  }
  return statements;
}

export const RELEASE_DEPLOY_ROLE = "docslurp_release_deploy";

export const RELEASE_ROLE_REQUIREMENTS_SQL = `
  select not (rolsuper or rolcreatedb or rolcreaterole or rolreplication or rolbypassrls)
    and not exists (select 1 from pg_catalog.pg_auth_members where member = pg_roles.oid or roleid = pg_roles.oid)
    and not exists (
      select 1 from pg_catalog.pg_shdepend
      where refclassid = 'pg_catalog.pg_authid'::regclass and refobjid = pg_roles.oid and deptype = 'o'
    )
    and not exists (
      select 1 from pg_catalog.pg_shdepend d
      where d.refclassid = 'pg_catalog.pg_authid'::regclass and d.refobjid = pg_roles.oid and d.deptype = 'a'
        and d.dbid in (0, (select oid from pg_catalog.pg_database where datname = current_database()))
        and not coalesce(
          (d.classid = 'pg_catalog.pg_namespace'::regclass and d.objid = to_regnamespace('docslurp_deploy')) or
          (d.classid = 'pg_catalog.pg_class'::regclass and d.objid in (
            to_regclass('docslurp_deploy.release_lock'), to_regclass('docslurp_deploy.release_ledger')
          )) or
          (d.classid = 'pg_catalog.pg_proc'::regclass and d.objid in (
            to_regprocedure('docslurp_deploy.acquire_release(text,text,text,text,jsonb,jsonb,jsonb)'),
            to_regprocedure('docslurp_deploy.finish_release(text,text,text)'),
            to_regprocedure('docslurp_deploy.clear_stale_release(text,text,text)')
          )) or
          (d.classid = 'pg_catalog.pg_database'::regclass and d.objid = (select oid from pg_catalog.pg_database where datname = current_database())),
          false
        )
    )
    and not pg_catalog.has_database_privilege(oid, current_database(), 'CREATE')
    and not exists (
      select 1 from pg_catalog.pg_namespace n
      where n.nspname not like 'pg_temp_%' and n.nspname not like 'pg_toast_temp_%'
        and pg_catalog.has_schema_privilege(pg_roles.oid, n.oid, 'CREATE')
    )
    as allowed
  from pg_catalog.pg_roles where rolname = $1
`;

/**
 * Applies roleGrantStatements in one transaction on `client` (a `pg` Client
 * connected as the owner or a superuser). Returns the roles it reconciled;
 * does nothing when none of them exist.
 */
export async function reconcileRoleGrants(client, { roles = DEFAULT_DB_ROLES, log = console.log } = {}) {
  const releaseRole = RELEASE_DEPLOY_ROLE;
  const wanted = [roles.app, roles.worker, roles.backup, releaseRole];
  const { rows: roleRows } = await client.query("select rolname from pg_roles where rolname = any($1::text[])", [wanted]);
  const present = roleRows.map((row) => row.rolname);
  if (present.length === 0) return [];
  // The objects' owner, not necessarily current_user: a superuser may reconcile
  // (ops scripts), and default privileges must name the role that runs migrations.
  const { rows: [{ owner }] } = await client.query(
    "select coalesce((select tableowner from pg_tables where schemaname = 'public' and tablename = 'documents'), current_user::text) as owner",
  );
  const { rows: relationRows } = await client.query(
    "select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p','v','m','f')",
  );
  const { rows: sequenceRows } = await client.query(`
    select s.relname as sequence, t.relname as "table"
    from pg_class s
    join pg_namespace n on n.oid = s.relnamespace
    join pg_depend d on d.objid = s.oid and d.classid = 'pg_class'::regclass and d.refclassid = 'pg_class'::regclass and d.deptype in ('a','i')
    join pg_class t on t.oid = d.refobjid
    where s.relkind = 'S' and n.nspname = 'public'
  `);
  const { rows: columnRows } = await client.query(
    "select c.relname, array_agg(a.attname::text) as columns from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p') and a.attnum > 0 and not a.attisdropped group by c.relname",
  );
  // Owner SECURITY DEFINER functions outside the runtime allowlist (recheck Q #5): nobody but the owner executes them.
  const { rows: definerRows } = await client.query(`
    select p.oid::regprocedure::text as signature from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
      and not (p.oid = any (array(select to_regprocedure(a) from unnest($1::text[]) a where to_regprocedure(a) is not null)))`,
    [RUNTIME_SECURITY_DEFINER_ALLOWLIST]);
  const { rows: [{ migrations }] } = await client.query("select to_regclass('drizzle.__drizzle_migrations') is not null as migrations");
  const { rows: [{ ledger }] } = await client.query("select to_regclass('docslurp_migrations.applied') is not null as ledger");
  const { rows: [{ native }] } = await client.query("select to_regnamespace('docslurp_mastra') is not null as native");
  const { rows: [{ refWriters }] } = await client.query("select to_regprocedure('public.write_run_artifacts(text,jsonb,boolean,boolean,text)') is not null as \"refWriters\"");
  const statements = roleGrantStatements({
    nativeSchema: native === true,
    artifactRefWriters: refWriters === true,
    owner,
    migrationsTable: migrations === true,
    migrationLedger: ledger === true,
    roles,
    present,
    relations: relationRows.map((row) => row.relname),
    columns: Object.fromEntries(columnRows.map((row) => [row.relname, row.columns])),
    sequences: Object.fromEntries(sequenceRows.map((row) => [row.sequence, row.table])),
  });
  for (const { signature } of definerRows) {
    statements.push(`revoke all on function ${signature} from public`);
    for (const role of present) statements.push(`revoke all on function ${signature} from ${quoteIdent(role)}`);
  }
  const { rows: [{ installed }] } = await client.query(
    "select to_regprocedure('docslurp_deploy.acquire_release(text,text,text,text,jsonb,jsonb,jsonb)') is not null as installed",
  );
  if (installed) {
    for (const grantee of ["public", ...present.map(quoteIdent)]) {
      statements.push(
        `revoke all privileges on schema docslurp_deploy from ${grantee}`,
        `revoke all privileges on docslurp_deploy.release_lock, docslurp_deploy.release_ledger from ${grantee}`,
        `revoke all privileges (holder) on docslurp_deploy.release_lock from ${grantee}`,
        `revoke all privileges (holder, owner_proof, source, candidate_sha, candidate_images, previous_images, previous_parser_env, phase, lease_until, started_at, finished_at, outcome, cleared_by, cleared_reason) on docslurp_deploy.release_ledger from ${grantee}`,
      );
    }
    if (present.includes(releaseRole)) statements.push(
      `grant usage on schema docslurp_deploy to ${releaseRole}`,
      `grant select on docslurp_deploy.release_lock to ${releaseRole}`,
      `grant select (holder, source, candidate_sha, candidate_images, previous_images, previous_parser_env, phase, lease_until, started_at, finished_at, outcome, cleared_by, cleared_reason) on docslurp_deploy.release_ledger to ${releaseRole}`,
      `grant execute on function docslurp_deploy.acquire_release(text,text,text,text,jsonb,jsonb,jsonb), docslurp_deploy.finish_release(text,text,text), docslurp_deploy.clear_stale_release(text,text,text) to ${releaseRole}`,
    );
  }
  await client.query("begin");
  try {
    for (const statement of statements) await client.query(statement);
    if (installed && present.includes(releaseRole)) {
      const { rows: [identity] } = await client.query(RELEASE_ROLE_REQUIREMENTS_SQL, [releaseRole]);
      if (!identity?.allowed) throw new Error("The release deploy role has elevated privileges, ownership or membership");
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
  log(`[db-roles] reconciled grants for ${present.join(", ")} (${statements.length} statements)`);
  return present;
}

/**
 * Throws unless the connected role can run migrations: it must be able to
 * create in schema public and own the existing application tables. PostGIS
 * extension members remain owned by their privileged installer. Catches a
 * MIGRATION_DATABASE_URL left unset after DATABASE_URL moved to a restricted role.
 */
export async function assertMigrationOwner(client) {
  const { rows: [row] } = await client.query(`
    with application_tables as (
      select t.tableowner from pg_tables t
      join pg_namespace n on n.nspname = t.schemaname
      join pg_class c on c.relnamespace = n.oid and c.relname = t.tablename
      where t.schemaname = 'public' and not exists (
        select 1 from pg_depend d
        join pg_extension e on e.oid = d.refobjid
        where d.classid = 'pg_class'::regclass and d.objid = c.oid
          and d.objsubid = 0 and d.refclassid = 'pg_extension'::regclass
          and d.deptype = 'e' and e.extname = 'postgis'
      )
    )
    select current_user as role,
      (select rolsuper from pg_roles where rolname = current_user) as superuser,
      has_schema_privilege(current_user, 'public', 'CREATE') as can_create,
      (select count(*)::int from application_tables t
        where not pg_has_role(current_user, t.tableowner, 'USAGE')) as foreign_tables,
      (select min(t.tableowner) from application_tables t
        where not pg_has_role(current_user, t.tableowner, 'USAGE')) as owner
  `);
  if (row.superuser) return row.role;
  if (!row.can_create || row.foreign_tables > 0) {
    throw new Error(
      `[migrate] role "${row.role}" cannot run migrations: it ${row.can_create ? "does not own" : "has no CREATE on"} schema public` +
        `${row.owner ? ` (tables are owned by "${row.owner}")` : ""}. ` +
        "Set MIGRATION_DATABASE_URL to the owner role's connection string; DATABASE_URL may point at a restricted runtime role (docs/self-host/database-roles.md).",
    );
  }
  return row.role;
}

// CLI: `DATABASE_URL=<owner or superuser URL> node server/db/roles.mjs` reconciles
// grants without applying migrations (ops scripts run it right after creating the roles).
if (process.argv[1] && import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href) {
  const url = process.env.MIGRATION_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("Set DATABASE_URL (or MIGRATION_DATABASE_URL) to the owner's connection string");
  const { createRequire } = await import("node:module");
  const { Client } = createRequire(import.meta.url)("pg");
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const reconciled = await reconcileRoleGrants(client);
    if (reconciled.length === 0) console.log(`[db-roles] none of ${Object.values(DEFAULT_DB_ROLES).slice(1).join(", ")} exist; nothing to do`);
  } finally {
    await client.end();
  }
}
