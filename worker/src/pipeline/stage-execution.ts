import { RUN_POLICY_LOCK_WAIT_FAILURE, RUN_POLICY_UNRANKABLE_FAILURE, RunPolicyRefusedError, RunPolicyUnrankableError } from "../db/run-policy.js";
import { errorCauseCode, runWithOcrFinalAttempt } from "../ocr/infrastructure-error.js";
import { boundWorkflowArtifacts } from "../temporal/workflow-artifacts.js";
import { planDocumentShards, quarantineShardOptions } from "../temporal/document-shards.js";
import { StaleExecutionError } from "../db/execution-ownership.js";
import { resolvedRunModels } from "./resolved-models.js";
import { firstPassExtractionDiffers } from "./first-pass-pipeline.js";
import { reportException, initializeWorkerErrorReporting } from "@docslurp/shared/error-reporting";
import type { PreloadedRunState } from "../db/run-ledger.js";
import { extendDbTraceLabel } from "../lib/db-trace.js";
import { compilePipelinePlan, deferredProfilesEnabled, getPipelineStageOrder, DOCUMENT_FAILURE_MARKERS, isRunPolicyAdmissionRefusal, requireMarkdownExtraction } from "@docslurp/shared";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { noteRunMilestone, noteRunOutcome, workerStartKind } from "./run-milestones.js";
import { withObservation, recordUnrecordedUsageTelemetry } from "@docslurp/shared/observability";
import { ApplicationFailure } from "@temporalio/common";

import type { Config } from "../config.js";
import type { Store } from "../db/store.js";
import { captureProcessStats, pushProcessStatsDelta } from "../lib/perf-context.js";
import { runWithProviderRateScope } from "../lib/provider-rate-limit.js";
import type {
  CompleteRunInput,
  FailRunInput,
  InitRunInput,
  InitRunOutput,
  StageInput,
  StageOutput,
  UsageSummary,
} from "../temporal/shared.js";
import {
  applyAdaptiveStageTuning,
  adaptiveTuningPerformanceEvents,
  resolveAdaptiveStageTuning,
} from "./adaptive-tuning.js";
import { forecastRunCost } from "./cost-forecast.js";
import {
  buildLocalComputePerformanceEvents,
  buildLocalComputeUsageEvent,
  buildAllocatedResourceObservation,
  attributeAfterWork,
  resolveWorkerDeploymentProfile,
} from "./local-compute-cost.js";
import { hasFailedDocumentStage } from "./document-health.js";
import { WorkflowState, type Stage } from "./pipeline.js";
import { runSpentCents, settleUsageAfterStaleExecution } from "./checkpoints.js";
import { PageBasis } from "./page-basis.js";
import { pageRangeExecutorIsolated, pagesInRanges, resolveShardPageRanges } from "./page-ranges.js";
import { recordShardTiming } from "./shard-calibration.js";
import type { PageRangeSlice } from "../temporal/shared.js";
import { HungWorkError } from "../lib/hung-work.js";
import { runWithPrivacyAuditScope } from "../lib/privacy-guard.js";
import { pinRunFastPerDocument, pinRunPageBillingRules } from "../db/page-base-fee.js";
import { pinRunOptionPageClass } from "./option-page-class.js";
import { pinRunOcrPageClass } from "./ocr-page-class.js";
import { pinRunRoutingVersion } from "../lib/vision-routing-v2.js";
import { ProgressTracker, resolveStageStallTimeoutMs, runWithProgressTracker } from "../lib/work-progress.js";
import { latchedTeardownError, settleSandboxSession } from "../sandbox/session-context.js";
import { findCommandTeardownError } from "../sandbox/teardown-breaker.js";
import { WORKER_INTERRUPTED } from "../temporal/failure-classification.js";
import {
  buildRunProgressEvent,
  buildRunStartedEvent,
} from "./run-ledger.js";

/**
 * Stage Execution: load a Run, run one stage with full lifecycle bookkeeping,
 * and report the outcome. Orchestrator-agnostic: Temporal activities are thin
 * adapters that inject heartbeat, cancellation, and attempt number.
 */


/** The narrow slice of the worker Store that stage execution needs. */
export type StageExecutionStore = Pick<
  Store,
  | "loadRun"
  | "loadDocumentsForRun"
  | "hydrateState"
  | "renewHeartbeat"
  | "startRunStage"
  | "completeRunStage"
  | "failRunStage"
  | "updateProgress"
  | "appendEvent"
  | "completeRun"
  | "failRun"
  | "currentRunStage"
  | "seedReusedStageOutputs"
  | "assertRunPolicyCoversProject"
  | "finishShard"
  | "pageBasisLedger"
  | "markRunMilestone"
> & {
  admitVisionStageSpend?: Store["admitVisionStageSpend"];
  /** A partial run's queued-to-processing transition before seeding (RunLedger.admitRun). Test stores may omit it. */
  admitRun?: Store["admitRun"];
  readonly pageTasks: Pick<Store["pageTasks"], "completed">;
  readonly notifications: Pick<Store["notifications"], "triggerRunEmails">;
  /** Whether every live worker advertises `capability` (Store.fleetAdvertises): a run's billing rules are pinned from it. */
  fleetAdvertises: Store["fleetAdvertises"];
};

