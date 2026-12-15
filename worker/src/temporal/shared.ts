/**
 * Types and constants shared between Temporal workflows and activities.
 *
 * IMPORTANT: This file is bundled into the Temporal workflow sandbox.
 * It must contain only pure types, constants, and deterministic code.
 * No I/O, no randomness, no non-deterministic imports.
 */

import type { PipelineFeatures, VisionConfig } from "@docslurp/shared";
import { WORKFLOW_STAGE_ORDER } from "./workflow-stage-order.js";

/** Ordered pipeline stage names kept workflow-safe and checked against the shared plan. */
export const STAGE_ORDER = WORKFLOW_STAGE_ORDER;

export type StageName = (typeof STAGE_ORDER)[number];

// ── Activity input/output types ──

export interface StageInput {
  executionGeneration?: string;
  stageName: string;
  runId: string;
  totalStages: number;
  /** Accumulated artifact URIs from prior stages */
  artifacts: Record<string, string>;
  /** Hold an org worker slot while running (absent on pre-slot workflow histories). */
  slotGate?: boolean;
  /** The workflow recorded the first pass (PipelineWorkflowInput.firstPass); absent on every other history. */
  firstPass?: boolean;
}

export interface StageOutput {
  /** New or changed artifact URIs produced by this stage */
  artifacts: Record<string, string>;
  usage: UsageSummary;
  stats: Record<string, unknown>;
  /** Stage groups only: how many of the group's stages ran (fewer when it yielded to a pause). */
  stagesRun?: number;
  /** Set when the stage ran with readControlState: the run's pause/cancel request at its completion checkpoint. */
  controlRequested?: boolean;
  /** In-process only (a stage group's next stage); never part of an activity result. */
  preloaded?: import("../db/run-ledger.js").PreloadedRunState;
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  costCents: number;
}

export interface InitRunInput {
  /** Absent only for pre-generation workflow histories. */
  executionGeneration?: string;
  runId: string;
  totalStages: number;
  initialQuarantineSharding?: DocumentShardingInput;
}

export interface InitRunOutput {
  documentIds: string[];
  artifacts: Record<string, string>;
  /** Shard demand committed by init, if the worker supports publishing it early. */
  initialQuarantineDemand?: number;
  /** Page count per entry of documentIds (absent on older histories). */
  documentPages?: number[];
  /** MIME type per entry of documentIds (absent on older histories). */
  documentMimeTypes?: string[];
}

/** One document shard of a stage: the stage runs for these documents only. */
export interface StageShardInput extends StageInput {
  documentIds: string[];
  shardIndex: number;
  shardCount: number;
  /**
   * Page-range shard: only these pages of these documents (each document must also be in
   * `documentIds`). The stage runs its `runPageRanges` path; absent = whole documents.
   */
  pageRanges?: PageRangeSlice[];
}

/** One contiguous page range of one document, 1-based and inclusive. */
export interface PageRangeSlice {
  documentId: string;
  first: number;
  last: number;
}

/** Stages that can run page-range shards (a `runPageRanges` implementation). */
/**
 * Stages with a range path. Workflows filter recorded stages through this list, so adding a stage here
 * changes replay of in-flight runs that recorded it: gate any addition with patched().
 */
export const PAGE_RANGE_SHARDABLE_STAGES: readonly string[] = ["render-images"];

/** Recorded in workflow input so replay never depends on later env changes. */
export interface PageRangeShardingInput {
  /** Stages that get page-range shards; only PAGE_RANGE_SHARDABLE_STAGES are honoured. */
  stages: string[];
  /** Most page-range shards per stage (already capped by the org's worker slots). */
  maxShards: number;
}

export interface PageRangeShardPlanInput {
  runId: string;
  stageName: string;
  maxShards: number;
}

export interface PageRangeShardPlan {
  /** Each entry is one shard's ranges; empty or one entry = do not shard. */
  shards: PageRangeSlice[][];
}

/** Recorded in workflow input so replay never depends on later env changes. */
export interface DocumentShardingInput {
  /** Explicit new-run opt-in; absent histories keep quarantine on one activity. */
  quarantine?: boolean;
  /** Recorded override for scans before trustworthy page counts exist. */
  quarantineMinPagesPerShard?: number;
  /** Fewest documents worth a shard of their own. */
  minDocsPerShard: number;
  /** Most shards per stage; bounds workflow history. */
  maxShards: number;
  /**
   * Fewest pages worth a shard. A shard costs a few seconds of fixed overhead
   * (loading the run, a slot lease, checkpoints), so tiny shards are slower
   * than none. Absent on runs started before it existed.
   */
  minPagesPerShard?: number;
}

