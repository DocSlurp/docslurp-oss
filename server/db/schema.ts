import {
  pgTable,
  foreignKey,
  text,
  numeric,
  jsonb,
  timestamp,
  uniqueIndex,
  unique,
  check,
  boolean,
  integer,
  bigserial,
  index,
  bigint,
  primaryKey,
  pgMaterializedView,
  pgView,
  doublePrecision,
  real,
  customType,
  date,
  uuid,
  smallint,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

const bytea = customType<{ data: Buffer }>({
  dataType() {
    return "bytea";
  },
});

export const creditLedger = pgTable(
  "credit_ledger",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    orgId: text("org_id"),
    /** Dollars (credits / 100). */
    delta: numeric({ precision: 24, scale: 12 }).notNull(),
    reason: text().notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "credit_ledger_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "credit_ledger_org_id_fkey",
    }).onDelete("cascade"),
    index("credit_ledger_org_created_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    uniqueIndex("credit_ledger_starter_credit_user_idx")
      .on(table.userId)
      .where(sql`${table.reason} = 'new-account-starter-credit'`),
  ],
);

export const organizations = pgTable(
  "organizations",
  {
    id: text().primaryKey().notNull(),
    retainDocumentVersions: integer("retain_document_versions"),
    /** False keeps China-based model providers out of the org's OpenRouter requests (migration 0086). */
    allowChinaProviders: boolean("allow_china_providers").default(true).notNull(),
    /** Members must use MFA after their grace period (migration 0091). */
    requireMfa: boolean("require_mfa").default(false).notNull(),
    requireMfaSince: timestamp("require_mfa_since", { withTimezone: true, mode: "string" }),
    mfaGracePeriodDays: integer("mfa_grace_period_days").default(7).notNull(),
    retentionChangedAt: timestamp("retention_changed_at", { withTimezone: true }),
    retentionSweptAt: timestamp("retention_swept_at", { withTimezone: true }),
    name: text().notNull(),
    slug: text(),
    isPersonal: boolean("is_personal").default(false).notNull(),
    personalOwnerUserId: text("personal_owner_user_id"),
    createdByUserId: text("created_by_user_id").notNull(),
    /** Prepaid credit pool (1 credit = 1 cent): top-ups, auto-recharge, starter. May go negative. */
    creditBalanceCents: numeric("credit_balance_cents", { precision: 24, scale: 12, mode: "number" }).default(0).notNull(),
    /** First paid grant (top-up, auto top-up, adjustment, promo); null for starter orgs (migration 0068). */
    fundedAt: timestamp("funded_at", { withTimezone: true, mode: "string" }),
    /** Org-wide concurrency ceiling: 50 starter, raised to 250 on first funding (STARTER/FUNDED_WORKER_SLOTS). */
    workerSlots: integer("worker_slots").default(50).notNull(),
    autoRechargeEnabled: boolean("auto_recharge_enabled").default(false).notNull(),
    autoRechargeThresholdCredits: integer("auto_recharge_threshold_credits"),
    autoRechargeAmountCents: integer("auto_recharge_amount_cents"),
    autoRechargeMonthlyLimitCents: integer("auto_recharge_monthly_limit_cents"),
    autoRechargeLastAttemptAt: timestamp("auto_recharge_last_attempt_at", { withTimezone: true, mode: "string" }),
    autoRechargeConsecutiveFailures: integer("auto_recharge_consecutive_failures").default(0).notNull(),
    autoRechargeLastFailureRef: text("auto_recharge_last_failure_ref"),
    autoRechargeAuthorizedAt: timestamp("auto_recharge_authorized_at", { withTimezone: true, mode: "string" }),
    autoRechargeAuthorizedByUserId: text("auto_recharge_authorized_by_user_id"),
    monthlyBudgetCents: integer("monthly_budget_cents"),
    budgetAlertThresholdPercent: integer("budget_alert_threshold_percent")
      .default(80)
      .notNull(),
    budgetAlertLevel: integer("budget_alert_level").default(0).notNull(),
    budgetAlertUpdatedAt: timestamp("budget_alert_updated_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    stripeCustomerId: text("stripe_customer_id"),
    budgetPaused: boolean("budget_paused").default(false).notNull(),
    ssoConfig: jsonb("sso_config").default({}).notNull(),
  },
  (table) => [
    uniqueIndex("organizations_stripe_customer_id_idx")
      .using("btree", table.stripeCustomerId.asc().nullsLast().op("text_ops"))
      .where(sql`(stripe_customer_id IS NOT NULL)`),
    foreignKey({
      columns: [table.createdByUserId],
      foreignColumns: [user.id],
      name: "organizations_created_by_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.personalOwnerUserId],
      foreignColumns: [user.id],
      name: "organizations_personal_owner_user_id_fkey",
    }).onDelete("set null"),
    unique("organizations_slug_key").on(table.slug),
    check(
      "organizations_slug_not_id_check",
      sql`${table.slug} !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
    ),
    unique("organizations_personal_owner_user_id_key").on(
      table.personalOwnerUserId,
    ),
    index("organizations_auto_recharge_idx")
      .using("btree", table.id.asc().nullsLast().op("text_ops"))
      .where(sql`auto_recharge_enabled`),
    foreignKey({
      columns: [table.autoRechargeAuthorizedByUserId],
      foreignColumns: [user.id],
      name: "organizations_auto_recharge_authorized_by_fkey",
    }).onDelete("set null"),
    check("organizations_worker_slots_check", sql`worker_slots > 0`),
    check(
      "organizations_budget_alert_threshold_percent_check",
      sql`(budget_alert_threshold_percent >= 1) AND (budget_alert_threshold_percent <= 100)`,
    ),
  ],
);

/** External cleanup (storage artifacts, LanceDB rows) for documents deleted by hand; drained by the worker. */
export const documentCleanupQueue = pgTable(
  "document_cleanup_queue",
  {
    documentId: text("document_id").primaryKey().notNull(),
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id"),
    sourceKey: text("source_key"),
    deleteSource: boolean("delete_source").default(false).notNull(),
    keepSharedArtifacts: boolean("keep_shared_artifacts").default(false).notNull(),
    vectorTargets: jsonb("vector_targets").default([]).notNull(),
    artifactUris: text("artifact_uris").array().default(sql`'{}'::text[]`).notNull(),
    kgNodeIds: text("kg_node_ids").array().default(sql`'{}'::text[]`).notNull(),
    attempts: integer().default(0).notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("document_cleanup_queue_created_idx").using(
      "btree",
      table.createdAt.asc().nullsLast().op("timestamptz_ops"),
    ),
  ],
);

/** Current-corpus counters (completed, non-superseded documents), maintained by a documents trigger. */
export const projectCorpusStats = pgTable(
  "project_corpus_stats",
  {
    projectId: text("project_id").primaryKey().notNull(),
    documentCount: bigint("document_count", { mode: "number" }).default(0).notNull(),
    pageCount: bigint("page_count", { mode: "number" }).default(0).notNull(),
    sourceBytes: bigint("source_bytes", { mode: "number" }).default(0).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    /** The updated_at the automatic-title sweep last examined (0154); the project is pending while they differ. */
    autoTitleCheckedAt: timestamp("auto_title_checked_at", { withTimezone: true, mode: "string" }),
  },
  (table) => [
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_corpus_stats_project_id_fkey",
    }).onDelete("cascade"),
  ],
);

/**
 * Search-session and chat-turn counters per project (0163), maintained by triggers on search_sessions, chat_turns
 * and chat_sessions. A project's totals are the sum of its rows: a writing transaction takes a free slot and writes
 * only that slot's rows, so it never waits for another writer. No foreign key to projects (a write must not wait
 * for a project row either); a trigger on projects removes the rows with their project.
 */
export const projectActivityStats = pgTable(
  "project_activity_stats",
  {
    projectId: text("project_id").notNull(),
    slot: smallint().notNull(),
    searchSessions: bigint("search_sessions", { mode: "number" }).default(0).notNull(),
    searchResultCount: bigint("search_result_count", { mode: "number" }).default(0).notNull(),
    zeroResultSearches: bigint("zero_result_searches", { mode: "number" }).default(0).notNull(),
    searchDurationCount: bigint("search_duration_count", { mode: "number" }).default(0).notNull(),
    searchDurationMs: numeric("search_duration_ms").default("0").notNull(),
    chatTurns: bigint("chat_turns", { mode: "number" }).default(0).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.slot], name: "project_activity_stats_pkey" }),
    check("project_activity_stats_slot_check", sql`slot >= 0 AND slot < 1024`),
  ],
);

/** Worker-recorded webhook events, drained and signed by the API. */
export const webhookOutbox = pgTable(
  "webhook_outbox",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb().default({}).notNull(),
    attempts: integer().default(0).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true, mode: "string" }),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true, mode: "string" }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("webhook_outbox_pending_idx")
      .using("btree", table.createdAt.asc().nullsLast().op("timestamptz_ops"))
      .where(sql`(dispatched_at IS NULL)`),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "webhook_outbox_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const vectorIndexes = pgTable(
  "vector_indexes",
  {
    id: text().primaryKey().notNull(),
    documentId: text("document_id").notNull(),
    backend: text().notNull(),
    bucket: text().notNull(),
    path: text().notNull(),
    embeddingModel: text("embedding_model").notNull(),
    dimension: integer().notNull(),
    /** The exact embedding space as an `llm://` URI and the profile that chose it (migration 0192). Operator-facing. */
    embeddingModelUri: text("embedding_model_uri"),
    embeddingModelClass: text("embedding_model_class"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("vector_indexes_document_id_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
    ),
    uniqueIndex("vector_indexes_document_backend_model_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
      table.backend.asc().nullsLast().op("text_ops"),
      table.embeddingModel.asc().nullsLast().op("text_ops"),
      table.dimension.asc().nullsLast().op("int4_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "vector_indexes_document_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const usageEvents = pgTable(
  "usage_events",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    runId: text("run_id"),
    documentId: text("document_id"),
    provider: text().notNull(),
    model: text().notNull(),
    metric: text().notNull(),
    amount: numeric().notNull(),
    unit: text().notNull(),
    costCents: numeric("cost_cents", { precision: 24, scale: 12, mode: "number" }).default(0).notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    inputTokens: bigint("input_tokens", { mode: "number" }).default(0).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).default(0).notNull(),
    // Stamped at write time, no FKs: spend outlives the run, project and key (migration 0041).
    orgId: text("org_id"),
    projectId: text("project_id"),
    apiKeyId: text("api_key_id"),
  },
  (table) => [
    check("usage_events_amount_finite_range", sql`${table.amount} NOT IN ('Infinity'::numeric, '-Infinity'::numeric)`),
    index("usage_events_org_created_idx").on(table.orgId, table.createdAt),
    index("usage_events_project_created_idx").on(table.projectId, table.createdAt),
    index("usage_events_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "usage_events_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "usage_events_document_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "usage_events_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const documents = pgTable(
  "documents",
  {

    materializationGeneration: integer("materialization_generation").default(0).notNull(),
    sourceMaterializationBlocked: boolean("source_materialization_blocked").default(false).notNull(),
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id"),
    filename: text().notNull(),
    mimeType: text("mime_type").notNull(),
    sourceKey: text("source_key").notNull(),
    status: text().notNull(),
    extractionMode: text("extraction_mode").default("hybrid").notNull(),
    pageCount: integer("page_count").default(0).notNull(),
    /** document_chunks rows; trigger-maintained (migration 0063). */
    chunkCount: integer("chunk_count").default(0).notNull(),
    /** document_pages rows; trigger-maintained (migration 0063). */
    storedPageCount: integer("stored_page_count").default(0).notNull(),
    /** Exact indexed text bytes; statement-trigger-maintained (migration 0072). */
    chunkTextBytes: bigint("chunk_text_bytes", { mode: "number" }).default(0).notNull(),
    storedPageTextBytes: bigint("stored_page_text_bytes", { mode: "number" }).default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    orgId: text("org_id"),
    versionNumber: integer("version_number").default(1).notNull(),
    previousVersionId: text("previous_version_id"),
    sourceSha256: text("source_sha256"),
    fileFacts: jsonb("file_facts"),
    /** The scanned copy parsers read instead of the original: an encrypted PDF's qpdf-decrypted copy (migration 0134). */
    parseSourceKey: text("parse_source_key"),
    parseSourceSha256: text("parse_source_sha256"),
    /** The quarantine scan version that decided what parsers read; null (or stale) means nothing may parse it yet (migration 0134). */
    parseSourceScanVersion: integer("parse_source_scan_version"),
    /** Pages billed when they differ from `pageCount` (the page basis): the worker's measured count of an Office or EPUB file (migration 0126). */
    billingPages: integer("billing_pages"),
    billingPagesMethod: text("billing_pages_method"),
    /** `counted` or `assumed` (intake could not count the pages; migration 0126). */
    pageCountSource: text("page_count_source").default("assumed").notNull(),
    /** The page count admission priced, set at insert and immutable (migration 0130 trigger); the worker authorizes measured pages above it. */
    intakePageCount: integer("intake_page_count"),
    dedupedFromDocumentId: text("deduped_from_document_id"),
    reusedFromDocumentId: text("reused_from_document_id"),
    dedupScope: text("dedup_scope"),
    /** Ingest version of the pipeline that produced the document; 0 = unknown (migration 0160, ingest-version.ts). */
    ingestVersion: integer("ingest_version").default(0).notNull(),
    /** Capabilities measured from what the producing run stored, or the reused/deduplicated source's (migration 0160). */
    ingestCapabilities: text("ingest_capabilities").array().default(sql`'{}'::text[]`).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    fileSize: bigint("file_size", { mode: "number" }).default(0).notNull(),
    metadata: jsonb().default({}).notNull(),
    canonicalId: text("canonical_id"),
    supersededAt: timestamp("superseded_at", { withTimezone: true, mode: "string" }),
    supersededByDocumentId: text("superseded_by_document_id"),
    purgedAt: timestamp("purged_at", { withTimezone: true, mode: "string" }),
    indexingMode: text("indexing_mode").default("full").notNull(),
    sourcePath: text("source_path").default("").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "string" }),
    indexConfigHash: text("index_config_hash"),
    reindexOf: text("reindex_of"),
    // Chunks fully materialized: keyword search may serve this version before completion.
    lexicalSearchableAt: timestamp("lexical_searchable_at", { withTimezone: true, mode: "string" }),
    // `<run id>:<embedding model>:<dimensions>` once the chunks' text rows are in LanceDB ahead of their vectors (lexicalIndexKey).
    lexicalIndexKey: text("lexical_index_key"),
  },
  (table) => [
    index("documents_superseded_unpurged_idx")
      .using("btree", table.supersededAt.asc().nullsLast().op("timestamptz_ops"))
      .where(sql`(superseded_at IS NOT NULL) AND (purged_at IS NULL)`),
    index("documents_project_deferred_idx")
      .using("btree", table.projectId.asc().nullsLast().op("text_ops"))
      .where(sql`indexing_mode <> 'full'`),
    index("documents_project_in_flight_idx")
      .using("btree", table.projectId.asc().nullsLast().op("text_ops"))
      .where(sql`status NOT IN ('completed', 'failed', 'cancelled')`),
    index("documents_project_failed_idx")
      .using("btree", table.projectId.asc().nullsLast().op("text_ops"))
      .where(sql`status = 'failed' AND superseded_at IS NULL AND archived_at IS NULL AND purged_at IS NULL`),
    index("documents_project_canonical_idx")
      .using(
        "btree",
        table.projectId.asc().nullsLast().op("text_ops"),
        table.canonicalId.asc().nullsLast().op("text_ops"),
        table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
      )
      .where(sql`(canonical_id IS NOT NULL)`),
    check(
      "documents_canonical_id_length_check",
      sql`(canonical_id IS NULL) OR (char_length(canonical_id) BETWEEN 1 AND 2048)`,
    ),
    index("documents_org_id_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("documents_org_source_sha256_idx")
      .using(
        "btree",
        table.orgId.asc().nullsLast().op("text_ops"),
        table.sourceSha256.asc().nullsLast().op("text_ops"),
      )
      .where(sql`(source_sha256 IS NOT NULL)`),
    index("documents_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
    ),
    index("documents_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("documents_project_source_sha256_idx")
      .using(
        "btree",
        table.projectId.asc().nullsLast().op("text_ops"),
        table.sourceSha256.asc().nullsLast().op("text_ops"),
      )
      .where(sql`(source_sha256 IS NOT NULL)`),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "documents_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "documents_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "documents_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.dedupedFromDocumentId],
      foreignColumns: [table.id],
      name: "documents_deduped_from_document_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.reusedFromDocumentId],
      foreignColumns: [table.id],
      name: "documents_reused_from_document_id_fkey",
    }).onDelete("set null"),
    check(
      "documents_dedup_scope_check",
      sql`dedup_scope = ANY (ARRAY['project'::text, 'org'::text])`,
    ),
  ],
);

export const performanceLog = pgTable(
  "performance_log",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    runId: text("run_id"),
    documentId: text("document_id"),
    scope: text().notNull(),
    stageName: text("stage_name").notNull(),
    metric: text().notNull(),
    pageNumber: integer("page_number"),
    value: numeric().notNull(),
    unit: text().notNull(),
    tags: text().array().default([""]).notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("performance_log_document_id_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("performance_log_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("performance_log_stage_name_idx").using(
      "btree",
      table.stageName.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "performance_log_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "performance_log_document_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "performance_log_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const projectRunEvents = pgTable(
  "project_run_events",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    runId: text("run_id").notNull(),
    documentId: text("document_id"),
    stageName: text("stage_name"),
    eventType: text("event_type").notNull(),
    status: text(),
    message: text(),
    progress: jsonb().default({}).notNull(),
    stats: jsonb().default({}).notNull(),
    payload: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("project_run_events_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("project_run_events_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "project_run_events_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "project_run_events_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "project_run_events_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const projectSecrets = pgTable(
  "project_secrets",
  {
    id: text().primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    name: text().notNull(),
    type: text().notNull(),
    encryptedValue: text("encrypted_value").notNull(),
    rotatedAt: timestamp("rotated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
    lastUsedAt: timestamp("last_used_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("project_secrets_expires_at_idx")
      .using("btree", table.expiresAt.asc().nullsLast().op("timestamptz_ops"))
      .where(sql`(expires_at IS NOT NULL)`),
    index("project_secrets_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_secrets_project_id_fkey",
    }).onDelete("cascade"),
    unique("project_secrets_project_id_name_key").on(
      table.projectId,
      table.name,
    ),
  ],
);

export const schemaMigrations = pgTable("schema_migrations", {
  name: text().primaryKey().notNull(),
  checksum: text().notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true, mode: "string" })
    .defaultNow()
    .notNull(),
  executionMs: integer("execution_ms").default(0).notNull(),
});

export const user = pgTable(
  "user",
  {
    id: text().primaryKey().notNull(),
    name: text().notNull(),
    email: text().notNull(),
    emailVerified: boolean().default(false).notNull(),
    image: text(),
    /** Better Auth twoFactor plugin (migration 0091). */
    twoFactorEnabled: boolean().default(false).notNull(),
    createdAt: timestamp({ withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp({ withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [unique("user_email_key").on(table.email)],
);

export const session = pgTable(
  "session",
  {
    id: text().primaryKey().notNull(),
    expiresAt: timestamp({ withTimezone: true, mode: "string" }).notNull(),
    token: text().notNull(),
    createdAt: timestamp({ withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp({ withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    ipAddress: text(),
    userAgent: text(),
    userId: text().notNull(),
    /** Passed TOTP, a backup code, a trusted device or a user-verified passkey (migration 0091). */
    mfaVerified: boolean().default(false).notNull(),
    /** Last proof of identity; copied across re-issues and used for the re-auth window. */
    authenticatedAt: timestamp({ withTimezone: true, mode: "string" }),
    /** Explicit proof for this session only; never copied across rotations. */
    sensitiveVerifiedAt: timestamp({ withTimezone: true, mode: "string" }),
    sensitiveMfaVerified: boolean().default(false).notNull(),
    sensitiveSsoVerified: boolean().default(false).notNull(),
    sensitiveFirstFactorSsoVerified: boolean().default(false).notNull(),
    sensitiveFirstFactorAt: timestamp({ withTimezone: true, mode: "string" }),
    sensitiveEmailOTPHash: text(),
    sensitiveEmailOTPExpiresAt: timestamp({ withTimezone: true, mode: "string" }),
    sensitiveEmailOTPSentAt: timestamp({ withTimezone: true, mode: "string" }),
    sensitiveEmailOTPAttempts: integer().default(0).notNull(),
  },
  (table) => [
    index("session_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "session_userId_fkey",
    }).onDelete("cascade"),
    unique("session_token_key").on(table.token),
  ],
);

/** Better Auth twoFactor plugin: encrypted TOTP secret and backup codes (migration 0091). */
export const twoFactor = pgTable(
  "twoFactor",
  {
    id: text().primaryKey().notNull(),
    secret: text().notNull(),
    backupCodes: text().notNull(),
    userId: text().notNull(),
    verified: boolean().default(true),
    failedVerificationCount: integer().default(0),
    lockedUntil: timestamp({ withTimezone: true, mode: "string" }),
  },
  (table) => [
    uniqueIndex("twoFactor_userId_key").using("btree", table.userId.asc().nullsLast().op("text_ops")),
    foreignKey({ columns: [table.userId], foreignColumns: [user.id], name: "twoFactor_userId_fkey" }).onDelete("cascade"),
  ],
);

/** @better-auth/passkey credentials (migration 0091). */
export const passkey = pgTable(
  "passkey",
  {
    id: text().primaryKey().notNull(),
    name: text(),
    publicKey: text().notNull(),
    userId: text().notNull(),
    credentialID: text().notNull(),
    counter: integer().notNull(),
    deviceType: text().notNull(),
    backedUp: boolean().notNull(),
    transports: text(),
    createdAt: timestamp({ withTimezone: true, mode: "string" }).defaultNow(),
    aaguid: text(),
    lastUsedAt: timestamp({ withTimezone: true, mode: "string" }),
  },
  (table) => [
    uniqueIndex("passkey_credentialID_key").using("btree", table.credentialID.asc().nullsLast().op("text_ops")),
    index("passkey_userId_idx").using("btree", table.userId.asc().nullsLast().op("text_ops")),
    foreignKey({ columns: [table.userId], foreignColumns: [user.id], name: "passkey_userId_fkey" }).onDelete("cascade"),
  ],
);

/** TOTP codes already accepted, refused until they expire (migration 0091). */
export const mfaTotpReplay = pgTable(
  "mfa_totp_replay",
  {
    userId: text("user_id").notNull(),
    codeDigest: text("code_digest").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.codeDigest], name: "mfa_totp_replay_pkey" }),
    index("mfa_totp_replay_expires_at_idx").using("btree", table.expiresAt.asc().nullsLast().op("timestamptz_ops")),
    foreignKey({ columns: [table.userId], foreignColumns: [user.id], name: "mfa_totp_replay_user_id_fkey" }).onDelete("cascade"),
  ],
);

export const verification = pgTable(
  "verification",
  {
    id: text().primaryKey().notNull(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp({ withTimezone: true, mode: "string" }).notNull(),
    createdAt: timestamp({ withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp({ withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("verification_identifier_idx").using(
      "btree",
      table.identifier.asc().nullsLast().op("text_ops"),
    ),
  ],
);

export const account = pgTable(
  "account",
  {
    id: text().primaryKey().notNull(),
    accountId: text().notNull(),
    providerId: text().notNull(),
    userId: text().notNull(),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: timestamp({ withTimezone: true, mode: "string" }),
    refreshTokenExpiresAt: timestamp({ withTimezone: true, mode: "string" }),
    scope: text(),
    password: text(),
    createdAt: timestamp({ withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp({ withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("account_provider_account_idx").using(
      "btree",
      table.providerId.asc().nullsLast().op("text_ops"),
      table.accountId.asc().nullsLast().op("text_ops"),
    ),
    index("account_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "account_userId_fkey",
    }).onDelete("cascade"),
  ],
);

export const projectInvites = pgTable(
  "project_invites",
  {
    id: text().primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    orgId: text("org_id").notNull(),
    email: text().notNull(),
    role: text().notNull(),
    token: text().notNull(),
    status: text().default("pending").notNull(),
    invitedByUserId: text("invited_by_user_id").notNull(),
    acceptedByUserId: text("accepted_by_user_id"),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
    acceptedAt: timestamp("accepted_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("project_invites_email_idx").using(
      "btree",
      table.email.asc().nullsLast().op("text_ops"),
      table.status.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("project_invites_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_invites_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "project_invites_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.acceptedByUserId],
      foreignColumns: [user.id],
      name: "project_invites_accepted_by_user_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.invitedByUserId],
      foreignColumns: [user.id],
      name: "project_invites_invited_by_user_id_fkey",
    }).onDelete("cascade"),
    unique("project_invites_token_key").on(table.token),
  ],
);

export const documentCorrections = pgTable(
  "document_corrections",
  {
    id: text().primaryKey().notNull(),
    documentId: text("document_id").notNull(),
    runId: text("run_id"),
    userId: text("user_id").notNull(),
    correctedMarkdown: text("corrected_markdown"),
    correctedStructuredData: jsonb("corrected_structured_data"),
    notes: text(),
    reindexRequestedAt: timestamp("reindex_requested_at", {
      withTimezone: true,
      mode: "string",
    }),
    reindexCompletedAt: timestamp("reindex_completed_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("document_corrections_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.updatedAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("document_corrections_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.updatedAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_corrections_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "document_corrections_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "document_corrections_user_id_fkey",
    }).onDelete("cascade"),
    unique("document_corrections_document_id_key").on(table.documentId),
  ],
);

export const pageStageStates = pgTable(
  "page_stage_states",
  {
    id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
    runId: text("run_id").notNull(),
    documentId: text("document_id").notNull(),
    stageName: text("stage_name").notNull(),
    pageNumber: integer("page_number").notNull(),
    status: text().default("completed").notNull(),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "string",
    }).defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("page_stage_states_run_doc_stage_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.documentId.asc().nullsLast().op("text_ops"),
      table.stageName.asc().nullsLast().op("text_ops"),
    ),
    uniqueIndex("page_stage_states_unique_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.documentId.asc().nullsLast().op("text_ops"),
      table.stageName.asc().nullsLast().op("int4_ops"),
      table.pageNumber.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "page_stage_states_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "page_stage_states_document_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const projectConnectors = pgTable(
  "project_connectors",
  {
    id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    type: text().notNull(),
    name: text().notNull(),
    credentialsEncrypted: text("credentials_encrypted").default("").notNull(),
    config: jsonb().default({}).notNull(),
    status: text().default("active").notNull(),
    lastSyncAt: timestamp("last_sync_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("idx_project_connectors_status").using(
      "btree",
      table.status.asc().nullsLast().op("text_ops"),
    ),
    index("idx_project_connectors_project_id").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_connectors_project_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const webhooks = pgTable(
  "webhooks",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    /** The organization whose runs this webhook receives, whoever started them. The only tenant scope of a webhook. */
    orgId: text("org_id").notNull(),
    url: text().notNull(),
    secret: text().notNull(),
    events: text().array().default(["run.completed", "run.failed"]).notNull(),
    active: boolean().default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("webhooks_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "webhooks_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "webhooks_org_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const documentChunks = pgTable(
  "document_chunks",
  {
    id: text().primaryKey().notNull(),
    documentId: text("document_id").notNull(),
    runId: text("run_id").notNull(),
    userId: text("user_id").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    text: text().notNull(),
    headingPath: text("heading_path").array().default([""]).notNull(),
    pageNumber: integer("page_number"),
    tokenEstimate: integer("token_estimate").default(0).notNull(),
    metadata: jsonb().default({}).notNull(),
    contentHash: text("content_hash"),
    pipelineVersion: text("pipeline_version"),
    parentPageId: text("parent_page_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    // The folded keyword leg reads to_tsvector('simple', docslurp_fold_text(text)) (migration 0121). Its GIN expression
    // index, document_chunks_ts_folded_expr_idx, is built CONCURRENTLY by scripts/folded-search-index.mjs, not by a migration.
    index("document_chunks_parent_page_id_idx").using("btree", table.parentPageId.asc().nullsLast().op("text_ops")),
    // Chunk ranges of one document (summary-tree guide mode), migration 0165.
    index("document_chunks_document_chunk_index_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
      table.chunkIndex.asc().nullsLast().op("int4_ops"),
    ),
    index("document_chunks_user_id_run_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.runId.asc().nullsLast().op("text_ops"),
    ),
    index("document_chunks_run_doc_page_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.documentId.asc().nullsLast().op("text_ops"),
      table.pageNumber.asc().nullsLast().op("int4_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_chunks_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "document_chunks_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.parentPageId],
      foreignColumns: [documentPages.id],
      name: "document_chunks_parent_page_id_fkey",
    }),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "document_chunks_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text().primaryKey().notNull(),
    webhookId: text("webhook_id").notNull(),
    userId: text("user_id").notNull(),
    eventType: text("event_type").notNull(),
    targetUrl: text("target_url").notNull(),
    payload: jsonb().default({}).notNull(),
    responseStatus: integer("response_status"),
    responseBody: text("response_body"),
    delivered: boolean().default(false).notNull(),
    error: text(),
    replayOfDeliveryId: text("replay_of_delivery_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("webhook_deliveries_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("webhook_deliveries_webhook_id_idx").using(
      "btree",
      table.webhookId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.webhookId],
      foreignColumns: [webhooks.id],
      name: "webhook_deliveries_webhook_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.replayOfDeliveryId],
      foreignColumns: [table.id],
      name: "webhook_deliveries_replay_of_delivery_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "webhook_deliveries_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const notificationPrefs = pgTable(
  "notification_prefs",
  {
    userId: text("user_id").primaryKey().notNull(),
    orgId: text("org_id"),
    projectId: text("project_id"),
    runCompleted: boolean("run_completed").default(true).notNull(),
    runFailed: boolean("run_failed").default(true).notNull(),
    qualityWarning: boolean("quality_warning").default(true).notNull(),
    costAlert: boolean("cost_alert").default(true).notNull(),
    projectInvite: boolean("project_invite").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "notification_prefs_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "notification_prefs_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "notification_prefs_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const documentPages = pgTable(
  "document_pages",
  {
    id: text().primaryKey().notNull(),
    documentId: text("document_id").notNull(),
    runId: text("run_id").notNull(),
    userId: text("user_id").notNull(),
    pageNumber: integer("page_number").notNull(),
    text: text().notNull(),
    tokenEstimate: integer("token_estimate").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("document_pages_document_id_page_number_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("int4_ops"),
      table.pageNumber.asc().nullsLast().op("int4_ops"),
    ),
    index("document_pages_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_pages_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "document_pages_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "document_pages_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    orgId: text("org_id"),
    projectId: text("project_id"),
    eventType: text("event_type").notNull(),
    provider: text().notNull(),
    recipient: text().notNull(),
    subject: text().notNull(),
    delivered: boolean().default(false).notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    readAt: timestamp("read_at", { withTimezone: true, mode: "string" }),
  },
  (table) => [
    index("notification_deliveries_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("notification_deliveries_user_read_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("timestamptz_ops"),
      table.readAt.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("notification_deliveries_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "notification_deliveries_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "notification_deliveries_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "notification_deliveries_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    benchmarkTelemetry: boolean("benchmark_telemetry").default(false).notNull(),
    keyHash: text("key_hash").notNull(),
    name: text().notNull(),
    keyType: text("key_type").default("server").notNull(),
    allowedDomains: text("allowed_domains").array().default([]).notNull(),
    scopes: text().array().default(["ingest", "search:deep", "artifacts"]).notNull(),
    /** Optional per-key requests-per-minute cap; null means the plan's limits apply. */
    rateLimitRpm: integer("rate_limit_rpm"),
    rateLimitPpd: integer("rate_limit_ppd").default(10000).notNull(),
    rateLimits: jsonb("rate_limits").default([]).notNull(),
    lastUsedAt: timestamp("last_used_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
    orgId: text("org_id").notNull(),
    materializationPolicy: jsonb("materialization_policy").default({}).notNull(),
  },
  (table) => [
    index("api_keys_org_id_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "api_keys_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "api_keys_user_id_fkey",
    }).onDelete("cascade"),
    unique("api_keys_key_hash_key").on(table.keyHash),
  ],
);

export const documentSummaries = pgTable(
  "document_summaries",
  {
    id: text().primaryKey().notNull(),
    documentId: text("document_id").notNull(),
    runId: text("run_id").notNull(),
    userId: text("user_id").notNull(),
    summary: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("document_summaries_user_id_run_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.runId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_summaries_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "document_summaries_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "document_summaries_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const searchSessions = pgTable(
  "search_sessions",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    query: text().notNull(),
    variant: text(),
    resultCount: integer("result_count").default(0).notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    /** API-key keyword and hybrid searches only (0139); the maintenance sweep deletes the session after it. */
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
    /** The searched project (0141). Project reads filter and date sessions by it, never by metadata. */
    projectId: text("project_id"),
  },
  (table) => [
    index("search_sessions_expires_at_idx").on(table.expiresAt).where(sql`expires_at is not null`),
    index("search_sessions_project_id_created_at_idx").using("btree", table.projectId, table.createdAt, table.id),
    index("search_sessions_user_id_created_at_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "search_sessions_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "search_sessions_project_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const searchSessionResults = pgTable(
  "search_session_results",
  {
    id: text().primaryKey().notNull(),
    sessionId: text("session_id").notNull(),
    chunkId: text("chunk_id").notNull(),
    rank: integer().notNull(),
    score: numeric({ precision: 8, scale: 6 }).default("0").notNull(),
    clicked: boolean().default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("search_session_results_chunk_id_idx").using(
      "btree",
      table.chunkId.asc().nullsLast().op("text_ops"),
    ),
    index("search_session_results_session_id_idx").using(
      "btree",
      table.sessionId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [searchSessions.id],
      name: "search_session_results_session_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: text().primaryKey().notNull(),
    orgId: text("org_id"),
    userId: text("user_id"),
    projectId: text("project_id"),
    runId: text("run_id"),
    documentId: text("document_id"),
    apiKeyId: text("api_key_id"),
    action: text().notNull(),
    resourceType: text("resource_type").notNull(),
    resourceId: text("resource_id"),
    ipAddress: text("ip_address"),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("audit_log_action_idx").using(
      "btree",
      table.action.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("audit_log_created_at_idx").using(
      "btree",
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
      table.id.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("audit_log_org_id_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("audit_log_resource_idx").using(
      "btree",
      table.resourceType.asc().nullsLast().op("timestamptz_ops"),
      table.resourceId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("audit_log_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("audit_log_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("audit_log_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "audit_log_org_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "audit_log_project_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "audit_log_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "audit_log_document_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.apiKeyId],
      foreignColumns: [apiKeys.id],
      name: "audit_log_api_key_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "audit_log_user_id_fkey",
    }).onDelete("set null"),
  ],
);

export const searchEvalFixtures = pgTable(
  "search_eval_fixtures",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    runId: text("run_id"),
    question: text().notNull(),
    expectedChunkIds: text("expected_chunk_ids")
      .array()
      .default([""])
      .notNull(),
    tags: text().array().default([""]).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("search_eval_fixtures_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "search_eval_fixtures_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "search_eval_fixtures_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const searchIndexStaleness = pgTable(
  "search_index_staleness",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    runId: text("run_id").notNull(),
    documentId: text("document_id").notNull(),
    reason: text().notNull(),
    detectedAt: timestamp("detected_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    reindexQueuedAt: timestamp("reindex_queued_at", {
      withTimezone: true,
      mode: "string",
    }),
    reindexCompletedAt: timestamp("reindex_completed_at", {
      withTimezone: true,
      mode: "string",
    }),
  },
  (table) => [
    index("search_index_staleness_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
    ),
    index("search_index_staleness_user_id_detected_at_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("timestamptz_ops"),
      table.detectedAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "search_index_staleness_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "search_index_staleness_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "search_index_staleness_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const documentPropositions = pgTable(
  "document_propositions",
  {
    id: text().primaryKey().notNull(),
    documentId: text("document_id").notNull(),
    runId: text("run_id").notNull(),
    userId: text("user_id").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    text: text().notNull(),
    sourceParagraph: text("source_paragraph").notNull(),
    tokenEstimate: integer("token_estimate").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("document_propositions_document_id_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
    ),
    index("document_propositions_user_id_run_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.runId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_propositions_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "document_propositions_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "document_propositions_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const idempotencyCache = pgTable(
  "idempotency_cache",
  {
    id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    routeKey: text("route_key").notNull(),
    requestHash: text("request_hash").notNull(),
    userId: text("user_id"),
    responseStatus: integer("response_status").notNull(),
    responseBody: jsonb("response_body").default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
  },
  (table) => [
    index("idempotency_cache_expires_at_idx").using(
      "btree",
      table.expiresAt.asc().nullsLast().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "idempotency_cache_user_id_fkey",
    }).onDelete("set null"),
    unique("idempotency_cache_idempotency_key_route_key_key").on(
      table.idempotencyKey,
      table.routeKey,
    ),
  ],
);

export const searchExperiments = pgTable(
  "search_experiments",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    name: text().notNull(),
    description: text(),
    controlConfig: jsonb("control_config").default({}).notNull(),
    treatmentConfig: jsonb("treatment_config").default({}).notNull(),
    trafficPercent: integer("traffic_percent").default(50).notNull(),
    active: boolean().default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "string" }),
  },
  (table) => [
    index("search_experiments_user_id_active_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.active.asc().nullsLast().op("bool_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "search_experiments_user_id_fkey",
    }).onDelete("cascade"),
    unique("search_experiments_name_key").on(table.name),
    check(
      "search_experiments_traffic_percent_check",
      sql`(traffic_percent >= 0) AND (traffic_percent <= 100)`,
    ),
  ],
);

export const chatSessions = pgTable(
  "chat_sessions",
  {
    id: text().primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    userId: text("user_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    /** Thread-scoped retrieval overrides set from chat; never the project defaults. */
    searchOverrides: jsonb("search_overrides").default({}).notNull(),
  },
  (table) => [
    index("chat_sessions_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("chat_sessions_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "chat_sessions_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "chat_sessions_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const chatTurns = pgTable(
  "chat_turns",
  {
    id: text().primaryKey().notNull(),
    sessionId: text("session_id").notNull(),
    role: text().notNull(),
    content: text().notNull(),
    turnOrigin: text("turn_origin"),
    originRunId: text("origin_run_id"),
    originExecutionGeneration: text("origin_execution_generation"),
    originDeliveryRevision: bigint("origin_delivery_revision", { mode: "number" }),
    originQuestionId: text("origin_question_id"),
    originScopeJson: jsonb("origin_scope_json"),
    privacyFloor: text("privacy_floor"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("chat_turns_session_id_idx").using(
      "btree",
      table.sessionId.asc().nullsLast().op("text_ops"),
      table.createdAt.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [chatSessions.id],
      name: "chat_turns_session_id_fkey",
    }).onDelete("cascade"),
    check(
      "chat_turns_turn_origin_check",
      sql`turn_origin = ANY (ARRAY['user'::text, 'brief_suggestion'::text])`,
    ),
  ],
);

export const chatMessageFeedback = pgTable(
  "chat_message_feedback",
  {
    id: text().primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    userId: text("user_id").notNull(),
    threadId: text("thread_id"),
    messageId: text("message_id").notNull(),
    rating: text().notNull(),
    comment: text(),
    question: text(),
    answer: text(),
    model: text(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("chat_message_feedback_user_project_message_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.projectId.asc().nullsLast().op("text_ops"),
      table.messageId.asc().nullsLast().op("text_ops"),
    ),
    index("chat_message_feedback_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "chat_message_feedback_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "chat_message_feedback_user_id_fkey",
    }).onDelete("cascade"),
    check(
      "chat_message_feedback_rating_check",
      sql`rating = ANY (ARRAY['up'::text, 'down'::text])`,
    ),
  ],
);

export const projects = pgTable(
  "projects",
  {
    id: text().primaryKey().notNull(),
    retainDocumentVersions: integer("retain_document_versions"),
    retentionChangedAt: timestamp("retention_changed_at", { withTimezone: true }),
    retentionSweptAt: timestamp("retention_swept_at", { withTimezone: true }),
    indexConfigs: jsonb("index_configs"),
    autoConfirmReindex: boolean("auto_confirm_reindex").default(false).notNull(),
    userId: text("user_id").notNull(),
    name: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    orgId: text("org_id"),
    templateKey: text("template_key"),
    monthlyBudgetCents: integer("monthly_budget_cents"),
    budgetAlertThresholdPercent: integer("budget_alert_threshold_percent")
      .default(80)
      .notNull(),
    budgetAlertLevel: integer("budget_alert_level").default(0).notNull(),
    budgetAlertUpdatedAt: timestamp("budget_alert_updated_at", {
      withTimezone: true,
      mode: "string",
    }),
    artifactRetentionDays: integer("artifact_retention_days"),
    runRetentionDays: integer("run_retention_days").default(30),
    pipeline: jsonb().default({}).notNull(),
    /** Platform-admin-only model mapping per category (migration 0141); never returned to customers. */
    managedModels: jsonb("managed_models").default({}).notNull(),
    systemPrompt: text("system_prompt"),
    budgetPaused: boolean("budget_paused").default(false).notNull(),
    archivedAt: timestamp("archived_at", {
      withTimezone: true,
      mode: "string",
    }),
    isDefault: boolean("is_default").default(false).notNull(),
    slug: text().default(sql`generate_project_slug()`).notNull(),
    /** Narrows organizations.allow_china_providers; both must be true (0102). */
    allowChinaProviders: boolean("allow_china_providers").default(true).notNull(),
  },
  (table) => [
    uniqueIndex("projects_slug_idx").using("btree", table.slug.asc().nullsLast().op("text_ops")),
    uniqueIndex("projects_org_default_idx")
      .using("btree", table.orgId.asc().nullsLast().op("text_ops"))
      .where(sql`is_default`),
    index("projects_archived_at_idx").using(
      "btree",
      table.archivedAt.asc().nullsLast().op("timestamptz_ops"),
      table.updatedAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("projects_org_id_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("text_ops"),
      table.updatedAt.desc().nullsFirst().op("text_ops"),
    ),
    index("projects_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.updatedAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "projects_user_id_fkey",
    }).onDelete("cascade"),
    check(
      "projects_system_prompt_length_check",
      sql`(system_prompt IS NULL) OR (char_length(system_prompt) <= 2000)`,
    ),
  ],
);

/** Every slug a project has used; old slugs keep resolving after renames. */
export const projectSlugs = pgTable(
  "project_slugs",
  {
    slug: text().primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("project_slugs_project_id_idx").using("btree", table.projectId.asc().nullsLast().op("text_ops")),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_slugs_project_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const piiDetections = pgTable(
  "pii_detections",
  {
    id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
    documentId: text("document_id").notNull(),
    runId: text("run_id").notNull(),
    patternType: text("pattern_type").notNull(),
    matchedPrefix: text("matched_prefix").notNull(),
    pageNumber: integer("page_number"),
    byteOffset: integer("byte_offset"),
    redacted: boolean().default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("idx_pii_detections_document_id").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
    ),
    index("idx_pii_detections_run_id").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "pii_detections_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "pii_detections_run_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const chatAnswerEvidenceSpans = pgTable(
  "chat_answer_evidence_spans",
  {
    id: text().primaryKey().notNull(),
    answerId: text("answer_id").notNull(),
    sessionId: text("session_id").notNull(),
    searchSessionId: text("search_session_id"),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    citationIndex: integer("citation_index").notNull(),
    answerStart: integer("answer_start").notNull(),
    answerEnd: integer("answer_end").notNull(),
    answerText: text("answer_text").notNull(),
    sourceText: text("source_text").notNull(),
    sourceStart: integer("source_start").notNull(),
    sourceEnd: integer("source_end").notNull(),
    citation: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("chat_answer_evidence_spans_search_session_idx").on(table.searchSessionId).where(sql`search_session_id is not null`),
    index("chat_answer_evidence_spans_answer_id_idx").using(
      "btree",
      table.answerId.asc().nullsLast().op("int4_ops"),
      table.citationIndex.asc().nullsLast().op("text_ops"),
    ),
    index("chat_answer_evidence_spans_session_id_idx").using(
      "btree",
      table.sessionId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [chatSessions.id],
      name: "chat_answer_evidence_spans_session_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.searchSessionId],
      foreignColumns: [searchSessions.id],
      name: "chat_answer_evidence_spans_search_session_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "chat_answer_evidence_spans_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "chat_answer_evidence_spans_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const parserEvalFixtures = pgTable(
  "parser_eval_fixtures",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    runId: text("run_id"),
    documentId: text("document_id").notNull(),
    name: text().notNull(),
    parser: text().notNull(),
    minMatchRatio: numeric("min_match_ratio", { precision: 8, scale: 6 })
      .default("0")
      .notNull(),
    minBboxRatio: numeric("min_bbox_ratio", { precision: 8, scale: 6 })
      .default("0")
      .notNull(),
    minPageRatio: numeric("min_page_ratio", { precision: 8, scale: 6 })
      .default("0")
      .notNull(),
    requireSelected: boolean("require_selected").default(true).notNull(),
    tags: text().array().default([""]).notNull(),
    notes: text(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("parser_eval_fixtures_document_id_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("parser_eval_fixtures_parser_idx").using(
      "btree",
      table.parser.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("parser_eval_fixtures_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("parser_eval_fixtures_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "parser_eval_fixtures_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "parser_eval_fixtures_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "parser_eval_fixtures_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const parserEvalResults = pgTable(
  "parser_eval_results",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    runId: text("run_id").notNull(),
    documentId: text("document_id").notNull(),
    stageName: text("stage_name").notNull(),
    parser: text().notNull(),
    matchedBlocks: integer("matched_blocks").default(0).notNull(),
    bboxBlocks: integer("bbox_blocks").default(0).notNull(),
    pageBackedBlocks: integer("page_backed_blocks").default(0).notNull(),
    matchRatio: numeric("match_ratio", { precision: 8, scale: 6 })
      .default("0")
      .notNull(),
    bboxRatio: numeric("bbox_ratio", { precision: 8, scale: 6 })
      .default("0")
      .notNull(),
    pageRatio: numeric("page_ratio", { precision: 8, scale: 6 })
      .default("0")
      .notNull(),
    selected: boolean().default(false).notNull(),
    artifactUri: text("artifact_uri"),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("parser_eval_results_document_id_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("parser_eval_results_parser_idx").using(
      "btree",
      table.parser.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("parser_eval_results_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("parser_eval_results_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "parser_eval_results_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "parser_eval_results_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "parser_eval_results_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const uploadSessions = pgTable(
  "upload_sessions",
  {
    apiKeyId: text("api_key_id"),
    allowedProjectIds: text("allowed_project_ids").array(),
    result: jsonb(),
    lastError: text("last_error"),
    reconcileAttempts: integer("reconcile_attempts").default(0).notNull(),
    nextReconcileAt: timestamp("next_reconcile_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    /** A client completing its own files holds the reconciler off the session until then (migration 0196). */
    clientFinalizingUntil: timestamp("client_finalizing_until", { withTimezone: true, mode: "string" }),
    /** When the current run of client holds began; total hold time is capped from it (migration 0196). */
    clientFinalizingSince: timestamp("client_finalizing_since", { withTimezone: true, mode: "string" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).default(sql`now() + interval '24 hours'`).notNull(),
    tags: text().array().default([]).notNull(),
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    orgId: text("org_id"),
    projectId: text("project_id"),
    projectName: text("project_name"),
    templateKey: text("template_key"),
    pipeline: jsonb().default({}).notNull(),
    /** Run origin from the authenticated principal: app (first-party session) or machine (migration 0141). */
    origin: text().default("machine").notNull(),
    status: text().default("pending").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("upload_sessions_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("upload_sessions_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "upload_sessions_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "upload_sessions_org_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "upload_sessions_project_id_fkey",
    }).onDelete("set null"),
  ],
);

export const uploadSessionFiles = pgTable(
  "upload_session_files",
  {
    unknownSize: boolean("unknown_size").default(false).notNull(),
    id: text().primaryKey().notNull(),
    sessionId: text("session_id").notNull(),
    filename: text().notNull(),
    mimeType: text("mime_type").notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    sizeBytes: bigint("size_bytes", { mode: "number" }).default(0).notNull(),
    sourceKey: text("source_key").notNull(),
    uploadMode: text("upload_mode").notNull(),
    uploadId: text("upload_id"),
    partSize: integer("part_size"),
    status: text().default("pending").notNull(),
    etag: text(),
    completedParts: jsonb("completed_parts").default([]).notNull(),
    /** Set once the provider multipart upload of an aborted or failed session was aborted (migration 0196). */
    multipartAbortedAt: timestamp("multipart_aborted_at", { withTimezone: true, mode: "string" }),
    sha256: text(),
    contentIdentity: jsonb("content_identity").$type<{ algorithm: "sha256"; digest: string }>(),
    canonicalId: text("canonical_id"),
    sourcePath: text("source_path").default("").notNull(),
    requestIndex: integer("request_index"),
    clientId: text("client_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("upload_session_files_session_id_idx").using(
      "btree",
      table.sessionId.asc().nullsLast().op("text_ops"),
      table.createdAt.asc().nullsLast().op("text_ops"),
    ),
    index("upload_session_files_source_key_idx").using(
      "btree",
      table.sourceKey.asc().nullsLast().op("text_ops"),
    ),
    // Open multipart uploads still to abort (migration 0196).
    index("upload_session_files_pending_multipart_abort_idx").using(
      "btree",
      table.sessionId.asc().nullsLast().op("text_ops"),
    ).where(sql`(upload_id IS NOT NULL) AND (multipart_aborted_at IS NULL)`),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [uploadSessions.id],
      name: "upload_session_files_session_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const projectRuns = pgTable(
  "project_runs",
  {
    computeInputManifestHash: text("compute_input_manifest_hash"),
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    kind: text().notNull(),
    status: text().notNull(),
    blockedReason: text("blocked_reason"),
    jobId: text("job_id"),
    stage: text().notNull(),
    totalDocuments: bigint("total_documents", { mode: "number" }).default(0).notNull(),
    processedDocuments: bigint("processed_documents", { mode: "number" }).default(0).notNull(),
    pagesTotal: bigint("pages_total", { mode: "number" }).default(0).notNull(),
    pagesProcessed: bigint("pages_processed", { mode: "number" }).default(0).notNull(),
    /** Pages of documents that finished indexing; null when no release that reports it has written the run (migration 20261125T2042). */
    pagesSearchable: bigint("pages_searchable", { mode: "number" }),
    /** When pages_total stopped being provisional; null while documents are still being counted (migration 20261125T2042). */
    pagesCountedAt: timestamp("pages_counted_at", { withTimezone: true, mode: "string" }),
    spendUncheckedPages: bigint("spend_unchecked_pages", { mode: "number" }).default(0).notNull(),
    /** @deprecated Replaced by spentCents (migration 0056); no longer read or written, dropped in a later migration. */
    inputCostCents: numeric("input_cost_cents", { precision: 24, scale: 12, mode: "number" }).default(0).notNull(),
    /** @deprecated Replaced by spentCents (migration 0056); no longer read or written, dropped in a later migration. */
    outputCostCents: numeric("output_cost_cents", { precision: 24, scale: 12, mode: "number" }).default(0).notNull(),
    /**
     * Billed run spend checked against the run cost cap: sum(usage_events.cost_cents)
     * for the run, kept by the usage_events_run_spent_cents trigger (0056). Never write it.
     */
    spentCents: numeric("spent_cents", { precision: 24, scale: 12, mode: "number" }).default(0).notNull(),
    pipeline: jsonb().default({}).notNull(),
    /** Models that served the run per service, as resolved at its first pickup (migration 0192). Operator-facing. */
    resolvedModels: jsonb("resolved_models"),
    /** Run origin from the authenticated principal: app (first-party session) or machine (migration 0141). */
    origin: text().default("machine").notNull(),
    stats: jsonb().default({}).notNull(),
    artifacts: jsonb().default({}).notNull(),
    /** Ingest version of the build that completed the run with extraction; 0 = unknown or reused extraction (migration 0160). */
    ingestVersion: integer("ingest_version").default(0).notNull(),
    /** What that build's pipeline supports (migration 0160). */
    ingestCapabilities: text("ingest_capabilities").array().default(sql`'{}'::text[]`).notNull(),
    runId: text("run_id"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "string",
    }),
    lastHeartbeatAt: timestamp("last_heartbeat_at", {
      withTimezone: true,
      mode: "string",
    }),
    error: text(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    orgId: text("org_id"),
    priority: integer().default(0).notNull(),
    controlState: text("control_state"),
    controlRequestedAt: timestamp("control_requested_at", {
      withTimezone: true,
      mode: "string",
    }),
    artifactsPurgedAt: timestamp("artifacts_purged_at", {
      withTimezone: true,
      mode: "string",
    }),
    failureCount: integer("failure_count").default(0).notNull(),
    deadLetteredAt: timestamp("dead_lettered_at", {
      withTimezone: true,
      mode: "string",
    }),
    deadLetterReason: text("dead_letter_reason"),
    // Creation publishes this only after every Document is durable.
    creationSourceKeys: text("creation_source_keys").array().default([]).notNull(),
    monthlyReservationCents: numeric("monthly_reservation_cents", { mode: "number" }).default(0).notNull(),
    creationReadyAt: timestamp("creation_ready_at", { withTimezone: true, mode: "string" }),
    creationExpiresAt: timestamp("creation_expires_at", { withTimezone: true, mode: "string" })
      .default(sql`now() + interval '5 minutes'`),
    // Null until a Temporal workflow start is confirmed; run-start recovery
    // retries queued runs without one (0029_run_workflow_start_tracking).
    executionGeneration: text("execution_generation").default(sql`gen_random_uuid()::text`),
    workflowStartedAt: timestamp("workflow_started_at", {
      withTimezone: true,
      mode: "string",
    }),
    // Run milestones, each stamped once (0183_run_milestones; worker/src/pipeline/run-milestones.ts).
    workerStartedAt: timestamp("worker_started_at", { withTimezone: true, mode: "string" }),
    firstPageExtractedAt: timestamp("first_page_extracted_at", { withTimezone: true, mode: "string" }),
    firstPageCompletedAt: timestamp("first_page_completed_at", { withTimezone: true, mode: "string" }),
    outcomeRecordedAt: timestamp("outcome_recorded_at", { withTimezone: true, mode: "string" }),
    /** When the run last reached a terminal status (completed or failed); null while active (migration 0200 trigger). */
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
    workflowStartAttempts: integer("workflow_start_attempts").default(0).notNull(),
    workflowStartNextAt: timestamp("workflow_start_next_at", {
      withTimezone: true,
      mode: "string",
    }),
  },
  (table) => [
    index("project_runs_creation_pending_idx").on(table.creationExpiresAt)
      .where(sql`creation_ready_at IS NULL AND workflow_started_at IS NULL`),
    index("project_runs_workflow_start_pending_idx")
      .using("btree", table.createdAt.asc().nullsLast().op("timestamptz_ops"))
      .where(sql`((status = 'queued'::text) AND (workflow_started_at IS NULL))`),
    index("project_runs_dead_letter_idx").using(
      "btree",
      table.controlState.asc().nullsLast().op("timestamptz_ops"),
      table.deadLetteredAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("project_runs_lease_idx").using(
      "btree",
      table.status.asc().nullsLast().op("timestamptz_ops"),
      table.leaseExpiresAt.asc().nullsLast().op("text_ops"),
    ),
    index("project_runs_org_id_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("project_runs_priority_idx").using(
      "btree",
      table.status.asc().nullsLast().op("text_ops"),
      table.priority.desc().nullsFirst().op("int4_ops"),
      table.createdAt.asc().nullsLast().op("timestamptz_ops"),
    ),
    index("project_runs_status_idx").using(
      "btree",
      table.status.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("project_runs_project_id_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("timestamptz_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_runs_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "project_runs_user_id_fkey",
    }).onDelete("cascade"),
    // Migration 0141: the key ledger rows' composite run foreign keys reference.
    unique("project_runs_tenant_scope").on(table.id, table.projectId, table.orgId),
  ],
);

export const searchZeroResults = pgTable(
  "search_zero_results",
  {
    id: text().primaryKey().notNull(),
    sessionId: text("session_id").notNull(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    reason: text().notNull(),
    suggestions: jsonb().default([]).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("search_zero_results_session_idx").on(table.sessionId),
    index("search_zero_results_user_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    index("search_zero_results_project_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [searchSessions.id],
      name: "search_zero_results_session_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "search_zero_results_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "search_zero_results_project_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const projectSearchSettings = pgTable(
  "project_search_settings",
  {
    projectId: text("project_id").primaryKey().notNull(),
    userId: text("user_id").notNull(),
    typoTolerance: boolean("typo_tolerance").default(true).notNull(),
    dedupeByFilename: boolean("dedupe_by_filename").default(true).notNull(),
    rankingRules: jsonb("ranking_rules").default({}).notNull(),
    boosts: jsonb().default({}).notNull(),
    pinnedResults: jsonb("pinned_results").default([]).notNull(),
    synonyms: jsonb().default({}).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    compatSettings: jsonb("compat_settings").default({}).notNull(),
    rules: jsonb().default([]).notNull(),
    compatMetadata: jsonb("compat_metadata").default({}).notNull(),
  },
  (table) => [
    index("project_search_settings_updated_idx").using(
      "btree",
      table.updatedAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_search_settings_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "project_search_settings_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const querySuggestions = pgTable(
  "query_suggestions",
  {
    id: text().primaryKey().notNull(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    phrase: text().notNull(),
    weight: integer().default(1).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("query_suggestions_ws_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("int4_ops"),
      table.weight.desc().nullsFirst().op("int4_ops"),
      table.createdAt.desc().nullsFirst().op("int4_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "query_suggestions_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "query_suggestions_project_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const privacyAuditLog = pgTable(
  "privacy_audit_log",
  {
    id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
    documentId: text("document_id"),
    runId: text("run_id"),
    projectId: text("project_id"),
    modelId: text("model_id").notNull(),
    endpoint: text().notNull(),
    privacyMode: text("privacy_mode").default("standard").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("idx_privacy_audit_log_document_id").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
    ),
    index("idx_privacy_audit_log_project_id").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "privacy_audit_log_document_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "privacy_audit_log_run_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "privacy_audit_log_project_id_fkey",
    }).onDelete("set null"),
  ],
);

export const connectorSyncLog = pgTable(
  "connector_sync_log",
  {
    id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
    connectorId: text("connector_id").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    finishedAt: timestamp("finished_at", {
      withTimezone: true,
      mode: "string",
    }),
    status: text().default("running").notNull(),
    filesAdded: integer("files_added").default(0).notNull(),
    filesUpdated: integer("files_updated").default(0).notNull(),
    filesDeleted: integer("files_deleted").default(0).notNull(),
    errorMessage: text("error_message"),
    costCents: integer("cost_cents").default(0).notNull(),
  },
  (table) => [
    index("idx_connector_sync_log_connector_id").using(
      "btree",
      table.connectorId.asc().nullsLast().op("text_ops"),
    ),
    index("idx_connector_sync_log_started_at").using(
      "btree",
      table.startedAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.connectorId],
      foreignColumns: [projectConnectors.id],
      name: "connector_sync_log_connector_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const oauthAccounts = pgTable(
  "oauth_accounts",
  {
    id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
    userId: text("user_id").notNull(),
    provider: text().notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    accessTokenEncrypted: bytea("access_token_encrypted"),
    refreshTokenEncrypted: bytea("refresh_token_encrypted"),
    tokenExpiresAt: timestamp("token_expires_at", {
      withTimezone: true,
      mode: "string",
    }),
    rawProfile: jsonb("raw_profile").default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("oauth_accounts_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "oauth_accounts_user_id_fkey",
    }).onDelete("cascade"),
    unique("oauth_accounts_provider_provider_account_id_key").on(
      table.provider,
      table.providerAccountId,
    ),
  ],
);

export const ssoAuthRequests = pgTable(
  "sso_auth_requests",
  {
    id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
    state: text().notNull(),
    orgId: text("org_id").notNull(),
    provider: text().notNull(),
    codeVerifier: text("code_verifier"),
    nonce: text(),
    redirectPath: text("redirect_path"),
    linkUserId: text("link_user_id").references(() => user.id, { onDelete: "cascade" }),
    sensitiveUserId: text("sensitive_user_id").references(() => user.id, { onDelete: "cascade" }),
    sensitiveSessionId: text("sensitive_session_id").references(() => session.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
    consumedAt: timestamp("consumed_at", {
      withTimezone: true,
      mode: "string",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("sso_auth_requests_expires_idx").using(
      "btree",
      table.expiresAt.asc().nullsLast().op("timestamptz_ops"),
    ),
    index("sso_auth_requests_org_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("text_ops"),
    ),
    index("sso_auth_requests_provider_idx").using(
      "btree",
      table.provider.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "sso_auth_requests_org_id_fkey",
    }).onDelete("cascade"),
    unique("sso_auth_requests_state_key").on(table.state),
    check("sso_sensitive_binding_check", sql`(${table.sensitiveUserId} is null and ${table.sensitiveSessionId} is null) or (${table.sensitiveUserId} is not null and ${table.sensitiveSessionId} is not null and ${table.linkUserId} is null)`),
    check(
      "sso_auth_requests_provider_check",
      sql`provider = ANY (ARRAY['oidc'::text, 'saml'::text])`,
    ),
  ],
);

/**
 * An org's DNS-verified claim on an email domain
 * (server/db/migrations/0032_sso_domain_verification.sql). One org per verified domain.
 */
export const ssoDomains = pgTable("sso_domains", {
  id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  domain: text().notNull(),
  verificationToken: text("verification_token").notNull(),
  verifiedAt: timestamp("verified_at", { withTimezone: true, mode: "string" }),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true, mode: "string" }),
  lastError: text("last_error"),
  createdByUserId: text("created_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, table => [unique("sso_domains_org_domain_key").on(table.orgId, table.domain),
  uniqueIndex("sso_domains_verified_domain_key").on(table.domain).where(sql`verified_at IS NOT NULL`),
  check("sso_domains_domain_lower_check", sql`${table.domain} = lower(${table.domain})`)]);

/** An IdP identity a signed-in user linked to their account for one org. */
export const ssoIdentityLinks = pgTable("sso_identity_links", {
  id: text().default(sql`gen_random_uuid()`).primaryKey().notNull(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  provider: text().notNull(),
  issuer: text().notNull(),
  subject: text().notNull(),
  email: text().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "string" }),
}, table => [unique("sso_identity_links_org_user_key").on(table.orgId, table.userId),
  unique("sso_identity_links_identity_key").on(table.orgId, table.provider, table.issuer, table.subject),
  check("sso_identity_links_provider_check", sql`${table.provider} IN ('oidc', 'saml')`)]);

export const stripeWebhookEvents = pgTable(
  "stripe_webhook_events",
  {
    eventId: text("event_id").primaryKey().notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    processedAt: timestamp("processed_at", {
      withTimezone: true,
      mode: "string",
    })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("stripe_webhook_events_event_type_idx").using(
      "btree",
      table.eventType.asc().nullsLast().op("text_ops"),
    ),
  ],
);

export const kgNodes = pgTable(
  "kg_nodes",
  {
    id: text().primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    userId: text("user_id").notNull(),
    canonicalName: text("canonical_name").notNull(),
    normalizedName: text("normalized_name").notNull(),
    entityType: text("entity_type").notNull(),
    aliases: jsonb().default([]).notNull(),
    metadata: jsonb().default({}).notNull(),
    mentionCount: integer("mention_count").default(0).notNull(),
    sourceDocumentCount: integer("source_document_count").default(0).notNull(),
    confidence: numeric({ precision: 5, scale: 4 }).default("0.5").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("kg_nodes_lookup_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.entityType.asc().nullsLast().op("text_ops"),
      table.normalizedName.asc().nullsLast().op("text_ops"),
    ),
    index("kg_nodes_rank_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.mentionCount.desc().nullsFirst().op("text_ops"),
      table.sourceDocumentCount.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "kg_nodes_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "kg_nodes_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "kg_nodes_user_id_fkey",
    }).onDelete("cascade"),
    unique("kg_nodes_project_id_normalized_name_entity_type_key").on(
      table.projectId,
      table.normalizedName,
      table.entityType,
    ),
  ],
);

export const kgEdges = pgTable(
  "kg_edges",
  {
    id: text().primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    userId: text("user_id").notNull(),
    sourceNodeId: text("source_node_id").notNull(),
    targetNodeId: text("target_node_id").notNull(),
    predicate: text().notNull(),
    normalizedPredicate: text("normalized_predicate").notNull(),
    confidence: numeric({ precision: 5, scale: 4 }).default("0.5").notNull(),
    weight: integer().default(1).notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("kg_edges_predicate_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("int4_ops"),
      table.normalizedPredicate.asc().nullsLast().op("text_ops"),
      table.weight.desc().nullsFirst().op("text_ops"),
    ),
    index("kg_edges_source_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.sourceNodeId.asc().nullsLast().op("text_ops"),
    ),
    index("kg_edges_target_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.targetNodeId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "kg_edges_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "kg_edges_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "kg_edges_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.sourceNodeId],
      foreignColumns: [kgNodes.id],
      name: "kg_edges_source_node_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.targetNodeId],
      foreignColumns: [kgNodes.id],
      name: "kg_edges_target_node_id_fkey",
    }).onDelete("cascade"),
    unique(
      "kg_edges_project_id_source_node_id_target_node_id_normali_key",
    ).on(
      table.projectId,
      table.sourceNodeId,
      table.targetNodeId,
      table.normalizedPredicate,
    ),
  ],
);

export const kgCommunities = pgTable(
  "kg_communities",
  {
    id: text().primaryKey().notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    userId: text("user_id").notNull(),
    level: integer().default(0).notNull(),
    label: text().notNull(),
    summary: text().notNull(),
    memberCount: integer("member_count").default(0).notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("kg_communities_rank_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("int4_ops"),
      table.level.asc().nullsLast().op("int4_ops"),
      table.memberCount.desc().nullsFirst().op("int4_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "kg_communities_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "kg_communities_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "kg_communities_user_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const orgMemberships = pgTable(
  "org_memberships",
  {
    orgId: text("org_id").notNull(),
    userId: text("user_id").notNull(),
    role: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("org_memberships_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    // One organization per user while DOCSLURP_MAX_ORGS_PER_USER is 1 (migration 0127, services/org-membership-limit.ts).
    // Allowing several means dropping this index and raising that limit.
    uniqueIndex("org_memberships_one_org_per_user").using("btree", table.userId.asc().nullsLast().op("text_ops")),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "org_memberships_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "org_memberships_user_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.orgId, table.userId],
      name: "org_memberships_pkey",
    }),
  ],
);

export const documentTags = pgTable(
  "document_tags",
  {
    documentId: text("document_id").notNull(),
    userId: text("user_id").notNull(),
    tag: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("document_tags_tag_document_idx").on(table.tag, table.documentId),
    index("document_tags_document_id_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
    ),
    index("document_tags_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.tag.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_tags_document_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "document_tags_user_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.documentId, table.tag],
      name: "document_tags_pkey",
    }),
  ],
);

export const apiKeyUsage = pgTable(
  "api_key_usage",
  {
    keyId: text("key_id").notNull(),
    minuteBucket: timestamp("minute_bucket", {
      withTimezone: true,
      mode: "string",
    }).notNull(),
    requestCount: integer("request_count").default(0).notNull(),
    pageCount: integer("page_count").default(0).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.keyId],
      foreignColumns: [apiKeys.id],
      name: "api_key_usage_key_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.keyId, table.minuteBucket],
      name: "api_key_usage_pkey",
    }),
  ],
);

export const kgCommunityMembers = pgTable(
  "kg_community_members",
  {
    communityId: text("community_id").notNull(),
    nodeId: text("node_id").notNull(),
    projectId: text("project_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("kg_community_members_node_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.nodeId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.communityId],
      foreignColumns: [kgCommunities.id],
      name: "kg_community_members_community_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.nodeId],
      foreignColumns: [kgNodes.id],
      name: "kg_community_members_node_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "kg_community_members_project_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.communityId, table.nodeId],
      name: "kg_community_members_pkey",
    }),
  ],
);

export const projectMembers = pgTable(
  "project_members",
  {
    projectId: text("project_id").notNull(),
    userId: text("user_id").notNull(),
    role: text().notNull(),
    invitedByUserId: text("invited_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("project_members_user_id_idx").using(
      "btree",
      table.userId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_members_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.invitedByUserId],
      foreignColumns: [user.id],
      name: "project_members_invited_by_user_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "project_members_user_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.projectId, table.userId],
      name: "project_members_pkey",
    }),
  ],
);

export const projectRunStageStates = pgTable(
  "project_run_stage_states",
  {
    runId: text("run_id").notNull(),
    stageName: text("stage_name").notNull(),
    status: text().notNull(),
    attempts: integer().default(0).notNull(),
    artifactUri: text("artifact_uri"),
    stats: jsonb().default({}).notNull(),
    error: text(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "string",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("project_run_stage_states_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.updatedAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "project_run_stage_states_run_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.runId, table.stageName],
      name: "project_run_stage_states_pkey",
    }),
  ],
);

export const documentRunStageStates = pgTable(
  "document_run_stage_states",
  {
    runId: text("run_id").notNull(),
    documentId: text("document_id").notNull(),
    stageName: text("stage_name").notNull(),
    status: text().notNull(),
    attempts: integer().default(0).notNull(),
    artifactUri: text("artifact_uri"),
    stats: jsonb().default({}).notNull(),
    error: text(),
    failure: jsonb(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "string",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("document_run_stage_states_run_id_idx").using(
      "btree",
      table.runId.asc().nullsLast().op("text_ops"),
      table.documentId.asc().nullsLast().op("text_ops"),
      table.updatedAt.desc().nullsFirst().op("text_ops"),
    ),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "document_run_stage_states_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_run_stage_states_document_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.runId, table.documentId, table.stageName],
      name: "document_run_stage_states_pkey",
    }),
  ],
);

export const chunkEntities = pgTable(
  "chunk_entities",
  {
    chunkId: text("chunk_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    userId: text("user_id").notNull(),
    nodeId: text("node_id").notNull(),
    entityName: text("entity_name").notNull(),
    entityType: text("entity_type").notNull(),
    mentionCount: integer("mention_count").default(1).notNull(),
    confidence: numeric({ precision: 5, scale: 4 }).default("0.5").notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("chunk_entities_lookup_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.entityName.asc().nullsLast().op("text_ops"),
      table.entityType.asc().nullsLast().op("text_ops"),
    ),
    index("chunk_entities_node_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.nodeId.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.chunkId],
      foreignColumns: [documentChunks.id],
      name: "chunk_entities_chunk_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "chunk_entities_project_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "chunk_entities_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [user.id],
      name: "chunk_entities_user_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.nodeId],
      foreignColumns: [kgNodes.id],
      name: "chunk_entities_node_id_fkey",
    }).onDelete("cascade"),
    primaryKey({
      columns: [table.chunkId, table.nodeId],
      name: "chunk_entities_pkey",
    }),
  ],
);
export const creditGrants = pgTable(
  "credit_grants",
  {
    id: text().primaryKey().notNull().default(sql`gen_random_uuid()::text`),
    orgId: text("org_id").notNull(),
    source: text().notNull(),
    externalId: text("external_id"),
    credits: numeric({ precision: 24, scale: 12, mode: "number" }).notNull(),
    reversedCredits: numeric("reversed_credits", { precision: 24, scale: 12, mode: "number" }).default(0).notNull(),
    metadata: jsonb().default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("credit_grants_org_created_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("text_ops"),
      table.createdAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    index("credit_grants_payment_intent_idx")
      .using("btree", sql`(metadata ->> 'paymentIntentId'::text)`)
      .where(sql`(metadata ? 'paymentIntentId'::text)`),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "credit_grants_org_id_fkey",
    }).onDelete("cascade"),
    unique("credit_grants_source_external_id_key").on(table.source, table.externalId),
    check(
      "credit_grants_source_check",
      sql`source = ANY (ARRAY['topup'::text, 'auto_recharge'::text, 'starter'::text, 'promo'::text, 'adjustment'::text, 'refund'::text])`,
    ),
    check("credit_grants_credits_check", sql`credits >= (0)::numeric`),
    check(
      "credit_grants_reversed_check",
      sql`(reversed_credits >= (0)::numeric) AND (reversed_credits <= credits)`,
    ),
  ],
);

export const billingRuntime = pgTable(
  "billing_runtime",
  {
    id: boolean().primaryKey().default(true).notNull(),
    meteringEnforced: boolean("metering_enforced").default(false).notNull(),
    stripeMode: text("stripe_mode"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  () => [
    check("billing_runtime_id_check", sql`id`),
    check("billing_runtime_stripe_mode_check", sql`stripe_mode = ANY (ARRAY['test'::text, 'live'::text])`),
  ],
);

export const storageMeterDays = pgTable(
  "storage_meter_days",
  {
    orgId: text("org_id").notNull(),
    day: date().notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    objectBytes: bigint("object_bytes", { mode: "number" }).default(0).notNull(),
    // You can use { mode: "bigint" } if numbers are exceeding js number limitations
    indexBytes: bigint("index_bytes", { mode: "number" }).default(0).notNull(),
    // Of objectBytes, the figure bytes measured from the asset ledger (migration 0155).
    measuredArtifactBytes: bigint("measured_artifact_bytes", { mode: "number" }).default(0).notNull(),
    credits: numeric({ precision: 24, scale: 12, mode: "number" }).default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.day], name: "storage_meter_days_pkey" }),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "storage_meter_days_org_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const budgetAlerts = pgTable(
  "budget_alerts",
  {
    id: text().primaryKey().notNull().default(sql`gen_random_uuid()::text`),
    orgId: text("org_id").notNull(),
    alertType: text("alert_type").notNull(),
    thresholdPercent: integer("threshold_percent").notNull(),
    currentUsageCents: integer("current_usage_cents").notNull(),
    budgetCents: integer("budget_cents").notNull(),
    notifiedAt: timestamp("notified_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("budget_alerts_org_notified_idx").using(
      "btree",
      table.orgId.asc().nullsLast().op("text_ops"),
      table.notifiedAt.desc().nullsFirst().op("timestamptz_ops"),
    ),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "budget_alerts_org_id_fkey",
    }).onDelete("cascade"),
  ],
);

export const adminStats = pgMaterializedView("admin_stats", {
  hour: timestamp({ withTimezone: true, mode: "string" }),
  // You can use { mode: "bigint" } if numbers are exceeding js number limitations
  runsCount: bigint("runs_count", { mode: "number" }),
  // You can use { mode: "bigint" } if numbers are exceeding js number limitations
  pagesTotal: bigint("pages_total", { mode: "number" }),
  avgCostCents: numeric("avg_cost_cents"),
}).as(
  sql`SELECT date_trunc('hour'::text, created_at) AS hour, count(*) AS runs_count, sum(pages_total)::bigint AS pages_total, avg(output_cost_cents + input_cost_cents) AS avg_cost_cents FROM project_runs GROUP BY (date_trunc('hour'::text, created_at))`,
);

export const searchExperimentResults = pgView("search_experiment_results", {
  experimentId: text("experiment_id"),
  name: text(),
  variant: text(),
  // You can use { mode: "bigint" } if numbers are exceeding js number limitations
  queryCount: bigint("query_count", { mode: "number" }),
  avgResultCount: numeric("avg_result_count"),
  ctr: doublePrecision(),
}).as(
  sql`SELECT e.id AS experiment_id, e.name, s.variant, count(DISTINCT s.id) AS query_count, avg(s.result_count) AS avg_result_count, sum( CASE WHEN sr.clicked THEN 1 ELSE 0 END)::double precision / NULLIF(count(sr.id)::double precision, 0::double precision) AS ctr FROM search_experiments e JOIN search_sessions s ON s.variant = e.id OR s.variant = e.name LEFT JOIN search_session_results sr ON sr.session_id = s.id GROUP BY e.id, e.name, s.variant`,
);

export const pageWorkTasks = pgTable("page_work_tasks", {
  runId: text("run_id").notNull().references(() => projectRuns.id, { onDelete: "cascade" }),
  documentId: text("document_id").notNull().references(() => documents.id, { onDelete: "cascade" }),
  pageNumber: integer("page_number").notNull(),
  status: text("status").notNull().default("queued"),
  leaseId: text("lease_id"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "string" }),
  workerId: text("worker_id"),
  attempts: integer("attempts").notNull().default(0),
  result: jsonb("result"),
  startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }),
  completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
  payload: jsonb("payload"),
}, table => [primaryKey({ columns: [table.runId, table.documentId, table.pageNumber] }),
  index("page_work_tasks_pending_idx").on(table.runId, table.status),
  index("page_work_tasks_status_run_idx").on(table.status, table.runId),
  check("page_work_tasks_page_number_check", sql`${table.pageNumber} > 0`)]);

/**
 * Per-org worker slot tokens (server/db/migrations/0031_worker_slot_tokens.sql): one
 * row per slot an org may hold; a held token carries the lease. The
 * worker_slot_leases view lists held tokens.
 */
export const workerSlotTokens = pgTable("worker_slot_tokens", {
  orgKey: text("org_key").notNull(),
  slotNo: integer("slot_no").notNull(),
  leaseId: text("lease_id"),
  runId: text("run_id"),
  kind: text("kind"),
  workerId: text("worker_id"),
  acquiredAt: timestamp("acquired_at", { withTimezone: true, mode: "string" }),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
}, table => [primaryKey({ columns: [table.orgKey, table.slotNo], name: "worker_slot_tokens_pkey" }),
  uniqueIndex("worker_slot_tokens_lease_idx").on(table.leaseId).where(sql`lease_id IS NOT NULL`),
  index("worker_slot_tokens_live_idx").on(table.expiresAt).where(sql`lease_id IS NOT NULL`),
  check("worker_slot_tokens_slot_no_check", sql`${table.slotNo} >= 0`),
  check("worker_slot_tokens_kind_check", sql`${table.kind} IS NULL OR ${table.kind} IN ('page', 'stage')`),
  check("worker_slot_tokens_lease_check", sql`(${table.leaseId} IS NULL) = (${table.expiresAt} IS NULL)`)]);

/**
 * Credit debits not yet applied to the org's balance
 * (server/db/migrations/0030_pending_credit_debits.sql). Insert-only on the hot path;
 * apply_pending_org_debits() moves them into the balance and the ledger.
 */
export const creditDebitsPending = pgTable("credit_debits_pending", {
  id: uuid("id").primaryKey().defaultRandom().notNull(),
  orgId: text("org_id").notNull(),
  userId: text("user_id"),
  runId: text("run_id"),
  projectId: text("project_id"),
  reason: text("reason").default("usage").notNull(),
  credits: numeric("credits", { precision: 24, scale: 12 }).notNull(),
  metadata: jsonb("metadata").default({}).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, table => [index("credit_debits_pending_org_idx").on(table.orgId),
  check("credit_debits_pending_credits_check", sql`${table.credits} > 0`)]);

export const workerMaintenanceLeases = pgTable("worker_maintenance_leases", {
  name: text("name").primaryKey().notNull(),
  holder: text("holder").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
});

export const mcpOAuthClients = pgTable("mcp_oauth_clients", {
  id: text().primaryKey(), name: text().notNull(), redirectUris: jsonb("redirect_uris").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  firstParty: boolean("first_party").default(false).notNull(),
});
export const mcpOAuthRequests = pgTable("mcp_oauth_requests", {
  id: text().primaryKey(), clientId: text("client_id").notNull().references(() => mcpOAuthClients.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull().references(() => session.id, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(), resource: text().notNull(), scopes: jsonb().notNull(), challenge: text().notNull(), state: text(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(), consumedAt: timestamp("consumed_at", { withTimezone: true }),
}, table => [index("mcp_oauth_requests_expiry_idx").on(table.expiresAt)]);
export const mcpOAuthGrants = pgTable("mcp_oauth_grants", {
  apiKeyId: text("api_key_id").notNull().references(() => apiKeys.id, { onDelete: "cascade" }),
  id: text().primaryKey(), clientId: text("client_id").notNull().references(() => mcpOAuthClients.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  resource: text().notNull(), scopes: jsonb().notNull(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, table => [index("mcp_oauth_grants_user_idx").on(table.userId), uniqueIndex("mcp_oauth_grants_api_key_id_idx").on(table.apiKeyId)]);
export const mcpOAuthTokens = pgTable("mcp_oauth_tokens", {
  hash: text().primaryKey(), grantId: text("grant_id").notNull().references(() => mcpOAuthGrants.id, { onDelete: "cascade" }),
  kind: text().notNull(), redirectUri: text("redirect_uri"), challenge: text(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(), consumedAt: timestamp("consumed_at", { withTimezone: true }),
}, table => [index("mcp_oauth_tokens_grant_idx").on(table.grantId), check("mcp_oauth_tokens_kind_check", sql`${table.kind} in ('code','access','refresh')`)]);
export const mcpOAuthDeviceCodes = pgTable("mcp_oauth_device_codes", {
  deviceCodeHash: text("device_code_hash").primaryKey(), userCodeHash: text("user_code_hash").notNull().unique(),
  clientId: text("client_id").notNull().references(() => mcpOAuthClients.id, { onDelete: "cascade" }),
  resource: text().notNull(), scopes: jsonb().notNull(), intervalSeconds: integer("interval_seconds").default(5).notNull(),
  lastPolledAt: timestamp("last_polled_at", { withTimezone: true }), expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  grantId: text("grant_id").references(() => mcpOAuthGrants.id, { onDelete: "cascade" }),
  approvedAt: timestamp("approved_at", { withTimezone: true }), deniedAt: timestamp("denied_at", { withTimezone: true }),
  consumedAt: timestamp("consumed_at", { withTimezone: true }), requesterIp: text("requester_ip"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, table => [index("mcp_oauth_device_codes_expiry_idx").on(table.expiresAt)]);
export const mcpOAuthDeviceAttempts = pgTable("mcp_oauth_device_attempts", {
  id: bigserial({ mode: "number" }).primaryKey(), userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  ip: text(), createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, table => [index("mcp_oauth_device_attempts_user_idx").on(table.userId, table.createdAt), index("mcp_oauth_device_attempts_ip_idx").on(table.ip, table.createdAt), index("mcp_oauth_device_attempts_created_idx").on(table.createdAt)]);

/**
 * Content-addressed embedding reuse pointers (server/db/migrations/0034_embedding_reuse_refs.sql):
 * per-org embed key -> embedding artifact chunk holding the vector.
 */
export const embeddingReuseRefs = pgTable("embedding_reuse_refs", {
  orgId: text("org_id").notNull(),
  embedKey: text("embed_key").notNull(),
  artifactUri: text("artifact_uri").notNull(),
  chunkIndex: integer("chunk_index").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, table => [primaryKey({ columns: [table.orgId, table.embedKey], name: "embedding_reuse_refs_pkey" }),
  foreignKey({ columns: [table.orgId], foreignColumns: [organizations.id], name: "embedding_reuse_refs_org_id_fkey" }).onDelete("cascade"),
  index("embedding_reuse_refs_artifact_uri_idx").using("btree", table.artifactUri.asc().nullsLast().op("text_ops"))]);

export const documentPageStates = pgTable(
  "document_page_states",
  {
    documentId: text("document_id").notNull(),
    pageNumber: integer("page_number").notNull(),
    pageLabel: text("page_label"),
    labelSource: text("label_source").default("none").notNull(),
    mapped: boolean().default(false).notNull(),
    embeddedAt: timestamp("embedded_at", { withTimezone: true, mode: "string" }),
    embeddingModel: text("embedding_model"),
    /** The exact embedding space as an `llm://` URI (migration 0192). Operator-facing. */
    embeddingModelUri: text("embedding_model_uri"),
    state: text().default("unseen").notNull(),
    claimedByRun: text("claimed_by_run"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true, mode: "string" }),
    materializedBy: text("materialized_by"),
    costCredits: numeric("cost_credits", { precision: 12, scale: 4, mode: "number" }).default(0).notNull(),
    failureReason: text("failure_reason"),
    attempts: integer().default(0).notNull(),
    feeBilledRun: text("fee_billed_run"),
    feeBilledAt: timestamp("fee_billed_at", { withTimezone: true, mode: "string" }),
    modelReadRun: text("model_read_run"),
    modelReadPages: integer("model_read_pages"),
    readBilledRun: text("read_billed_run"),
    readText: text("read_text"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.pageNumber], name: "document_page_states_pkey" }),
    index("document_page_states_doc_state_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
      table.state.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_page_states_document_id_fkey",
    }).onDelete("cascade"),
    check("document_page_states_page_number_check", sql`page_number >= 1`),
    check(
      "document_page_states_label_source_check",
      sql`label_source IN ('pdf-page-labels','ocr-calibrated','none')`,
    ),
    check(
      "document_page_states_state_check",
      sql`state IN ('unseen','claimed','parsed','pii-checked','indexed','failed','blocked-pii')`,
    ),
    check(
      "document_page_states_materialized_by_check",
      sql`materialized_by IN ('ingest','query','full-index','backfill')`,
    ),
  ],
);

/**
 * Document asset ledger (migration 0141, docs/extraction/doppler-figures.md "Asset ledger"): one row per image Doppler
 * reports for a document, extracted or not. Tenant scope is tied to the document by the composite foreign key on
 * documents (id, project_id, org_id); CHECK constraints (closed enums, bounds, status consistency) live in the migration.
 */
export const documentAssets = pgTable("document_assets", {
  documentId: text("document_id").notNull(),
  orgId: text("org_id").notNull(),
  projectId: text("project_id").notNull(),
  runId: text("run_id"),
  assetId: text("asset_id").notNull(),
  pageNumber: integer("page_number").notNull(),
  kind: text().notNull(),
  fate: text().notNull(),
  status: text().notNull(),
  reason: text(),
  resumable: boolean().default(false).notNull(),
  source: text(),
  format: text(),
  bytes: integer(),
  sha256: text(),
  width: integer(),
  height: integer(),
  repeatOf: text("repeat_of"),
  fallback: text(),
  linkPath: text("link_path"),
  fileOf: text("file_of"),
  storageKey: text("storage_key"),
  // Migration 0156: none (no file), pending (written before its upload), stored (landed and checked; served and billed).
  storageState: text("storage_state").default("none").notNull(),
  objNum: integer("obj_num"),
  objGen: integer("obj_gen"),
  bbox: doublePrecision().array(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.documentId, table.assetId], name: "document_assets_pkey" }),
  foreignKey({
    columns: [table.documentId, table.projectId, table.orgId],
    foreignColumns: [documents.id, documents.projectId, documents.orgId],
    name: "document_assets_document_scope_fkey",
  }).onDelete("cascade").onUpdate("cascade"),
  foreignKey({ columns: [table.orgId], foreignColumns: [organizations.id], name: "document_assets_org_id_fkey" }).onDelete("cascade"),
  // ON DELETE SET NULL (run_id) in the migration: only the run column is cleared, never the tenant columns.
  foreignKey({
    columns: [table.runId, table.projectId, table.orgId],
    foreignColumns: [projectRuns.id, projectRuns.projectId, projectRuns.orgId],
    name: "document_assets_run_scope_fkey",
  }),
  index("document_assets_org_document_idx").on(table.orgId, table.documentId, table.pageNumber, table.assetId),
  index("document_assets_storage_key_idx").on(table.documentId, table.storageKey).where(sql`storage_key IS NOT NULL`),
  index("document_assets_resumable_idx").on(table.orgId, table.documentId).where(sql`resumable`),
  index("document_assets_run_idx").on(table.runId).where(sql`run_id IS NOT NULL`),
]);

/**
 * Page extract records (migration 0188): how each page's text was produced, one row per (document, page, run, pass).
 * Labels only; closed vocabularies and bounds are CHECK constraints in the migration (packages/shared page-extracts.ts).
 */
export const documentPageExtracts = pgTable("document_page_extracts", {
  documentId: text("document_id").notNull(),
  orgId: text("org_id").notNull(),
  projectId: text("project_id").notNull(),
  runId: text("run_id").notNull(),
  pageNumber: integer("page_number").notNull(),
  // Migration 0193 adds the contributing pass `video-frames` (a video's sampled-frame read), which is never final.
  pass: text().notNull(),
  method: text().notNull(),
  engine: text(),
  memberId: text("member_id"),
  region: text(),
  billedClass: text("billed_class"),
  tags: text().array().default(sql`'{}'`).notNull(),
  confidence: real(),
  plausibility: real(),
  textBytes: integer("text_bytes"),
  finishReason: text("finish_reason"),
  durationMs: integer("duration_ms"),
  // Migration 0191: the model that served the pass as an llm:// URI, and the run's levels at the time (operator-facing).
  modelUri: text("model_uri"),
  modelClass: text("model_class"),
  isFinal: boolean("is_final").default(false).notNull(),
  supersededByPass: text("superseded_by_pass"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.documentId, table.pageNumber, table.runId, table.pass], name: "document_page_extracts_pkey" }),
  foreignKey({
    columns: [table.documentId, table.projectId, table.orgId],
    foreignColumns: [documents.id, documents.projectId, documents.orgId],
    name: "document_page_extracts_document_id_fkey",
  }).onDelete("cascade").onUpdate("cascade"),
  foreignKey({ columns: [table.orgId], foreignColumns: [organizations.id], name: "document_page_extracts_org_id_fkey" }).onDelete("cascade"),
  foreignKey({
    columns: [table.runId, table.projectId, table.orgId],
    foreignColumns: [projectRuns.id, projectRuns.projectId, projectRuns.orgId],
    name: "document_page_extracts_run_scope_fkey",
  }).onDelete("cascade"),
  index("document_page_extracts_run_idx").on(table.runId),
  uniqueIndex("document_page_extracts_one_final_idx").on(table.documentId, table.pageNumber).where(sql`is_final`),
]);

/**
 * Operator-only PII findings (migration 20261126T0225): per withheld page (0: no page) and category, the detector's
 * confidence, or null with the rule's validation basis. No tenant-facing route or serializer reads this table.
 */
export const piiPageFindings = pgTable("pii_page_findings", {
  documentId: text("document_id").notNull(),
  orgId: text("org_id").notNull(),
  projectId: text("project_id").notNull(),
  runId: text("run_id").notNull(),
  pageNumber: integer("page_number").notNull(),
  patternType: text("pattern_type").notNull(),
  detector: text().notNull(),
  validation: text().notNull(),
  confidence: real(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.documentId, table.pageNumber, table.patternType], name: "pii_page_findings_pkey" }),
  foreignKey({
    columns: [table.documentId, table.projectId, table.orgId],
    foreignColumns: [documents.id, documents.projectId, documents.orgId],
    name: "pii_page_findings_document_id_fkey",
  }).onDelete("cascade").onUpdate("cascade"),
]);

/** Whether a document's Markdown is committed and how far its images got (migration 0141); one row per document. */
export const documentExtractionLevels = pgTable("document_extraction_levels", {
  documentId: text("document_id").primaryKey().notNull(),
  orgId: text("org_id").notNull(),
  projectId: text("project_id").notNull(),
  runId: text("run_id"),
  markdownComplete: boolean("markdown_complete").default(false).notNull(),
  imagesStatus: text("images_status").default("none").notNull(),
  imagesExitCode: smallint("images_exit_code"),
  manifestVersion: smallint("manifest_version"),
  dopplerBuild: text("doppler_build"),
  manifestKey: text("manifest_key"),
  manifestSha256: text("manifest_sha256"),
  sourceSha256: text("source_sha256"),
  settingsSha256: text("settings_sha256"),
  resumes: integer().default(0).notNull(),
  lastCutPage: integer("last_cut_page"),
  deadlineMs: integer("deadline_ms"),
  assetsTotal: integer("assets_total").default(0).notNull(),
  assetsExtracted: integer("assets_extracted").default(0).notNull(),
  assetsNotExtracted: integer("assets_not_extracted").default(0).notNull(),
  assetsUnlinked: integer("assets_unlinked").default(0).notNull(),
  assetsResumable: integer("assets_resumable").default(0).notNull(),
  sourceCopy: integer("source_copy").default(0).notNull(),
  sourceDecode: integer("source_decode").default(0).notNull(),
  sourceRender: integer("source_render").default(0).notNull(),
  assetBytes: bigint("asset_bytes", { mode: "number" }).default(0).notNull(),
  // Migration 0156: false after a re-run that skipped the figure step (rows kept, not served, counted or billed).
  assetsCurrent: boolean("assets_current").default(true).notNull(),
  // Migration 0156: uploads a crash left pending (resumable work, adopted without a VM) and the folder files' bytes.
  assetsPending: integer("assets_pending").default(0).notNull(),
  folderBytes: bigint("folder_bytes", { mode: "number" }).default(0).notNull(),

  // Migration 0159: the resume runner's queue and lease (one per document).
  resumeAfter: timestamp("resume_after", { withTimezone: true, mode: "string" }),
  resumeLeaseUntil: timestamp("resume_lease_until", { withTimezone: true, mode: "string" }),
  resumeLeaseOwner: text("resume_lease_owner"),
  resumeBlocked: text("resume_blocked"),
  resumeFailures: integer("resume_failures").default(0).notNull(),
  // Lifetime resume VM launches (reset only by a new run) and the audit cursor.
  resumeVmLaunches: integer("resume_vm_launches").default(0).notNull(),
  resumeUnitFailures: jsonb("resume_unit_failures").default({}).notNull(),
  // Migration 0161: measured resume VM time, resumes in a row without progress, request grants, and when the block was set.
  resumeVmMs: bigint("resume_vm_ms", { mode: "number" }).default(0).notNull(),
  resumeStalls: integer("resume_stalls").default(0).notNull(),
  resumeGrants: integer("resume_grants").default(0).notNull(),
  resumeBlockedAt: timestamp("resume_blocked_at", { withTimezone: true, mode: "string" }),
  resumeUnitStalls: jsonb("resume_unit_stalls").default({}).notNull(),
  auditedAt: timestamp("audited_at", { withTimezone: true, mode: "string" }),
  gaps: jsonb(),
  shards: integer().default(0).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, (table) => [
  foreignKey({
    columns: [table.documentId, table.projectId, table.orgId],
    foreignColumns: [documents.id, documents.projectId, documents.orgId],
    name: "document_extraction_levels_document_scope_fkey",
  }).onDelete("cascade").onUpdate("cascade"),
  foreignKey({ columns: [table.orgId], foreignColumns: [organizations.id], name: "document_extraction_levels_org_id_fkey" }).onDelete("cascade"),
  foreignKey({
    columns: [table.runId, table.projectId, table.orgId],
    foreignColumns: [projectRuns.id, projectRuns.projectId, projectRuns.orgId],
    name: "document_extraction_levels_run_scope_fkey",
  }),
  index("document_extraction_levels_resumable_idx").on(table.orgId, table.updatedAt, table.documentId).where(sql`images_status = 'resumable'`),
  index("document_extraction_levels_org_idx").on(table.orgId, table.projectId),
  index("document_extraction_levels_run_idx").on(table.runId).where(sql`run_id IS NOT NULL`),
]);

/** Migration 0159: resume VM time per organization per UTC day (the runner's daily budget). */
export const figureResumeOrgDays = pgTable("figure_resume_org_days", {
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  day: date().notNull(),
  launches: integer().default(0).notNull(),
  vmMs: bigint("vm_ms", { mode: "number" }).default(0).notNull(),
  reservedMs: bigint("reserved_ms", { mode: "number" }).default(0).notNull(),
}, (table) => [primaryKey({ columns: [table.orgId, table.day], name: "figure_resume_org_days_pkey" })]);

/** Migration 0159: applied figure resume proposals (single-use chat tokens). */
export const figureResumeProposalUses = pgTable("figure_resume_proposal_uses", {
  jti: text().primaryKey().notNull(),
  orgId: text("org_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  usedAt: timestamp("used_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, (table) => [index("figure_resume_proposal_uses_used_idx").on(table.usedAt)]);

/** Migration 0141: one row per shard manifest of a sharded document (resume runs per shard). */
export const documentExtractionShards = pgTable("document_extraction_shards", {
  documentId: text("document_id").notNull(),
  orgId: text("org_id").notNull(),
  projectId: text("project_id").notNull(),
  runId: text("run_id"),
  firstPage: integer("first_page").notNull(),
  lastPage: integer("last_page").notNull(),
  manifestKey: text("manifest_key").notNull(),
  manifestSha256: text("manifest_sha256").notNull(),
  sourceSha256: text("source_sha256").notNull(),
  settingsSha256: text("settings_sha256").notNull(),
  imagesStatus: text("images_status").notNull(),
  assetsResumable: integer("assets_resumable").default(0).notNull(),
  resumes: integer().default(0).notNull(),
  lastCutPage: integer("last_cut_page"),
  deadlineMs: integer("deadline_ms"),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.documentId, table.firstPage], name: "document_extraction_shards_pkey" }),
  foreignKey({
    columns: [table.documentId, table.projectId, table.orgId],
    foreignColumns: [documents.id, documents.projectId, documents.orgId],
    name: "document_extraction_shards_document_scope_fkey",
  }).onDelete("cascade").onUpdate("cascade"),
  foreignKey({ columns: [table.orgId], foreignColumns: [organizations.id], name: "document_extraction_shards_org_id_fkey" }).onDelete("cascade"),
  foreignKey({
    columns: [table.runId, table.projectId, table.orgId],
    foreignColumns: [projectRuns.id, projectRuns.projectId, projectRuns.orgId],
    name: "document_extraction_shards_run_scope_fkey",
  }),
  index("document_extraction_shards_resumable_idx").on(table.orgId, table.updatedAt, table.documentId, table.firstPage).where(sql`images_status = 'resumable'`),
]);

export const documentMaps = pgTable(
  "document_maps",
  {
    documentId: text("document_id").primaryKey().notNull(),
    runId: text("run_id").notNull(),
    version: integer().default(1).notNull(),
    nodes: jsonb().notNull(),
    terms: jsonb().default([]).notNull(),
    labelSegments: jsonb("label_segments").default([]).notNull(),
    coverage: real().default(0).notNull(),
    siphonPages: integer("siphon_pages").default(0).notNull(),
    siphonDecisions: jsonb("siphon_decisions").default([]).notNull(),
    searchText: tsvector("search_text"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    index("document_maps_search_idx").using("gin", table.searchText.asc().nullsLast().op("tsvector_ops")),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_maps_document_id_fkey",
    }).onDelete("cascade"),
  ],
);

/** Summary tree build state, one row per document (migration 0164; packages/shared/src/summary-tree.ts). No text. */
export const documentSummaryTrees = pgTable(
  "document_summary_trees",
  {
    documentId: text("document_id").primaryKey().notNull(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id"),
    status: text().default("pending").notNull(),
    skipReason: text("skip_reason"),
    treeKeyVersion: integer("tree_key_version").default(1).notNull(),
    configHash: text("config_hash"),
    embeddingModel: text("embedding_model"),
    dimension: integer(),
    leafCount: integer("leaf_count").default(0).notNull(),
    nodeCount: integer("node_count").default(0).notNull(),
    levelCount: integer("level_count").default(0).notNull(),
    rootNodeId: text("root_node_id"),
    error: text(),
    /** Who holds a `building` row (migration 0166). */
    buildOwner: text("build_owner"),
    /** Builds that took the document (migration 0169); a queued removal carries the value it was asked at. */
    buildGeneration: bigint("build_generation", { mode: "number" }).default(0).notNull(),
    builtAt: timestamp("built_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    index("document_summary_trees_project_status_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.status.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_summary_trees_document_id_fkey",
    }).onDelete("cascade"),
  ],
);

/** Summary tree node registry (migration 0164): hash, level, parent, status and chunk range. No summary text. */
export const documentSummaryTreeNodes = pgTable(
  "document_summary_tree_nodes",
  {
    id: text().primaryKey().notNull(),
    documentId: text("document_id").notNull(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id"),
    nodeHash: text("node_hash").notNull(),
    level: integer().notNull(),
    parentId: text("parent_id"),
    ordinal: integer().default(0).notNull(),
    status: text().default("pending").notNull(),
    chunkStart: integer("chunk_start").notNull(),
    chunkEnd: integer("chunk_end").notNull(),
    pageStart: integer("page_start"),
    pageEnd: integer("page_end"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    index("document_summary_tree_nodes_document_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
      table.level.asc().nullsLast().op("int4_ops"),
      table.ordinal.asc().nullsLast().op("int4_ops"),
    ),
    index("document_summary_tree_nodes_hash_idx").using(
      "btree",
      table.documentId.asc().nullsLast().op("text_ops"),
      table.nodeHash.asc().nullsLast().op("text_ops"),
    ),
    index("document_summary_tree_nodes_parent_idx").using("btree", table.parentId.asc().nullsLast().op("text_ops")).where(sql`parent_id IS NOT NULL`),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_summary_tree_nodes_document_id_fkey",
    }).onDelete("cascade"),
  ],
);

/** Summary tree backfill jobs (migration 0166; worker/src/summary-tree/backfill-job.ts). Counters and settings only. */
export const summaryTreeJobs = pgTable(
  "summary_tree_jobs",
  {
    id: text().primaryKey().notNull(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    userId: text("user_id").notNull(),
    status: text().default("queued").notNull(),
    blockedReason: text("blocked_reason"),
    resumeAfter: timestamp("resume_after", { withTimezone: true, mode: "string" }),
    estimate: jsonb().default({}).notNull(),
    maxCostCents: numeric("max_cost_cents", { precision: 12, scale: 4, mode: "number" }).notNull(),
    documentsTotal: integer("documents_total").default(0).notNull(),
    documentsReady: integer("documents_ready").default(0).notNull(),
    documentsSkipped: integer("documents_skipped").default(0).notNull(),
    documentsPartial: integer("documents_partial").default(0).notNull(),
    nodesBuilt: integer("nodes_built").default(0).notNull(),
    modelCalls: integer("model_calls").default(0).notNull(),
    inputTokens: bigint("input_tokens", { mode: "number" }).default(0).notNull(),
    outputTokens: bigint("output_tokens", { mode: "number" }).default(0).notNull(),
    costCents: numeric("cost_cents", { precision: 12, scale: 4, mode: "number" }).default(0).notNull(),
    cursor: text(),
    error: text(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "string" }),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    outstandingCalls: integer("outstanding_calls").default(0).notNull(),
    // Fair claiming and parking (migration 0168).
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true, mode: "string" }),
    parkCount: integer("park_count").default(0).notNull(),
    parkedSince: timestamp("parked_since", { withTimezone: true, mode: "string" }),
  },
  (table) => [
    check("summary_tree_jobs_outstanding_calls_nonnegative", sql`${table.outstandingCalls} >= 0`),
    index("summary_tree_jobs_org_attempt_idx").using("btree", table.orgId.asc().nullsLast().op("text_ops"), table.lastAttemptAt.asc().nullsLast().op("timestamptz_ops")),
    uniqueIndex("summary_tree_jobs_one_active_per_project").using("btree", table.projectId.asc().nullsLast().op("text_ops")).where(sql`status IN ('queued', 'running', 'blocked')`),
    index("summary_tree_jobs_claim_idx").using("btree", table.status.asc().nullsLast().op("text_ops"), table.createdAt.asc().nullsLast().op("timestamptz_ops")),
    index("summary_tree_jobs_project_idx").using("btree", table.projectId.asc().nullsLast().op("text_ops"), table.createdAt.asc().nullsLast().op("timestamptz_ops")),
    foreignKey({ columns: [table.orgId], foreignColumns: [organizations.id], name: "summary_tree_jobs_org_id_fkey" }).onDelete("cascade"),
    foreignKey({ columns: [table.projectId], foreignColumns: [projects.id], name: "summary_tree_jobs_project_id_fkey" }).onDelete("cascade"),
    foreignKey({ columns: [table.userId], foreignColumns: [user.id], name: "summary_tree_jobs_user_id_fkey" }).onDelete("cascade"),
  ],
);

export const documentPageVectors = pgTable(
  "document_page_vectors",
  {
    documentId: text("document_id").notNull(),
    pageNumber: integer("page_number").notNull(),
    model: text().notNull(),
    /** The exact embedding space as an `llm://` URI (migration 0192). Operator-facing. */
    modelUri: text("model_uri"),
    dims: integer().notNull(),
    bits: bytea().notNull(),
    int8: bytea().notNull(),
    scale: real().notNull(),
    projectId: text("project_id").notNull(),
    orgId: text("org_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.pageNumber, table.model], name: "document_page_vectors_pkey" }),
    index("document_page_vectors_project_idx").using(
      "btree",
      table.projectId.asc().nullsLast().op("text_ops"),
      table.model.asc().nullsLast().op("text_ops"),
    ),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_page_vectors_document_id_fkey",
    }).onDelete("cascade"),
  ],
);

/** Durable intake identity; response cache expiry never authorizes new work. */
export const intakeRequestReceipts = pgTable("intake_request_receipts", {
  idempotencyKey: text("idempotency_key").notNull(),
  routeKey: text("route_key").notNull(),
  requestHash: text("request_hash").notNull(),
  stableResult: jsonb("stable_result"),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  runId: text("run_id").unique().references(() => projectRuns.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  /** The live claim on this key: who holds it and until when (the deadline is fixed when the claim is taken). */
  claimToken: text("claim_token"),
  claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true, mode: "string" }),
}, table => [primaryKey({ columns: [table.idempotencyKey, table.routeKey] })]);


/** Global operational records contain no customer content or tenant identifiers. */
export const computePriceObservations = pgTable("compute_price_observations", {
  id: text().primaryKey().notNull(), offerId: text("offer_id").notNull(),
  provider: text().notNull(), sku: text().notNull(), region: text().notNull(), market: text().notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true, mode: "string" }).notNull(),
  validUntil: timestamp("valid_until", { withTimezone: true, mode: "string" }).notNull(),
  sourceUrl: text("source_url").notNull(), sourceHash: text("source_hash").notNull(),
  nativeCurrency: text("native_currency").notNull(), nativePerHour: numeric("native_per_hour").notNull(),
  usdPerNative: numeric("usd_per_native").notNull(),
  fxObservedAt: timestamp("fx_observed_at", { withTimezone: true, mode: "string" }).notNull(),
  fxSourceUrl: text("fx_source_url").notNull(), usdPerHour: numeric("usd_per_hour").notNull(),
  egressUsdPerGiB: numeric("egress_usd_per_gib").notNull(),
  billingMinimumSeconds: integer("billing_minimum_seconds").notNull(),
  billingQuantumSeconds: integer("billing_quantum_seconds").notNull(),
}, (table) => [unique("compute_price_id_offer_unique").on(table.id, table.offerId)]);

export const computeCalibrationObservations = pgTable("compute_calibration_observations", {
  id: text().primaryKey().notNull(), profileId: text("profile_id").notNull(),
  priceId: text("price_id").notNull(),
  offerId: text("offer_id").notNull(),
  imageHash: text("image_hash").notNull(), isolationPolicy: text("isolation_policy").notNull(),
  engine: text().notNull(), workload: text().notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true, mode: "string" }).notNull(),
  validUntil: timestamp("valid_until", { withTimezone: true, mode: "string" }).notNull(),
  attempted: integer().notNull(), succeeded: integer().notNull(), failed: integer().notNull(), slots: integer().notNull(),
  startupP95Ms: integer("startup_p95_ms").notNull(), serviceP95MsPerPage: integer("service_p95_ms_per_page").notNull(),
  transferMsPerMiB: numeric("transfer_ms_per_mib").notNull(), idleTailMs: integer("idle_tail_ms").notNull(),
  allocatedMs: bigint("allocated_ms", { mode: "number" }).notNull(), sourceHash: text("source_hash").notNull(),
}, (table) => [foreignKey({ columns: [table.priceId, table.offerId], foreignColumns: [computePriceObservations.id, computePriceObservations.offerId] })]);

export const projectRunBriefs = pgTable(
  "project_run_briefs",
  {
    runId: text("run_id").primaryKey().notNull(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    executionGeneration: text("execution_generation").notNull(),
    enrolled: boolean().default(false).notNull(),
    workStatus: text("work_status").default("idle").notNull(),
    passCompleted: text("pass_completed").default("none").notNull(),
    pendingDirty: boolean("pending_dirty").default(false).notNull(),
    lastDirtyAt: timestamp("last_dirty_at", { withTimezone: true, mode: "string" }),
    nextDueAt: timestamp("next_due_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    runCompletedAt: timestamp("run_completed_at", { withTimezone: true, mode: "string" }),
    claimToken: uuid("claim_token"),
    claimFence: bigint("claim_fence", { mode: "number" }).default(0).notNull(),
    claimedUntil: timestamp("claimed_until", { withTimezone: true, mode: "string" }),
    physicalAttemptsUsed: integer("physical_attempts_used").default(0).notNull(),
    maxPhysicalAttempts: integer("max_physical_attempts").default(2).notNull(),
    initialCandidateCount: integer("initial_candidate_count"),
    lastEvaluatedAt: timestamp("last_evaluated_at", { withTimezone: true, mode: "string" }),
    sourceVersion: bigint("source_version", { mode: "number" }).default(0).notNull(),
    deliveryRevision: bigint("delivery_revision", { mode: "number" }).default(0).notNull(),
    visibleVersion: integer("visible_version").default(0).notNull(),
    typeBuckets: jsonb("type_buckets").default([]).notNull(),
    scanTelemetry: jsonb("scan_telemetry").default({}).notNull(),
    contributingSources: jsonb("contributing_sources").default([]).notNull(),
    brief: jsonb(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.runId],
      foreignColumns: [projectRuns.id],
      name: "project_run_briefs_run_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "project_run_briefs_project_id_fkey",
    }).onDelete("cascade"),
    uniqueIndex("project_run_briefs_org_active_claim_idx")
      .on(table.orgId)
      .where(sql`${table.workStatus} = 'claimed'`),
    index("project_run_briefs_due_idx")
      .on(table.nextDueAt.asc(), table.runId.asc())
      .where(sql`${table.enrolled} = true AND ${table.pendingDirty} = true AND ${table.workStatus} = 'idle'`),
    index("project_run_briefs_claimed_expiry_idx")
      .on(table.claimedUntil.asc(), table.runId.asc())
      .where(sql`${table.workStatus} = 'claimed'`),
    index("project_run_briefs_project_id_idx").on(table.projectId),
    index("project_run_briefs_org_project_idx").on(table.orgId, table.projectId, table.updatedAt.desc()),
    unique("project_run_briefs_run_gen_uniq").on(table.runId, table.executionGeneration),
    check(
      "project_run_briefs_work_status_check",
      sql`work_status = ANY (ARRAY['idle'::text, 'claimed'::text, 'settled'::text, 'skipped_policy'::text, 'skipped_budget'::text, 'withdrawn'::text, 'failed'::text])`,
    ),
    check(
      "project_run_briefs_pass_completed_check",
      sql`pass_completed = ANY (ARRAY['none'::text, 'initial'::text, 'settled'::text])`,
    ),
  ],
);

export const projectRunBriefCandidates = pgTable(
  "project_run_brief_candidates",
  {
    runId: text("run_id").notNull(),
    executionGeneration: text("execution_generation").notNull(),
    documentId: text("document_id").notNull(),
    slot: smallint().notNull(),
    pageId: text("page_id").notNull(),
    pageNumber: integer("page_number").notNull(),
    textSha256: text("text_sha256").notNull(),
    materializationGeneration: integer("materialization_generation").default(0).notNull(),
    policyFingerprint: text("policy_fingerprint").notNull(),
    piiProof: jsonb("pii_proof").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true, mode: "string" }),
    evaluatedPass: text("evaluated_pass"),
    candidateSeq: bigint("candidate_seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.runId, table.executionGeneration, table.documentId, table.slot],
      name: "project_run_brief_candidates_pkey",
    }),
    unique("project_run_brief_candidates_run_gen_page_uniq").on(
      table.runId,
      table.executionGeneration,
      table.pageId,
    ),
    foreignKey({
      columns: [table.runId, table.executionGeneration],
      foreignColumns: [projectRunBriefs.runId, projectRunBriefs.executionGeneration],
      name: "project_run_brief_candidates_run_gen_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "project_run_brief_candidates_document_id_fkey",
    }).onDelete("cascade"),
    index("project_run_brief_candidates_unprocessed_idx")
      .on(table.committedAt.asc(), table.runId.asc())
      .where(sql`${table.processedAt} IS NULL`),
    index("project_run_brief_candidates_unseen_idx")
      .on(table.runId, table.executionGeneration, table.candidateSeq.desc())
      .where(sql`${table.evaluatedPass} IS NULL`),
    index("project_run_brief_candidates_doc_idx").on(table.documentId),
    check("project_run_brief_candidates_slot_check", sql`slot = ANY (ARRAY[1, 2])`),
    check("project_run_brief_candidates_page_number_check", sql`page_number >= 1`),
    check(
      "project_run_brief_candidates_evaluated_pass_check",
      sql`evaluated_pass = ANY (ARRAY['initial'::text, 'settled'::text])`,
    ),
  ],
);

export const projectRunBriefAttempts = pgTable(
  "project_run_brief_attempts",
  {
    attemptId: uuid("attempt_id").primaryKey().notNull(),
    runId: text("run_id").notNull(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    executionGeneration: text("execution_generation").notNull(),
    passKind: text("pass_kind").notNull(),
    userId: text("user_id").notNull(),
    apiKeyId: text("api_key_id"),
    estimatedMaxProviderCents: numeric("estimated_max_provider_cents", { precision: 12, scale: 4 }).notNull(),
    status: text().notNull(),
    providerRequestId: text("provider_request_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    unique("project_run_brief_attempts_run_gen_pass_uniq").on(
      table.runId,
      table.executionGeneration,
      table.passKind,
    ),
    index("project_run_brief_attempts_open_idx")
      .on(table.updatedAt.asc(), table.attemptId.asc())
      .where(sql`${table.status} IN ('dispatched', 'ambiguous')`),
    index("project_run_brief_attempts_org_daily_idx").on(table.orgId, table.createdAt.desc()),
    check(
      "project_run_brief_attempts_estimated_max_provider_cents_check",
      sql`estimated_max_provider_cents >= (0)::numeric AND estimated_max_provider_cents <> 'NaN'::numeric`,
    ),
    check(
      "project_run_brief_attempts_pass_kind_check",
      sql`pass_kind = ANY (ARRAY['initial'::text, 'settled'::text])`,
    ),
    check(
      "project_run_brief_attempts_status_check",
      sql`status = ANY (ARRAY['dispatched'::text, 'usage_recorded'::text, 'ambiguous'::text, 'failed'::text])`,
    ),
  ],
);

export const runArtifactCleanupQueue = pgTable(
  "run_artifact_cleanup_queue",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity().notNull(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    storageBucket: text("storage_bucket").notNull(),
    authorizedKeys: text("authorized_keys").array().notNull(),
    pendingKeys: text("pending_keys").array().notNull(),
    attempts: integer().default(0).notNull(),
    lastError: text("last_error"),
    notBefore: timestamp("not_before", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    unique("run_artifact_cleanup_queue_run_bucket_uniq").on(table.runId, table.storageBucket),
    index("run_artifact_cleanup_queue_due_idx").on(table.notBefore.asc(), table.id.asc()),
    check("run_artifact_cleanup_queue_org_id_check", sql`org_id <> ''::text`),
    check("run_artifact_cleanup_queue_project_id_check", sql`project_id <> ''::text`),
    check("run_artifact_cleanup_queue_run_id_check", sql`run_id <> ''::text`),
    check("run_artifact_cleanup_queue_storage_bucket_check", sql`storage_bucket <> ''::text`),
    check("run_artifact_cleanup_queue_authorized_keys_check", sql`cardinality(authorized_keys) > 0`),
    check("run_artifact_cleanup_queue_pending_keys_check", sql`cardinality(pending_keys) > 0`),
    check("run_artifact_cleanup_queue_attempts_check", sql`attempts >= 0`),
  ],
);

export const purgedSourceKeys = pgTable(
  "purged_source_keys",
  {
    normalizedKey: text("normalized_key").notNull(),
    orgId: text("org_id").notNull(),
    projectId: text("project_id"),
    sourceRunId: text("source_run_id"),
    recordedAt: timestamp("recorded_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.normalizedKey, table.orgId], name: "purged_source_keys_pkey" }),
    index("purged_source_keys_project_idx").on(table.projectId).where(sql`project_id IS NOT NULL`),
    index("purged_source_keys_run_idx").on(table.sourceRunId).where(sql`source_run_id IS NOT NULL`),
    foreignKey({
      columns: [table.orgId],
      foreignColumns: [organizations.id],
      name: "purged_source_keys_org_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.projectId],
      foreignColumns: [projects.id],
      name: "purged_source_keys_project_id_fkey",
    }).onDelete("cascade"),
  ],
);