/** Orchestrator hooks injected per stage execution. */
export interface StageRuntime {
  signal: AbortSignal;
  heartbeat(details: Record<string, unknown>): void;
  attempt?: number;
  /**
   * The orchestrator will not run this stage again after this attempt (its retry policy's last one). OCR that is still
   * unavailable then fails the pages or the document it could not read instead of the stage (ocr/infrastructure-error.ts).
   * Unset or false: such a failure interrupts the stage and is retried.
   */
  finalAttempt?: boolean;
  /** Defaults to 30s. */
  heartbeatIntervalMs?: number;
  /**
   * Orchestrator failure classes (temporal/failure-classification.ts).
   * Interruptions and cancellations leave no failure checkpoint; only
   * "ordinary" (and "hung") failures count toward the stage's ordinary
   * failure total. Defaults to message matching (isWorkerInterruption).
   */
  classifyError?(error: unknown): StageFailureClass;
  /** No progress for this long fails the stage as hung (default WORKER_STAGE_STALL_TIMEOUT_MS, 30 min). */
  stallTimeoutMs?: number;
  /** Count this process's CPU time as progress (default true; tests turn it off). */
  progressFromProcessCpu?: boolean;
  /**
   * Run the stage for these documents only, as one shard beside others. The
   * shard checkpoints its documents and merges its artifacts and cost into the
   * run row, but leaves the run-stage checkpoint (start, completion, failure)
   * to the unsharded stage activity that follows the shards.
   */
  documentIds?: readonly string[];
  /** Page-range shard (with documentIds): only these pages, through the stage's runPageRanges. */
  pageRanges?: readonly PageRangeSlice[];
  shardIndex?: number;
  shardCount?: number;
  /**
   * Read the run's pause/cancel request in the stage-completion checkpoint and report it as
   * StageOutput.controlRequested, so a stage group does not spend a round trip asking between stages.
   */
  readControlState?: boolean;
  /**
   * Read the next stage's opening reads (run, documents, checkpoints) in the stage-completion checkpoint
   * and report them as StageOutput.preloaded; a stage group passes them to its next stage as `preloaded`.
   */
  preloadRunState?: boolean;
  preloaded?: PreloadedRunState;
  /** Called after a failure checkpoint with the stage's ordinary failure total. */
  onStageFailure?(failure: { classification: StageFailureClass; ordinaryFailures: number | undefined }): void;
  /** The workflow recorded the first pass: format-detect leaves first-pass PDFs' page counts to the batch. */
  firstPassRun?: boolean;
  /** The pipeline this stage runs with, derived from the run's (the first pass's document shards). */
  pipelineOverride?: (pipeline: import("@docslurp/shared").PipelineFeatures) => import("@docslurp/shared").PipelineFeatures;
}

export type StageFailureClass = "interruption" | "cancelled" | "throttled" | "hung" | "teardown" | "ordinary";

export type LoadRunOptions = {
  /** Fixed, or derived from the loaded run (e.g. its pipeline's stage count). */
  totalStages?: number | ((run: WorkflowState["run"]) => number);
  /** Hydrate stage checkpoints from the store (default true). */
  hydrate?: boolean;
  /** Apply the worker's configured document concurrency. */
  docConcurrency?: number;
  /** Workflow-accumulated artifacts that fill gaps in the persisted Run (DB wins). */
  artifacts?: Record<string, string>;
  /** The run, documents and checkpoints already read at the previous stage's completion (same activity). */
  preloaded?: PreloadedRunState;
  /**
   * The execution the state writes as: the activity's own generation (from its input or its workflow's memo). Stage
   * writes from any other execution are refused (StaleExecutionError).
   */
  executionGeneration?: string | null;
  /**
   * Without executionGeneration: write as the run's execution as read now. Only for a caller that is not an execution
   * of the run (tests, operator tools); a state with neither writes nothing.
   */
  adoptCurrentExecution?: boolean;
};

/**
 * With DOCSLURP_DEFERRED_PROFILES off, a stored `map`/`visual` pipeline runs as
 * `full`, so the deferred stages never execute locator-only.
 */
export function coerceIndexingModeForFlag<T extends { pipeline: { indexingMode?: string } }>(run: T, enabled = deferredProfilesEnabled()): T {
  if (!enabled && run.pipeline && run.pipeline.indexingMode && run.pipeline.indexingMode !== "full") {
    run.pipeline = { ...run.pipeline, indexingMode: "full" };
  }
  return run;
}

/**
 * Under the VM-only parsing floor a run never skips Markdown extraction while a later stage needs the document's text
 * (`requireMarkdownExtraction`): with it off, the PII scan, summary, embed and indexes would each have to read the source
 * file themselves, which no host process may do, and Office and EPUB files would go unmeasured. `markdownExtraction: false`
 * stays accepted from every caller and only takes effect when no planned stage reads the text. Development keeps the stored
 * setting.
 */
export function coerceMarkdownExtractionForVmFloor<T extends { pipeline: import("@docslurp/shared").PipelineFeatures }>(run: T, vmOnly = vmOnlyParsing()): T {
  if (!vmOnly || !run.pipeline || run.pipeline.markdownExtraction !== false) return run;
  const pipeline = requireMarkdownExtraction(run.pipeline);
  if (pipeline !== run.pipeline) run.pipeline = pipeline;
  return run;
}

/** The one Run hydration path for every activity entry point. */
export async function loadRunState(
  store: Pick<StageExecutionStore, "loadRun" | "loadDocumentsForRun" | "hydrateState" | "pageBasisLedger"> & {
    /** Reads the run's stage checkpoints so they travel beside the run and document reads. */
    readStageStates?(runId: string): Promise<unknown>;
    /** The shared vision attempt ledger (page bound, rejection breaker, org bound). */
    visionAttempts?: import("../lib/vision-attempt-guard.js").VisionAttemptBackend;
    /** The page reader's org daily spend ledger. */
    pageReaderBudget?: import("../ocr/page-reader-budget.js").PageReaderOrgBudget;
  },
  runId: string,
  options: LoadRunOptions = {},
): Promise<WorkflowState> {
  // The checkpoint read needs only the run id: issue it with the other two reads (one
  // round trip on separate pooled connections instead of two in sequence).
  const stageStates = options.preloaded
    ? Promise.resolve(options.preloaded.stageStates)
    : options.hydrate !== false ? store.readStageStates?.(runId) : undefined;
  stageStates?.catch(() => undefined);
  const [run, documents] = options.preloaded
    ? [options.preloaded.run, options.preloaded.documents]
    : await Promise.all([store.loadRun(runId), store.loadDocumentsForRun(runId)]);
  const state = WorkflowState.create(coerceMarkdownExtractionForVmFloor(coerceIndexingModeForFlag(run)), documents);
  // The execution comes from an explicit source only: the caller's generation, or (by request) the run's as read now.
  if (options.executionGeneration !== undefined) state.executionGeneration = options.executionGeneration;
  else if (options.adoptCurrentExecution === true) state.executionGeneration = run.executionGeneration ?? null;
  // Every loaded state checks spend through the store's page basis, hydrated or not (a page task leaves state.store unset so
  // it never flushes a stale run snapshot, but its OCR reads are still checked against the balance).
  state.pageBasis = new PageBasis(state, store.pageBasisLedger);
  // A store-backed run never falls back to a per-process count: without the shared ledger, vision refuses.
  state.visionAttempts = store.visionAttempts ?? null;
  state.pageReaderBudget = store.pageReaderBudget ?? null;
  if (options.docConcurrency !== undefined) state.docConcurrency = options.docConcurrency;
  if (options.totalStages !== undefined) {
    state.totalStages = typeof options.totalStages === "function" ? options.totalStages(state.run) : options.totalStages;
  }
  for (const [key, value] of Object.entries(options.artifacts ?? {})) {
    if (!state.artifactLedger.read(key)) {
      state.artifactLedger.record(key, value);
    }
  }
  if (options.hydrate !== false) await (stageStates ? (store.hydrateState as (state: WorkflowState, stageStates?: unknown) => Promise<void>)(state, stageStates) : store.hydrateState(state));
  return state;
}