/**
 * Stages whose work is independent per document, so their documents can run
 * as shards on several machines. The unsharded stage activity still runs
 * afterwards: it skips completed documents, retries any a shard left behind,
 * and owns the run-stage checkpoint.
 */
/**
 * Documents a format-specific stage actually works on; the rest pass through
 * it as no-ops, so only these are worth sharding. Other stages take all.
 */
export function stageWorksOn(stageName: string, mimeType: string | undefined): boolean {
  const mime = (mimeType ?? "").toLowerCase();
  switch (stageName) {
    case "pdf-tooling":
    case "extract-html":
      return mime === "application/pdf";
    case "render-images":
      return mime === "application/pdf" || mime.startsWith("image/");
    default:
      return true;
  }
}

export const SHARDABLE_STAGES: readonly string[] = [
  "pdf-tooling",
  "extract-markdown",
  "extract-html",
  "classify-route",
  "render-images",
  "pii-detect",
  "document-summary",
  "structured-extract",
  "embed",
];

export interface CompleteRunInput {
  /** Absent only for pre-generation workflow histories. */
  executionGeneration?: string;
  runId: string;
}

export interface FailRunInput {
  /** Absent only for pre-generation workflow histories. */
  executionGeneration?: string;
  runId: string;
  stage: string;
  message: string;
  /**
   * The stage group that was running (stage-groups.ts). The workflow cannot see
   * which of its stages failed; the run's last started stage (in the group) is
   * recorded instead of `stage`.
   */
  stageGroup?: string[];
  /**
   * The Temporal ApplicationFailure type that ended the run, when there was one: "WorkerInterrupted" means the stage's
   * infrastructure retries ran out (failure-classification.ts), and its unfinished documents get that public reason.
   */
  failureType?: string;
}

// ── Workflow input/output types ──

export interface PipelineWorkflowInput {
  /** Absent only for pre-generation workflow histories. */
  executionGeneration?: string;
  runId: string;
  pipeline: PipelineFeatures;
  stageOrder?: StageName[];
  /** Captured at workflow creation so replay does not depend on changing worker configuration. */
  pageConcurrency?: number;
  /** New runs may amortize dispatch across small bundles; absent keeps legacy commands. */
  pageBundleSize?: number;
  /**
   * Per-org worker slot gating: activities fail fast with WORKER_SLOT_UNAVAILABLE
   * when the org is at its plan ceiling and the workflow backs off (AIMD).
   * Absent on older histories, which keep their original command sequence.
   */
  slotGate?: boolean;
  /** Page fan-out runs in child workflows of at most this many pages (bounded history). */
  pageChildBatchSize?: number;
  /** Activities run on this queue when set; workflows stay on the workflow queue. */
  activityTaskQueue?: string;
  /** Split per-document stages into shards across machines (absent = one activity per stage). */
  documentSharding?: DocumentShardingInput;
  /** Split long documents into page-range shards for these stages (absent = whole documents only). */
  pageRangeSharding?: PageRangeShardingInput;
  /** Run adjacent LIGHT_STAGES in one activity (absent = one activity per stage). */
  groupLightStages?: boolean;
  /** Run the first pass after format-detect (recorded; absent on older histories, which replay unchanged). */
  firstPass?: FirstPassInput;
  /**
   * Stages that may share one activity with their neighbours (stage-groups.ts).
   * Replaces LIGHT_STAGES grouping when set; absent on older histories.
   */
  groupableStages?: string[];
}

/** Several consecutive light stages run back to back in one activity. */
export interface StageGroupInput {
  executionGeneration?: string;
  stageNames: string[];
  runId: string;
  totalStages: number;
  artifacts: Record<string, string>;
  slotGate?: boolean;
  /** Stop before the next stage when the run has a pause or cancel request; report stagesRun. */
  yieldToControl?: boolean;
  /** The workflow recorded the first pass (PipelineWorkflowInput.firstPass); absent on every other history. */
  firstPass?: boolean;
}

