import { formatLogError } from "@docslurp/shared/error-details";
import { pageCountsFinal, RUN_MILESTONE_COLUMNS, type RunMilestone, type RunMilestoneExtra, type RunMilestoneHit } from "../pipeline/run-milestones.js";
import { buildRunCompletedEvent } from "../pipeline/run-ledger.js";
import { lexicalIndexKeyColumnPresent } from "./lexical-index-key.js";
import { asStaleExecution, assertPlanningOwnership, assertExecutionOwnership, type ExecutionOwner, StaleExecutionError, staleIfRunNotLive } from "./execution-ownership.js";
import { type GeoFinalSource } from "./geo-final-source.js";
import { pipelineTransaction, pipelineInTransaction } from "./transaction-pipeline.js";
import { DOCUMENT_FAILURE_MARKERS, INFRASTRUCTURE_RETRIES_EXHAUSTED_TEXT, pipelineStageOrder, STAGE_DOCUMENT_PAGES_STAT } from "@docslurp/shared";
import { DocumentNotFoundError, DocumentOutOfScopeError, isMissingDocumentError } from "./missing-document.js";
import { assertRunPolicyCoversProject, checkRunPolicyLocked, lockRunProjectKeyShare, noteRunPolicyTightenedMidRun } from "./run-policy.js";
import { chargeCompletedDocumentsFast, chargeDocumentsFastStatement, noteDocumentsFastCharge, logRunOptionUsage, recordPageBaseFee, runChargesFastPerDocument, type DocumentFastChargeRow, type RunPageCharges } from "./page-base-fee.js";
import { randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";

import postgres, { type JSONValue, type PendingQuery, type Sql } from "postgres";
import { flushAssetLedger, postgresDocumentAssets, writeDocumentAssetLedger, type DocumentAssets } from "./document-asset-ledger.js";
import { applyDefaultVisionOverride, applyPrivateModelMode, runModelModeStamp, applyKillSwitchesToPipeline, applyLadderLimits, defaultPipelineFeatures, normalizeStoredPipelineFeatures, PII_BLOCKED_DOCUMENT_STATUS, planRunFailure, runBriefPiiPolicyFingerprint, type PrivacyAuditEntry } from "@docslurp/shared";
import {
  invalidateRunBriefForRun,
  invalidateRunBriefsForDocument,
  invalidateRunBriefsForDocuments,
  notifyBriefQueue,
  recordPostScanRunBriefCandidates,
  recordReusedRunBriefCandidates,
  runBriefTablesPresent,
  settleTerminalRunBriefs,
} from "./run-brief-ledger.js";
import { resolvePolicy } from "../stages/pii-detect.js";

import { adoptBackfillDocuments } from "../deferred/backfill-adoption.js";
import { completingDocumentStamp, runReusesExtraction, runStamp, runStampsIngestVersion, stampDocumentIngestVersion } from "./ingest-version.js";
import { insertPrivacyAuditRows } from "../lib/privacy-guard.js";
import type {
  Document,
  ProjectRun,
  ProjectRunEvent,
  JsonMap,
  StageState,
} from "../models.js";
import type { CheckpointStore, WorkflowState, VectorIndex } from "../pipeline/pipeline.js";
import { insertProjectRunEvents, RunEventPublisher, resolveRunEventPublisherOptions, type RunEventPublisherOptions } from "./run-event-store.js";
import { PostgresPageBasisLedger } from "./page-basis-ledger.js";
import { batchedRows, TableExistence } from "./sql-helpers.js";
import { PostgresDocumentContent } from "./document-content.js";
import { PostgresDocumentRecords } from "./document-records.js";
import { postgresFleetBudgets, type FleetBudgets } from "./fleet-budgets.js";
import { PostgresOcrEscalationReads } from "./ocr-escalation-reads.js";
import { PostgresKnowledgeGraph } from "../graph/knowledge-graph-store.js";
import { RunNotifications, type CanonicalReplacement } from "./run-notifications.js";
import type { PageBasisLedger } from "../pipeline/page-basis.js";
import { enforceRunSpend, spendCounterSql } from "./spend-check.js";
import { documentIndexConfigHashes, orderVectorIndexes } from "./lock-order.js";
import { retryTransaction } from "./transaction-retry.js";
import { finalizePageExtracts, logFinalizeOutcome, pageExtractStatements } from "../pipeline/page-extracts.js";
import { consumeRunCreditLease, creditLeasesActive, RunCreditLeases, type LeaseObservation } from "./credit-lease.js";
import { bindDocumentUpload, resolveDocumentSource } from "../lib/parse-source.js";
import { isTransientNetworkError } from "../lib/transient-errors.js";
import {
  debitRunUsageCredits,
  persistRunUsageEvents,
  runUsageEventStatements,
} from "./usage-event-store.js";

type ProjectRunRow = {
  id: string;
  execution_generation?: string | null;
  org_id: string;
  /**
   * The run's org, else its project's (runRowQuery): the one org admission, usage attribution and the
   * credit debit all use. Absent from other run queries.
   */
  canonical_org_id?: string | null;
  /** Joined from organizations by loadRun; absent from other run queries. */
  org_funded?: boolean | null;
  allow_china_providers?: boolean | null;
  project_id: string;
  run_retention_days?: number | null;
  user_id: string;
  kind: string;
  status: string;
  stage: string;
  total_documents: number | string;
  processed_documents: number | string;
  pages_total: number | string;
  pages_processed: number | string;
  /** Absent when the database predates migration 20261125T2042 (run rows are read with `r.*`). */
  pages_searchable?: number | string | null;
  spent_cents: number | string;
  pipeline: Partial<ProjectRun["pipeline"]> | null;
  stats: JsonMap | null;
  artifacts: Record<string, string> | null;
  error: string | null;
  run_id: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  extract_id?: string | null;
  storage_prefix?: string | null;
};

type RunReleaseRow = {
  id: string;
  status: string;
  control_state: string | null;
};

type DocumentRow = {
  id: string;
  user_id: string;
  run_id: string;
  filename: string;
  mime_type: string;
  source_key: string;
  source_sha256?: string | null;
  /** Quarantine's scanned copy of an encrypted PDF (migration 0134, lib/parse-source.ts). */
  parse_source_key?: string | null;
  parse_source_sha256?: string | null;
  /** The quarantine scan version that recorded the parse decision (migration 0134); null or stale: unscanned. */
  parse_source_scan_version?: number | null;
  status: string;
  extraction_mode: string;
  page_count: number;
  billing_pages?: number | null;
  billing_pages_method?: string | null;
  page_count_source?: string | null;
  intake_page_count?: number | null;
  file_facts?: import("@docslurp/shared").FileFacts | null;
  file_size?: string | number | null;
  created_at: string | Date;
  updated_at: string | Date;
  /** Joined by the run document loaders: the run's extract storage prefix. */
  run_storage_prefix?: string | null;
};

type StageStateRow = {
  run_id: string;
  document_id?: string | null;
  stage_name: string;
  status: string;
  attempts: number;
  artifact_uri: string | null;
  stats: JsonMap | null;
  error: string | null;
  started_at: string | Date | null;
  completed_at: string | Date | null;
  updated_at: string | Date;
};

/**
 * A stage row as read, with its attempt token (document rows only, migration 20261217T2107). Kept off StageStateRow, whose
 * shape is part of the activity contract (PreloadedRunState in StageOutput); the token never crosses an activity boundary.
 */
type StageStateRowWithToken = StageStateRow & { attempt_token?: string | null };

/*
 * LOCK ORDER. Every writer here takes rows in one global order: the run row (project_runs), then document rows (in id
 * order when several), then stage rows (document_run_stage_states), then vector rows (vector_indexes) and file references
 * (document_artifact_refs). A document's delete takes the document, then its children by cascade; a run's terminal
 * transition takes the run first. Writers that need a later lock never take an earlier one after it:
 * - stageWriteGuard (stage starts, completions, failures): run, then the document, then the stage row; pii-detect's
 *   completion takes the run FOR NO KEY UPDATE up front (as write_run_artifacts does), so the write_run_artifacts flush of
 *   the document's slots in the same transaction takes no lock it does not already hold, or one ordered after them.
 * - completeDocumentStage("index"): run, document, stage row, vector rows, then the document update (already held). The
 *   run row is locked once (FOR NO KEY UPDATE, its execution generation read from the locked row): a second locking read
 *   of it in the same statement queues for the row's tuple lock behind waiters and deadlocks under load.
 * - checkpoints (writeProgressNow): run, the documents whose vectors they register (vectorIndexStatements, id order), then
 *   vector rows; write_run_artifacts: run, documents (FOR KEY SHARE, id order), references.
 * - failProcessingDocumentStages: documents, then stage rows.
 * The one writer outside it: a deferred page publication (deferred/materialize-pages.ts) holds its document from the start
 * and takes the claiming run's row FOR NO KEY UPDATE only after its LanceDB write, so that parallel ranges of one run do
 * not serialize on the run row across that write. It waits for a run-first writer of the same run that already locks the
 * document; the reverse wait needs such a writer to start on the same document mid-publication, and Postgres then aborts
 * one of the two (the worker's writers retry, retryTransaction; the publication's activity is retried by Temporal).
 */

type HistoricalStagePerformanceRow = {
  stage_name: string;
  samples: number;
  p50_ms: number | null;
  p95_ms: number | null;
  p50_ms_per_page: number | null;
};

const HISTORICAL_PERFORMANCE_TTL_MS = 5 * 60_000;

/** A newer canonical version that took over search from older ones. */

/**
 * SQL fragment: this run's `index` stage has completed the document. With
 * WORKER_INDEX_BEFORE_ENRICH the enrichment stages (summary, structured
 * extraction, graph, page and proposition indexes) run after `index`; their
 * checkpoints must not flip a searchable document out of 'completed'.
 */
function indexedInRun(client: Sql<Record<string, unknown>>, runId: string, documentId: string) {
  return client`exists (
    select 1 from document_run_stage_states indexed
    where indexed.run_id = ${runId}
      and indexed.document_id = ${documentId}
      and indexed.stage_name = 'index'
      and indexed.status = 'completed'
  )`;
}

/**
 * Versions the supersede trigger replaced in the current transaction. The
 * trigger stamps superseded_at = now(), which is the transaction start time.
 */
function supersededInThisTransactionQuery(
  client: Sql<Record<string, unknown>>,
  documentIds: string[],
) {
  return client<{
    document_id: string;
    canonical_id: string;
    previous_version_id: string | null;
    replaced_ids: string[];
  }[]>`
    select live.id as document_id,
      live.canonical_id,
      live.previous_version_id,
      array_agg(old.id order by old.created_at) as replaced_ids
    from documents old
    join documents live on live.id = old.superseded_by_document_id
    where live.id = any(${client.array(documentIds)})
      and old.superseded_at = now()
    group by live.id, live.canonical_id, live.previous_version_id
  `;
}

function mapSuperseded(rows: { document_id: string; canonical_id: string; previous_version_id: string | null; replaced_ids: string[] }[]): CanonicalReplacement[] {
  return rows.map((row) => ({
    documentId: row.document_id,
    canonicalId: row.canonical_id,
    previousVersionId: row.previous_version_id,
    replacedDocumentIds: row.replaced_ids,
  }));
}

async function supersededInThisTransaction(
  client: Sql<Record<string, unknown>>,
  documentIds: string[],
): Promise<CanonicalReplacement[]> {
  if (documentIds.length === 0) return [];
  return mapSuperseded(await supersededInThisTransactionQuery(client, documentIds));
}

type StageStateRows = (StageStateRow & { scope: "run" | "document" })[];

/** Feature-charge slots (`feature-charge:<feature>:<document>`) the in-memory ledger holds above what the run row stores. */
export function featureChargeSlotsAhead(memory: Record<string, string>, stored: Record<string, string>): Record<string, string> {
  const ahead: Record<string, string> = {};
  for (const [key, value] of Object.entries(memory)) {
    if (!key.startsWith("feature-charge:")) continue;
    const next = Number(value);
    if (Number.isFinite(next) && !(Number(stored[key]) >= next)) ahead[key] = value;
  }
  return ahead;
}

function runRowQuery(client: Sql<Record<string, unknown>>, runId: string) {
  // The org's plan rides along (no extra round trip): it sets the AI credit
  // factor for bonus plans in the usage ledger. A run without an org takes
  // its project's, as the vision attempt guard does (vision-attempt-store.ts),
  // so usage rows, the credit debit and admission agree on one org.
  return client<ProjectRunRow[]>`
    select r.*, c.org_id as canonical_org_id,
      (select o.funded_at is not null from organizations o where o.id = c.org_id) as org_funded,
      -- China-based providers only when the org and the run's project both allow them; no org is restricted.
      coalesce((select o.allow_china_providers from organizations o where o.id = c.org_id), false)
        and coalesce((select w.allow_china_providers from projects w where w.id = r.project_id), false) as allow_china_providers,
      (select w.run_retention_days from projects w where w.id = r.project_id and w.org_id = c.org_id) as run_retention_days
    from project_runs r
    cross join lateral (
      select coalesce(r.org_id, (select w.org_id from projects w where w.id = r.project_id)) as org_id
    ) c
    where r.id = ${runId}
    limit 1
  `;
}

function runDocumentRowsQuery(client: Sql<Record<string, unknown>>, runId: string) {
  return client<DocumentRow[]>`
    select d.*, (select r.storage_prefix from project_runs r where r.id = d.run_id) as run_storage_prefix
    from documents d
    where d.run_id = ${runId}
      and d.superseded_at is null and d.status <> 'cancelled'
    order by d.created_at asc, d.id asc
  `;
}

function stageStateRowsQuery(client: Sql<Record<string, unknown>>, runId: string) {
  // Run and document checkpoints in one round trip; run rows have no document_id.
  return client<StageStateRows>`
    select 'run' as scope, run_id, null::text as document_id, stage_name, status, attempts, artifact_uri, stats, error,
      started_at, completed_at, updated_at, null::text as attempt_token
    from project_run_stage_states
    where run_id = ${runId}
    union all
    select 'document' as scope, run_id, document_id, stage_name, status, attempts, artifact_uri, stats, error,
      started_at, completed_at, updated_at, attempt_token
    from document_run_stage_states
    where run_id = ${runId}
    order by updated_at asc
  `;
}

/**
 * Pages of the run's documents whose index checkpoint is complete (a document with no counted page still counts one,
 * as the index stage counts it). Correlated to the `project_runs` row being updated.
 */
function indexedPagesSql(client: Sql<Record<string, unknown>>) {
  return client`(
    select coalesce(sum(greatest(1, d.page_count)), 0)::bigint
    from document_run_stage_states s
    join documents d on d.id = s.document_id
    where s.run_id = project_runs.id and s.stage_name = 'index' and s.status = 'completed'
  )`;
}

/** The three reads that open a stage activity, mapped; a stage-completion checkpoint can fetch them for the next stage. */
export type PreloadedRunState = { run: ProjectRun; documents: Document[]; stageStates: StageStateRows };

/** What a checkpoint reports back to the stage boundary. */
type ProgressWrite = {
  unspentSinceCheck: boolean;
  lease?: { observation: LeaseObservation | null };
  /** The run's pause/cancel request, read in the checkpoint's own transaction (options.readControlState). */
  controlRequested?: boolean;
  /** The next stage's opening reads, read in the checkpoint's own transaction (options.preloadRunState). */
  preloaded?: PreloadedRunState;
};

const CONTROL_REQUEST_STATES = ["pause_requested", "paused", "cancel_requested", "cancelled"];

/** The documents of a completing run: retire obsolete rows, then mark the healthy ones completed. */
async function completeRunDocuments(
  client: Sql<Record<string, unknown>>,
  runId: string,
  lexicalKey: boolean,
  after: readonly [PendingQuery<any>, PendingQuery<{ run_found: number; changed: number }[]>],
): Promise<{ ids: string[]; finalized: Array<{ run_found: number; changed: number }> }> {
  // `completeRun` keeps `project_runs.status = 'processing'` until after `completeRunDocuments`,
  // whereas `retire_replaced_pending_documents` (`0076`) filters `r.status IN ('failed', 'completed')`.
  // 1a. Acquire ordered canonical advisory locks in their own awaited statement FIRST so that
  //     statement 1b below takes a fresh READ COMMITTED snapshot after any concurrent canonical
  //     completion holding the advisory lock has committed (Architect R37).
  const lockedScopes = await client<{ locked: unknown }[]>`
    with pending_scopes as materialized (
      select distinct d.project_id, d.canonical_id
      from documents d
      where d.run_id = ${runId}
        and d.status in ('queued', 'processing')
        and d.superseded_at is null
        and d.canonical_id is not null
        and d.org_id is not null
      order by d.project_id, d.canonical_id
    )
    select pg_advisory_xact_lock(hashtextextended(ps.project_id || ':' || ps.canonical_id, 0)) as locked
    from pending_scopes ps
  `;
  // 1b. With all canonical advisory locks held, resolve the newest completed `(created_at, id)`
  //     ONCE per distinct `(org_id, project_id, canonical_id)` scope (avoiding quadratic per-row
  //     candidate scans when many pending versions share one canonical ID; Performance R37).
  if (lockedScopes.length > 0) {
    await client`
      with pending_scopes as materialized (
        select distinct d.org_id, d.project_id, d.canonical_id
        from documents d
        where d.run_id = ${runId}
          and d.status in ('queued', 'processing')
          and d.superseded_at is null
          and d.canonical_id is not null
          and d.org_id is not null
      ),
      latest_completed as materialized (
        select ps.org_id, ps.project_id, ps.canonical_id,
               newer.id as replacement_id,
               newer.created_at as replacement_created_at
        from pending_scopes ps
        cross join lateral (
          select candidate.id, candidate.created_at
          from documents candidate
          where candidate.org_id = ps.org_id
            and candidate.project_id = ps.project_id
            and candidate.canonical_id = ps.canonical_id
            and candidate.status = 'completed'
          order by candidate.created_at desc, candidate.id desc
          limit 1
        ) newer
      ),
      replacements as (
        select old.id, lc.replacement_id
        from documents old
        join latest_completed lc
          on lc.org_id = old.org_id
         and lc.project_id = old.project_id
         and lc.canonical_id = old.canonical_id
        where old.run_id = ${runId}
          and old.status in ('queued', 'processing')
          and old.superseded_at is null
          and (lc.replacement_created_at, lc.replacement_id) > (old.created_at, old.id)
      )
      update documents d
      set status = 'cancelled',
          superseded_at = now(),
          superseded_by_document_id = replacements.replacement_id,
          lexical_searchable_at = null,
          ${lexicalKey ? client`lexical_index_key = null,` : client``}
          updated_at = now()
      from replacements
      where d.id = replacements.id
    `;
  }
  // Legacy retries may already contain obsolete queued rows. They were not
  // hydrated or processed; retire them instead of declaring them completed.
  await client`
    update documents set status = 'cancelled', lexical_searchable_at = null, ${lexicalKey ? client`lexical_index_key = null,` : client``} updated_at = now()
    where run_id = ${runId} and superseded_at is not null
      and status in ('queued', 'processing')
  `;
  const completed = client<{ id: string }[]>`
    update documents
    set status = 'completed',
        updated_at = now()
    where run_id = ${runId}
      and superseded_at is null
      and status not in ('failed', 'cancelled', 'pii_blocked')
      and not exists (
        select 1 from document_run_stage_states stage_state
        where stage_state.document_id = documents.id
          and stage_state.run_id = documents.run_id
          and stage_state.status = 'failed'
      )
    returning id
  `;
  // Pipelined: sent together, run in order on the transaction's connection.
  completed.execute();
  for (const statement of after) statement.execute();
  const [rows, , finalized] = await Promise.all([completed, after[0], after[1]]);
  return { ids: rows.map((row) => row.id), finalized };
}

/**
 * The run ledger: a run's durable lifecycle in Postgres. It loads and hydrates a run's state, records run and stage
 * transitions and their progress checkpoints (with the usage, artifacts and vector indexes each checkpoint commits), page
 * checkpoints, milestones, sandbox strikes and the run's terminal outcome. It is the CheckpointStore every loaded state is
 * bound to: its own checkpoints plus the ports of the modules stages write through (content, records, assets, graph,
 * budgets, OCR escalation reads, page basis), all over the same pool. The worker process uses it through Store.
 */
export class PostgresRunLedger implements CheckpointStore {
  /** Use inside the transaction that performs init or terminal writes. */
  readonly assertExecutionOwnership = assertExecutionOwnership;
  private readonly plausibilityWarningThreshold: number;
  private readonly poisonRunFailureThreshold: number;
  protected readonly tables: TableExistence;
  /** Tail of each state's checkpoint queue (writeProgress runs one at a time per state). */
  private readonly progressQueues = new WeakMap<WorkflowState, Promise<unknown>>();
  protected readonly runEvents: RunEventPublisher;
  /** Webhook outbox rows and notification deliveries (run-notifications.ts). */
  readonly notifications: RunNotifications;
  /** Pages, chunks, propositions, summaries, page facts and embedding reuse refs (document-content.ts). */
  readonly content: PostgresDocumentContent;
  /** File facts, parse source, title, PII withheld list, geo attempts and document scopes (document-records.ts). */
  readonly records: PostgresDocumentRecords;
  /** Figure rows and host-rendered pages (document-asset-ledger.ts). */
  readonly assets: DocumentAssets;
  /** The project knowledge graph (graph/knowledge-graph-store.ts). */
  readonly graph: PostgresKnowledgeGraph;
  /** Reservations against fleet-wide caps (fleet-budgets.ts). */
  readonly budgets: FleetBudgets;
  /** OCR escalation calls, persisted as they return (ocr-escalation-reads.ts). */
  readonly ocrEscalation: PostgresOcrEscalationReads;
  /** This process's view of run credit leases (credit-lease.ts), shared with page tasks. */
  readonly creditLeases: RunCreditLeases;
  /** The page basis port over this database (db/page-basis-ledger.ts); bindStore gives every hydrated state a PageBasis over it. */
  readonly pageBasisLedger: PageBasisLedger;
  /** Historical stage timings per project/user; a 14-day aggregate does not need a fresh read per stage. */
  private readonly historicalPerformanceCache = new Map<string, { loadedAt: number; value: Record<string, unknown> | null }>();
  // One in-flight load per scope: after a fleet restart every activity misses
  // the cache at once (127 concurrent percentile queries in the 2026-10-09 re-run).
  private readonly historicalPerformanceLoads = new Map<string, Promise<Record<string, unknown> | null>>();

  constructor(
    protected readonly sql: Sql<Record<string, unknown>>,
    private readonly leaseTtlMs: number,
    options?: {
      plausibilityWarningThreshold?: number;
      poisonRunFailureThreshold?: number;
      /** Run event coalescing (run-event-store.ts). */
      runEvents?: RunEventPublisherOptions;
    },
  ) {
    this.pageBasisLedger = new PostgresPageBasisLedger(this.sql);
    this.tables = new TableExistence(this.sql);
    this.content = new PostgresDocumentContent(this.sql);
    this.records = new PostgresDocumentRecords(this.sql);
    this.assets = postgresDocumentAssets(this.sql);
    this.graph = new PostgresKnowledgeGraph(this.sql);
    this.budgets = postgresFleetBudgets(this.sql);
    this.ocrEscalation = new PostgresOcrEscalationReads(this.sql);
    this.plausibilityWarningThreshold =
      options?.plausibilityWarningThreshold ?? 0.3;
    this.notifications = new RunNotifications(this.sql, this.plausibilityWarningThreshold);
    this.runEvents = new RunEventPublisher(this.sql, options?.runEvents ?? resolveRunEventPublisherOptions());
    this.creditLeases = new RunCreditLeases(this.sql);
    this.poisonRunFailureThreshold = Math.max(
      1,
      options?.poisonRunFailureThreshold ?? 3,
    );
  }


  async loadRun(runId: string): Promise<ProjectRun> {
    const [row] = await runRowQuery(this.sql, runId);

    if (!row) {
      throw new Error(`run not found: ${runId}`);
    }

    return mapRun(row);
  }

  /**
   * One document, within a tenant scope: the run it belongs to, or (for a run that reads another run's document, such as a
   * deferred materialization) the run's organization. A row outside the scope throws DocumentOutOfScopeError; a missing
   * row throws DocumentNotFoundError.
   */
  async loadDocument(documentId: string, scope: { runId: string } | { orgId: string | null }): Promise<Document> {
    const [row] = "runId" in scope
      ? await this.sql<DocumentRow[]>`select d.*, (select r.storage_prefix from project_runs r where r.id = d.run_id) as run_storage_prefix from documents d where d.id = ${documentId} and d.run_id = ${scope.runId} limit 1`
      : await this.sql<DocumentRow[]>`select d.*, (select r.storage_prefix from project_runs r where r.id = d.run_id) as run_storage_prefix from documents d where d.id = ${documentId} and d.org_id = ${scope.orgId} limit 1`;
    if (!row) {
      // Only on a miss, and only whether the id exists (no column of the row): a row outside the scope is a scope error,
      // never a deletion, so a caller that stops quietly on a deleted document fails loudly instead.
      const [exists] = await this.sql<{ one: number }[]>`select 1 as one from documents where id = ${documentId} limit 1`;
      if (exists) {
        const kind = "runId" in scope ? "run" as const : "org" as const;
        console.error(`[run-ledger] document out of scope document=${documentId} mismatch=${kind}`);
        throw new DocumentOutOfScopeError(documentId, kind);
      }
      throw new DocumentNotFoundError(documentId);
    }
    return mapDocument(row);
  }

  async loadDocumentsForRun(runId: string): Promise<Document[]> {
    return (await runDocumentRowsQuery(this.sql, runId)).map(mapDocument);
  }

  /** The run's stage checkpoints (run and document rows), for loadRunState to read beside the run. */
  readStageStates(runId: string): Promise<StageStateRows> {
    return stageStateRowsQuery(this.sql, runId);
  }

  async hydrateState(state: WorkflowState, stageStates?: Promise<StageStateRows> | StageStateRows): Promise<void> {
    state.bindStore(this);
    state.runStages.clear();
    state.documentStages.clear();
    state.stageAttemptTokens.clear();
    state.run.stats = state.run.stats ?? {};
    state.run.artifacts = state.run.artifacts ?? {};
    state.replaceArtifacts(state.run.artifacts);

    const rows = await (stageStates ?? this.readStageStates(state.run.id));

    for (const row of rows) {
      if (row.scope !== "run") continue;
      const { scope: _scope, ...stageRow } = row;
      state.setRunStage(mapStageState(stageRow));
    }

    for (const row of rows) {
      if (row.scope !== "document") continue;
      const { scope: _scope, ...stageRow } = row;
      const stageState = mapStageState(stageRow);
      state.setDocumentStage(stageState);
      if (stageState.documentId) state.setStageAttemptToken(stageState.documentId, stageState.stageName, (row as StageStateRowWithToken).attempt_token ?? null);
      if (
        stageState.status === "completed" &&
        stageState.documentId &&
        stageState.artifactUri
      ) {
        // In memory only: the stage row holds it, and no attempt of this state wrote it (a checkpoint never sends it).
        const key = `${stageState.documentId}:${stageState.stageName}`;
        state.recordFlushed(key, stageState.artifactUri);
      }
    }

    await this.hydrateHistoricalStagePerformance(state);
    state.refreshStats();
  }

  private async hydrateHistoricalStagePerformance(state: WorkflowState): Promise<void> {
    const filterScope = state.run.projectId
      ? { column: "project_id", value: state.run.projectId }
      : { column: "user_id", value: state.run.userId };
    const cacheKey = `${filterScope.column}:${filterScope.value}`;
    const cached = this.historicalPerformanceCache.get(cacheKey);
    let value: Record<string, unknown> | null;
    if (cached && Date.now() - cached.loadedAt < HISTORICAL_PERFORMANCE_TTL_MS) {
      value = cached.value;
    } else {
      let load = this.historicalPerformanceLoads.get(cacheKey);
      if (!load) {
        load = this.loadHistoricalStagePerformance(filterScope, state.run.id).then((loaded) => {
          if (this.historicalPerformanceCache.size > 1_000) this.historicalPerformanceCache.clear();
          this.historicalPerformanceCache.set(cacheKey, { loadedAt: Date.now(), value: loaded });
          return loaded;
        }).finally(() => this.historicalPerformanceLoads.delete(cacheKey));
        this.historicalPerformanceLoads.set(cacheKey, load);
      }
      value = await load;
    }
    if (value) state.run.stats = { ...(state.run.stats ?? {}), historicalStagePerformance: value };
  }

  private async loadHistoricalStagePerformance(
    filterScope: { column: string; value: string },
    runId: string,
  ): Promise<Record<string, unknown> | null> {
    const rows = await this.sql.unsafe<HistoricalStagePerformanceRow[]>(
      `
      select
        perf.stage_name,
        count(*)::int as samples,
        percentile_cont(0.5) within group (order by perf.value)::numeric as p50_ms,
        percentile_cont(0.95) within group (order by perf.value)::numeric as p95_ms,
        percentile_cont(0.5) within group (
          order by perf.value / greatest(1, coalesce(runs.pages_total, 0))
        )::numeric as p50_ms_per_page
      from performance_log perf
      join project_runs runs on runs.id = perf.run_id
      where perf.metric = 'stage-duration'
        and perf.unit = 'ms'
        and perf.created_at >= now() - interval '14 days'
        and runs.id <> $1
        and runs.${filterScope.column} = $2
        and runs.pages_total > 0
      group by perf.stage_name
      having count(*) >= 2
      `,
      [runId, filterScope.value],
    );

    const stages: Record<string, Record<string, unknown>> = {};
    for (const row of rows) {
      stages[row.stage_name] = {
        samples: row.samples,
        p50Ms: Number(row.p50_ms ?? 0),
        p95Ms: Number(row.p95_ms ?? 0),
        p50MsPerPage: Number(row.p50_ms_per_page ?? 0),
      };
    }
    if (Object.keys(stages).length === 0) return null;
    return {
      scope: filterScope.column === "project_id" ? "project" : "user",
      lookbackDays: 14,
      stages,
    };
  }

  /**
   * Newest shard timings for one planner profile (`${stage}:${executor}`), for shard calibration.
   * Fleet-wide performance aggregate: selects only numeric measurements (wall ms, pages, peak RSS), never
   * document, run, user or org identifiers, so one tenant's plan cannot learn anything about another's content.
   * Served by performance_log_shard_timing_idx (0098).
   */
  async loadShardObservations(profileKey: string, limit = 200): Promise<Array<{ pages: number; ms: number; maxRssMiB?: number }>> {
    const rows = await this.sql<Array<{ ms: string | number; pages: string | number | null; max_rss_mib: string | number | null }>>`
      select perf.value as ms,
        (perf.metadata->>'pages')::numeric as pages,
        (perf.metadata->>'maxRssMiB')::numeric as max_rss_mib
      from performance_log perf
      where perf.metric = 'shard_timing_ms'
        and perf.metadata->>'profileKey' = ${profileKey}
        and perf.created_at >= now() - interval '14 days'
      order by perf.created_at desc
      limit ${Math.max(1, Math.min(1_000, Math.floor(limit)))}
    `;
    return rows.flatMap((row) => {
      const pages = Number(row.pages);
      const ms = Number(row.ms);
      if (!(pages > 0) || !Number.isFinite(ms)) return [];
      const rss = row.max_rss_mib === null ? undefined : Number(row.max_rss_mib);
      return [rss !== undefined && Number.isFinite(rss) ? { pages, ms, maxRssMiB: rss } : { pages, ms }];
    });
  }

  async renewHeartbeat(runId: string): Promise<void> {
    await this.sql`
      update project_runs
      set
        last_heartbeat_at = now(),
        lease_expires_at = case when project_runs.kind = 'materialize'
            then greatest(coalesce(project_runs.lease_expires_at, now()), now() + (${this.leaseTtlMs} * interval '1 millisecond'))
            else now() + (${this.leaseTtlMs} * interval '1 millisecond') end,
        updated_at = now()
      where id = ${runId} and status = 'processing'
    `;
  }

  /**
   * A partial run's queued-to-processing transition, taken before any reused output is seeded: the run admission fence
   * (0203, the project locked FOR SHARE) decides first, so a settings change can never land between a committed copy and
   * the transition and leave a refused run holding seeded rows. A tightening after this lands mid-run (the seeding's own
   * checks still refuse it before commit). Returns whether this call made the transition, so the init progress write
   * that follows still treats the start as the first one. Throws StaleExecutionError for an obsolete or held run.
   */
  async admitRun(state: WorkflowState, init: { executionGeneration?: string; shardDemand?: number }): Promise<boolean> {
    const [row] = await this.sql<{ admitted: boolean }[]>`
      with project as (
        select 1 from projects where id = ${state.run.projectId ?? null} and org_id = ${state.run.orgId ?? null} for share
      ),
      prior as (select status from project_runs where id = ${state.run.id})
      update project_runs set status = 'processing',
        shard_demand = case when project_runs.status = 'processing'
          then shard_demand
          else coalesce(${init.shardDemand ?? null}, shard_demand) end,
        updated_at = now()
      where id = ${state.run.id} and org_id = ${state.run.orgId ?? null}
        and project_id = ${state.run.projectId ?? null}
        and execution_generation is not distinct from ${init.executionGeneration ?? null}
        and status in ('queued', 'processing')
        and coalesce(control_state, '') not in ('cancelled', 'cancel_requested', 'paused', 'pause_requested', 'dead-letter')
        and exists (select 1 from project)
      returning (select status from prior) = 'queued' as admitted
    `;
    if (!row) throw new StaleExecutionError();
    return row.admitted === true;
  }

  async updateProgress(state: WorkflowState, init?: { executionGeneration?: string; shardDemand?: number; admitted?: boolean }): Promise<void> {
    if (init) {
      // admitRun made the transition in this start: the write below is still the first start's (stats replaced).
      // Init has no paid usage to settle. Refuse the entire write when obsolete,
      // terminal, or cancelled, rather than allowing a late snapshot to revive it.
      // Existing artifacts win: a delayed/retried init must never wipe keys
      // (e.g. format-detect's normalizedFormat) written by later stages.
      // Only the slots the state added since it was loaded go out (merged under the stored ones). With the reference
      // writer (write_run_artifacts) they go through it after the update matched, under the run row's lock: it reads
      // the map as it is then, adds the slots it lacks and records exactly those, so the fallback trigger never
      // compares the run's whole map (a partial run's seeded map can hold tens of thousands of slots).
      const delta = state.artifactLedger.changedSince(state.flushedArtifacts);
      const changed = Object.keys(delta).length > 0;
      const recordRefs = changed && (await this.hasArtifactWriter());
      const resumedIn = (client: Sql<Record<string, unknown>>) => init.admitted === true ? client`false` : client`project_runs.status = 'processing'`;
      // The run this start may write: its own execution, queued or processing, not cancelled or paused.
      const startable = (client: Sql<Record<string, unknown>>) => client`id = ${state.run.id} and org_id = ${state.run.orgId ?? null}
          and project_id = ${state.run.projectId ?? null}
          and execution_generation is not distinct from ${init.executionGeneration ?? null}
          and coalesce(control_state, '') not in ('cancelled', 'cancel_requested', 'paused', 'pause_requested', 'dead-letter')`;
      // Lock order: the project (FOR SHARE, what the runnable fence's trigger takes) before the run, as a project deletion
      // takes them; the trigger taking it after the run's row lock could deadlock with that deletion. One statement: the
      // uncorrelated EXISTS is an init plan, run (and its lock taken) before the scan reaches and locks the run row.
      const write = (client: Sql<Record<string, unknown>>) => client<{ id: string | null }[]>`
        with project as (
          select 1 from projects where id = ${state.run.projectId ?? null} and org_id = ${state.run.orgId ?? null} for share
        )
        update project_runs set status = 'processing',
          stats = case when ${resumedIn(client)}
            then coalesce(project_runs.stats, ${this.toJson(state.run.stats ?? {})}::jsonb)
            else ${this.toJson(state.run.stats ?? {})}::jsonb end,
          ${changed && !recordRefs ? client`artifacts = ${this.toJson(delta)}::jsonb || coalesce(project_runs.artifacts, '{}'::jsonb),` : client``}
          shard_demand = case when ${resumedIn(client)}
            then shard_demand
            else coalesce(${init.shardDemand ?? null}, shard_demand) end,
          updated_at = now()
        where ${startable(client)}
          and status in ('queued', 'processing')
          and exists (select 1 from project)
        returning id, set_config('docslurp.started_run', id, true) as started
      `;
      // With the writer: both statements in one pipelined transaction (one round trip). The writer runs only if the update
      // above wrote the run in this transaction (it marks the transaction with the run id, transaction-local; the row
      // stays locked until commit): a start the update refused writes nothing, even if the run became startable between
      // the two statements (a paused run resumed meanwhile). The mark holds in a subtransaction too, where the row's xmin
      // would be the subtransaction's id.
      const [row] = recordRefs
        ? (await pipelineTransaction(this.sql, (client) => [
          write(client),
          client`select write_run_artifacts(${state.run.id}::text, ${this.toJson(delta)}::jsonb, true, false,
              ${init.executionGeneration ?? null}::text)
            from project_runs where id = ${state.run.id} and current_setting('docslurp.started_run', true) = ${state.run.id}`,
        ] as const).catch((error: unknown) => { throw asStaleExecution(error); }))[0]
        : await write(this.sql);
      if (!row?.id) throw new StaleExecutionError();
      Object.assign(state.flushedArtifacts, delta);
      return;
    }
    await this.writeProgress(state);
  }

  creditLeaseWouldExhaust(state: WorkflowState): boolean {
    return creditLeasesActive() && this.creditLeases.wouldExhaust(state.run.id, state.usageLedger.pendingBillableCents);
  }

  /** Commit returned calls without replacing the run's progress or artifacts. */
  async flushSummaryUsage(state: WorkflowState): Promise<void> {
    await this.queueProgress(state, async () => {
      const batch = state.usageLedger.checkpoint();
      // The feature-charge slots taken with the batch, before any await: a charge raised meanwhile enqueues its usage after
      // this checkpoint, so its slot belongs to the next flush, never to this one (the slot would claim usage not written).
      const slots = { ...state.artifactLedger.all() };
      if (batch.events.length === 0) return;
      const leases = await this.creditLeases.active();
      // Receipt IDs remain stable across attempts, including when a disconnect obscures a commit.
      const result = await retryTransaction("summary usage checkpoint", () => this.sql.begin(async (tx) => {
        const client = tx as unknown as typeof this.sql;
        // A run without an org takes its project's, as runRowQuery resolved state.run.orgId, so a legacy run's usage is not dropped.
        const [run] = await client<{ execution_generation: string | null; spent_cents: number | string; live: boolean; winding_down: boolean; charges: Record<string, string> }[]>`
          select execution_generation, spent_cents,
            status in ('queued', 'processing') and coalesce(control_state, '') not in ('cancelled', 'dead-letter') as live,
            control_state is not distinct from 'cancel_requested' as winding_down,
            coalesce((select jsonb_object_agg(a.key, a.value) from jsonb_each_text(coalesce(artifacts, '{}'::jsonb)) a
              where a.key like 'feature-charge:%'), '{}'::jsonb) as charges
          from project_runs
          where id = ${state.run.id} and project_id = ${state.run.projectId ?? null}
            and coalesce(org_id, (select w.org_id from projects w where w.id = project_runs.project_id)) is not distinct from ${state.run.orgId ?? null}
          for no key update
        `;
        // A missing scoped run cannot authorize a customer debit.
        if (!run) throw new StaleExecutionError();
        const stale = !run.live || state.executionGeneration === undefined || run.execution_generation !== state.executionGeneration;
        // A run winding down (cancel requested) is charged for what it spent but its lease is not renewed.
        const renew = !stale && !run.winding_down;
        const usage = runUsageEventStatements({ client, state, usageEvents: batch.events });
        const written = await Promise.all(usage.statements);
        const cost = usage.cost(written);
        // A feature charge's slot (feature-charges.ts raiseFeatureCharge) commits with its usage events, as a progress checkpoint
        // does: a retried stage reads what was already billed and tops up only the difference. Only slots this flush raises are
        // written, never lowered, and nothing else of the run's progress or artifacts.
        const raised = featureChargeSlotsAhead(slots, run.charges ?? {});
        if (Object.keys(raised).length > 0) {
          // Through the reference writer when present: it merges only these slots and records only them, so the fallback
          // trigger never compares the run's whole map. They are charge counters, never files, and are kept in step with
          // their usage even for a stale settle: the run's own generation, read under the row lock above, and not live-only.
          if (await this.hasArtifactWriter(client)) {
            await client`select write_run_artifacts(${state.run.id}::text, ${this.toJson(raised)}::jsonb, false, false, ${run.execution_generation}::text)`;
          } else {
            await client`update project_runs set artifacts = coalesce(artifacts, '{}'::jsonb) || ${this.toJson(raised)}::jsonb where id = ${state.run.id}`;
          }
        }
        // The lease belongs to the run, so a late charge consumes it too, without renewing it.
        const lease = leases && cost > 0 ? await consumeRunCreditLease(client, state.run, cost, renew) : undefined;
        let spendCheckDue = false;
        if (!leases && !stale && cost > 0) {
          const counter = spendCounterSql(client, state.run.id, client`0`, cost);
          const [row] = await client<{ due: boolean }[]>`
            update project_runs set ${counter.assignments}
            from ${counter.from} where project_runs.id = spend_prev.id
            returning ${counter.checkDue} as due
          `;
          spendCheckDue = row?.due === true;
        }
        return { stale, renew, lease, spendCheckDue, spent: Number(run.spent_cents) + cost,
          observe: () => { void usage.observe(this.sql, written); } };
      }), { retryIf: (error) => isTransientNetworkError(error, { includeTimeouts: false }) });
      batch.commit();
      result.observe();
      if (result.stale) throw new StaleExecutionError();
      state.run.spentCents = result.spent;
      if (!result.renew) return;
      if (result.spendCheckDue) await enforceRunSpend(this.sql, state.run, "checkpoint-interval");
      if (result.lease !== undefined) await this.creditLeases.afterConsume(state.run, result.lease, "checkpoint-interval");
    });
  }

  /**
   * One transaction per progress checkpoint: the run row, buffered usage
   * events and their credit debit, vector registrations, performance samples
   * and parser evaluations. `prelude` runs first in the same transaction, so a
   * stage transition and its progress land in one commit.
   *
   * Checkpoints of one state run one at a time: documents of a stage share the
   * state and checkpoint concurrently, and a shard's checkpoint adds the cost
   * since its last committed checkpoint, so two in flight at once would both
   * add the same delta.
   *
   * Lock order inside the transaction: the prelude's own rows (stage state
   * rows), then the run row, then child rows that reference it (vector
   * registrations and documents sorted by key). completeDocumentStage locks the
   * run row first too, so a checkpoint and a sibling document's completion
   * queue on the run row instead of crossing on vector or document rows. The worker
   * locks the run row only in FOR NO KEY UPDATE mode (plain UPDATE, spendCounterSql),
   * which never conflicts with the FOR KEY SHARE locks that foreign-key checks
   * on child rows take, so page and stage writes outside the checkpoint cannot
   * close a cycle with it. A deadlock or serialization victim is retried.
   */
  private writeProgress(
    state: WorkflowState,
    prelude?: (client: Sql<Record<string, unknown>>) => readonly PendingQuery<any>[],
    options: { stageBoundary?: boolean; readControlState?: boolean; preloadRunState?: boolean } = {},
  ): Promise<ProgressWrite> {
    // The asset ledger goes after the checkpoint commits: it may only describe Markdown and slots that are durable.
    return this.queueProgress(state, async () => {
      const written = await this.writeProgressGuarded(state, prelude, options);
      if (state.pendingAssetLedger.size > 0) await flushAssetLedger(state, (write) => writeDocumentAssetLedger(this.sql, write));
      return written;
    });
  }

  private queueProgress<T>(state: WorkflowState, write: () => Promise<T>): Promise<T> {
    const previous = this.progressQueues.get(state) ?? Promise.resolve();
    const next = previous.then(write);
    const tail = next.catch(() => undefined);
    this.progressQueues.set(state, tail);
    void tail.then(() => {
      if (this.progressQueues.get(state) === tail) this.progressQueues.delete(state);
    });
    return next;
  }

  private async writeProgressGuarded(
    state: WorkflowState,
    prelude: ((client: Sql<Record<string, unknown>>) => readonly PendingQuery<any>[]) | undefined,
    options: { stageBoundary?: boolean; readControlState?: boolean; preloadRunState?: boolean },
  ): Promise<ProgressWrite> {
    try {
      return await this.writeProgressNow(state, prelude, options);
    } catch (error) {
      // A document deleted mid-run (DELETE /v1/documents/:id hard-deletes the row) leaves rows in the buffers
      // that reference it. The checkpoint rolled back as a whole, which would also drop the usage already
      // incurred; prune the dead references and write the rest.
      if (!isMissingDocumentError(error) || !(await this.dropRowsForDeletedDocuments(state))) throw error;
      return await this.writeProgressNow(state, prelude, options);
    }
  }

  /** Removes buffered rows that reference deleted documents. Returns whether anything changed. */
  private async dropRowsForDeletedDocuments(state: WorkflowState): Promise<boolean> {
    const referenced = new Set<string>();
    for (const vector of state.vectorIndexes) referenced.add(vector.documentId);
    for (const event of state.pendingPerformance) if (event.documentId) referenced.add(event.documentId);
    for (const evaluation of state.pendingParserEvaluations) referenced.add(evaluation.documentId);
    for (const row of state.pendingPageExtracts) referenced.add(row.document_id);
    if (referenced.size === 0) return false;
    const live = new Set((await this.sql<{ id: string }[]>`select id from documents where id = any(${[...referenced]})`).map((row) => row.id));
    const missing = new Set([...referenced].filter((id) => !live.has(id)));
    if (missing.size === 0) return false;
    console.warn(`[store] dropping checkpoint rows for deleted documents run=${state.run.id} documents=${[...missing].join(",")}`);
    state.vectorIndexes = state.vectorIndexes.filter((vector) => !missing.has(vector.documentId));
    state.pendingParserEvaluations = state.pendingParserEvaluations.filter((evaluation) => !missing.has(evaluation.documentId));
    state.pendingPageExtracts = state.pendingPageExtracts.filter((row) => !missing.has(row.document_id));
    state.pendingPageExtractTags = state.pendingPageExtractTags.filter((row) => !missing.has(row.document_id));
    // Performance samples stay (stage timings still describe real work), detached from the deleted document.
    state.pendingPerformance = state.pendingPerformance.map((event) => (event.documentId && missing.has(event.documentId) ? { ...event, documentId: undefined } : event));
    return true;
  }

  private async writeProgressNow(
    state: WorkflowState,
    prelude: ((client: Sql<Record<string, unknown>>) => readonly PendingQuery<any>[]) | undefined,
    options: { stageBoundary?: boolean; readControlState?: boolean; preloadRunState?: boolean },
    transaction?: { client: Sql<Record<string, unknown>>; afterCommit: Array<() => void>; executionGeneration?: string | null },
  ): Promise<ProgressWrite> {
    state.run.artifacts = state.artifacts;
    // The execution whose slots these are: the state's, or the owner a terminal or stage-boundary write already proved
    // in its own transaction (its state may be loaded without one).
    const ownGeneration = transaction?.executionGeneration !== undefined ? transaction.executionGeneration : state.executionGeneration;
    // A state with no execution (writerGeneration) writes no file slot: its delta stays unflushed.
    const executionGeneration = ownGeneration ?? null;
    const usageBatch = state.usageLedger.checkpoint();
    const vectors = state.vectorIndexes.slice();
    const performance = state.pendingPerformance.slice();
    const pageExtracts = state.pendingPageExtracts.slice();
    const pageExtractTags = state.pendingPageExtractTags.slice();
    const parserEvaluations = state.pendingParserEvaluations.length > 0 && (await this.tableExists("parser_eval_results"))
      ? state.pendingParserEvaluations.slice()
      : [];

    // Billable spend in this batch and pages finished since the last write
    // drive the mid-run balance check cadence (spend-check.ts).
    const batchCredits = usageBatch.events.reduce(
      (sum, usage) => sum + (usage.metadata?.billable === false ? 0 : Math.max(0, Number(usage.costCents) || 0)),
      0,
    );
    let spendCheckDue = false;
    let unspentSinceCheck = true;
    let controlRequested: boolean | undefined;
    let preloaded: PreloadedRunState | undefined;
    // Credit leases (credit-lease.ts) replace the cadence counters when on:
    // the checkpoint consumes the run's lease with the credits it debits.
    const leases = await this.creditLeases.active();
    let leaseConsumed = false;
    let leaseObservation: LeaseObservation | null = null;
    // A shard runs beside other shards of the same stage, each with its own
    // snapshot of the run. It must add to the row, never overwrite it: merge
    // its new artifacts and leave status and stats to the unsharded stage
    // pass. Spend is never written here: the usage_events trigger adds the
    // inserted events' cost to spent_cents (migration 0056).
    const shard = state.shard;
    const shardDelta = shard
      ? { artifacts: state.artifactLedger.changedSince(shard.artifacts) }
      : null;
    // Only the slots this checkpoint changed go to the row (merged, never the whole map), and their file references
    // are recorded from the same delta in the same transaction: O(delta), whatever the size of the run's map. With no
    // change, artifacts stays out of the update (no rewrite of the stored map).
    const artifactDelta = ownGeneration === undefined ? {} : shardDelta ? shardDelta.artifacts : state.artifactLedger.changedSince(state.flushedArtifacts);
    const artifactsChanged = Object.keys(artifactDelta).length > 0;
    const recordRefs = artifactsChanged && (await this.hasArtifactWriter(transaction?.client));
    // The attempt that recorded each slot this checkpoint writes (WorkflowState.slotAttempts). write_run_artifacts
    // (migration 20261217T2107) reads it after the run lock below: a slot whose named attempt no stage row carries any
    // more is dropped (a delayed attempt's checkpoint), and a new file reference is stamped with the PII epoch that
    // attempt ran under. A slot no attempt of this state recorded (a hydrated state) carries no epoch: the file proxy
    // never serves it under a withholding policy, and it never replaces a file vetted under the document's current epoch.
    const slotAttempts = slotAttemptsFor(state, artifactDelta);
    let droppedSlots: string[] = [];
    // Progress columns (migration 20261125T2042), written only for a run whose row was read with them. Pages indexed
    // since the last committed checkpoint are added, never assigned, so shards and retried checkpoints stay additive.
    const progressColumns = state.run.pagesSearchable !== undefined;
    const searchablePages = progressColumns ? Math.max(0, Math.trunc(state.pendingSearchablePages)) : 0;
    // The unsharded stage pass owns run-level stage state: only its boundary can tell that counting is over.
    const countsFinal = progressColumns && !shard && options.stageBoundary === true && pageCountsFinal(state.run.pipeline, state.runStages);
    // project_runs.spent_cents once this checkpoint commits.
    let spentCents = state.run.spentCents;

    // Postgres rolls a deadlock victim back whole; every assignment below is
    // reset per attempt and the usage batch commits only after success.
    // The independent writes go out as one pipelined transaction (one round
    // trip, transaction-pipeline.ts); only the credit lease needs a result.
    let artifactsWritten = true;
    let observeUsage = () => {};
    const write = async () => {
      spendCheckDue = false;
      unspentSinceCheck = true;
      leaseConsumed = false;
      leaseObservation = null;
      let runUpdateIndex = 0;
      let artifactWriteIndex = -1;
      artifactsWritten = true;
      droppedSlots = [];
      let usageFrom = 0;
      let usageTo = 0;
      let usageCost: (results: readonly unknown[][]) => number = () => 0;
      let usageObserve: ReturnType<typeof runUsageEventStatements>["observe"];
      let counterPath = false;
      let controlIndex = -1;
      let preloadIndex = -1;
      const insertedCost = (results: readonly unknown[]) => usageCost(results.slice(usageFrom, usageTo) as unknown[][]);
      const results = await (transaction ? pipelineInTransaction : pipelineTransaction)(transaction?.client ?? this.sql, (client) => {
        const statements: PendingQuery<any>[] = [];
        if (prelude) statements.push(...prelude(client));

        const counter = leases
          ? null
          : spendCounterSql(
            client,
            state.run.id,
            shard ? client`0` : client`greatest(0, ${state.run.pagesProcessed}::bigint - spend_prev.pages_processed)`,
            batchCredits,
          );
        // A late activity may settle paid usage after another actor terminates
        // the run. Keep its terminal outcome and lease state while inserting usage.
        // An explicit retry resets the row to queued before checkpoints resume.
        // Measurements persist their own total before the next activity loads. Only the whole-run virtual
        // page index replaces it at its stage boundary with its count of the indexed pages.
        const pagesTotal = !shard && state.stage === "split-pages" && options.stageBoundary
          ? client`${state.run.pagesTotal}::bigint` : client`project_runs.pages_total`;
        // A run that is not queued or processing (completed, failed, cancelled, or blocked: never admitted) keeps its status:
        // a late flush must not revive it as processing (migration 0205's liveness rule).
        const keepStage = client`project_runs.status not in ('queued', 'processing') or coalesce(project_runs.control_state, '') in ('cancel_requested', 'cancelled', 'dead-letter')`;
        // Only the run's current execution, while the run is live, writes its map: a terminal, cancelled or
        // dead-lettered run, or a superseded attempt (another execution generation), never puts an overwritten file
        // back. A paused or pause-requested run still takes its in-flight work. With the reference writer the slots go
        // through write_run_artifacts instead (below), which applies the same rule.
        const keepArtifacts = client`project_runs.status not in ('queued', 'processing')
          or coalesce(project_runs.control_state, '') in ('cancelled', 'cancel_requested', 'dead-letter')
          or project_runs.execution_generation is distinct from ${executionGeneration}::text`;
        const artifactAssignment = artifactsChanged && !recordRefs
          ? client`,
            artifacts = case when ${keepArtifacts} then project_runs.artifacts
              else coalesce(project_runs.artifacts, '{}'::jsonb) || ${this.toJson(artifactDelta)}::jsonb end`
          : client``;
        // A run that ended (any status but queued or processing, or cancelled or dead-lettered) keeps its lease and heartbeat:
        // a late flush (a stale settle, a failed materialize range's usage) never makes it look alive again. A run asked to
        // cancel is still winding down and keeps heartbeating.
        // A materialize run with a cancel requested has ended too: it claims nothing more (docslurp_assert_stage_write).
        const ended = client`project_runs.status not in ('queued', 'processing') or coalesce(project_runs.control_state, '') in ('cancelled', 'dead-letter')
          or (project_runs.kind = 'materialize' and project_runs.control_state = 'cancel_requested')`;
        const runAssignments = shardDelta
          ? client`
            stage = case when ${keepStage} then project_runs.stage else ${state.stage} end,
            processed_documents = greatest(project_runs.processed_documents, ${state.run.processedDocuments})${artifactAssignment}`
          : client`
            status = case when ${keepStage} then project_runs.status else ${state.run.status} end,
            stage = case when ${keepStage} then project_runs.stage else ${state.stage} end,
            processed_documents = ${state.run.processedDocuments},
            pages_total = ${pagesTotal},
            stats = ${this.toJson(state.run.stats ?? {})}::jsonb${artifactAssignment}`;
        // A row no reporting release has written yet (null) starts from what is already indexed: one aggregate, once per
        // run, so a run adopted from an older release mid-way does not under-report. After that the row only takes deltas.
        const progressAssignments = progressColumns
          ? client`
              pages_searchable = least(greatest(${pagesTotal}, 0), case
                when project_runs.pages_searchable is null then ${indexedPagesSql(client)}
                else project_runs.pages_searchable + ${searchablePages}::bigint end),
              pages_counted_at = ${countsFinal ? client`coalesce(project_runs.pages_counted_at, now())` : client`project_runs.pages_counted_at`},`
          : client``;
        // The run row is locked from this update to commit, so spent_cents
        // changes only by the trigger on this checkpoint's own usage inserts.
        const runUpdate = counter
          ? client<{ spend_check_due: boolean; no_unchecked_spend: boolean; spent_cents: number | string }[]>`
            update project_runs
            set
              ${counter.assignments},
              ${runAssignments},
              ${progressAssignments}
              pages_processed = least(${pagesTotal}, greatest(project_runs.pages_processed, ${state.run.pagesProcessed})),
              last_heartbeat_at = case when ${ended} then project_runs.last_heartbeat_at else now() end,
              lease_expires_at = case
                when ${ended} then project_runs.lease_expires_at
                when project_runs.kind = 'materialize'
                  then greatest(coalesce(project_runs.lease_expires_at, now()), now() + (${this.leaseTtlMs} * interval '1 millisecond'))
                else now() + (${this.leaseTtlMs} * interval '1 millisecond') end,
              updated_at = now()
            from ${counter.from}
            where project_runs.id = spend_prev.id
            returning ${counter.checkDue} as spend_check_due,
              project_runs.spend_unchecked_credits = 0 as no_unchecked_spend,
              project_runs.spent_cents
          `
          : client<{ spent_cents: number | string }[]>`
            update project_runs
            set
              ${runAssignments},
              ${progressAssignments}
              pages_processed = least(${pagesTotal}, greatest(project_runs.pages_processed, ${state.run.pagesProcessed})),
              last_heartbeat_at = case when ${ended} then project_runs.last_heartbeat_at else now() end,
              lease_expires_at = case
                when ${ended} then project_runs.lease_expires_at
                when project_runs.kind = 'materialize'
                  then greatest(coalesce(project_runs.lease_expires_at, now()), now() + (${this.leaseTtlMs} * interval '1 millisecond'))
                else now() + (${this.leaseTtlMs} * interval '1 millisecond') end,
              updated_at = now()
            where id = ${state.run.id}
            returning spent_cents
          `;
        counterPath = counter !== null;
        // The slots first, through the reference writer: the run row is locked here (FOR NO KEY UPDATE, as this
        // update would, so child-row foreign-key checks still pass and the run row stays first in lock order) only
        // while this checkpoint's execution generation is the run's, so a superseded attempt's late checkpoint writes
        // no slot (and still settles its usage below) instead of failing. The writer then leaves a run that is not
        // live alone (live_only), writes the slots and records exactly the files it wrote; the fallback trigger skips
        // its update, and this update leaves artifacts alone.
        if (recordRefs) {
          artifactWriteIndex = statements.length;
          // The attempts go in a transaction-local setting the writer reads and clears; the dropped slots come back the same
          // way, read after the call (offset 0 keeps the call in its own subquery, evaluated first).
          statements.push(client`
            select w.wrote as write_run_artifacts, current_setting('docslurp.artifact_dropped', true) as dropped
            from (
              select write_run_artifacts(current_run.id, ${this.toJson(artifactDelta)}::jsonb, false, true, ${executionGeneration}::text) as wrote
              from (
                select id, set_config('docslurp.artifact_attempts', ${JSON.stringify(slotAttempts)}::text, true)
                from project_runs
                where id = ${state.run.id} and execution_generation is not distinct from ${executionGeneration}::text
                for no key update
              ) current_run
              offset 0
            ) w`);
        }
        statements.push(runUpdate);
        runUpdateIndex = statements.length - 1;

        // The one per-checkpoint spend delta: newly inserted events only (ON
        // CONFLICT DO NOTHING), so a retried checkpoint or duplicate id adds 0.
        // spent_cents (trigger), the credit debit and the lease all take it.
        // Each insert statement appends the pending debit (the org row is
        // debited by the flusher) for exactly the rows it inserted.
        const usage = runUsageEventStatements({ client, state, usageEvents: usageBatch.events });
        usageFrom = statements.length;
        statements.push(...usage.statements);
        usageTo = statements.length;
        usageCost = usage.cost;
        usageObserve = usage.observe;

        // After the run row, sorted by key (lock-order.ts): every writer of a run's documents takes the run row first
        // (completeDocumentStage locks it at its head, finalizeRun with FOR UPDATE), so checkpoints, completions and
        // terminal writes queue on the run row instead of crossing on vector_indexes or documents rows (2026-12-05).
        statements.push(...this.vectorIndexStatements(state.run.id, vectors, client));
        statements.push(...this.performanceRowStatements(client, state, performance));
        statements.push(...this.parserEvaluationStatements(client, parserEvaluations));
        statements.push(...pageExtractStatements(client, pageExtracts, pageExtractTags));
        if (options.readControlState) {
          controlIndex = statements.length;
          statements.push(client<{ control_state: string | null }[]>`select control_state from project_runs where id = ${state.run.id}`);
        }
        if (options.preloadRunState) {
          preloadIndex = statements.length;
          statements.push(runRowQuery(client, state.run.id), runDocumentRowsQuery(client, state.run.id), stageStateRowsQuery(client, state.run.id));
        }
        return statements;
      }, leases ? async (client, rows) => {
        // Same transaction as the debit: available and the lease fall together.
        const cost = insertedCost(rows);
        if (cost > 0 || options.stageBoundary) {
          leaseConsumed = true;
          leaseObservation = await consumeRunCreditLease(client as unknown as typeof this.sql, state.run, cost);
        }
      } : undefined);

      observeUsage = () => { void usageObserve(this.sql, results.slice(usageFrom, usageTo) as unknown[][]); };
      const runRow = (results[runUpdateIndex] as { spend_check_due?: boolean; no_unchecked_spend?: boolean; spent_cents?: number | string }[])[0];
      if (counterPath) {
        spendCheckDue = runRow?.spend_check_due === true;
        unspentSinceCheck = runRow?.no_unchecked_spend === true;
      }
      spentCents = (Number(runRow?.spent_cents ?? state.run.spentCents) || 0) + insertedCost(results);
      if (preloadIndex >= 0) {
        const [runRows, documentRows, stageRows] = results.slice(preloadIndex, preloadIndex + 3) as [ProjectRunRow[], DocumentRow[], StageStateRows];
        if (runRows[0]) preloaded = { run: mapRun(runRows[0]), documents: documentRows.map(mapDocument), stageStates: stageRows };
      }
      if (artifactWriteIndex >= 0) {
        // Flushed only once written: a skipped or refused write leaves the slots pending for a later checkpoint.
        const written = (results[artifactWriteIndex] as Array<{ write_run_artifacts?: boolean; dropped?: string | null }>)[0];
        artifactsWritten = written?.write_run_artifacts === true;
        droppedSlots = droppedSlotList(written?.dropped);
      }
      if (artifactWriteIndex >= 0 && (results[artifactWriteIndex] as unknown[]).length === 0) {
        // Not this run's execution (superseded, or a caller without one): its slots stay out, loudly.
        console.warn(`[run-ledger] run=${state.run.id} checkpoint from execution generation ${executionGeneration ?? "none"} is not the run's current one; ${Object.keys(artifactDelta).length} artifact slot(s) not written`);
      }
      if (controlIndex >= 0) controlRequested = CONTROL_REQUEST_STATES.includes((results[controlIndex] as { control_state: string | null }[])[0]?.control_state ?? "");
    };
    if (transaction) await write();
    else await retryTransaction(`checkpoint run=${state.run.id}`, write);

    const commit = () => {
    // Synchronously together: the committed events leave the pending sum as
    // spent_cents takes them, so runSpentCents never counts them twice or 0 times.
    usageBatch.commit();
    observeUsage();
    state.run.spentCents = spentCents;
    state.lastProgressFlushAt = Date.now();
    // Only what this checkpoint added leaves the pending count; documents indexed meanwhile wait for the next one.
    state.pendingSearchablePages = Math.max(0, state.pendingSearchablePages - searchablePages);
    if (artifactsWritten) {
      if (shard && shardDelta) Object.assign(shard.artifacts, shardDelta.artifacts);
      Object.assign(state.flushedArtifacts, artifactDelta);
    }
    if (droppedSlots.length > 0) {
      // Another attempt holds these documents' stages now, or the slot holds a file vetted under the document's current PII
      // epoch that this attempt's file was not: never written. Settled as flushed so no later checkpoint retries them.
      console.warn(`[run-ledger] run=${state.run.id} checkpoint dropped ${droppedSlots.length} file slot(s) a later attempt or the current PII scan holds: ${droppedSlots.slice(0, 10).join(",")}`);
      const dropped = Object.fromEntries(droppedSlots.map((key) => [key, artifactDelta[key]!]));
      if (shard) Object.assign(shard.artifacts, dropped);
      Object.assign(state.flushedArtifacts, dropped);
    }
    // Drop only what this checkpoint wrote; stages may have queued more meanwhile.
    const without = <T>(items: T[], written: T[]) => {
      if (written.length === 0) return items;
      const taken = new Set(written);
      return items.filter((item) => !taken.has(item));
    };
    state.vectorIndexes = without(state.vectorIndexes, vectors);
    state.pendingPerformance = without(state.pendingPerformance, performance);
    state.pendingParserEvaluations = without(state.pendingParserEvaluations, parserEvaluations);
    state.pendingPageExtracts = without(state.pendingPageExtracts, pageExtracts);
    state.pendingPageExtractTags = without(state.pendingPageExtractTags, pageExtractTags);
    };
    if (transaction) {
      transaction.afterCommit.push(commit);
      return { unspentSinceCheck };
    }
    commit();
    if (spendCheckDue) await enforceRunSpend(this.sql, state.run, "checkpoint-interval");
    if (leaseConsumed) {
      // The stage boundary handles its lease after the stage.completed event.
      if (options.stageBoundary) return { unspentSinceCheck: true, lease: { observation: leaseObservation }, controlRequested, preloaded };
      await this.creditLeases.afterConsume(state.run, leaseObservation, "checkpoint-interval");
      return { unspentSinceCheck: true, controlRequested, preloaded };
    }
    // After a check the counters are 0 too: the stage boundary has nothing new to check.
    return { unspentSinceCheck: spendCheckDue || unspentSinceCheck, controlRequested, preloaded };
  }

  private performanceRowStatements(
    client: Sql<Record<string, unknown>>,
    state: WorkflowState,
    performance: WorkflowState["pendingPerformance"],
  ): PendingQuery<any>[] {
    const rows = performance.map((perf) => ({
      id: randomUUID(),
      user_id: state.run.userId,
      run_id: state.run.id,
      document_id: perf.documentId ?? null,
      scope: perf.scope,
      stage_name: perf.stageName,
      metric: perf.metric,
      page_number: perf.pageNumber ?? null,
      value: perf.value,
      unit: perf.unit,
      tags: perf.tags,
      metadata: this.toJsonText(perf.metadata ?? {}),
    }));

    return batchedRows(rows).map((batch) => client`
        insert into performance_log ${client(
          batch,
          "id",
          "user_id",
          "run_id",
          "document_id",
          "scope",
          "stage_name",
          "metric",
          "page_number",
          "value",
          "unit",
          "tags",
          "metadata",
        )}
      `);
  }

  private parserEvaluationStatements(
    client: Sql<Record<string, unknown>>,
    parserEvaluations: WorkflowState["pendingParserEvaluations"],
  ): PendingQuery<any>[] {
    const rows = parserEvaluations.map((parserEval) => ({
      id: randomUUID(),
      user_id: parserEval.userId,
      run_id: parserEval.runId,
      document_id: parserEval.documentId,
      stage_name: parserEval.stageName,
      parser: parserEval.parser,
      matched_blocks: parserEval.matchedBlocks,
      bbox_blocks: parserEval.bboxBlocks,
      page_backed_blocks: parserEval.pageBackedBlocks,
      match_ratio: parserEval.matchRatio,
      bbox_ratio: parserEval.bboxRatio,
      page_ratio: parserEval.pageRatio,
      selected: parserEval.selected,
      artifact_uri: parserEval.artifactUri ?? null,
      metadata: this.toJsonText(parserEval.metadata ?? {}),
    }));

    return batchedRows(rows).map((batch) => client`
        insert into parser_eval_results ${client(
          batch,
          "id",
          "user_id",
          "run_id",
          "document_id",
          "stage_name",
          "parser",
          "matched_blocks",
          "bbox_blocks",
          "page_backed_blocks",
          "match_ratio",
          "bbox_ratio",
          "page_ratio",
          "selected",
          "artifact_uri",
          "metadata",
        )}
      `);
  }

  async completeRun(state: WorkflowState, owner: ExecutionOwner = { runId: state.run.id, orgId: state.run.orgId!, projectId: state.run.projectId! }): Promise<void> {
    if (owner.runId !== state.run.id || owner.orgId !== state.run.orgId || owner.projectId !== state.run.projectId) throw new StaleExecutionError();
    // A run already processing finishes under the policy it was admitted with; a project tightened mid-run is only
    // observed here (metric=run_policy_tightened_mid_run), never a reason to fail the run. Best effort, unlocked.
    await noteRunPolicyTightenedMidRun(this.sql as never, state.run.id).catch((error) => {
      console.warn(`[run-policy] mid-run policy observation failed run=${state.run.id}: ${formatLogError(error)}`);
    });
    // Resolve schema capabilities before reserving the terminal transaction connection.
    await this.creditLeases.active();
    if (state.pendingParserEvaluations.length) await this.tableExists("parser_eval_results");
    // On the pool, whose answer is cached; a transaction client is new every run and would re-check each time.
    const lexicalKey = await lexicalIndexKeyColumnPresent(this.sql);
    const briefTablesPresent = await runBriefTablesPresent(this.sql, { bypassNegativeCache: true });
    const afterCommit: Array<() => void> = [];
    const snapshot = { run: { ...state.run }, stage: state.stage, statuses: state.documents.map(document => document.status) };
    try {
      await this.finalizeRun(owner, "completed", async (client, logicalId) => {
        // Keep `project_runs.status` active (`processing`) during `writeProgressNow`, `adoptBackfillDocuments`,
        // and `completeRunDocuments`, then publish the terminal `completed` status in the final UPDATE below.
        state.run.processedDocuments = state.run.totalDocuments;
        state.run.pagesProcessed = state.run.pagesTotal;
        for (const document of state.documents) {
          const hasFailedStage = Array.from(state.documentStages.get(document.id)?.values() ?? [])
            .some((stage) => stage.status === "failed");
          if (!["failed", "cancelled", PII_BLOCKED_DOCUMENT_STATUS].includes(document.status) && !hasFailedStage) {
            document.status = "completed";
          }
        }
        state.refreshStats();
        await this.writeProgressNow(state, undefined, {}, { client, afterCommit, executionGeneration: owner.executionGeneration ?? null });
        // A per-document run charges below, once its documents are completed; a run-wide run charges here, as before.
        const perDocument = runChargesFastPerDocument(state.artifactLedger);
        let pageCharges: RunPageCharges | undefined = perDocument ? undefined : await recordPageBaseFee(client, state, { afterCommit });
        const terminalInvalidatedDocIds: string[] = [];
        const adopted = state.run.kind === "full-index"
          ? new Set(await adoptBackfillDocuments(client, state.run.id, process.env, {
              onInvalidateDocuments: (ids) => { terminalInvalidatedDocIds.push(...ids); },
            }))
          : new Set<string>();
        // Documents completed here (pipelines without an index stage) get their page extract records' finals too: the two
        // finalization statements go out right behind the statement that completes the documents (one flight; the
        // documents UPDATE holds their row locks first).
        const finalizeScope = { orgId: owner.orgId, runId: state.run.id, documentIds: "completed-in-run" as const };
        const completed = await completeRunDocuments(client, state.run.id, lexicalKey, finalizePageExtracts(client, finalizeScope));
        logFinalizeOutcome(completed.finalized, finalizeScope);
        if (perDocument) {
          // Every completed document of the run without its Fast charge (those this transaction completed, and any the index
          // stage did not charge): one statement, each document once (`fast:<run>:<document>`). The run is terminal, so the
          // charge consumes no lease and feeds no spend check.
          const statement = chargeDocumentsFastStatement(client, state, "run", { accrue: false });
          // `fastPages`/`credits`: what this statement charged (the index stage charged the rest as documents completed).
          const charged = noteDocumentsFastCharge(state, statement ? await statement : []);
          pageCharges = charged;
          afterCommit.push(() => { state.run.spentCents = (Number(state.run.spentCents) || 0) + charged.credits; });
        }
        // Reported in the run's stats: the Fast pages charged now and the Rich pages their reads charged as they happened.
        state.run.stats = { ...state.run.stats, pageCharges };
        const replacements = await supersededInThisTransaction(client, completed.ids.filter(id => !adopted.has(id)));
        const replacedIds = replacements.flatMap((replacement) => replacement.replacedDocumentIds);
        // Capture BOTH supersession directions: older docs replaced by this run AND any doc of this run
        // marked superseded in this transaction (by trigger 0021 or retire_replaced_pending_documents 0076).
        const ownSupersededRows = await client<{ id: string }[]>`
          select id from documents where run_id = ${state.run.id} and superseded_at = now()
        `;
        terminalInvalidatedDocIds.push(...replacedIds, ...ownSupersededRows.map((row) => row.id));
        await this.notifications.announceReplacements(state, replacements, client, logicalId);
        // The run's ingest stamp and its documents' (db/ingest-version.ts) ride on this statement: no extra round trip.
        const stamps = runStampsIngestVersion(state.run.kind);
        const stampMode = runReusesExtraction(state.run.pipeline) ? "inherited" as const : "extracted" as const;
        const stampDocuments = stamps ? client`with stamped as (${stampDocumentIngestVersion(client, state.run.id, stampMode)} returning 1)` : client``;
        const stampRun = stamps ? runStamp(client, stampMode) : client``;
        // The terminal write settles the progress columns exactly: pages of the documents this run completed (a
        // pipeline without an index stage completes them here), and a page total that can no longer change.
        const progressColumns = state.run.pagesSearchable !== undefined
          ? client`pages_searchable = least(greatest(pages_total, 0), (
              select coalesce(sum(greatest(1, d.page_count)), 0)::bigint from documents d
              where d.run_id = project_runs.id and d.status = 'completed' and d.superseded_at is null)),
            pages_counted_at = coalesce(pages_counted_at, now()),`
          : client``;
        state.run.status = "completed";
        state.stage = "completed";
        await client`${stampDocuments} update project_runs set status = 'completed', stage = 'completed',
          processed_documents = total_documents, pages_processed = pages_total, ${progressColumns}
          stats = coalesce(stats, '{}'::jsonb) || ${this.toJson({ pageCharges })}::jsonb,
          lease_expires_at = null, updated_at = now() ${stampRun} where id = ${state.run.id}`;
        await insertProjectRunEvents({ sql: client, events: [{ ...buildRunCompletedEvent(state, "pipeline completed"), id: logicalId }] });
        const briefOutcome = await settleTerminalRunBriefs(client, {
          invalidateDocumentIds: terminalInvalidatedDocIds,
          completeRunId: state.run.id,
          completeExecutionGeneration: owner.executionGeneration ?? state.executionGeneration ?? null,
          orgId: owner.orgId ?? state.run.orgId ?? null,
          tablesPresent: briefTablesPresent,
        });
        if (briefOutcome.wokenCompletedRun) {
          afterCommit.push(() => { notifyBriefQueue(this.sql); });
        }
        await this.notifications.triggerWebhooks(state.run.id, "run.completed", client, logicalId);
      });
    } catch (error) {
      Object.assign(state.run, snapshot.run);
      state.stage = snapshot.stage;
      state.documents.forEach((document, index) => { document.status = snapshot.statuses[index]!; });
      if (error instanceof StaleExecutionError) await this.settleLateUsage(state, owner);
      throw error;
    }
    for (const commit of afterCommit) commit();
    // Flat per-option pricing: the run's billed page charges against its provider cost (telemetry only, never awaited).
    void logRunOptionUsage(this.sql, state);
  }

  async settleLateUsage(state: WorkflowState, owner: ExecutionOwner): Promise<void> {
    // Settle real usage without applying the obsolete progress snapshot.
    const batch = state.usageLedger.checkpoint();
    if (batch.events.length) {
      const callbacks: Array<() => Promise<void>> = [];
      await this.sql.begin(async tx => {
        const client = tx as unknown as typeof this.sql;
        const [run] = await client`select id from project_runs where id = ${owner.runId}
          and org_id = ${owner.orgId} and project_id = ${owner.projectId} for update`;
        if (!run) throw new StaleExecutionError();
        const costCents = await persistRunUsageEvents({
          client, state, usageEvents: batch.events, afterCommit: { client: this.sql, callbacks },
        });
        await debitRunUsageCredits({ client, state, costCents });
      });
      batch.commit();
      for (const callback of callbacks) void callback();
    }
  }

  /** Ownership lock and receipt share the caller's terminal mutations and commit. */
  async finalizeRun(owner: ExecutionOwner, outcome: "failed" | "completed",
    write: (client: Sql<Record<string, unknown>>, logicalId: string) => Promise<void>): Promise<void> {
    await this.sql.begin(async (tx) => {
      await assertExecutionOwnership(tx, owner);
      const logicalId = JSON.stringify(["run-terminal", owner.runId, owner.executionGeneration ?? null]);
      const [existing] = await tx`select id from run_terminal_receipts where id = ${logicalId}`;
      if (existing) return;
      const [eligible] = await tx`select id from project_runs where id = ${owner.runId}
        and status in ('queued', 'processing')
        and coalesce(control_state, '') not in ('cancelled', 'paused', 'pause_requested', 'dead-letter')
        and (control_state is distinct from 'cancel_requested' or ${outcome === "failed"})`;
      if (!eligible) throw new StaleExecutionError();
      const [receipt] = await tx`
        insert into run_terminal_receipts (id, run_id, execution_generation, outcome)
        values (${logicalId}, ${owner.runId}, ${owner.executionGeneration ?? null}, ${outcome})
        on conflict (id) do nothing returning id
      `;
      if (!receipt) return;
      await write(tx as unknown as Sql<Record<string, unknown>>, logicalId);
    });
  }

  async failRun(runId: string, stage: string, message: string, owner: ExecutionOwner, options: { infrastructureRetriesExhausted?: boolean } = {}): Promise<void> {
    if (owner.runId !== runId) throw new StaleExecutionError();
    await this.finalizeRun(owner, "failed", async (client, logicalId) => {
      const [current] = await client<
        {
          stage: string;
          control_state: string | null;
          user_id: string;
          stats: JsonMap | null;
          failure_count: number;
        }[]
      >`
        select user_id, stage, control_state, stats, coalesce(failure_count, 0) as failure_count
        from project_runs
        where id = ${runId}
        limit 1
      `;

      if (!current) {
        return;
      }

      // Temporal can report the first stage in a group. The database has the active stage.
      const cancelled = current.control_state === "cancel_requested";
      const terminalStage = cancelled ? current.stage : stage;
      const terminalMessage = cancelled ? "Cancelled" : message;
      const plan = cancelled ? {
        failureCount: current.failure_count,
        deadLettered: false,
        stats: current.stats ?? {},
        eventMessage: terminalMessage,
        eventPayload: { controlState: "cancelled" },
      } : planRunFailure({
        failureCount: current.failure_count,
        stats: current.stats,
        stage,
        message,
        threshold: this.poisonRunFailureThreshold,
      });
      const nextFailureCount = plan.failureCount;
      const deadLettered = plan.deadLettered;
      const nextStats = plan.stats as JsonMap;

      const [row] = await client<{ org_id: string | null; user_id: string; stats: JsonMap | null }[]>`
        update project_runs
        set
          status = 'failed',
          stage = ${terminalStage},
          error = ${terminalMessage},
          lease_expires_at = now(),
          failure_count = ${nextFailureCount},
          dead_lettered_at = case when ${deadLettered} then now() else dead_lettered_at end,
          dead_letter_reason = case when ${deadLettered} then ${message} else dead_letter_reason end,
          control_state = case when ${cancelled} then 'cancelled' when ${deadLettered} then 'dead-letter' else control_state end,
          stats = ${this.toJson(nextStats)}::jsonb,
          updated_at = now()
        where id = ${runId}
        returning org_id, user_id, stats
      `;

      if (!row) {
        return;
      }

      await client`select retire_replaced_pending_documents(${runId})`;
      if (cancelled) {
        await client`update project_run_stage_states set status = 'failed', error = ${terminalMessage}, updated_at = now()
          where run_id = ${runId} and status = 'processing'`;
        await client`update document_run_stage_states set status = 'failed', error = ${terminalMessage}, updated_at = now()
          where run_id = ${runId} and status = 'processing'`;
      } else {
        // Exhausted infrastructure retries give unfinished documents the public reason marker.
        await this.failProcessingDocumentStages(runId, stage,
          options.infrastructureRetriesExhausted ? `${INFRASTRUCTURE_RETRIES_EXHAUSTED_TEXT}: ${message}` : message, client);
      }
      // No Fast charge here: a per-document run charged each document when it completed (the documents still completed stay
      // charged); a run-wide run charges only when it completes (db/page-base-fee.ts).
      await this.failUnfinishedDocumentsForRun(runId, client);
      // Withdraw this failed/cancelled run's brief and any briefs referencing retired/superseded docs.
      const retiredRows = await client<{ id: string }[]>`
        select id from documents where run_id = ${runId} and (superseded_at = now() or status in ('failed', 'cancelled'))
      `;
      await invalidateRunBriefForRun(client, runId, { orgId: row.org_id });
      if (retiredRows.length > 0) {
        await invalidateRunBriefsForDocuments(client, retiredRows.map((r) => r.id), { orgId: row.org_id });
      }

      await insertProjectRunEvents({ sql: client, events: [{
        id: logicalId,
        userId: row.user_id,
        runId,
        stageName: terminalStage,
        eventType: "run.failed",
        status: "failed",
        message: plan.eventMessage,
        progress: {},
        stats: row.stats ?? {},
        payload: plan.eventPayload,
      }] });
      await this.notifications.triggerWebhooks(runId, "run.failed", client, logicalId);
    });
  }

  async releaseRunLease(runId: string): Promise<boolean> {
    const [row] = await this.sql<RunReleaseRow[]>`
      update project_runs
      set status = 'queued',
          lease_expires_at = null,
          last_heartbeat_at = null,
          updated_at = now()
      where id = ${runId}
        and status = 'processing'
        and coalesce(control_state, '') not in ('paused', 'cancelled', 'cancel_requested', 'dead-letter')
      returning id, status, control_state
    `;

    return Boolean(row);
  }

  private async failProcessingDocumentStages(
    runId: string,
    stage: string,
    message: string,
    client: Sql<Record<string, unknown>> = this.sql,
  ): Promise<void> {
    const [documents, stages] = failProcessingDocumentStagesStatements(client, runId, stage, message, client`true`);
    await documents;
    await stages;
  }

  /**
   * A failed Run fails only the Documents that have a failed stage (the one in
   * the breaking stage was marked just before). Untouched Documents go back to
   * queued so "Retry failed documents" resumes them from their checkpoints.
   */
  private async failUnfinishedDocumentsForRun(runId: string, client: Sql<Record<string, unknown>> = this.sql): Promise<void> {
    await client`
      update documents d
      set status = case
            when d.superseded_at is not null then 'cancelled'
            when exists (
              select 1 from document_run_stage_states s
              where s.document_id = d.id and s.run_id = d.run_id and s.status = 'failed'
            ) then 'failed'
            else 'queued'
          end,
          updated_at = now()
      where d.run_id = ${runId}
        and d.status not in ('completed', 'failed', 'pii_blocked', 'cancelled')
    `;
  }

  /** The run has a pending pause or cancel request (project_runs.control_state). */
  async hasRunControlRequest(runId: string): Promise<boolean> {
    const [row] = await this.sql<{ control_state: string | null }[]>`
      select control_state from project_runs where id = ${runId}
    `;
    return ["pause_requested", "paused", "cancel_requested", "cancelled"].includes(row?.control_state ?? "");
  }

  /** Which of `stages` this run has completed (project_run_stage_states). */
  async completedRunStages(runId: string, stages: readonly string[]): Promise<Set<string>> {
    if (stages.length === 0) return new Set();
    const rows = await this.sql<{ stage_name: string }[]>`
      select stage_name from project_run_stage_states
      where run_id = ${runId} and status = 'completed' and stage_name = any(${this.sql.array([...stages])})
    `;
    return new Set(rows.map((row) => row.stage_name));
  }

  /** The stage the run last started (project_runs.stage). */
  async currentRunStage(runId: string): Promise<string | null> {
    const [row] = await this.sql<{ stage: string | null }[]>`select stage from project_runs where id = ${runId}`;
    return row?.stage ?? null;
  }

  /** Shards still pending for the run's current stage (the autoscaler turns them into machines). */
  async setRunShardDemand(runId: string, shards: number, executionGeneration?: string | null): Promise<void> {
    const demand = Math.max(0, Math.floor(shards));
    if (executionGeneration === undefined) {
      await this.sql`update project_runs set shard_demand = ${demand} where id = ${runId}`;
      return;
    }
    await this.sql`
      update project_runs set shard_demand = ${demand}
      where id = ${runId} and status = 'processing'
        and execution_generation is not distinct from ${executionGeneration}
    `;
  }

  /** Checkpoint a shard and release its demand. First-pass batches own demand across multiple stages. */
  async finishShard(state: WorkflowState): Promise<void> {
    await this.writeProgress(state, state.firstPassShard ? undefined : (client) => [
      client`update project_runs set shard_demand = greatest(0, shard_demand - 1) where id = ${state.run.id}`,
    ]);
  }

  /** Marks a run stage processing and checkpoints run progress in the same transaction. */
  /** One budget decision for the vision stage, including its distributed tasks and retries. */
  async admitVisionStageSpend(state: WorkflowState, owner: ExecutionOwner): Promise<void> {
    const capCents = state.run.pipeline.maxCostCents;
    if (capCents == null || capCents <= 0) return;
    if (owner.runId !== state.run.id || owner.orgId !== state.run.orgId || owner.projectId !== state.run.projectId) {
      throw new StaleExecutionError();
    }
    const generation = owner.executionGeneration ?? null;
    const result = await this.sql.begin(async tx => {
      await assertPlanningOwnership(tx, owner);
      const [row] = await tx<{ spent_cents: number | string; admitted: boolean }[]>`
        select r.spent_cents, exists (
          select 1 from project_run_stage_states s where s.run_id = r.id and s.stage_name = 'vision-extract'
            and s.status <> 'completed' and s.stats ? 'visionSpendAdmission'
            and (s.stats->'visionSpendAdmission'->>'generation') is not distinct from ${generation}::text
        ) as admitted
        from project_runs r where r.id = ${owner.runId}
      `;
      if (!row) throw new StaleExecutionError();
      const spentCents = Number(row.spent_cents);
      if (row.admitted) return { admitted: true, spentCents };
      const stageStartCents = spentCents + state.usageLedger.pendingBillableCents;
      if (!Number.isFinite(stageStartCents) || stageStartCents >= capCents) return { admitted: false, spentCents };
      const persisted = await tx`
        insert into project_run_stage_states (run_id, stage_name, status, attempts, stats, started_at, updated_at)
        values (${owner.runId}, 'vision-extract', 'processing', 0,
          jsonb_build_object('visionSpendAdmission', jsonb_build_object(
            'generation', ${generation}::text, 'spentCents', ${stageStartCents}::numeric, 'capCents', ${capCents}::numeric
          )), now(), now())
        on conflict (run_id, stage_name) do update
        set stats = coalesce(project_run_stage_states.stats, '{}'::jsonb) || excluded.stats
        where project_run_stage_states.status <> 'completed'
        returning run_id
      `;
      return { admitted: persisted.length === 1, spentCents };
    });
    state.run.spentCents = result.spentCents;
    state.visionStageSpendAdmitted = result.admitted;
  }

  /** Page tasks can use an existing admission only. A stale generation cannot open a new one. */
  async visionStageSpendAdmission(owner: ExecutionOwner): Promise<"admitted" | "paused" | "denied"> {
    const [row] = await this.sql<{ paused: boolean }[]>`
      select coalesce(r.control_state, '') in ('paused', 'pause_requested') as paused
      from project_run_stage_states s join project_runs r on r.id = s.run_id
      where r.id = ${owner.runId} and r.org_id = ${owner.orgId} and r.project_id = ${owner.projectId}
        and r.execution_generation is not distinct from ${owner.executionGeneration ?? null}
        and r.status = 'processing' and coalesce(r.control_state, '') not in ('cancelled', 'cancel_requested', 'dead-letter')
        and s.stage_name = 'vision-extract' and s.status = 'processing' and s.stats ? 'visionSpendAdmission'
        and (s.stats->'visionSpendAdmission'->>'generation') is not distinct from ${owner.executionGeneration ?? null}::text
    `;
    return row ? (row.paused ? "paused" : "admitted") : "denied";
  }

  async startRunStage(state: WorkflowState, stage: string, owner?: ExecutionOwner): Promise<void> {
    // Only the run's own execution starts its stage (a superseded execution's late start is stale), checked under the run lock.
    const generation = owner ? owner.executionGeneration ?? null : writerGeneration(state);
    state.setRunStage({
      runId: state.run.id,
      stageName: stage,
      status: "processing",
      attempts: 1,
      artifactUri: "",
      stats: {},
      error: "",
      startedAt: new Date(),
      completedAt: null,
      updatedAt: new Date(),
    });
    state.refreshStats();

    const prelude = (client: Sql<Record<string, unknown>>) => [
      // A run that ended, or has a cancel requested, starts no stage (migration 0205): a workflow that outlived its run stops
      // here. The guard gates the insert's one row, so it costs no statement of its own.
      client`
        insert into project_run_stage_states (run_id, stage_name, status, attempts, stats, started_at, updated_at)
        select ${state.run.id}, ${stage}, 'processing', 1, '{}'::jsonb, now(), now()
        where docslurp_assert_stage_write(${fencedRunId(client, state.run.id, generation)}, true) = 1
        on conflict (run_id, stage_name) do update
        set status = 'processing',
            attempts = project_run_stage_states.attempts + 1,
            error = null,
            started_at = now(),
            completed_at = null,
            updated_at = now()
      `,
      // The stage's own pass starts once its shards are done.
      client`update project_runs set shard_demand = 0 where id = ${state.run.id} and shard_demand <> 0`,
    ];
    if (owner) {
      if (owner.runId !== state.run.id || owner.orgId !== state.run.orgId || owner.projectId !== state.run.projectId) throw new StaleExecutionError();
      await this.creditLeases.active();
      if (state.pendingParserEvaluations.length) await this.tableExists("parser_eval_results");
      const afterCommit: Array<() => void> = [];
      try {
        await this.sql.begin(async tx => {
          await assertPlanningOwnership(tx, owner);
          await this.writeProgressNow(state, prelude, {}, { client: tx as unknown as typeof this.sql, afterCommit, executionGeneration: owner.executionGeneration ?? null });
        });
      } catch (caught) {
        const error = staleIfRunNotLive(asStaleExecution(caught));
        if (error instanceof StaleExecutionError) {
          await this.settleLateUsage(state, owner);
        }
        throw error;
      }
      for (const commit of afterCommit) commit();
    } else {
      await this.writeProgress(state, prelude).catch((error: unknown) => { throw staleIfRunNotLive(asStaleExecution(error)); });
    }

    await this.appendEvent({
      userId: state.run.userId,
      runId: state.run.id,
      stageName: stage,
      eventType: "stage.started",
      status: "processing",
      message: "stage started",
      progress: {
        stage,
      },
      stats: state.run.stats,
    });
  }

  /** Marks a run stage completed and checkpoints run progress in the same transaction. */
  async completeRunStage(
    state: WorkflowState,
    stage: string,
    artifactUri: string,
    stats: Record<string, unknown>,
    options: { readControlState?: boolean; preloadRunState?: boolean } = {},
  ): Promise<{ controlRequested?: boolean; preloaded?: PreloadedRunState } | void> {
    // Only the run's own execution completes its stage: a superseded execution's late completion is stale.
    const generation = writerGeneration(state);
    state.setRunStage({
      runId: state.run.id,
      stageName: stage,
      status: "completed",
      attempts: 1,
      artifactUri,
      stats: { ...stats },
      error: "",
      startedAt: null,
      completedAt: new Date(),
      updatedAt: new Date(),
    });
    state.refreshStats();

    const progress = await this.writeProgress(state, (client) => [
      // A run that ended completes no stage (migration 0205); a requested cancel still lets the stage in flight finish. The
      // check runs in the statement's own select, so it holds even when no stage row matches (a filter on the update's rows
      // would never be evaluated for zero rows).
      client`
        with live as materialized (select docslurp_assert_run_live(${fencedRunId(client, state.run.id, generation)}) as ok),
        done as (
          update project_run_stage_states
          set status = 'completed',
              artifact_uri = ${artifactUri || null},
              stats = ${this.toJson(stats)}::jsonb,
              error = null,
              completed_at = now(),
              updated_at = now()
          where run_id = ${state.run.id} and stage_name = ${stage} and (select ok from live) = 1
          returning 1
        )
        select (select ok from live) as live, (select count(*) from done) as completed
      `,
    ], { stageBoundary: true, readControlState: options.readControlState, preloadRunState: options.preloadRunState })
      .catch((error: unknown) => { throw staleIfRunNotLive(asStaleExecution(error)); });
    // The index stage's own pass is over and its checkpoint persisted the reads: a per-document run charges every completed
    // document still without its Fast charge (the first pass's documents the loop did not index again).
    if (stage === "index" && !state.shard && !state.firstPassShard) await chargeCompletedDocumentsFast(this.sql, state);

    await this.appendEvent({
      userId: state.run.userId,
      runId: state.run.id,
      stageName: stage,
      eventType: "stage.completed",
      status: "completed",
      message: "stage completed",
      progress: {
        stage,
      },
      stats,
    });
    // Stage boundary: check the org balance before the workflow starts the
    // next stage (a pause lands at its existing stage-boundary wait). Skipped
    // when the run has spent nothing since its last check, so cost-free stages
    // add no statement.
    // With credit leases the boundary only queries the org when the run's
    // lease is exhausted, expired or missing (credit-lease.ts).
    // A spend check that paused or blocked the run changed what the checkpoint read; the caller reads again.
    const check = progress.lease
      ? await this.creditLeases.afterConsume(state.run, progress.lease.observation, "stage-boundary")
      : !progress.unspentSinceCheck
        ? await enforceRunSpend(this.sql, state.run, "stage-boundary")
        : null;
    if (check && (check.paused || check.blocked)) return {};
    return { controlRequested: progress.controlRequested, preloaded: progress.preloaded };
  }

  /**
   * Checkpoints a failed run stage. Ordinary failures are counted in
   * stats.ordinaryFailures (kept across retries; startRunStage leaves stats
   * alone and completion replaces them). Returns that total, which the
   * Temporal adapter compares with STAGE_ORDINARY_ATTEMPTS instead of the
   * attempt number, so infrastructure interruptions never use one up.
   */
  async failRunStage(
    state: WorkflowState,
    stage: string,
    message: string,
    options: { countFailure?: boolean; preserveProcessingDocuments?: boolean } = {},
  ): Promise<number> {
    const increment = options.countFailure === false ? 0 : 1;
    // Only the run's own execution fails its stage and the documents in flight in it: a superseded execution's late failure
    // would fail the current execution's work. The stage row and its documents in one pipelined transaction (one round
    // trip), the first statement checking the execution and liveness under the run lock (the others run after it).
    const generation = writerGeneration(state);
    const [[counted]] = await retryTransaction(`fail-run-stage run=${state.run.id} stage=${stage}`, () => pipelineTransaction(this.sql, (client) => [
      client<{ ordinary_failures: number }[]>`
      insert into project_run_stage_states (run_id, stage_name, status, attempts, error, stats, started_at, updated_at)
      select ${state.run.id}, ${stage}, 'failed', 1, ${message}, jsonb_build_object('ordinaryFailures', ${increment}::int), now(), now()
      -- A run that ended records no stage failure (migration 0205), nor does a superseded execution (DS001): both are stale.
      where docslurp_assert_run_live(${fencedRunId(client, state.run.id, generation)}) = 1
      on conflict (run_id, stage_name) do update
      set status = 'failed', error = ${message}, updated_at = now(),
          stats = jsonb_set(
            coalesce(project_run_stage_states.stats, '{}'::jsonb),
            '{ordinaryFailures}',
            to_jsonb(coalesce((project_run_stage_states.stats->>'ordinaryFailures')::int, 0) + ${increment}::int)
          )
      returning coalesce((stats->>'ordinaryFailures')::int, 0) as ordinary_failures
    `,
      ...failProcessingDocumentStagesStatements(client, state.run.id, stage, message,
        options.preserveProcessingDocuments ? client`false` : client`true`),
    ] as const, async (client) => {
      // Trigger 0021 can retire an older failed document if a newer canonical version already completed.
      const superseded = await client<{ id: string }[]>`
        select id from documents where run_id = ${state.run.id} and superseded_at = now()
      `;
      if (superseded.length > 0) {
        await invalidateRunBriefsForDocuments(client, superseded.map((row) => row.id), { orgId: state.run.orgId ?? null });
      }
    })).catch((error: unknown) => { throw staleIfRunNotLive(asStaleExecution(error)); });

    // A provider throttle leaves unfinished checkpoints resumable on the next attempt.
    for (const stages of options.preserveProcessingDocuments ? [] : state.documentStages.values()) {
      const stageState = stages.get(stage);
      if (stageState?.status !== "processing") {
        continue;
      }

      state.setDocumentStage({
        ...stageState,
        status: "failed",
        error: message,
        updatedAt: new Date(),
      });
    }

    state.setRunStage({
      runId: state.run.id,
      stageName: stage,
      status: "failed",
      attempts: 1,
      artifactUri: "",
      stats: {},
      error: message,
      startedAt: null,
      completedAt: null,
      updatedAt: new Date(),
    });
    state.refreshStats();

    await this.appendEvent({
      userId: state.run.userId,
      runId: state.run.id,
      stageName: stage,
      eventType: "stage.failed",
      status: "failed",
      message,
      progress: {
        stage,
      },
      stats: state.run.stats,
    });
    return Number(counted?.ordinary_failures ?? increment);
  }

  /**
   * A strike another document's failure blames on `documentId` (council X #1): on that document's own row in this run, for
   * the stage it last ran. Returns its strikes, or null when it has no stage row in this run (nothing struck).
   */
  async noteBlamedSandboxStrike(state: WorkflowState, documentId: string): Promise<number | null> {
    const [row] = await this.sql<{ strikes: number }[]>`
      update document_run_stage_states s
      set stats = jsonb_set(s.stats, '{sandboxInfrastructureStrikes}',
            to_jsonb(coalesce((s.stats->>'sandboxInfrastructureStrikes')::int, 0) + 1)),
          updated_at = now()
      where s.run_id = ${state.run.id} and s.document_id = ${documentId}
        and s.stage_name = (
          select stage_name from document_run_stage_states
          where run_id = ${state.run.id} and document_id = ${documentId}
          order by started_at desc nulls last, updated_at desc limit 1)
      returning (s.stats->>'sandboxInfrastructureStrikes')::int as strikes
    `;
    return row ? Number(row.strikes) : null;
  }

  async noteSandboxInfrastructureStrike(state: WorkflowState, documentId: string, stage: string): Promise<number> {
    // In the stage checkpoint's stats, which startDocumentStage keeps across retries.
    const [row] = await this.sql<{ strikes: number }[]>`
      update document_run_stage_states
      set stats = jsonb_set(stats, '{sandboxInfrastructureStrikes}',
            to_jsonb(coalesce((stats->>'sandboxInfrastructureStrikes')::int, 0) + 1)),
          updated_at = now()
      where run_id = ${state.run.id} and document_id = ${documentId} and stage_name = ${stage}
      returning (stats->>'sandboxInfrastructureStrikes')::int as strikes
    `;
    return Number(row?.strikes ?? 0);
  }

  async startDocumentStage(
    state: WorkflowState,
    documentId: string,
    stage: string,
    options: { reopenCompleted?: boolean } = {},
  ): Promise<void> {
    const lexicalKey = await lexicalIndexKeyColumnPresent(this.sql);
    // This attempt's token (migration 20261217T2107): its completion or failure writes only the row that still carries it, so
    // a delayed attempt of the same execution (a Temporal retry: same generation, run still live) writes nothing once a later
    // attempt started. A completed stage is never reopened, except by a deliberate rerun (reopenCompleted) of the completion
    // this state read (compare-and-set on its token): a delayed start would refuse the document's files and lift pii_blocked.
    // '<scheduled ms>|<attempt>|<activity>|<uuid>': a row in flight is taken over only by an attempt Temporal scheduled no
    // earlier than the holder (a retry after a heartbeat timeout or a crash, or the pass the workflow ran after giving up on
    // a timed-out first pass or shard), never by a delayed earlier one, whichever activity it belongs to: that would make
    // the live attempt's completion stale and let the zombie complete the stage from what it read (compare-and-set below).
    // A timed-out activity cannot be stopped from the workflow (it may never see a cancellation), so the order is the fence.
    const identity = stageAttemptIdentity();
    const token = identity.order === ""
      ? `${"0".repeat(15)}|${"0".repeat(10)}||${randomUUID()}`
      : `${identity.order}|${identity.activity}|${randomUUID()}`;
    const held = state.stageAttemptToken(documentId, stage);
    const ownToken = held !== null && state.mintedAttemptTokens.has(held) ? held : null;
    const reopenToken = options.reopenCompleted === true ? state.stageAttemptToken(documentId, stage) : null;
    // Checkpoint and document status in one statement (one commit), gated on the guard, read first (the outer select
    // reads it): this execution's run row, locked, and live under migration 0205 (a run that ended or has a cancel
    // requested starts nothing, and a cancelled document is never revived; 55000, read as stale). A superseded
    // execution's late start writes nothing and is a StaleExecutionError: it must not reopen a stage, which would refuse
    // the document's files and lift its pii_blocked status.
    const guard = stageWriteGuard(state, documentId, stage, true);
    const startQuery = (client: Sql<Record<string, unknown>>) => client<{ current: boolean; attempts: number }[]>`
      with execution as (select ${guard(client)} as current),
      wrong_scope as (
        select 1 from documents
        where id = ${documentId}
          and (run_id is distinct from ${state.run.id} or org_id is distinct from ${state.run.orgId ?? null})
      ),
      checkpoint as (
        insert into document_run_stage_states (run_id, document_id, stage_name, status, attempts, stats, started_at, updated_at, attempt_token, pii_basis)
        select ${state.run.id}, ${documentId}, ${stage}, 'processing', 1, '{}'::jsonb, now(), now(), ${token},
          -- The document's PII epoch as this attempt starts (its completed pii-detect row's token; null before the scan): the
          -- epoch its files are stamped with (write_run_artifacts, the stage trigger). A stage the pipeline runs before the
          -- scan (an extraction or reconciliation run again after it) writes files the scan never read: 'pre:<epoch>'. It
          -- started under the epoch (its slot writes are not a stale attempt's), but no file of it is vetted until a scan
          -- reads it ('pre:...' is never an epoch).
          (select case when ${stageFollowsPiiScan(stage)} then '' else 'pre:' end || coalesce(p.attempt_token, '')
            from document_run_stage_states p
            where p.run_id = ${state.run.id} and p.document_id = ${documentId} and p.stage_name = 'pii-detect' and p.status = 'completed')
        where (select current from execution) and not exists (select 1 from wrong_scope)
        on conflict (run_id, document_id, stage_name) do update
        set status = 'processing',
            attempts = document_run_stage_states.attempts + 1,
            error = null,
            failure = null,
            started_at = now(),
            completed_at = null,
            updated_at = now(),
            attempt_token = excluded.attempt_token,
            pii_basis = excluded.pii_basis
        where (document_run_stage_states.status <> 'completed' and (
            document_run_stage_states.attempt_token is null
            -- This state's own attempt (it started the stage and restarts it).
            or document_run_stage_states.attempt_token = ${ownToken}::text
            -- Outside any Temporal activity (tools, tests).
            or ${identity.order} = ''
            -- An attempt scheduled no later than this one (fixed-width digits: text order is numeric order).
            or split_part(document_run_stage_states.attempt_token, '|', 1) || '|' || split_part(document_run_stage_states.attempt_token, '|', 2)
              <= ${identity.order}))
          or (${options.reopenCompleted === true} and document_run_stage_states.attempt_token is not distinct from ${reopenToken}::text)
        returning attempts
      ),
      document as (
      update documents
      set status = case
            when status = 'cancelled' then status
            when status = 'pii_blocked' and ${stage} <> 'pii-detect' then status
            when status = 'completed' and ${indexedInRun(client, state.run.id, documentId)} then status
            else 'processing'
          end,
          -- A PII (re)scan briefly lifts pii_blocked to 'processing'; chunks
          -- written before it must not serve early keyword search until embed
          -- rewrites them after the scan. Embed itself replaces the chunk set
          -- (a retry after failure, or a restart), so the previous attempt's
          -- marker is lifted until the replacement is complete
          -- (server/src/search/eligibility.ts).
          lexical_searchable_at = case when ${stage} in ('pii-detect', 'embed') then null else lexical_searchable_at end,
          -- Its LanceDB text rows are that attempt's too (documents.lexical_index_key, migration 20261127T2148).
          ${lexicalKey ? client`lexical_index_key = case when ${stage} in ('pii-detect', 'embed') then null else lexical_index_key end,` : client``}
          updated_at = now()
      where id = ${documentId}
        and run_id = ${state.run.id}
        and org_id = ${state.run.orgId ?? null}
        and (select current from execution)
        and exists (select 1 from checkpoint)
      returning 1
      )
      select current and exists (select 1 from checkpoint) as current,
        coalesce((select attempts from checkpoint limit 1), 0)::int as attempts
      from execution
    `;
    const briefTablesPresent = stage === "pii-detect"
      ? await runBriefTablesPresent(this.sql, { bypassNegativeCache: true })
      : false;
    const [written] = await retryTransaction(`start-document-stage run=${state.run.id} stage=${stage}`, async () => {
      if (stage !== "pii-detect" || !briefTablesPresent) return await startQuery(this.sql);
      return (await this.sql.begin(async (tx) => {
        const client = tx as unknown as Sql<Record<string, unknown>>;
        const rows = await startQuery(client);
        const started = rows[0];
        if (started?.current === true) {
          // Only withdraw when reopening/retrying a scan OR when the document already has candidate exposure.
          // A clean initial scan on an idle, unrepresented enrolled run must NOT withdraw the brief.
          const isRescan = options.reopenCompleted === true || started.attempts > 1;
          let hasPriorExposure = isRescan;
          if (!hasPriorExposure) {
            const [exp] = await client<{ exposed: boolean }[]>`
              select exists (
                select 1 from project_run_brief_candidates where document_id = ${documentId}
              ) as exposed
            `;
            hasPriorExposure = exp?.exposed === true;
          }
          if (hasPriorExposure) {
            await invalidateRunBriefsForDocument(client, documentId, {
              orgId: state.run.orgId ?? null,
              tablesPresent: briefTablesPresent,
            });
          }
        }
        return rows;
      })) as unknown as { current: boolean; attempts: number }[];
    }).catch((error: unknown) => { throw staleIfRunNotLive(error); });
    // Not written: a superseded or ended execution, or a completed stage this start may not reopen.
    if (written?.current !== true) throw new StaleExecutionError();
    state.setStageAttemptToken(documentId, stage, token);
    state.documentAttempts.set(documentId, token);
    state.mintedAttemptTokens.add(token);

    state.setDocumentStage({
      runId: state.run.id,
      documentId,
      stageName: stage,
      status: "processing",
      attempts: 1,
      artifactUri: "",
      stats: {},
      error: "",
      startedAt: new Date(),
      completedAt: null,
      updatedAt: new Date(),
    });
    state.refreshStats();

    await this.appendEvent({
      userId: state.run.userId,
      runId: state.run.id,
      documentId,
      stageName: stage,
      eventType: "document.started",
      status: "processing",
      message: "document stage started",
      progress: {
        stage,
        documentId,
      },
      stats: state.run.stats,
    });
  }

  async completeDocumentStage(
    state: WorkflowState,
    documentId: string,
    stage: string,
    artifactUri: string,
    stats: Record<string, unknown>,
    geoFinalSource?: GeoFinalSource,
  ): Promise<void> {
    if (geoFinalSource && (stage !== "structured-extract" || geoFinalSource.documentId !== documentId ||
      geoFinalSource.runId !== state.run.id || geoFinalSource.projectId !== state.run.projectId ||
      geoFinalSource.orgId !== state.run.orgId)) throw new Error("Geo checkpoint scope mismatch");
    const completesDocument = stage === "index";
    // The checkpoint records the document's page count: per-stage page progress at document granularity for stages
    // that finish a document's pages together, without a row per page (shared/run-stage-pages.ts).
    const documentPages = state.documents.find((entry) => entry.id === documentId)?.pageCount;
    if (typeof documentPages === "number" && Number.isFinite(documentPages) && documentPages >= 0) {
      stats = { ...stats, [STAGE_DOCUMENT_PAGES_STAT]: Math.floor(documentPages) };
    }
    const vectors = completesDocument
      ? state.vectorIndexes.filter((vector) => vector.documentId === documentId)
      : [];

    // Only the run's current execution writes its stage rows (their artifact_uri grants file access through
    // document_artifact_refs): a superseded attempt's late completion writes nothing and is a StaleExecutionError.
    const fence = currentExecutionPredicate(state);
    // pii-detect's completion vets the document's files (below) under the run row's FOR NO KEY UPDATE, the lock
    // write_run_artifacts takes: a checkpoint's slot write and the vetting never interleave.
    const vetsFiles = stage === "pii-detect";
    const guard = stageWriteGuard(state, documentId, stage, false, vetsFiles ? "no key update" : "key share");
    // Only the attempt that started the stage completes it, while it is still in flight (migration 20261217T2107): a delayed
    // attempt of the same execution never overwrites a later attempt's output, nor a completed stage's.
    const attemptToken = state.stageAttemptToken(documentId, stage);
    // One transaction: vectors are registered before the status flips, and the
    // supersede trigger swaps the previous canonical version out atomically, so
    // search always sees exactly one fully indexed version.
    const stageStateUpdate = (client: Sql<Record<string, unknown>>, gate: PendingQuery<any>) => client`
        update document_run_stage_states
        set status = 'completed',
            artifact_uri = ${artifactUri || null},
            stats = ${this.toJson(stats)}::jsonb,
            error = null,
            failure = null,
            completed_at = now(),
            updated_at = now()
        where run_id = ${state.run.id} and document_id = ${documentId} and stage_name = ${stage}
          and status = 'processing' and attempt_token is not distinct from ${attemptToken}::text
          and ${gate}
        returning 1`;
    let cutover: CanonicalReplacement[] = [];
    // A run that ended, a cancelled document, or (under a requested cancel) a stage not already in flight completes
    // nothing (docslurp_assert_stage_write, migration 0205): stale.
    try {
      if (completesDocument) {
        // A per-document run charges the document's Fast pages in the transaction that makes it searchable, first-pass shards
        // included: once the document is completed it is served, so its charge cannot wait for a later stage the run may never
        // reach (cancelled, failed, paused). The id is `fast:<run>:<document>`, so the ordinary loop indexing it again charges nothing.
        // The document's buffered OCR and Rich read charges are persisted first, in the same transaction (their own ids, on conflict
        // do nothing), so the Fast statement sees only persisted reads and a crash after commit leaves no page uncharged.
        // A run has an organization (chargeDocumentsFastStatement logs and charges nothing without one).
        const chargesFast = runChargesFastPerDocument(state.artifactLedger);
        cutover = await retryTransaction(`complete-document-stage run=${state.run.id} stage=${stage}`, async () => {
          let fastCharge = false;
          const readBatch = chargesFast ? state.usageLedger.takeRichPageCharges(documentId) : null;
          let readFrom = 0;
          let readTo = 0;
          let readCost: (results: readonly unknown[][]) => number = () => 0;
          let readCredits = 0;
          let supersedeIndex = 0;
          let checkpointIndex = 0;
          const results = await pipelineTransaction(this.sql, (client) => {
            const statements: PendingQuery<any>[] = [
              // The run row first, as every checkpoint and finalizeRun takes it: this transaction then writes vector_indexes
              // and documents rows that a sibling document's checkpoint (same state) writes after the run row too, and it
              // takes the run row anyway when it charges (the usage trigger). Taking it last closed a cycle with those
              // checkpoints (2026-12-05 `deadlock detected` on vector_indexes). FOR NO KEY UPDATE never conflicts with the
              // FOR KEY SHARE locks foreign-key checks take.
              // Under that lock (the locking InitPlan runs first; a deleted run still reaches the guard through coalesce): a
              // run that ended publishes nothing, a cancelled document is not revived, and under a requested cancel only a
              // stage already in flight completes (migration 0205), in the same statement.
              // The execution fence beside it, read under that lock (no extra statement): false when this execution is
              // superseded (checked below, rolled back).
              // Then the document row (FOR NO KEY UPDATE, as stageWriteGuard takes it), before the liveness check reads it: a
              // concurrent cancel of the document alone is waited for and read, and the global lock order holds (run,
              // documents, stage rows, vector rows; see LOCK ORDER at the top of this file): the stage row, then the
              // vectors, then the document update below, which already holds its row.
              // One lock on the run row, its execution generation read from the locked row: a second locking read of the same
              // row in this statement (the execution fence's FOR KEY SHARE) let a completion holding FOR NO KEY UPDATE queue
              // again for the row's tuple lock behind completions waiting for it, a deadlock under load (CI, 2026-12-19).
              client`select docslurp_assert_stage_write(coalesce(run.id, ${state.run.id}), false, ${documentId}, ${stage}) as live,
                coalesce(run.execution_generation is not distinct from ${writerGeneration(state)}::text, false) as current
                from (select 1) one
                left join lateral (select id, execution_generation from project_runs where id = ${state.run.id} for no key update) run on true
                left join lateral (select id from documents where id = ${documentId} and run.id is not null for no key update) document on true`,
            ];
            checkpointIndex = statements.length;
            // Under the run row this transaction holds (a rotation's FOR UPDATE waits for it): the generation read above
            // stands, and an unlocked read sees the same row.
            statements.push(stageStateUpdate(client, unlockedExecutionPredicate(state)(client)));
            statements.push(...this.vectorIndexStatements(state.run.id, vectors, client));
            statements.push(
              client`
              update documents d
              set status = case
                    when status in ('pii_blocked', 'cancelled') then status
                    when status = 'completed' and ${indexedInRun(client, state.run.id, documentId)} then status
                    else 'completed'
                  end,
                  updated_at = now()
                  ${runStampsIngestVersion(state.run.kind)
                    ? completingDocumentStamp(client, state.run.id, runReusesExtraction(state.run.pipeline) ? "inherited" : "extracted")
                    : client``}
              where d.id = ${documentId}`,
              // The document's page extract records get their one final row per page, in the transaction that publishes it
              // (after the documents UPDATE above, which holds the document's row lock: documents first, then extract rows).
              ...(state.run.orgId ? finalizePageExtracts(client, { orgId: state.run.orgId, runId: state.run.id, documentIds: [documentId] }) : []),
              supersededInThisTransactionQuery(client, [documentId]),
            );
            supersedeIndex = statements.length - 1;
            if (readBatch && readBatch.events.length > 0) {
              const usage = runUsageEventStatements({ client, state, usageEvents: readBatch.events });
              readFrom = statements.length;
              statements.push(...usage.statements);
              readTo = statements.length;
              readCost = usage.cost;
            }
            // After the documents UPDATE (which completes the document and holds its row lock); the usage insert's statement
            // trigger then takes the run row (0056), the order every checkpoint and charge keeps.
            const statement = chargesFast ? chargeDocumentsFastStatement(client, state, { documentId }, { accrue: true }) : null;
            fastCharge = statement !== null;
            if (statement) statements.push(statement);
            return statements;
          }, async (client, rows) => {
            if ((rows[0] as unknown as Array<{ current: boolean }>)[0]?.current !== true) throw new StaleExecutionError();
            // Another attempt holds the stage, or it is no longer in flight: everything above rolls back. A document deleted
            // mid-stage took its stage rows with it (cascade): nothing to complete, rolled back too, and not an error (as in
            // the other stages' branch).
            if ((rows[checkpointIndex] as unknown as unknown[]).length === 0) {
              const [present] = await client`select 1 from documents where id = ${documentId}`;
              throw present ? new StaleExecutionError() : new DocumentDeletedMidStage();
            }
            // The read charges inserted here count toward the run's next spend check and its credit lease, as a checkpoint's do.
            readCredits = readCost((rows as unknown as unknown[][]).slice(readFrom, readTo));
            if (readCredits > 0) {
              await client`update project_runs set spend_unchecked_credits = spend_unchecked_credits + ${readCredits} where id = ${state.run.id}`;
              if (state.run.orgId) await client`update credit_leases set consumed = consumed + ${readCredits}, updated_at = now()
                where holder_kind = 'run' and holder_id = ${state.run.id} and org_id = ${state.run.orgId}`;
            }
            const supersededRows = (rows[supersedeIndex] as unknown as Array<{ replaced_ids?: string[] }>) ?? [];
            const invalidatedIds = supersededRows.flatMap((row) => row.replaced_ids ?? []);
            // Also capture reverse supersession: if this document was older than an already-completed version,
            // trigger 0021 stamped superseded_at = now() on this document itself.
            const [selfSuperseded] = await client<{ id: string }[]>`
              select id from documents where id = ${documentId} and superseded_at = now()
            `;
            if (selfSuperseded) invalidatedIds.push(selfSuperseded.id);
            if (invalidatedIds.length > 0) {
              await invalidateRunBriefsForDocuments(client, invalidatedIds, { orgId: state.run.orgId ?? null });
            }
          });
          readBatch?.commit();
          const tail = supersedeIndex;
          if (fastCharge) noteDocumentsFastCharge(state, results.at(-1) as DocumentFastChargeRow[]);
          if (state.run.orgId) logFinalizeOutcome(results.at(tail - 1) as Array<{ run_found: number; changed: number }>, { runId: state.run.id, documentIds: [documentId] });
          return mapSuperseded(results.at(tail) as Parameters<typeof mapSuperseded>[0]);
        });
      } else if (geoFinalSource) {
        const source = geoFinalSource;
        await retryTransaction(`complete-geo-stage run=${state.run.id}`, () => pipelineTransaction(this.sql, client => [
          // The guard first: this execution's run row (locked), live (migration 0205), before anything is written.
          client`select ${guard(client)} as current`,
          client`select commit_geo_final_source(${source.documentId},${source.projectId},${source.orgId},
            ${source.revision}::bigint,${source.runId},${source.schemaDigest},${source.resultDigest},
            ${this.toJson(source.features)}::jsonb) where ${fence(client)}`,
          stageStateUpdate(client, fence(client)),
        ], async (_client, rows) => {
          if ((rows[0] as unknown as Array<{ current: boolean }>)[0]?.current !== true) throw new StaleExecutionError();
          if ((rows[2] as unknown as unknown[]).length === 0) throw new StaleExecutionError();
        }).then(() => undefined));
      } else {
        // Another stage's checkpoint row cannot change what `indexedInRun` reads (the 'index' row),
        // so the stage state and the document status land in one statement: one commit, one round trip.
        // The guard is read first (the outer select reads it), before either update runs: this execution's run row,
        // locked, and live under migration 0205's rule; both updates take its one value.
        const completion = (client: Sql<Record<string, unknown>>) => client<{ current: boolean }[]>`
          with execution as (select ${guard(client)} as current),
          checkpoint as (
            ${stageStateUpdate(client, client`(select current from execution)`)}
          ),
          document as (
          update documents
          set status = case
                when status in ('pii_blocked', 'cancelled') then status
                when status = 'completed' and ${indexedInRun(client, state.run.id, documentId)} then status
                else ${stage}
              end,
              updated_at = now()
          where id = ${documentId} and exists (select 1 from checkpoint)
          returning 1
          )
          -- A document deleted mid-stage took its stage rows with it (cascade): nothing to complete, and no ref written.
          select current and (exists (select 1 from checkpoint) or not exists (select 1 from documents where id = ${documentId})) as current
          from execution
        `;
        // pii-detect: the document's slots go to the run in the same transaction, after its row is completed (so the copies
        // it wrote under its own keys, recorded by its attempt, are stamped with its token: the document's PII epoch once
        // this commits). A crash after the completion can then never leave the slots on the pre-scan files.
        let flushed: { written: Record<string, string>; dropped: string[] } | null = null;
        let postScanBriefInserted = false;
        const piiCleanForBrief =
          vetsFiles &&
          state.run.pipeline.piiPolicy?.enabled === true &&
          stats.blocked === false &&
          stats.redacted === false &&
          stats.reviewRequired === false &&
          stats.withholding === "none" &&
          typeof attemptToken === "string" &&
          attemptToken.length > 0;
        const resolvedPiiPolicy = piiCleanForBrief ? resolvePolicy(state.run.pipeline) : null;
        const [written] = await retryTransaction(`complete-document-stage run=${state.run.id} stage=${stage}`, async () => {
          if (!vetsFiles) return await completion(this.sql);
          return (await this.sql.begin(async (tx) => {
            const client = tx as unknown as Sql<Record<string, unknown>>;
            const rows = await completion(client);
            flushed = rows[0]?.current === true ? await this.flushDocumentSlots(client, state, documentId) : null;
            if (rows[0]?.current === true && resolvedPiiPolicy && attemptToken) {
              postScanBriefInserted = await recordPostScanRunBriefCandidates(client, {
                orgId: state.run.orgId ?? null,
                runId: state.run.id,
                executionGeneration: state.executionGeneration ?? null,
                documentId,
                scanToken: attemptToken,
                policy: resolvedPiiPolicy,
              });
            }
            return rows;
          })) as unknown as { current: boolean }[];
        });
        if (flushed) settleFlushedSlots(state, flushed);
        if (postScanBriefInserted) notifyBriefQueue(this.sql);
        // Not written: a superseded or ended execution, or another attempt holds the stage (or it is no longer in flight).
        if (written?.current !== true) throw new StaleExecutionError();
      }
    } catch (error) {
      if (error instanceof DocumentDeletedMidStage) {
        state.vectorIndexes = state.vectorIndexes.filter((vector) => !vectors.includes(vector));
        return;
      }
      const stale = staleIfRunNotLive(error);
      // A refused completion publishes nothing later either: the document's buffered vector registrations (and the
      // index_config_hash they carry) are dropped, so no checkpoint flushes them after the refusal.
      if (stale instanceof StaleExecutionError && vectors.length > 0) {
        state.vectorIndexes = state.vectorIndexes.filter((vector) => !vectors.includes(vector));
      }
      throw stale;
    }
    if (vectors.length > 0) {
      state.vectorIndexes = state.vectorIndexes.filter((vector) => !vectors.includes(vector));
    }
    await this.notifications.announceReplacements(state, cutover);

    state.setDocumentStage({
      runId: state.run.id,
      documentId,
      stageName: stage,
      status: "completed",
      attempts: 1,
      artifactUri,
      stats: { ...stats },
      error: "",
      startedAt: null,
      completedAt: new Date(),
      updatedAt: new Date(),
    });
    state.refreshStats();

    if (stage === "index") {
      const document = state.documents.find((entry) => entry.id === documentId);
      const apiKeyId =
        typeof state.run.stats.apiKeyId === "string"
          ? state.run.stats.apiKeyId
          : null;
      await this.incrementApiKeyPageUsage(apiKeyId, document?.pageCount ?? 0);
    }

    await this.appendEvent({
      userId: state.run.userId,
      runId: state.run.id,
      documentId,
      stageName: stage,
      eventType: "document.completed",
      status: "completed",
      message: "document stage completed",
      progress: {
        stage,
        documentId,
      },
      stats,
      payload: {
        artifactUri,
      },
    });

    if (
      typeof stats.plausibilityScore === "number" &&
      stats.plausibilityScore < this.plausibilityWarningThreshold
    ) {
      await this.appendEvent({
        userId: state.run.userId,
        runId: state.run.id,
        documentId,
        stageName: stage,
        eventType: "document.plausibility_warning",
        status: "warning",
        message: `document plausibility score ${stats.plausibilityScore.toFixed(3)} below ${this.plausibilityWarningThreshold.toFixed(3)}`,
        progress: {
          stage,
          documentId,
        },
        stats,
        payload: {
          plausibilityScore: stats.plausibilityScore,
          threshold: this.plausibilityWarningThreshold,
        },
      });
      await this.notifications.triggerPlausibilityWarningEmail(
        state.run.id,
        documentId,
        stats.plausibilityScore,
        stage,
      );
    }
  }

  private async incrementApiKeyPageUsage(
    apiKeyId: string | null,
    pageCount: number,
  ): Promise<void> {
    if (!apiKeyId || pageCount <= 0) {
      return;
    }

    const minuteBucket = new Date();
    minuteBucket.setSeconds(0, 0);

    await this.sql`
      insert into api_key_usage (key_id, minute_bucket, request_count, page_count)
      values (${apiKeyId}, ${minuteBucket}, 0, ${pageCount})
      on conflict (key_id, minute_bucket) do update
      set page_count = api_key_usage.page_count + ${pageCount}
    `;
  }

  async failDocumentStage(
    state: WorkflowState,
    documentId: string,
    stage: string,
    message: string,
    artifactUri?: string,
    stats?: Record<string, unknown>,
    failure?: import("@docslurp/shared").DocumentFailure,
  ): Promise<void> {
    // Checkpoint and document status in one statement (one commit), only for the run's current execution: a superseded
    // attempt's late failure writes nothing (its artifact_uri would grant file access) and is a StaleExecutionError.
    // The guard is read first (the outer select reads it), before either write runs: this execution's run row, locked,
    // and live under migration 0205's rule (a run that is no longer live, or a cancelled document, records no failure;
    // under a requested cancel only a stage already in flight may fail).
    const guard = stageWriteGuard(state, documentId, stage, false);
    // Only the attempt that started the stage fails it, while it is still in flight (migration 20261217T2107): a delayed
    // attempt never overwrites a later attempt's row, nor a completed stage's output.
    const attemptToken = state.stageAttemptToken(documentId, stage);
    // Only an update of the attempt's own row: no row (a stage that was never started, or whose row a later path removed)
    // is a stale attempt and records nothing, so a late failure never adds a row whose artifact_uri grants file access.
    const failQuery = (client: Sql<Record<string, unknown>>) => client<{ current: boolean; superseded_self: boolean }[]>`
      with execution as (select ${guard(client)} as current),
      checkpoint as (
      update document_run_stage_states
      set status = 'failed',
          artifact_uri = ${artifactUri || null},
          stats = ${this.toJson(stats ?? {})}::jsonb,
          error = ${message},
          failure = ${this.toJson(failure ?? null)}::jsonb,
          updated_at = now()
      where run_id = ${state.run.id} and document_id = ${documentId} and stage_name = ${stage}
        and status = 'processing'
        and attempt_token is not distinct from ${attemptToken}::text
        and (select current from execution)
      returning 1
      ),
      document as (
        update documents
        set status = 'failed',
            updated_at = now()
        where id = ${documentId}
          -- A cancelled document stays cancelled (a superseded or user-cancelled document is never revived as failed).
          and status not in ('completed', 'failed', 'pii_blocked', 'cancelled')
          and exists (select 1 from checkpoint)
        returning superseded_at = now() as superseded_self
      )
      -- A document deleted mid-stage took its stage rows with it (cascade): nothing to record, and not an error.
      select
        current and (exists (select 1 from checkpoint) or not exists (select 1 from documents where id = ${documentId})) as current,
        coalesce((select superseded_self from document limit 1), false) as superseded_self
      from execution
    `;
    const briefTablesPresent = await runBriefTablesPresent(this.sql, { bypassNegativeCache: true });
    const [written] = await retryTransaction(`fail-document-stage run=${state.run.id} stage=${stage}`, async () => {
      if (!briefTablesPresent) return await failQuery(this.sql);
      return (await this.sql.begin(async (tx) => {
        const client = tx as unknown as Sql<Record<string, unknown>>;
        const rows = await failQuery(client);
        const res = rows[0];
        if (res?.current === true) {
          // Trigger 0021 runs AFTER UPDATE or BEFORE UPDATE and may stamp superseded_at = now() on this document.
          let superseded = res.superseded_self;
          if (!superseded) {
            const [sup] = await client<{ s: boolean }[]>`
              select superseded_at = now() as s from documents where id = ${documentId}
            `;
            superseded = sup?.s === true;
          }
          if (superseded) {
            await invalidateRunBriefsForDocument(client, documentId, {
              orgId: state.run.orgId ?? null,
              tablesPresent: briefTablesPresent,
            });
          }
        }
        return rows;
      })) as unknown as { current: boolean; superseded_self: boolean }[];
    }).catch((error: unknown) => { throw staleIfRunNotLive(error); });
    // Not written: a superseded or ended execution, or another attempt holds the stage (or it is no longer in flight).
    if (written?.current !== true) throw new StaleExecutionError();

    state.setDocumentStage({
      runId: state.run.id,
      documentId,
      stageName: stage,
      status: "failed",
      attempts: 1,
      artifactUri: artifactUri ?? "",
      stats: stats ?? {},
      error: message,
      startedAt: null,
      completedAt: null,
      updatedAt: new Date(),
    });
    state.refreshStats();

    await this.appendEvent({
      userId: state.run.userId,
      runId: state.run.id,
      documentId,
      stageName: stage,
      eventType: "document.failed",
      status: "failed",
      message,
      progress: {
        stage,
        documentId,
      },
      stats: stats ?? state.run.stats,
      payload: artifactUri ? { artifactUri } : {},
    });
  }

  /**
   * Buffers a run event for the next coalesced write (≤ WORKER_RUN_EVENT_FLUSH_MS);
   * terminal run events are written before this resolves. See run-event-store.ts.
   */
  async appendEvent(event: ProjectRunEvent): Promise<void> {
    await this.runEvents.append(event);
  }

  /** Writes buffered run events now. */
  async flushRunEvents(): Promise<void> {
    await this.runEvents.flush();
  }

  /**
   * Vector registrations and index config hashes, written only while the run is live (queued or processing, not
   * cancelled or dead-lettered) and only for documents not cancelled: the same rule as migration 0205, as a filter in
   * the statements themselves, so a progress flush of a refused, ended or blocked run, or of a cancelled document,
   * publishes no vectors and no hash. completeDocumentStage asserts the same rule first and raises.
   */
  private vectorIndexStatements(
    runId: string,
    vectors: VectorIndex[],
    client: Sql<Record<string, unknown>> = this.sql,
  ): PendingQuery<any>[] {
    if (vectors.length === 0) {
      return [];
    }

    // One row per conflict key, in conflict-key order: concurrent upserts of overlapping documents lock their
    // vector_indexes rows (and then the documents rows) in the same order, so they queue instead of deadlocking.
    const ordered = orderVectorIndexes(vectors);
    const rows = ordered.map((vector) => ({
      id: randomUUID(),
      document_id: vector.documentId,
      backend: vector.backend,
      bucket: vector.bucket,
      path: vector.path,
      embedding_model: vector.embeddingModel,
      dimension: vector.dimension,
      embedding_model_uri: vector.embeddingModelUri ?? null,
      embedding_model_class: vector.embeddingModelClass ?? null,
    }));

    const liveRun = () => client`exists (
      select 1 from project_runs r where r.id = ${runId}
        and r.status in ('queued', 'processing') and coalesce(r.control_state, '') not in ('cancelled', 'dead-letter')
    )`;
    // The documents first, in id order (FOR NO KEY UPDATE, the lock the index_config_hash update below and a stage
    // completion take): the global order is documents before vector rows (LOCK ORDER at the top of this file), so a
    // checkpoint of another run registering these documents' vectors never holds a vector row an index completion of the
    // document waits for while it waits for that document.
    const documentIds = [...new Set(ordered.map((vector) => vector.documentId))].sort();
    const statements: PendingQuery<any>[] = [client`
      select 1 from documents where id = any(${documentIds}::text[]) order by id for no key update
    `];
    statements.push(...batchedRows(rows).map((batch) => client`
      insert into vector_indexes (
        id, document_id, backend, bucket, path, embedding_model, dimension, embedding_model_uri, embedding_model_class
      )
      select v.id, v.document_id, v.backend, v.bucket, v.path, v.embedding_model, v.dimension, v.embedding_model_uri, v.embedding_model_class
      from unnest(
        ${batch.map((row) => row.id)}::text[], ${batch.map((row) => row.document_id)}::text[],
        ${batch.map((row) => row.backend)}::text[], ${batch.map((row) => row.bucket)}::text[],
        ${batch.map((row) => row.path)}::text[], ${batch.map((row) => row.embedding_model)}::text[],
        ${batch.map((row) => row.dimension)}::int[], ${batch.map((row) => row.embedding_model_uri)}::text[],
        ${batch.map((row) => row.embedding_model_class)}::text[]
      ) with ordinality as v(id, document_id, backend, bucket, path, embedding_model, dimension, embedding_model_uri, embedding_model_class, n)
      where ${liveRun()}
        -- A document deleted before its lock above (or cancelled) registers nothing.
        and exists (select 1 from documents d where d.id = v.document_id and d.status is distinct from 'cancelled')
      order by v.n
      on conflict (document_id, backend, embedding_model, dimension)
      do update set bucket = excluded.bucket, path = excluded.path,
        embedding_model_uri = excluded.embedding_model_uri, embedding_model_class = excluded.embedding_model_class
    `));
    // Search serves each document from the index config it was built with (projects.index_configs). Its rows are locked
    // above (UPDATE ... FROM unnest() would lock them in plan order).
    const hashes = documentIndexConfigHashes(vectors);
    if (hashes.length > 0) {
      statements.push(client`
        update documents d set index_config_hash = v.hash
        from unnest(${hashes.map(([id]) => id)}::text[], ${hashes.map(([, hash]) => hash)}::text[]) as v(id, hash)
        where d.id = v.id and d.status is distinct from 'cancelled' and ${liveRun()}
      `);
    }
    return statements;
  }

  /** Stamps a run milestone the first time it happens; null when it was already stamped (pipeline/run-milestones.ts). */
  async markRunMilestone(runId: string, milestone: RunMilestone, extra?: RunMilestoneExtra): Promise<RunMilestoneHit | null> {
    const column = this.sql(RUN_MILESTONE_COLUMNS[milestone]);
    // The first-pickup stamp also records the run's resolved models (same row, same once-only condition), so
    // recording them costs no extra statement.
    const models = extra?.resolvedModels && Object.keys(extra.resolvedModels).length > 0 ? extra.resolvedModels : null;
    const [row] = await this.sql<{ seconds: number; pages: string }[]>`
      update project_runs set ${column} = now()${models ? this.sql`, resolved_models = coalesce(resolved_models, ${this.sql.json(models as never)})` : this.sql``}
      where id = ${runId} and ${column} is null
      returning extract(epoch from (now() - created_at))::float8 as seconds, coalesce(pages_total, 0)::bigint as pages
    `;
    return row ? { seconds: Math.max(0, Number(row.seconds)), pages: Number(row.pages) } : null;
  }

  async setPageStageComplete(
    runId: string,
    documentId: string,
    stageName: string,
    pageNumber: number,
  ): Promise<void> {
    await retryTransaction(`page-stage run=${runId} stage=${stageName}`, () => this.sql`
      insert into page_stage_states (run_id, document_id, stage_name, page_number, status, completed_at, created_at)
      values (${runId}, ${documentId}, ${stageName}, ${pageNumber}, 'completed', now(), now())
      on conflict (run_id, document_id, stage_name, page_number) do update
      set status = 'completed', completed_at = now()
    `.then(() => undefined));
  }

  async setPagesStageComplete(runId: string, documentId: string, stageName: string, pageNumbers: number[]): Promise<void> {
    if (pageNumbers.length === 0) return;
    // Sorted: concurrent batches over the same pages take row locks in one order.
    const pages = [...new Set(pageNumbers)].sort((a, b) => a - b);
    await retryTransaction(`page-stages run=${runId} stage=${stageName}`, () => this.sql`
      insert into page_stage_states (run_id, document_id, stage_name, page_number, status, completed_at, created_at)
      select ${runId}, ${documentId}, ${stageName}, value::int, 'completed', now(), now()
      from jsonb_array_elements_text(${this.sql.json(pages)}::jsonb)
      on conflict (run_id, document_id, stage_name, page_number) do update
      set status = 'completed', completed_at = now()
    `.then(() => undefined));
  }

  async getCompletedPages(
    runId: string,
    documentId: string,
    stageName: string,
  ): Promise<Set<number>> {
    const rows = await this.sql<{ page_number: number }[]>`
      select page_number
      from page_stage_states
      where run_id = ${runId}
        and document_id = ${documentId}
        and stage_name = ${stageName}
        and status = 'completed'
    `;
    return new Set(rows.map((r) => r.page_number));
  }

  /**
   * Partial reprocess: seed the outputs of the stages this run does not
   * execute (`reusedStages`) from each document's source version
   * (documents.reused_from_document_id): the source's document artifacts
   * (re-keyed to the new document), its completed stage checkpoints for the
   * reused stages, and the derived rows those stages write. Runs in one
   * transaction and is idempotent, so a retried run start re-seeds nothing.
   * Documents whose source is gone, purged, lost its run artifacts to
   * retention, or was processed under a privacy or PII policy this run's does
   * not cover are returned and nothing is seeded: the run fails and its
   * documents are reprocessed in full.
   */
  /** The point-of-effect policy check (db/run-policy.ts); throws RunPolicyRefusedError. */
  async assertRunPolicyCoversProject(runId: string): Promise<void> {
    await assertRunPolicyCoversProject(this.sql as never, runId);
  }

  async seedReusedStageOutputs(
    runId: string,
    reusedStages: readonly string[],
    owner: ExecutionOwner,
  ): Promise<{ seededDocuments: number; unavailable: Array<{ documentId: string; reason: string }> }> {
    if (reusedStages.length === 0) return { seededDocuments: 0, unavailable: [] };
    // The locked check first, in its own short transaction: it waits for a settings save in flight and holds nothing
    // while the copies run, so a long save can never roll the copies back (it used to time out at commit).
    await checkRunPolicyLocked(this.sql as never, runId);
    const briefTablesPresent = await runBriefTablesPresent(this.sql, { bypassNegativeCache: true });
    const seeded = await this.sql.begin(async (tx) => {
      if (owner.runId !== runId) throw new StaleExecutionError();
      await lockRunProjectKeyShare(tx as never, runId);
      await assertExecutionOwnership(tx, owner);
      const [eligible] = await tx<{ id: string; pii_policy: Partial<ProjectRun["pipeline"]["piiPolicy"]> | null }[]>`
        select id, pipeline->'piiPolicy' as pii_policy from project_runs where id = ${runId}
          and status in ('queued', 'processing')
          and coalesce(control_state, '') not in ('cancelled', 'cancel_requested', 'paused', 'pause_requested', 'dead-letter')`;
      if (!eligible) throw new StaleExecutionError();
      const client = tx as unknown as typeof this.sql;
      // Nothing is seeded for a run whose own policy no longer covers its project's: checked locked above, now (unlocked,
      // to fail before any copy) and again right before commit (unlocked), so a tightening committed during the copies
      // rolls them all back. The run was already admitted (startRun's admitRun, the 0203 fence, runs before seeding), so
      // one committing after that last read lands mid-run: the run finishes under its admitted policy, and no refused
      // run is ever left holding seeded rows.
      await assertRunPolicyCoversProject(client as never, runId);
      const docs = await client<{
        id: string;
        reused_from_document_id: string | null;
        source_id: string | null;
        source_run_id: string | null;
        source_purged: boolean | null;
        source_artifacts_purged: boolean | null;
        source_policy_covers: boolean | null;
      }[]>`
        select d.id, d.reused_from_document_id, source.id as source_id,
          -- The run as joined (same organization), never the document's raw run_id: an unmatched run is no source.
          source_run.id as source_run_id,
          source.purged_at is not null as source_purged,
          (source_run.artifacts_purged_at is not null
            or coalesce(source.source_materialization_blocked, false)) as source_artifacts_purged,
          -- Reused outputs (pii-detect's verdict, extracted text) carry the source run's privacy and PII policy: a source
          -- run whose policy does not cover this run's is no source (the same ranking as the run admission fence).
          source_run.id is not null and docslurp_pipeline_policy_covers(source_run.pipeline, target_run.pipeline) is true as source_policy_covers
        from documents d
        join project_runs target_run on target_run.id = d.run_id
        -- The source must be the same organization's document: another organization's is no source at all.
        left join documents source on source.id = d.reused_from_document_id and source.org_id = d.org_id
        left join project_runs source_run on source_run.id = source.run_id and source_run.org_id = d.org_id
        where d.run_id = ${runId}
        order by d.created_at, d.id
      `;
      // Re-checked here, not only at request time: retention or a version
      // purge may have removed the source's artifacts since the run was created.
      const unavailable = docs.flatMap((doc) => {
        const reason = !doc.reused_from_document_id || !doc.source_id || !doc.source_run_id
          ? "has no source document to reuse them from"
          : doc.source_purged
            ? `reuses ${doc.source_id}, whose derived data was purged`
            : doc.source_artifacts_purged
              ? `reuses ${doc.source_id}, whose run artifacts were purged by retention`
              : !doc.source_policy_covers
                ? `reuses ${doc.source_id}, which was ${DOCUMENT_FAILURE_MARKERS.policyWeakerSource}`
                : null;
        return reason ? [{ documentId: doc.id, reason }] : [];
      });
      if (unavailable.length > 0) return { seededDocuments: 0, unavailable, reusedBriefInserted: false };

      // Quarantine is never reused (council R7-H1): its parse decision and scanned copy belong to the run that made them,
      // and that run's retention purges the copy. Every partial plan re-runs it (stageDataFlow.quarantine.alwaysRerun);
      // an older stored plan that still lists it gets no checkpoint, so this run's quarantine runs.
      const reused = reusedStages.filter((stage) => stage !== "quarantine");
      // Set-based: one statement per kind of output for every document, not one per document (10,000 documents seeded in
      // minutes per document; each statement re-read the source run's whole artifact map). `m` pairs each document with its
      // source document and source run.
      const targetIds = docs.map((doc) => doc.id);
      const sourceIds = docs.map((doc) => doc.source_id!);
      const sourceRunIds = docs.map((doc) => doc.source_run_id!);
      const pairs = client`unnest(${targetIds}::text[], ${sourceIds}::text[], ${sourceRunIds}::text[]) as m(target_id, source_id, source_run_id)`;
      // Existing keys win: a retried start must not overwrite artifacts a stage of this run already wrote. A source key is
      // `<source document id>:<name>`; it is matched by its first segment (a hash join), then exactly by prefix.
      const sourceArtifacts = client`
        with m as (select * from ${pairs}),
        source_artifacts as (
          select source.id as source_run_id, artifact.key, artifact.value, split_part(artifact.key, ':', 1) as head
          from project_runs source
          cross join lateral jsonb_each(case when jsonb_typeof(source.artifacts) = 'object' then source.artifacts else '{}'::jsonb end) as artifact(key, value)
          where source.id in (select distinct source_run_id from m) and source.org_id = ${owner.orgId}
        )`;
      const seededSlots = client`coalesce((
              select jsonb_object_agg(m.target_id || substr(sa.key, length(m.source_id) + 1), sa.value)
              from m join source_artifacts sa on sa.source_run_id = m.source_run_id
                and sa.head = split_part(m.source_id, ':', 1)
                and left(sa.key, length(m.source_id) + 1) = m.source_id || ':'
            ), '{}'::jsonb)`;
      // The seeded slots never travel through the worker. With the reference writer they go through
      // write_run_artifacts (keep_existing: a slot a stage of this run already wrote keeps its own file), which locks the
      // run row, reads its map once and records exactly the slots it added (the fallback trigger is skipped).
      if (await this.hasArtifactWriter(client)) {
        await client`${sourceArtifacts}
          select write_run_artifacts(${runId}::text, ${seededSlots}, true, false, ${owner.executionGeneration ?? null}::text)`
          .catch((error: unknown) => { throw asStaleExecution(error); });
        // As the plain update below does: the run row records the start's write.
        await client`update project_runs set updated_at = now() where id = ${runId}`;
      } else {
        await client`${sourceArtifacts}
          update project_runs target
          set artifacts = ${seededSlots} || coalesce(target.artifacts, '{}'::jsonb),
              updated_at = now()
          where target.id = ${runId}`;
      }
      await client`
        insert into document_run_stage_states (
          run_id, document_id, stage_name, status, attempts, artifact_uri, stats, error,
          started_at, completed_at, updated_at, attempt_token
        )
        select ${runId}, m.target_id, states.stage_name, 'completed', greatest(states.attempts, 1),
          states.artifact_uri,
          coalesce(states.stats, '{}'::jsonb) || jsonb_build_object(
            'reused', true,
            'reusedFromDocumentId', m.source_id,
            'reusedFromRunId', m.source_run_id
          ),
          null, now(), now(), now(),
          -- A reused scan is the copy's own PII epoch (its own token, ordered before any attempt).
          case when states.stage_name = 'pii-detect' then ${"0".repeat(15)} || '|' || ${"0".repeat(10)} || '|reuse|' || gen_random_uuid()::text end
        from ${pairs}
        join document_run_stage_states states on states.document_id = m.source_id
        where states.status = 'completed'
          and states.stage_name = any(${reused})
        on conflict (run_id, document_id, stage_name) do nothing
      `;
      // pii-detect is never reused (alwaysRerun: its decision is not copied): a copy's files are vetted by its own scan, and
      // until then are not servable under a withholding policy.
      let reusedBriefInserted = false;
      if (reused.includes("page-index")) {
        // Pure set-based copy stays inside PostgreSQL; return ONLY distinct newly-copied document IDs (zero text!).
        const copiedDocs = await client<{ document_id: string }[]>`
          with copied as (
            insert into document_pages (id, document_id, run_id, user_id, page_number, text, token_estimate)
            select gen_random_uuid()::text, m.target_id, ${runId}, pages.user_id, pages.page_number, pages.text, pages.token_estimate
            from ${pairs}
            join document_pages pages on pages.document_id = m.source_id
            where not exists (select 1 from document_pages existing where existing.document_id = m.target_id)
            returning document_id
          )
          select distinct document_id from copied
        `;
        if (copiedDocs.length > 0 && briefTablesPresent && owner.executionGeneration && eligible.pii_policy?.enabled !== true) {
          reusedBriefInserted = await recordReusedRunBriefCandidates(client, {
            orgId: owner.orgId,
            runId,
            executionGeneration: owner.executionGeneration,
            targetDocumentIds: copiedDocs.map((row) => row.document_id),
            policyFingerprint: runBriefPiiPolicyFingerprint(eligible.pii_policy),
            piiProof: {
              mode: "none",
              scanToken: null,
              coverageType: "no_policy",
              clearedAt: new Date().toISOString(),
            },
            tablesPresent: briefTablesPresent,
          });
        }
      }
      if (reused.includes("embed")) {
        await client`
          insert into document_chunks (
            id, document_id, run_id, user_id, chunk_index, text, heading_path, page_number,
            token_estimate, metadata, content_hash, pipeline_version, parent_page_id
          )
          select gen_random_uuid()::text, m.target_id, ${runId}, chunks.user_id, chunks.chunk_index, chunks.text,
            chunks.heading_path, chunks.page_number, chunks.token_estimate, chunks.metadata,
            chunks.content_hash, chunks.pipeline_version, target_pages.id
          from ${pairs}
          join document_chunks chunks on chunks.document_id = m.source_id
          left join document_pages source_pages on source_pages.id = chunks.parent_page_id
          left join document_pages target_pages
            on target_pages.document_id = m.target_id and target_pages.page_number = source_pages.page_number
          where not exists (select 1 from document_chunks existing where existing.document_id = m.target_id)
        `;
        await client`
          update documents d set lexical_searchable_at = coalesce(d.lexical_searchable_at, now())
          where d.id = any(${targetIds}::text[]) and exists (select 1 from document_chunks c where c.document_id = d.id)
        `;
      }
      if (reused.includes("document-summary")) {
        await client`
          insert into document_summaries (id, document_id, run_id, user_id, summary)
          select gen_random_uuid()::text, m.target_id, ${runId}, summaries.user_id, summaries.summary
          from ${pairs}
          join document_summaries summaries on summaries.document_id = m.source_id
          where not exists (select 1 from document_summaries existing where existing.document_id = m.target_id)
        `;
      }
      if (reused.includes("proposition-index")) {
        await client`
          insert into document_propositions (
            id, document_id, run_id, user_id, chunk_index, text, source_paragraph, token_estimate
          )
          select gen_random_uuid()::text, m.target_id, ${runId}, props.user_id, props.chunk_index, props.text,
            props.source_paragraph, props.token_estimate
          from ${pairs}
          join document_propositions props on props.document_id = m.source_id
          where not exists (select 1 from document_propositions existing where existing.document_id = m.target_id)
        `;
      }
      await assertRunPolicyCoversProject(client as never, runId);
      return { seededDocuments: docs.length, unavailable: [], reusedBriefInserted };
    });
    if (seeded.reusedBriefInserted) {
      notifyBriefQueue(this.sql);
    }
    return { seededDocuments: seeded.seededDocuments, unavailable: seeded.unavailable };
  }

  /** Records blocked hosted AI attempts for strict-privacy projects. */
  async recordPrivacyAudit(entries: readonly PrivacyAuditEntry[]): Promise<void> {
    await insertPrivacyAuditRows(this.sql, entries);
  }

  private toJson(value: unknown) {
    return this.sql.json(JSON.parse(JSON.stringify(value ?? {})) as JSONValue);
  }

  private toJsonText(value: unknown) {
    return JSON.stringify(JSON.parse(JSON.stringify(value ?? {})));
  }

  private tableExists(tableName: string): Promise<boolean> {
    return this.tables.exists(tableName);
  }

  private artifactWriterPresent = false;
  private artifactWriterCheckedAt = 0;

  /**
   * Whether the database has the artifact writer write_run_artifacts (migration 20261217T2101). A release running
   * ahead of its migration writes the map itself and leaves recording to the project_runs trigger, or to nothing before
   * the table exists; found once, it is not asked again, and an absent one is asked again after a minute.
   */
  /**
   * Writes one document's unflushed slots to the run through write_run_artifacts, in the caller's transaction (which holds
   * the run row): pii-detect's completion. Each slot names the attempt that recorded it. Returns the slots sent (written or
   * dropped: settled either way) and the dropped ones; nothing without the writer (an older schema: the next checkpoint
   * writes them).
   */
  private async flushDocumentSlots(client: Sql<Record<string, unknown>>, state: WorkflowState, documentId: string): Promise<{ written: Record<string, string>; dropped: string[] }> {
    const prefix = `${documentId}:`;
    const delta = Object.fromEntries(Object.entries(state.artifactLedger.changedSince(state.shard ? state.shard.artifacts : state.flushedArtifacts))
      .filter(([key]) => key.startsWith(prefix)));
    if (Object.keys(delta).length === 0 || !(await this.hasArtifactWriter(client))) return { written: {}, dropped: [] };
    const generation = writerGeneration(state);
    // Not live_only: the completion in this transaction already holds the run (FOR NO KEY UPDATE) under this execution and
    // passed the stage-write check, which lets a stage in flight finish under cancel_requested. The flush lands with the
    // completion or neither does: a write that took no slot it was not told to drop rolls the completion back.
    const [row] = await client<{ dropped: string | null; wrote: boolean }[]>`
      select current_setting('docslurp.artifact_dropped', true) as dropped, w.wrote
      from (
        select write_run_artifacts(${state.run.id}::text, ${this.toJson(delta)}::jsonb, false, false, ${generation}::text) as wrote
        from (select set_config('docslurp.artifact_attempts', ${JSON.stringify(slotAttemptsFor(state, delta))}::text, true)) attempts
        offset 0
      ) w`.catch((error: unknown) => { throw asStaleExecution(error); });
    const dropped = droppedSlotList(row?.dropped);
    if (row?.wrote !== true && Object.keys(delta).some((slot) => !dropped.includes(slot))) throw new StaleExecutionError();
    return { written: delta, dropped };
  }

  private async hasArtifactWriter(client: Sql<Record<string, unknown>> = this.sql): Promise<boolean> {
    if (this.artifactWriterPresent || Date.now() - this.artifactWriterCheckedAt < 60_000) return this.artifactWriterPresent;
    const [row] = await client<{ present: boolean }[]>`
      select to_regprocedure('public.write_run_artifacts(text,jsonb,boolean,boolean,text)') is not null as present`;
    this.artifactWriterCheckedAt = Date.now();
    this.artifactWriterPresent = row?.present === true;
    return this.artifactWriterPresent;
  }

}

function mapRun(row: ProjectRunRow): ProjectRun {
  return {
    id: row.id,
    executionGeneration: row.execution_generation ?? null,
    orgId: row.canonical_org_id ?? row.org_id ?? null,
    ...(row.org_funded !== undefined && row.org_funded !== null ? { orgFunded: row.org_funded } : {}),
    allowChinaProviders: row.allow_china_providers === true,
    userId: row.user_id,
    projectId: row.project_id,
    runRetentionDays: row.run_retention_days,
    kind: row.kind,
    status: row.status,
    stage: row.stage,
    totalDocuments: Number(row.total_documents),
    processedDocuments: Number(row.processed_documents),
    pagesTotal: Number(row.pages_total),
    pagesProcessed: Number(row.pages_processed),
    // Present only when the column exists: checkpoints write the progress columns for exactly these runs.
    ...(row.pages_searchable !== undefined ? { pagesSearchable: row.pages_searchable === null ? null : Number(row.pages_searchable) } : {}),
    spentCents: Number(row.spent_cents ?? 0) || 0,
    // DOCSLURP_VISION_MODEL_URI replaces the built-in default vision model at run time, never in stored settings, and so
    // does the operator's private model map (DOCSLURP_MODEL_MODE, DOCSLURP_PRIVATE_*_MODEL) where hosted models are not allowed.
    // The Auto ladder's limits (pipeline.ladder) are applied once here: Auto capped at the fast rung reads as Fast, and
    // chart export below the intelligent rung keeps its free tier. Every stage reads this pipeline. DOCSLURP_DISABLE
    // lowers it last (`ai`: smart runs as balanced without rescue reads; `ai-rescue`; `charts`/`charts-ai`).
    // Detectors this build does not know stay in the list, so the PII scan refuses to run without them (run-policy.ts).
    // normalizeStoredPipelineFeatures keeps an enabled policy's unknown detectors, so pii-detect refuses to scan a subset.
    pipeline: applyKillSwitchesToPipeline(applyLadderLimits(applyPrivateModelMode({ ...applyDefaultVisionOverride(normalizeStoredPipelineFeatures(row.pipeline ?? defaultPipelineFeatures, `run ${row.id}`)), ...runModelModeStamp(row.pipeline) })), process.env),
    error: row.error,
    stats: row.stats ?? {},
    artifacts: row.artifacts ?? {},
    claimId: row.run_id,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
    ...(row.storage_prefix ? { storagePrefix: row.storage_prefix, extractId: row.extract_id ?? null } : {}),
  };
}

function mapDocument(row: DocumentRow): Document {
  const document: Document = {
    id: row.id,
    userId: row.user_id,
    runId: row.run_id,
    filename: row.filename,
    mimeType: row.mime_type,
    // The bytes for parsing as this build's quarantine decided them: its scanned copy of an encrypted PDF, the upload it
    // scanned, or (no decision) an unreadable key that every reader but quarantine refuses.
    ...resolveDocumentSource(row),
    status: row.status,
    extractionMode: row.extraction_mode,
    pageCount: row.page_count,
    billingPages: row.billing_pages ?? null,
    billingPagesMethod: row.billing_pages_method ?? null,
    pageCountSource: row.page_count_source === "assumed" || row.page_count_source === "counted" ? row.page_count_source : null,
    intakePageCount: row.intake_page_count === null || row.intake_page_count === undefined ? null : Number(row.intake_page_count),
    fileFacts: row.file_facts ?? null,
    ...(row.file_size === null || row.file_size === undefined ? {} : { sourceBytes: Number(row.file_size) }),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
    ...(row.run_storage_prefix ? { artifactRoot: row.run_storage_prefix } : {}),
  };
  // The upload's key stays off the document unless quarantine decided parsers read it: only quarantine reaches it.
  bindDocumentUpload(document, row);
  return document;
}

function mapStageState(row: StageStateRow): StageState {
  return {
    runId: row.run_id,
    documentId: row.document_id ?? undefined,
    stageName: row.stage_name,
    status: row.status,
    attempts: row.attempts,
    artifactUri: row.artifact_uri ?? "",
    stats: row.stats ?? {},
    error: row.error ?? "",
    startedAt: row.started_at ? toDate(row.started_at) : null,
    completedAt: row.completed_at ? toDate(row.completed_at) : null,
    updatedAt: toDate(row.updated_at),
  };
}

function toDate(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
}

/**
 * Groups referenced keys by their run prefix (`<user>/<run>/`, the artifact
 * layout), so each run can be listed once. Keys with fewer segments are left
 * for a HEAD each.
 */

/**
 * The run's current execution is the state's: `exists`, against the run row (a primary-key read in the caller's own
 * statement). A superseded attempt (another execution generation) writes no stage row.
 *
 * FOR KEY SHARE: every rotation of the generation (recover, resumeFailed, resumeCompletedWithFailures) holds the run
 * row FOR UPDATE, so this waits for it and rechecks the generation on the committed row (READ COMMITTED), instead of
 * reading the generation from before the rotation and writing into the new execution. It never waits for the FOR NO
 * KEY UPDATE that checkpoints and stage completions hold.
 */
/**
 * A failed run stage fails its documents still in flight in that stage: their stage rows, then the documents. `gate` is
 * the caller's fence (true inside a terminal transition that already holds the run).
 */
function failProcessingDocumentStagesStatements(
  client: Sql<Record<string, unknown>>,
  runId: string,
  stage: string,
  message: string,
  gate: PendingQuery<any>,
): [PendingQuery<any>, PendingQuery<any>] {
  // The documents first, then their stage rows: the order a document's delete takes them (the document, then its stage
  // rows by cascade); the other order deadlocks with that delete.
  return [
    client`
      update documents d
      set status = 'failed',
          updated_at = now()
      where d.id in (
          select s.document_id from document_run_stage_states s
          where s.run_id = ${runId} and s.stage_name = ${stage} and s.status = 'processing'
        )
        and d.status = 'processing'
        and ${gate}
    `,
    client`
      update document_run_stage_states
      set status = 'failed',
          error = ${message},
          updated_at = now()
      where run_id = ${runId}
        and stage_name = ${stage}
        and status = 'processing'
        and ${gate}
    `,
  ];
}

/**
 * The run id for a run-stage write of `generation`'s execution (migration 20261217T2107, docslurp_execution_run): the run
 * row FOR KEY SHARE, then the generation check (SQLSTATE DS001, read as stale). Given to migration 0205's liveness checks as
 * their run id, they read the run after the lock, so a superseded execution's run-stage write is refused.
 */
/** A document stage's completion found its document deleted (its stage rows went by cascade): a no-op, rolled back. */
class DocumentDeletedMidStage extends Error {}

/**
 * The Temporal activity and attempt a document stage is started under (its attempt token's prefix): the workflow run and
 * activity id, and the attempt number zero-padded so tokens compare as text. Outside an activity (tools, tests) both are
 * empty, and such starts take over one another's rows as before.
 */
/**
 * The calling attempt's place in the order Temporal scheduled attempts in: `<scheduled ms, 15 digits>|<attempt, 10 digits>`
 * (the current attempt's scheduled time: later for a retry, and later for an activity the workflow scheduled after giving up
 * on another, such as the ordinary pass after a timed-out first pass or shard). Outside any activity (tools, tests) the
 * order is empty and takes any row over.
 */
function stageAttemptIdentity(): { order: string; activity: string } {
  try {
    const info = Context.current().info;
    const scheduled = Math.max(0, Math.trunc(Number(info.currentAttemptScheduledTimestampMs) || 0));
    return {
      order: `${String(scheduled).padStart(15, "0")}|${String(info.attempt).padStart(10, "0")}`,
      activity: `${info.workflowExecution?.runId ?? ""}/${info.activityId}`.replaceAll("|", "_"),
    };
  } catch {
    return { order: "", activity: "" };
  }
}

/**
 * Stages that read the PII scan's output (the pipeline orders them after pii-detect), and the first pass's figure step,
 * which runs after the document's scan and withholds by its outcome (first-pass.ts). Any other stage name (an extraction,
 * a render, one this list does not know) gets no PII epoch.
 */
const POST_PII_SCAN_STAGES: ReadonlySet<string> = new Set([
  ...pipelineStageOrder.slice(pipelineStageOrder.indexOf("pii-detect") + 1),
  "first-pass:figures",
]);

function stageFollowsPiiScan(stage: string): boolean {
  return POST_PII_SCAN_STAGES.has(stage);
}


/** Marks what a pii-detect completion wrote (or write_run_artifacts dropped) as flushed: no later checkpoint resends it. */
function settleFlushedSlots(state: WorkflowState, flushed: { written: Record<string, string>; dropped: string[] }): void {
  const settled = { ...flushed.written };
  Object.assign(state.flushedArtifacts, settled);
  if (state.shard) Object.assign(state.shard.artifacts, settled);
  if (flushed.dropped.length > 0) {
    console.warn(`[run-ledger] run=${state.run.id} scan completion dropped ${flushed.dropped.length} file slot(s): ${flushed.dropped.slice(0, 10).join(",")}`);
  }
}

/** The attempt that recorded each document slot of `slots` (docslurp.artifact_attempts, migration 20261217T2107). */
function slotAttemptsFor(state: Pick<WorkflowState, "slotAttempts">, slots: Record<string, unknown>): Record<string, string> {
  const attempts: Record<string, string> = {};
  for (const key of Object.keys(slots)) {
    const token = state.slotAttempts.get(key);
    if (token !== undefined) attempts[key] = token;
  }
  return attempts;
}

/** The slots write_run_artifacts dropped (docslurp.artifact_dropped: a JSON array of slot keys; anything else is none). */
function droppedSlotList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

function fencedRunId(client: Sql<Record<string, unknown>>, runId: string, generation: string | null): PendingQuery<any> {
  return client`docslurp_execution_run(${runId}::text, ${generation}::text)`;
}

/**
 * The execution generation a state writes as. A state loaded with neither the caller's generation nor an explicit adoption
 * (stage-execution.ts loadRunState) has none (undefined) and writes no stage row or file slot: StaleExecutionError, before
 * any statement. An explicit null is a run with no generation (one created before generations), matched only by null.
 */
function writerGeneration(state: Pick<WorkflowState, "executionGeneration">): string | null {
  if (state.executionGeneration === undefined) throw new StaleExecutionError();
  return state.executionGeneration;
}

/** The execution fence for a transaction that already holds the run row: the same predicate, without a second lock. */
function unlockedExecutionPredicate(state: WorkflowState): (client: Sql<Record<string, unknown>>) => PendingQuery<any> {
  const generation = writerGeneration(state);
  return (client) => client`exists (select 1 from project_runs where id = ${state.run.id}
    and execution_generation is not distinct from ${generation}::text)`;
}

function currentExecutionPredicate(state: WorkflowState): (client: Sql<Record<string, unknown>>) => PendingQuery<any> {
  const generation = writerGeneration(state);
  return (client) => client`exists (select 1 from project_runs where id = ${state.run.id}
    and execution_generation is not distinct from ${generation}::text for key share)`;
}

/**
 * A document stage write's guard, true or a raise: the run row of the state's execution, read under FOR KEY SHARE (it
 * waits for a rotation's FOR UPDATE and rechecks the generation on the committed row), then migration 0205's liveness
 * rule on it (docslurp_assert_stage_write: SQLSTATE 55000 for a run that ended, a cancelled document, or under a
 * requested cancel a start or a stage not in flight). False when the execution is superseded, or the run is gone.
 * The lock comes first: the guard function runs on the row the locked subquery returns, so it reads the run after any
 * rotation or terminal transition (each holds the row FOR UPDATE) has committed.
 */
function stageWriteGuard(state: WorkflowState, documentId: string, stage: string, starting: boolean, runLock: "key share" | "no key update" = "key share"): (client: Sql<Record<string, unknown>>) => PendingQuery<any> {
  const generation = writerGeneration(state);
  // The document row next (FOR NO KEY UPDATE, the lock these writes' document update takes anyway): a concurrent update of
  // the document alone (a cancel) is waited for and read by the liveness check, and the document is locked before its
  // stage rows, the order a document's delete takes them.
  return (client) => client`coalesce((
    select docslurp_assert_stage_write(run.id, ${starting}, ${documentId}, ${stage})
    from (select id from project_runs where id = ${state.run.id}
      and execution_generation is not distinct from ${generation}::text ${runLock === "no key update" ? client`for no key update` : client`for key share`}) run
    -- References run: a lateral that runs after the run row is locked.
    left join lateral (select id from documents where id = ${documentId} and run.id is not null for no key update) document on true
  ), 0) = 1`;
}