export function isWorkerInterruption(message: string): boolean {
  return (
    message === "WORKER_SHUTDOWN" ||
    message.includes("Worker is shutting down") ||
    message.includes("activity did not complete in time")
  );
}

export function createStageExecution(deps: {
  store: StageExecutionStore;
  stages: Stage[];
  config: Config;
}) {
  const { store, config } = deps;
  const stageMap = new Map(deps.stages.map((s) => [s.name, s]));

  /**
   * Partial runs (restartFromStage / stageSubset) skip the plan's reused
   * stages; their outputs are copied from each document's source version
   * before anything loads the Run, so executed stages read them as if this
   * run had produced them. Nothing is executed or billed for reused stages.
   */
  async function seedReusedStages(runId: string, plan: ReturnType<typeof compilePipelinePlan>, owner: import("../db/execution-ownership.js").ExecutionOwner): Promise<void> {
    const seeded = await store.seedReusedStageOutputs(runId, plan.reusedStages, owner);
    if (seeded.unavailable.length > 0) {
      const details = seeded.unavailable.slice(0, 5).map((gap) => `${gap.documentId} ${gap.reason}`).join("; ");
      // Not retryable: the source outputs will not come back.
      throw ApplicationFailure.nonRetryable(
        `partial run ${runId} cannot reuse ${plan.reusedStages.join(",")}: ${details}. Reprocess every stage instead.`,
        "PartialRunSourceUnavailable",
      );
    }
    console.log(
      `[temporal] run=${runId} partial plan stages=${plan.stageOrder.join(",")} ` +
        `reused=${plan.reusedStages.join(",")} seededDocs=${seeded.seededDocuments}`,
    );
  }

  /**
   * RunPolicyRefusedError is final: the run fails without retrying (Temporal non-retryable). RunPolicyUnrankableError is
   * not retried by the activity either: the workflow waits and starts it again for about a worker drain
   * (RUN_POLICY_UNRANKABLE_FAILURE), long past the activity's own short retry window.
   */
  async function refuseWeakRunPolicy<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof RunPolicyRefusedError) throw ApplicationFailure.nonRetryable(error.message, "RunPolicyRefused");
      if (error instanceof RunPolicyUnrankableError) throw ApplicationFailure.nonRetryable(error.message, RUN_POLICY_UNRANKABLE_FAILURE);
      if ((error as { code?: string } | null)?.code === "55P03") {
        throw ApplicationFailure.nonRetryable(`run policy check kept waiting for its project: ${error instanceof Error ? error.message : String(error)}`, RUN_POLICY_LOCK_WAIT_FAILURE);
      }
      throw error;
    }
  }

  /**
   * Begin a Run: hydrate checkpoints, mark it processing, log the cost
   * forecast and resume state, and emit run.started.
   */
  async function startRun(input: InitRunInput): Promise<InitRunOutput> {
    const loadOptions = { docConcurrency: config.workerDocConcurrency, hydrate: false };
    // Checkpoints are read beside the run and documents; seeding reused stages rewrites them, so
    // a partial run reads them again afterwards.
    const prefetch = (store as { readStageStates?(runId: string): Promise<unknown> }).readStageStates;
    let stageStates = prefetch?.call(store, input.runId);
    stageStates?.catch(() => undefined);
    let state = await loadRunState(store, input.runId, loadOptions);
    // The point of effect: before any work (seeding reused outputs included), whatever path queued, retried or resumed
    // this run, its stored privacy and PII policy must still cover the project's. The admission fence refuses it again
    // at the processing transition below, and seeding re-checks under the project lock.
    await refuseWeakRunPolicy(() => store.assertRunPolicyCoversProject(input.runId));
    const plan = compilePipelinePlan(state.run.pipeline);
    const documentIds = state.documents.map((document) => document.id);
    const documentPages = state.documents.map((document) => Math.max(1, document.pageCount || 1));
    const initialQuarantineDemand = input.initialQuarantineSharding
      ? planDocumentShards(documentIds, documentPages, quarantineShardOptions(input.initialQuarantineSharding)).length
      : 0;
    const shardDemand = initialQuarantineDemand > 1 ? { shardDemand: initialQuarantineDemand } : {};
    // The admission fence refused the run: its privacy or PII policy no longer covers the project's. Retrying cannot
    // change that; the run fails now and its documents are reprocessed in full under the project's policy. Classified
    // again first: a project policy this build cannot rank (changed since the check above) is waited out, and one that
    // covers again is retried.
    const classifyAdmissionRefusal = async (error: unknown): Promise<never> => {
      if (isRunPolicyAdmissionRefusal(error)) await refuseWeakRunPolicy(() => store.assertRunPolicyCoversProject(input.runId));
      throw error;
    };
    let admitted = false;
    if (plan.reusedStages.length > 0) {
      // A partial run is admitted (queued to processing, through the 0203 fence) before anything is seeded, so a settings
      // change cannot commit between the copies and the transition and leave a refused run holding them.
      if (store.admitRun) {
        admitted = await store.admitRun(state, { executionGeneration: input.executionGeneration, ...shardDemand }).catch(classifyAdmissionRefusal);
      }
      await refuseWeakRunPolicy(() => seedReusedStages(input.runId, plan, { runId: input.runId, orgId: state.run.orgId!, projectId: state.run.projectId!, executionGeneration: input.executionGeneration }));
      state = await loadRunState(store, input.runId, loadOptions);
      stageStates = undefined;
    }
    await (stageStates
      ? (store.hydrateState as (state: WorkflowState, stageStates?: unknown) => Promise<void>)(state, stageStates)
      : store.hydrateState(state));
    const { run, documents } = state;

    // Legacy vision routing version: pinned once, here (evidence routing, v3, unless the run already carries a
    // pin), and persisted with the run's artifacts by the progress write below, so every stage, shard and page
    // task agrees. There is no environment switch.
    const visionRoutingVersion = pinRunRoutingVersion(state);
    // Page billing rules, pinned the same way. A run without the pin (started by an earlier release) bills by the same per-read
    // rule; the pin's absence only keeps page-facts rows off it until the earlier release is gone (db/page-base-fee.ts).
    // The per-document Fast rule: decided before any other billing pin is written (it is on only for a run's first start), and
    // only when every live worker advertises it (db/page-base-fee.ts pinRunFastPerDocument).
    const completedDocuments = documents.some((document) => document.status === "completed"
      && ![...(state.documentStages.get(document.id)?.values() ?? [])].some((checkpoint) => (checkpoint.stats as { deduplicated?: unknown } | undefined)?.deduplicated === true));
    // Flat per-option page pricing: decided first, on the run's first start only, and only when every live worker advertises
    // it (pipeline/option-page-class.ts).
    await pinRunOptionPageClass(state, async () => (await store.fleetAdvertises("billing.option-page-class")) === true, { completedDocuments });
    const fastPerDocument = await pinRunFastPerDocument(state, async () => (await store.fleetAdvertises("billing.fast-per-document")) === true, { completedDocuments });
    const pageBillingRules = pinRunPageBillingRules(state);
    // The OCR page class, pinned the same way: on only when every live worker advertises it (pipeline/ocr-page-class.ts).
    const ocrPageClass = await pinRunOcrPageClass(state, async () => (await store.fleetAdvertises("billing.ocr-page-class")) === true);

    // Mark run as processing
    state.run.status = "processing";
    state.totalStages = input.totalStages;
    state.refreshStats();
    await store.updateProgress(state, {
      executionGeneration: input.executionGeneration,
      ...shardDemand,
      ...(admitted ? { admitted } : {}),
    }).catch(classifyAdmissionRefusal);

    // Log cost forecast
    const forecast = forecastRunCost(documents, state.run.pipeline);
    const completedRunStages = Array.from(state.runStages.values())
      .filter((s) => s.status === "completed")
      .map((s) => s.stageName);
    const completedDocStages = Array.from(state.documentStages.entries()).flatMap(
      ([docId, stages]) =>
        Array.from(stages.values())
          .filter((s) => s.status === "completed")
          .map((s) => `${docId}:${s.stageName}`),
    );
    console.log(
      `[temporal] run=${run.id} status=init docs=${documents.length} ` +
        `minCents=${forecast.minCents} maxCents=${forecast.maxCents} ` +
        `completedRunStages=${completedRunStages.length} completedDocStages=${completedDocStages.length} ` +
        `artifactKeys=${Object.keys(state.artifacts).length} visionRouting=${visionRoutingVersion} pageBilling=${pageBillingRules} ocrPageClass=${ocrPageClass} fastPerDocument=${fastPerDocument}`,
    );
    if (completedRunStages.length > 0) {
      console.log(
        `[temporal-debug] run=${run.id} resumedRunStages=${completedRunStages.join(",")}`,
      );
    }
    if (completedDocStages.length > 0) {
      console.log(
        `[temporal-debug] run=${run.id} resumedDocStages=${completedDocStages.slice(0, 20).join(",")}${completedDocStages.length > 20 ? "..." : ""}`,
      );
    }

    // First pickup only (the stamp is conditional): start latency, split by whether this worker was already running.
    // The same stamp records which models serve the run, per service: a record, never a reason to fail the run.
    let resolvedModels: Record<string, unknown> | undefined;
    try {
      resolvedModels = resolvedRunModels(config, run.pipeline);
    } catch (error) {
      console.warn(`[run-models] run=${run.id} resolved models not recorded: ${error instanceof Error ? error.name : "error"}`);
    }
    await noteRunMilestone(store, run.id, "worker_started", { start: workerStartKind() }, { resolvedModels });

    // Log start event
    await store.appendEvent(
      buildRunStartedEvent(state, "temporal workflow started"),
    );

    return {
      documentIds,
      // Bounded: per-document keys of a big run are read back from the run row, never carried in workflow history.
      artifacts: { ...boundWorkflowArtifacts(state.artifacts) },
      documentPages,
      ...(initialQuarantineDemand > 1 ? { initialQuarantineDemand } : {}),
      documentMimeTypes: documents.map((d) => d.mimeType ?? ""),
    };
  }

  /**
   * Run a single pipeline stage. Loads state from DB, merges accumulated
   * artifacts, executes the stage, flushes progress, and returns outputs.
   * A failed stage is checkpointed as failed and rethrown; worker
   * interruptions are rethrown without a failure checkpoint so a retry resumes.
   */
  function runStage(input: StageInput, runtime: StageRuntime): Promise<StageOutput> {
    return extendDbTraceLabel(input.stageName, () => runStageUntraced(input, runtime));
  }

  async function runStageUntraced(input: StageInput, runtime: StageRuntime): Promise<StageOutput> {
    const { stageName, runId, artifacts } = input;

    const stage = stageMap.get(stageName);
    if (!stage) {
      throw new Error(`unknown stage: ${stageName}`);
    }

    // Load current state from DB. Workflow artifacts fill gaps (DB is source of
    // truth); checkpoints drive document-level skip logic.
    const state = await loadRunState(store, runId, {
      docConcurrency: config.workerDocConcurrency,
      totalStages: input.totalStages,
      artifacts,
      preloaded: runtime.preloaded,
      // The activity's own execution; an input without one writes nothing (every worker-host activity passes it).
      executionGeneration: input.executionGeneration,
    });
    if (stageName === "summary-tree" && (state.executionGeneration ?? null) !== (state.run.executionGeneration ?? null)) {
      throw new StaleExecutionError();
    }
    const shard = runtime.documentIds !== undefined;
    if (runtime.firstPassRun) state.firstPassRun = true;
    if (runtime.pipelineOverride) {
      if (!shard) throw new Error("a pipeline override is only for document shards");
      // Only the first pass overrides the pipeline: its checkpoints are provisional (pipeline/checkpoints.ts).
      state.firstPassShard = true;
      // Whether the ordinary loop extracts this run's documents again (and may read their pages): a per-document Fast charge
      // waits for it (db/run-ledger.ts completeDocumentStage). Taken from the run's own pipeline, before the override.
      state.firstPassExtractionDiffers = firstPassExtractionDiffers(state.run.pipeline);
      state.run.pipeline = runtime.pipelineOverride(state.run.pipeline);
    } else if (runtime.firstPassRun) {
      state.firstPassExtractionDiffers = firstPassExtractionDiffers(state.run.pipeline);
    }
    if (runtime.pageRanges && !runtime.documentIds) throw new Error("page-range shard requires its document ids");
    if (runtime.documentIds) state.beginShard(runtime.documentIds);
    const { documents } = state;
    // Validated against the shard's own documents before any work; an invalid shard does nothing.
    const pageRanges = runtime.pageRanges ? resolveShardPageRanges(runtime.pageRanges, documents) : null;
    if (pageRanges && !stage.runPageRanges) throw new Error(`stage ${stageName} does not support page-range shards`);
    if (pageRanges && !pageRangeExecutorIsolated(stageName)) throw new Error(`stage ${stageName} refuses page-range shards: executor is not VM-isolated`);

    if (stageName === "vision-extract") state.distributedVisionPages = await store.pageTasks.completed(runId);

    const tuning = resolveAdaptiveStageTuning({
      config,
      state,
      stageName,
    });
    applyAdaptiveStageTuning(state, tuning);
    state.pendingPerformance.push(...adaptiveTuningPerformanceEvents(tuning));

    const completedDocs = documents.filter((d) => {
      const s = state.documentStages.get(d.id)?.get(stageName);
      return s?.status === "completed";
    });
    const failedDocs = documents.filter((d) => {
      const s = state.documentStages.get(d.id)?.get(stageName);
      return s?.status === "failed";
    });
    console.log(
      `[temporal-debug] run=${runId} stage=${stageName} hydrated ` +
        `docs=${documents.length} completedDocs=${completedDocs.length} failedDocs=${failedDocs.length} ` +
        `artifactKeys=${Object.keys(state.artifacts).length} inputArtifactKeys=${Object.keys(artifacts).length} ` +
        `docConcurrency=${tuning.docConcurrency}/${tuning.maxDocConcurrency} ` +
        `memoryHeadroomMb=${tuning.resource.memoryHeadroomMb} ` +
        `recommendedEmbeddingBatchSize=${tuning.recommendedEmbeddingBatchSize} ` +
        `recommendedUnstructuredChunkPages=${tuning.recommendedUnstructuredChunkPages}`,
    );

    // Capture process stats before stage execution
    const processStatsStart = captureProcessStats();

    // Heartbeats reflect real progress (OP-08): the stage's counters, plus
    // subprocess CPU, AI and embedding calls reported through the tracker.
    // With no progress for stallTimeoutMs the heartbeat stops and the stage
    // is aborted as hung work instead of holding its slot until the 4 h
    // start-to-close timeout.
    const tracker = new ProgressTracker();
    const stallTimeoutMs = runtime.stallTimeoutMs ?? resolveStageStallTimeoutMs();
    const stallController = new AbortController();
    const stageSignal = AbortSignal.any([runtime.signal, stallController.signal]);
    let lastCounters = "";
    const heartbeatIntervalMs = runtime.heartbeatIntervalMs ?? 30_000;
    let lastCpuMs = processStatsStart.cpuUserMs + processStatsStart.cpuSystemMs;
    let peakRssBytes = processStatsStart.rssBytes;
    const heartbeatTimer = setInterval(() => {
      const currentStats = captureProcessStats();
      peakRssBytes = Math.max(peakRssBytes, currentStats.rssBytes);

      const completedNow = Array.from(state.documentStages.values()).reduce(
        (sum, m) => sum + Array.from(m.values()).filter((s) => s.status === "completed").length,
        0,
      );
      const failedNow = Array.from(state.documentStages.values()).reduce(
        (sum, m) => sum + Array.from(m.values()).filter((s) => s.status === "failed").length,
        0,
      );

      // Accumulate token usage for real-time visibility
      const { inputTokens, outputTokens, costCents } = state.usageLedger.totals();
      const counters = [completedNow, failedNow, state.run.stats.percentComplete ?? 0, state.run.pagesProcessed ?? 0,
        inputTokens, outputTokens, Object.keys(state.artifacts).length].join(":");
      if (counters !== lastCounters) {
        lastCounters = counters;
        tracker.note("stage-counters");
      }
      // Node-side work (parsing, chunking, LanceDB writes) shows up as process
      // CPU. Errs toward "alive": another activity's CPU can mask a hang, which
      // the per-command and per-request timeouts still bound.
      const cpuMs = currentStats.cpuUserMs + currentStats.cpuSystemMs;
      if (runtime.progressFromProcessCpu !== false && cpuMs - lastCpuMs >= heartbeatIntervalMs * 0.02) tracker.note("process-cpu");
      lastCpuMs = cpuMs;
      const idleMs = tracker.idleMs();
      if (idleMs >= stallTimeoutMs) {
        if (!stallController.signal.aborted) {
          console.error(
            `[temporal] run=${runId} stage=${stageName} status=stalled idleMs=${idleMs} lastProgress=${tracker.lastLabel}`,
          );
          stallController.abort(new HungWorkError(
            "stage-stalled",
            `stage ${stageName} made no progress for ${Math.round(idleMs / 1000)} s (last progress: ${tracker.lastLabel})`,
          ));
        }
        // No heartbeat: if the stage cannot unwind, the Temporal heartbeat timeout frees the slot.
        return;
      }

      runtime.heartbeat({
        stage: stageName,
        docs: documents.length,
        percentComplete: state.run.stats.percentComplete ?? 0,
        idleMs,
        lastProgress: tracker.lastLabel,
      });

      console.log(
        `[temporal-debug] run=${runId} stage=${stageName} heartbeat ` +
          `completedDocs=${completedNow} failedDocs=${failedNow} ` +
          `percentComplete=${state.run.stats.percentComplete ?? 0} ` +
          `inputTokens=${inputTokens} outputTokens=${outputTokens} ` +
          `rssMb=${Math.round(currentStats.rssBytes / 1024 / 1024)} ` +
          `peakRssMb=${Math.round(peakRssBytes / 1024 / 1024)}`,
      );
      Promise.all([
        store.renewHeartbeat(runId),
        store.appendEvent(
          buildRunProgressEvent(state, {
            kind: "heartbeat",
            stageName,
            completedDocumentStages: completedNow,
            failedDocumentStages: failedNow,
            metrics: {
              inputTokens,
              outputTokens,
              costCents,
              rssBytes: currentStats.rssBytes,
              peakRssBytes,
              cpuUserMs: Math.round(currentStats.cpuUserMs - processStatsStart.cpuUserMs),
              cpuSystemMs: Math.round(currentStats.cpuSystemMs - processStatsStart.cpuSystemMs),
            },
          }),
        ),
      ]).catch((err) =>
        console.warn(`[temporal] heartbeat persistence failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }, heartbeatIntervalMs);

    /** When the stage body started: a failed stage still records the worker slot time it held (recordFailedStageCompute). */
    let stageBodyStartedAt: number | undefined;
    /** The slot time a failed stage held, as provider cost (never a charge), with the failure outcome on it. */
    /** Set once the success worker-stage event is enqueued: a later failure (a completion write) must not count the time twice. */
    let stageComputeRecorded = false;
    const failedStageComputeEvent = () => {
      if (stageBodyStartedAt === undefined || stageComputeRecorded) return undefined;
      const wallTimeMs = Date.now() - stageBodyStartedAt;
      const profile = resolveWorkerDeploymentProfile();
      return buildLocalComputeUsageEvent({
        metric: "worker-stage",
        profile,
        observation: buildAllocatedResourceObservation({ profile, wallTimeMs, pages: 0, cold: false }),
        metadata: { runId, stage: stageName, measurement: "allocated-capacity", outcome: "failed", documents: documents.length },
      });
    };
    const recordFailedStageCompute = () => {
      attributeAfterWork(`worker-stage:${stageName}:failed`, () => {
        const event = failedStageComputeEvent();
        if (event) state.usageLedger.enqueue(event);
        stageComputeRecorded = true;
      });
    };
    /**
     * An interrupted or cancelled attempt rethrows without a checkpoint, so nothing it buffered reaches the ledger. Its slot
     * time is still spent: counted with its cost on the unrecorded-usage counter (reason = the failure class).
     */
    const recordInterruptedStageCompute = (reason: string) => {
      attributeAfterWork(`worker-stage:${stageName}:${reason}`, () => {
        const event = failedStageComputeEvent();
        if (!event) return;
        const cents = Number(event.metadata?.effectiveCostCents ?? event.metadata?.providerCostCents ?? event.costCents ?? 0);
        recordUnrecordedUsageTelemetry({ provider: event.provider, model: event.model, metric: event.metric, costCents: Number.isFinite(cents) ? cents : 0, reason: `stage-${reason}` });
        stageComputeRecorded = true;
      });
    };

    try {
      // A previous attempt that left the stage "processing" without a failure
      // checkpoint was interrupted (drain timeout, scale-in, recycle, or a
      // heartbeat timeout after SIGKILL). Resume from checkpoints; it costs no
      // ordinary attempt.
      const previous = state.runStages.get(stageName);
      if ((runtime.attempt ?? 1) > 1 && previous?.status === "processing") {
        console.warn(
          `[temporal] run=${runId} stage=${stageName} attempt=${runtime.attempt} ` +
            `resuming after an infrastructure interruption (no failure checkpoint from the previous attempt)`,
        );
      }

      // Mark stage started
      state.stage = stageName;
      state.refreshStats();

      if (stageName === "vision-extract" && !shard) {
        await store.admitVisionStageSpend?.(state, { runId, orgId: state.run.orgId!, projectId: state.run.projectId!, executionGeneration: input.executionGeneration });
      }

      // startRunStage checkpoints progress in the same transaction.
      if (shard) {
        // The unsharded pass owns the stage checkpoint; a shard only does documents.
      } else if (stageName === "vision-extract" && state.distributedVisionPages.size) await store.updateProgress(state);
      else if (stageName === "summary-tree" && state.run.orgId && state.run.projectId) {
        await store.startRunStage(state, stageName, {
          runId, orgId: state.run.orgId, projectId: state.run.projectId, executionGeneration: input.executionGeneration,
        });
      }
      else await store.startRunStage(state, stageName);

      console.log(
        `[temporal] run=${runId} stage=${stageName} status=${shard ? "shard-started" : "started"} docs=${documents.length}`,
      );
      const startedAt = Date.now();
      stageBodyStartedAt = startedAt;

      // Run the stage with the orchestrator's cancellation signal
      await withObservation({ name: `worker.stage.${stageName}`,
        metadata: { runId, projectId: state.run.projectId, orgId: state.run.orgId,
          temporalAttempt: runtime.attempt, stage: stageName },
      }, () => runWithPrivacyAuditScope({ projectId: state.run.projectId ?? null, runId },
        // Run-level provider calls (graph extraction, community summaries) carry the run's org and China-provider
        // policy, as per-document stages do; without it they fail closed to non-China providers only.
        () => runWithProviderRateScope({ orgId: state.run.orgId, allowChinaProviders: state.run.allowChinaProviders, speedBoost: state.run.pipeline.speedBoost },
          () => runWithProgressTracker(tracker, () => runWithOcrFinalAttempt(runtime.finalAttempt === true && !shard, () => pageRanges
            ? stage.runPageRanges!(state, pageRanges, stageSignal)
            : stage.run(state, stageSignal))))));

      const durationMs = Date.now() - startedAt;
      if (pageRanges) {
        for (const [documentId, ranges] of pageRanges) {
          recordShardTiming(state, { stage: stageName, executor: "fly-shared-slot", documentId,
            pages: pagesInRanges(ranges), ms: durationMs / pageRanges.size,
            ...(runtime.shardIndex === undefined ? {} : { shardIndex: runtime.shardIndex }),
            ...(runtime.shardCount === undefined ? {} : { shardCount: runtime.shardCount }) });
        }
      }
      const newArtifactKeys = Object.keys(state.artifactLedger.changedSince(artifacts));

      // Record CPU/RAM delta
      const processStatsEnd = captureProcessStats();
      pushProcessStatsDelta(processStatsStart, processStatsEnd, ["run", "stage"], {
        runId,
        stage: stageName,
        documents: documents.length,
      }, peakRssBytes);

      const rssDelta = Math.round(processStatsEnd.rssBytes - processStatsStart.rssBytes);
      const peakRssDelta = Math.round(peakRssBytes - processStatsStart.rssBytes);
      const cpuSeconds = Math.max(
        0,
        processStatsEnd.cpuUserMs
          - processStatsStart.cpuUserMs
          + processStatsEnd.cpuSystemMs
          - processStatsStart.cpuSystemMs,
      ) / 1000;
      // The stage has run: a failure to price it must not fail the activity (it would replay the work). Logged, skipped.
      attributeAfterWork(`worker-stage:${stageName}`, () => {
        const deploymentProfile = resolveWorkerDeploymentProfile();
        const localObservation = buildAllocatedResourceObservation({
          profile: deploymentProfile,
          wallTimeMs: durationMs,
          // A range shard does only its ranges. A fully checkpointed stage
          // incurs orchestration cost, but processes no new pages.
          pages: pageRanges
            ? [...pageRanges.values()].reduce((total, ranges) => total + pagesInRanges(ranges), 0)
            : completedDocs.length === documents.length
              ? 0
              : documents.reduce((total, document) => total + Math.max(1, document.pageCount), 0),
          cold: false,
        });
        state.usageLedger.enqueue(buildLocalComputeUsageEvent({
          metric: "worker-stage",
          profile: deploymentProfile,
          observation: localObservation,
          metadata: {
            runId,
            stage: stageName,
            measurement: "allocated-capacity",
            processCpuSeconds: cpuSeconds,
            processPeakRssDeltaBytes: Math.max(0, peakRssDelta),
            // A stage that ran one document spent its time on that document. With several, the time is shared and stays
            // stage-level: no document gets a share we did not measure (the count lets a report say how many shared it).
            ...(documents.length === 1 && documents[0] && (localObservation.pages ?? 0) > 0
              ? { documentId: documents[0].id }
              : { documents: documents.length }),
          },
        }));
        stageComputeRecorded = true;
        state.pendingPerformance.push(...buildLocalComputePerformanceEvents({
          scope: "run",
          stageName,
          profile: deploymentProfile,
          observation: localObservation,
          metadata: {
            runId,
            measurement: "allocated-capacity",
            processCpuSeconds: cpuSeconds,
            processPeakRssDeltaBytes: Math.max(0, peakRssDelta),
          },
        }));
      });
      console.log(
        `[temporal] run=${runId} stage=${stageName} status=completed durationMs=${durationMs} ` +
          `newArtifacts=${newArtifactKeys.length} ` +
          `cpuUserMs=${Math.round(processStatsEnd.cpuUserMs - processStatsStart.cpuUserMs)} ` +
          `rssDeltaBytes=${rssDelta} ` +
          `peakRssBytes=${peakRssDelta}`,
      );

      // Record stage duration
      state.pendingPerformance.push({
        scope: "run",
        stageName,
        metric: "stage-duration",
        value: durationMs,
        unit: "ms",
        tags: ["run", "stage"],
        metadata: {
          documents: documents.length,
          artifacts: Object.keys(state.artifacts).length,
        },
      });

      // Complete stage and flush
      const stageStats = {
        documents: documents.length,
        artifacts: Object.keys(state.artifacts).length,
        durationMs,
        ...(state.visionStageSpendAdmitted ? {
          runCostCapCents: state.run.pipeline.maxCostCents,
          runBilledSpendCents: runSpentCents(state),
          runCostCapOverrunCents: Math.max(0, runSpentCents(state) - (state.run.pipeline.maxCostCents ?? 0)),
        } : {}),
        adaptiveTuning: {
          docConcurrency: tuning.docConcurrency,
          maxDocConcurrency: tuning.maxDocConcurrency,
          recommendedEmbeddingBatchSize: tuning.recommendedEmbeddingBatchSize,
          recommendedUnstructuredChunkPages: tuning.recommendedUnstructuredChunkPages,
          recommendedUnstructuredConcurrency: tuning.recommendedUnstructuredConcurrency,
          resource: tuning.resource,
          speed: tuning.speed,
          reasons: tuning.reasons,
        },
      };
      // Idle parser VMs end here, and their time after the last command lands in this stage's ledger (VM pool follow-up).
      await settleSandboxSession();
      // Everything this attempt recorded, including events already flushed by
      // mid-stage checkpoints. The pending buffer alone (ledger.snapshot())
      // misses those: it reported only the trailing worker-stage compute event
      // while preamble, embedding and vision spend had been checkpointed.
      const usage: UsageSummary = state.usageLedger.totals();

      if (shard) {
        // Checkpoints this shard's usage and artifacts, then releases its share of the fleet demand.
        await store.finishShard(state);
        return { artifacts: {}, usage, stats: stageStats };
      }

      // Also checkpoints progress (and this stage's usage) in the same transaction.
      const completion = await store.completeRunStage(state, stageName, "", stageStats,
        runtime.readControlState || runtime.preloadRunState
          ? { readControlState: runtime.readControlState, preloadRunState: runtime.preloadRunState }
          : undefined) as { controlRequested?: boolean; preloaded?: PreloadedRunState } | undefined;

      // Emit a run.progress event on stage completion so dashboard gets a fresh snapshot
      await store.appendEvent(
        buildRunProgressEvent(state, {
          kind: "stage",
          stageName,
          outcome: "completed",
        }),
      );

      // Compute new artifacts (diff from input)
      // Bounded like the input: the run row already holds every key (writeProgress), so a big run's result stays under
      // Temporal's payload limit instead of terminating the workflow.
      const newArtifacts = boundWorkflowArtifacts(state.artifactLedger.changedSince(artifacts));

      return {
        artifacts: newArtifacts,
        usage,
        stats: stageStats,
        ...(completion?.controlRequested === undefined ? {} : { controlRequested: completion.controlRequested }),
        ...(completion?.preloaded ? { preloaded: completion.preloaded } : {}),
      };
    } catch (caught) {
      if (caught instanceof StaleExecutionError) {
        // Nothing more is written for a stale run, but the provider calls it already made are charged once.
        await settleUsageAfterStaleExecution(state, `run=${runId} stage=${stageName}`);
        throw caught;
      }
      // A stall abort surfaces as whatever the stage threw on abort; report the hang itself. A
      // command teardown failure (thrown, or latched on this activity and swallowed by the stage)
      // wins over both: it must end the activity as a non-retryable teardown, never a retry.
      const teardown = findCommandTeardownError(caught) ?? latchedTeardownError();
      const error: unknown = teardown
        ?? (stallController.signal.aborted && !runtime.signal.aborted ? stallController.signal.reason : caught);
      initializeWorkerErrorReporting();
      reportException(error, { runId, stage: stageName });
      const message = error instanceof Error ? error.message : String(error);
      const partialArtifacts = Object.keys(state.artifactLedger.changedSince(artifacts));
      const classification: StageFailureClass = runtime.classifyError?.(error)
        ?? (isWorkerInterruption(message) ? "interruption" : "ordinary");
      if (classification === "interruption" || classification === "cancelled") {
        recordInterruptedStageCompute(classification);
        console.warn(
          `[temporal] run=${runId} stage=${stageName} status=interrupted class=${classification} ` +
            `cause=${errorCauseCode(error)} attempt=${runtime.attempt ?? "unknown"} final=${runtime.finalAttempt === true} ` +
            `message=${message} partialArtifacts=${partialArtifacts.length}`,
        );
        throw error;
      }
      console.error(
        `[temporal] run=${runId} stage=${stageName} status=${shard ? "shard-failed" : "failed"} class=${classification} message=${message} ` +
          `partialArtifacts=${partialArtifacts.length} ` +
          `partialArtifactKeys=${partialArtifacts.slice(0, 10).join(",")}${partialArtifacts.length > 10 ? "..." : ""}`,
      );
      recordFailedStageCompute();
      if (shard) {
        // Keep what this shard finished (usage, artifacts); the unsharded pass retries the rest
        // and decides whether the stage fails. Never fail the stage or other shards' documents here.
        await store.updateProgress(state).catch((flushError) => console.warn(
          `[temporal] run=${runId} stage=${stageName} shard progress flush failed: ${String(flushError)}`));
        throw error;
      }
      await settleSandboxSession();
      // Throttling waits out Retry-After; it is not a document failure.
      const ordinaryFailures = await store.failRunStage(state, stageName, message, {
        countFailure: classification !== "throttled",
        preserveProcessingDocuments: classification === "throttled",
      }).catch(async (failure: unknown) => {
        // A run that ended records no stage failure (migration 0205); what it spent is still charged once.
        if (failure instanceof StaleExecutionError) await settleUsageAfterStaleExecution(state, `run=${runId} stage=${stageName}`);
        throw failure;
      });
      runtime.onStageFailure?.({ classification, ordinaryFailures: typeof ordinaryFailures === "number" ? ordinaryFailures : undefined });
      await store.updateProgress(state);
      throw error;
    } finally {
      clearInterval(heartbeatTimer);
      // The telemetry SDK batches exports and flushes on shutdown. Forcing a
      // process-wide export here makes every stage wait on the collector.
    }
  }

  async function notifyTerminal(runId: string, event: "run.completed" | "run.failed"): Promise<void> {
    await store.notifications
      .triggerRunEmails(runId, event)
      .catch((err) =>
        console.error(
          "run email failed:",
          err instanceof Error ? err.message : String(err),
        ),
      );


  }

  /** Mark a Run completed, emit run.completed, and notify emails/webhooks. */
  async function completeRun(input: CompleteRunInput): Promise<void> {
    const state = await loadRunState(store, input.runId, { totalStages: (run) => getPipelineStageOrder(run.pipeline).length });

    // A Run with some failed Documents still completes (the count is in its
    // stats). It fails only when no Document could succeed.
    const failed = state.documents.filter((document) => hasFailedDocumentStage(state, document.id));
    if (failed.length > 0 && failed.length === state.documents.length) {
      const first = failed
        .flatMap((document) => Array.from(state.documentStages.get(document.id)?.entries() ?? []))
        .find(([, stage]) => stage.status === "failed");
      const detail = first ? ` (${first[0]}: ${first[1].error})` : "";
      const noun = failed.length === 1 ? "document" : "documents";
      const message = `All ${failed.length} ${noun} failed${detail}`;
      console.error(`[temporal] run=${input.runId} status=failed message=${message}`);
      await store.failRun(input.runId, first?.[0] ?? state.stage, message, { runId: input.runId, orgId: state.run.orgId!, projectId: state.run.projectId!, executionGeneration: input.executionGeneration });
      await noteRunOutcome(store, state.run, "failed", first?.[0] ?? state.stage);
      await notifyTerminal(input.runId, "run.failed");
      return;
    }

    console.log(
      `[temporal] run=${input.runId} status=completed failedDocuments=${failed.length}`,
    );
    await store.completeRun(state, { runId: input.runId, orgId: state.run.orgId!, projectId: state.run.projectId!, executionGeneration: input.executionGeneration });
    await noteRunOutcome(store, state.run, failed.length > 0 ? "completed_with_failures" : "completed");

    await notifyTerminal(input.runId, "run.completed");
  }

  /**
   * Mark a Run failed (failure_count, dead-letter bookkeeping, run.failed
   * event live in the store) and notify emails/webhooks.
   */
  async function failRun(input: FailRunInput): Promise<void> {
    let stage = input.stage;
    if (input.stageGroup?.length) {
      const current = await store.currentRunStage(input.runId);
      if (current && input.stageGroup.includes(current)) stage = current;
    }
    console.error(
      `[temporal] run=${input.runId} stage=${stage} status=failed message=${input.message}`,
    );

    const state = await loadRunState(store, input.runId);
    await store.failRun(input.runId, stage, input.message, { runId: input.runId, orgId: state.run.orgId!, projectId: state.run.projectId!, executionGeneration: input.executionGeneration },
      // The stage's infrastructure retries ran out: its unfinished documents say so publicly (real-Modal P3).
      { infrastructureRetriesExhausted: input.failureType === WORKER_INTERRUPTED });
    await noteRunOutcome(store, state.run, "failed", stage);

    await notifyTerminal(input.runId, "run.failed");
  }

  return { startRun, runStage, completeRun, failRun };
}

export type StageExecution = ReturnType<typeof createStageExecution>;