/** Recorded in workflow input when the run takes the first pass (pipeline/first-pass.ts); absent = today's stage loop only. */
export interface FirstPassInput {
  /** Batches running at once (each one VM). */
  maxParallelBatches: number;
  /**
   * Recorded only for a fleet that advertises `workflow.first-pass-overlap`: a batch leaves its documents' vector index to a
   * separate `runFirstPassIndex` activity, which the workflow runs beside the stage loop's early stages and joins before any
   * stage that could change those documents' chunks or Markdown. Absent on every older history, which replays unchanged.
   */
  overlapIndex?: boolean;
  /** `none`: stop after the first pass (no stage loop for the documents it finished); `auto`: the stage loop follows. */
  afterFirstPass: "auto" | "none";
}

export interface FirstPassPlanInput {
  runId: string;
}

export interface FirstPassPlanOutput {
  batches: string[][];
  /** Every document of the run is in a batch (none is left only to the stage loop). */
  coversRun?: boolean;
  /** PDFs whose count format-detect deferred but that no batch takes: counted before the stage loop. */
  countFirst?: string[];
}

export interface FirstPassCountInput {
  runId: string;
  executionGeneration?: string;
  documentIds: string[];
  /** The batch leaves its embedded documents for `runFirstPassIndex` (FirstPassInput.overlapIndex). */
  deferIndex?: boolean;
}

/** ApplicationFailure type of a first-pass activity stopped by run policy (credits, cost cap): the run stops, no handback. */
export const FIRST_PASS_RUN_POLICY_FAILURE = "FirstPassRunPolicyStop";
/**
 * ApplicationFailure type of a first-pass batch whose VM could not be trusted (BATCH_FINAL_PROPERTY): never retried; the
 * workflow hands its documents to the ordinary stages, as for any other failed batch.
 */
export const FIRST_PASS_BATCH_FINAL_FAILURE = "FirstPassBatchFinal";

export interface FirstPassBatchInput {
  runId: string;
  executionGeneration?: string;
  batchIndex: number;
  documentIds: string[];
  totalStages: number;
  slotGate?: boolean;
  /** Leave the documents the batch embedded to a separate index activity (FirstPassInput.overlapIndex). */
  deferIndex?: boolean;
}

export interface FirstPassBatchOutput {
  usage: UsageSummary;
  indexed: string[];
  /** With `deferIndex`: the embedded documents `runFirstPassIndex` indexes next (searchable by keyword already). */
  deferredIndex?: string[];
  /** Extracted, but the stage loop embeds them (pages need OCR or vision). */
  extracted?: string[];
  handedBack: Array<{ documentId: string; reason: string }>;
  timings: Record<string, number | null>;
}

export interface FirstPassIndexInput {
  runId: string;
  executionGeneration?: string;
  documentIds: string[];
  totalStages: number;
  slotGate?: boolean;
}

export interface FirstPassIndexOutput {
  usage: UsageSummary;
  /** Documents whose index checkpoint is durably completed. */
  indexed: string[];
  /** Documents the index stage did not complete: the stage loop's own `index` stage takes them. */
  unconfirmed: string[];
}

/**
 * Light, never-sharded stages whose per-run work is mostly bookkeeping. When
 * adjacent, they run in one activity: each stage boundary otherwise costs a
 * Temporal round trip and a run reload (~3 s in production).
 */
export const LIGHT_STAGES: readonly string[] = [
  "quarantine",
  "format-detect",
  "to-canonical",
  "format-tooling",
  "normalize",
  "split-pages",
];

/** Child workflow input: one bounded slice of a run's page tasks. */
export interface VisionPageBatchInput {
  runId: string;
  offset: number;
  limit: number;
  pageConcurrency: number;
  pageBundleSize: number;
  slotGate: boolean;
  activityTaskQueue?: string;
  spendAdmissionGeneration?: string | null;
}

export interface VisionPageBatchPlan {
  /** Page tasks stored for the run (page_work_tasks rows with a payload). */
  total: number;
  spendAdmissionGeneration?: string | null;
}

/** Temporal ApplicationFailure type for "org (or fleet) has no free worker slot". */
export const WORKER_SLOT_UNAVAILABLE = "WorkerSlotUnavailable";
/**
 * A page task refused because its run is out of funds (worker pipeline/page-basis.ts UnfundedPagesError): non-retryable, so
 * Temporal does not retry it against a paused run; the page fan-out requeues the bundle and waits for the run to resume.
 */
export const PAGE_TASK_SPEND_PAUSED = "PageTaskSpendPaused";

/**
 * Temporal attempts of one vision page task. The last attempt of a page whose read keeps failing records the page as a
 * failed read (it keeps its native or OCR text, with a warning) instead of failing the batch and with it the run.
 */
export const VISION_PAGE_TASK_MAX_ATTEMPTS = 8;
/** Provider 429/5xx that survived in-process retries; Temporal retries with nextRetryDelay. */
export const PROVIDER_RATE_LIMITED = "ProviderRateLimited";
/**
 * Document-stage activities get STAGE_THROTTLED_ATTEMPTS Temporal attempts so a
 * provider 429 can wait out Retry-After, but any other failure becomes
 * non-retryable from attempt STAGE_ORDINARY_ATTEMPTS on. At 576 slots in one
 * org (2026-10-09 load-test re-run) 3 attempts were not enough to ride out
 * sustained embedding TPM throttling and 185 runs failed permanently.
 */
export const STAGE_ORDINARY_ATTEMPTS = 3;
export const STAGE_THROTTLED_ATTEMPTS = 8;

export interface VisionPageTask {
  runId: string;
  documentId: string;
  pageNumber: number;
  pageCount: number;
  vision: VisionConfig;
  /** Skip the call when the page's render is blank (pages nominated only by drawn-content bytes). */
  inkCheck?: boolean;
  /** The persisted page triage marked an ordinary whole-page raster scan. */
  fullPageScan?: boolean;
  /** The page has usable native or OCR text to keep if vision gives nothing. */
  fallbackText?: boolean;
  /** A scan beside native text: read by the VM OCR engine (DOCSLURP_OCR_MODE=vm), never a hosted vision model. */
  vmOcr?: boolean;
  /** The execution that admitted a capped vision stage. */
  spendAdmissionGeneration?: string | null;
  /**
   * A read only table-leak signals (`table-rescue`) or extractor encoding facts (`encoding-read`) authorized: admitted under the
   * guard's durable per-document page budget for that purpose (vision-extract budgetedReadPurpose). Absent: a page read.
   */
  readPurpose?: "table-rescue" | "encoding-read";
  /**
   * Page routing marked the page table-bearing: with a table page reader on (lib/table-page-reader.ts), its read goes to
   * that reader first. Only which model reads the page; absent (older payloads): the run's own read.
   */
  tablePage?: boolean;
  /**
   * With `tablePage`: whether the table page reader reads it (lib/table-page-reader.ts isTableReaderPage); false keeps the
   * run's own read. Absent (older payloads): the reader reads every table page.
   */
  tableReader?: boolean;
  /**
   * The page may escalate to the table page reader when its read holds a complex table (lib/table-escalation.ts): `scan`
   * (no text layer to route on) or `neighbour` (next to a table page, with rows of figures). Only which model may read the
   * page again; it never adds a read the page bills. Absent (older payloads): no escalation.
   */
  tableCascade?: "scan" | "neighbour";
  /**
   * The document's vision-read page count, which sizes its table escalation cap (tableEscalationPageCap) the same way the
   * document's own run does. Set with `tableCascade`. Absent: `pageCount` (the document's fanned-out pages).
   */
  visionPages?: number;
  /**
   * Payload version: 2 carries `readPurpose`. Absent (1): a payload persisted before it (page_work_tasks), whose purpose
   * runPageTask resolves from the run's plan data alone. A payload's purpose can only make a read stricter.
   */
  payloadVersion?: number;
  /** Set by slot-gated workflows only. */
  slotGate?: boolean;
}

export interface PipelineWorkflowOutput {
  runId: string;
  usage: UsageSummary;
}

// ── Query/signal types ──

export interface DocumentProgress {
  documentId: string;
  stage: string;
  status: string;
  pagesTotal: number;
  percentComplete: number;
}

export interface RunProgress {
  stage: string;
  /** Set while a stage group runs: `stage` is only its first stage (the database has the current one). */
  stageGroup?: string[];
  stageIndex: number;
  totalStages: number;
  usage: UsageSummary;
  percentComplete: number;
  documentsProgress: DocumentProgress[];
  cpuMs: number;
  rssBytes: number;
}

export const TASK_QUEUE = "docslurp-pipeline";
export const WORKFLOW_ID_PREFIX = "run-";
