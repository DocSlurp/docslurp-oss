import { formatLogError } from "@docslurp/shared/error-details";
import { findProviderRetryableError } from "../lib/provider-retry.js";
import { errorCauseCode, findOcrInfrastructureError, ocrInfrastructureExhausted, ocrOutageDegraded } from "../ocr/infrastructure-error.js";
import { cleanOcrCheckpoint } from "../ocr/checkpoint.js";
import { trustedDocumentFailure } from "../lib/trusted-document-failure.js";
import { disposePendingAssetLedger } from "../db/document-asset-ledger.js";
import { StaleExecutionError } from "../db/execution-ownership.js";
import type { GeoFinalSource } from "../db/geo-final-source.js";
import { recordExtractorFallback } from "../lib/extractor-fallback.js";
import { reportException, initializeWorkerErrorReporting } from "@docslurp/shared/error-reporting";
import { isRetryableTransactionError, lockConflictFingerprint } from "../db/transaction-retry.js";
import { causeChain } from "../lib/transient-errors.js";
import { createHash } from "node:crypto";

import type { Document } from "../models.js";
import { runWithPerfContext } from "../lib/perf-context.js";
import { latchedTeardownError, watchSandboxInfrastructure } from "../sandbox/session-context.js";
import { SANDBOX_INFRASTRUCTURE_RETRIES, SandboxRepeatedFailureError, findSandboxInfrastructureError } from "../sandbox/types.js";
import { findCommandTeardownError } from "../sandbox/teardown-breaker.js";
import { findQuarantinedSourceError } from "../sandbox/source-quarantine.js";
import { assertParseSourceDecided } from "../lib/parse-source.js";
import { noteWorkProgress } from "../lib/work-progress.js";
import { hasFailedDocumentStage } from "./document-health.js";
import { isDocumentLevelFailure } from "../lib/document-failure.js";
import { runWithProviderRateScope } from "../lib/provider-rate-limit.js";
import type { WorkflowState } from "./pipeline.js";
import { noteDocumentStageComplete, noteRunPageStage, recordDocumentStageFailure, recordStrategyOutcome, runWorkload, recordDocumentStageRetry } from "./run-milestones.js";
import { OCR_ESCALATION_STAGE_STAT, ocrEscalationStageStats } from "../ocr/escalation-stats.js";
import { runCarriesCostCap } from "../ocr/page-reader-mode.js";
import {
  buildRunProgressEvent,
  recordPageProgress,
} from "./run-ledger.js";

/** Documents that run beside the ordinary ones, on slots of their own: `member` picks them, `concurrency` bounds them. */
export interface DocumentLane {
  concurrency: number;
  member: (document: Document) => boolean;
  /** Waits for a place shared with other calls before each document; the returned function gives it back. */
  enter?: () => Promise<() => void>;
}

export async function runDocuments<T>(
  documents: Document[],
  concurrency: number,
  fn: (document: Document) => Promise<T>,
  lane?: DocumentLane,
): Promise<T[]> {
  const inLane = documents.map((document) => Boolean(lane && lane.concurrency >= 1 && lane.member(document)));
  const laneCount = inLane.filter(Boolean).length;
  if (concurrency <= 1 && laneCount === 0) {
    const results: T[] = [];
    for (const doc of documents) {
      results.push(await fn(doc));
    }
    return results;
  }

  const results: T[] = new Array(documents.length);
  const ordinary = [...documents.keys()].filter((i) => !inLane[i]);
  const own = [...documents.keys()].filter((i) => inLane[i]);
  let interrupted: { error: unknown } | undefined;

  async function worker(queue: number[], enter?: DocumentLane["enter"]): Promise<void> {
    while (!interrupted) {
      if (!queue.length) return;
      const leave = await enter?.();
      // The queue may have emptied, or the stage stopped, while this waited.
      const i = interrupted ? undefined : queue.shift();
      if (i === undefined) { leave?.(); return; }
      const doc = documents[i]!;
      try {
        results[i] = await fn(doc);
      } catch (error) {
        // Let active peers commit before Temporal resumes the stage. Stop assigning new
        // documents, and keep unrelated failures on their normal path. A teardown failure
        // ends the activity at once: this worker's processes may still be running.
        if (findCommandTeardownError(error) || latchedTeardownError()) throw error;
        if (!findOcrInfrastructureError(error) && !findSandboxInfrastructureError(error) && !findProviderRetryableError(error)) throw error;
        interrupted ??= { error };
      } finally {
        leave?.();
      }
    }
  }

  const start = (queue: number[], slots: number, enter?: DocumentLane["enter"]) => Array.from({ length: Math.min(Math.max(1, slots), queue.length) }, () => worker(queue, enter));
  await Promise.all([...start(ordinary, concurrency), ...start(own, lane?.concurrency ?? 0, lane?.enter)]);
  if (interrupted) throw interrupted.error;
  return results;
}

export interface DocumentStageResult {
  geoFinalSource?: GeoFinalSource;
  artifactUri?: string;
  stats?: Record<string, unknown>;
  message?: string;
}

export class DocumentStageError extends Error {
  readonly artifactUri?: string;
  readonly stats?: Record<string, unknown>;

  constructor(message: string, options?: { artifactUri?: string; stats?: Record<string, unknown> }) {
    super(message);
    this.name = "DocumentStageError";
    this.artifactUri = options?.artifactUri;
    this.stats = options?.stats;
  }
}

/**
 * The run's spend for the run cost cap: billed spend committed to
 * usage_events (`project_runs.spent_cents`, as of this state's last
 * checkpoint, including other shards' and page tasks' commits) plus the
 * billable events still buffered in the ledger. Every usage event counts:
 * AI tokens, embeddings, vision, media, per-page fees and billed worker
 * compute. Unbilled compute estimates persist at 0 and do not count; the run
 * cost users see adds them on top as a flagged estimate. O(1).
 */
export function runSpentCents(state: WorkflowState): number {
  return (Number(state.run.spentCents) || 0) + state.usageLedger.pendingBillableCents;
}

export function isCostCapExceeded(state: WorkflowState): boolean {
  if (state.stage === "vision-extract" && state.visionStageSpendAdmitted) return false;
  const cap = state.run.pipeline.maxCostCents;
  if (cap === null || cap === undefined || cap <= 0) {
    return false;
  }
  return runSpentCents(state) >= cap;
}

/**
 * Cents of page charges the capped-run readers of this worker process hold for pages they were sent and have not yet
 * settled, by usage ledger (one per run in a process). In memory only: nothing is locked and nothing is written.
 */
const costCapCentsHeld = new WeakMap<object, number>();

/** Cents held against the run's cost cap for reader pages in flight in this process (reserveCostCapCents). */
export function costCapCentsInFlight(ledger: object): number {
  return costCapCentsHeld.get(ledger) ?? 0;
}

/**
 * Hold `cents` of the run's remaining cost cap for pages a reader is about to be sent, so a second batch that clamps
 * while these are in flight cannot count the same headroom. Returns the release, which hands back up to `cents` (the
 * whole hold by default) and never more than the hold has left: call it as each page settles, whether it was read (its
 * charge is then in the ledger's pending spend), failed or was never sent. Synchronous, so a clamp and its hold made
 * without an `await` between them are atomic in this process.
 */
export function reserveCostCapCents(ledger: object, cents: number): (cents?: number) => void {
  let held = Number.isFinite(cents) && cents > 0 ? cents : 0;
  costCapCentsHeld.set(ledger, costCapCentsInFlight(ledger) + held);
  return (amount = held) => {
    const back = Math.min(held, Number.isFinite(amount) && amount > 0 ? amount : 0);
    if (!(back > 0)) return;
    held -= back;
    costCapCentsHeld.set(ledger, Math.max(0, costCapCentsInFlight(ledger) - back));
  };
}

/**
 * Whole pages a cost-capped run can still pay for at `perPageCents` each: the cap, less the spend this state knows of
 * (runSpentCents), less the page charges this process holds for reader pages in flight (reserveCostCapCents), floored.
 * Infinity without a cap (runCarriesCostCap) or for a page that bills nothing; 0 once the cap is reached.
 *
 * Fails closed: a cap, a spend figure or a page charge that is not a readable number funds no page (unlike
 * isCostCapExceeded, which reads an unreadable spend as 0). A caller that holds what it sends, as the page reader does,
 * cannot pass the cap together with any other reader batch of this run in the same worker process. Across processes
 * (another shard or page task of the run on another worker) the bound is best-effort: this state sees their spend only
 * as of its last checkpoint and none of their in-flight pages, so such batches can together pass the cap by at most
 * what each sent before the next checkpoint; isCostCapExceeded then stops the run's further paid work as before.
 */
export function costCapPagesRemaining(state: WorkflowState, perPageCents: number): number {
  const pipeline = state.run.pipeline;
  if (!runCarriesCostCap(pipeline)) return Number.POSITIVE_INFINITY;
  const cap = pipeline.maxCostCents;
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) return 0;
  if (typeof perPageCents !== "number" || !Number.isFinite(perPageCents) || perPageCents < 0) return 0;
  // Committed spend arrives as a number or a numeric string; unset means nothing is committed yet.
  const raw: unknown = state.run.spentCents;
  const committed = raw === null || raw === undefined ? 0 : typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN;
  const pending: unknown = state.usageLedger.pendingBillableCents;
  if (!Number.isFinite(committed) || committed < 0 || typeof pending !== "number" || !Number.isFinite(pending) || pending < 0) return 0;
  const left = cap - committed - pending - costCapCentsInFlight(state.usageLedger);
  if (!(left > 0)) return 0;
  // A page that bills nothing spends none of the cap.
  if (perPageCents === 0) return Number.POSITIVE_INFINITY;
  return Math.floor(left / perPageCents + 1e-9);
}

export interface RunDocumentStageOptions {
  retryStrategies?: string[];
  /** Run even over a completed checkpoint (quarantine of a document with no parse decision from this build). */
  rerunCompleted?: boolean;
}

interface DocumentStageAttempt {
  attempt: number;
  totalAttempts: number;
  strategy?: string;
}

interface DocumentStageFailure {
  error: unknown;
  artifactUri?: string;
  stats: Record<string, unknown>;
  message: string;
}

const PLAUSIBILITY_ESCALATION_THRESHOLD = 0.3;

function buildDocumentStageAttempts(retryStrategies: string[]): DocumentStageAttempt[] {
  const strategiesToTry: (string | undefined)[] = [undefined, ...retryStrategies];
  return strategiesToTry.map((strategy, index) => ({
    attempt: index + 1,
    totalAttempts: strategiesToTry.length,
    strategy,
  }));
}

function hasRemainingAttempts(attempt: DocumentStageAttempt): boolean {
  return attempt.attempt < attempt.totalAttempts;
}

function retryCountKey(documentId: string): string {
  return `${documentId}:retryCount`;
}

function recordArtifact(
  state: WorkflowState,
  artifactSlot: string,
  artifactUri: string | undefined,
): void {
  state.artifactLedger.record(artifactSlot, artifactUri);
}

function recordRetryCount(
  state: WorkflowState,
  documentId: string,
  attempts: number,
): void {
  const key = retryCountKey(documentId);
  state.artifactLedger.record(key, String(attempts));
}

function plausibilityScoreFor(stats: Record<string, unknown>): number | undefined {
  // A page kept unread on purpose (Fast keeps an image as its page image) has no text by design: nothing to escalate.
  if (stats.keptUnread === true) return undefined;
  return typeof stats.plausibilityScore === "number"
    ? stats.plausibilityScore
    : undefined;
}

function shouldEscalateForLowPlausibility(
  stats: Record<string, unknown>,
  attempt: DocumentStageAttempt,
): { escalate: boolean; plausibilityScore?: number } {
  const plausibilityScore = plausibilityScoreFor(stats);
  return {
    plausibilityScore,
    escalate:
      plausibilityScore !== undefined &&
      plausibilityScore < PLAUSIBILITY_ESCALATION_THRESHOLD &&
      hasRemainingAttempts(attempt),
  };
}

function recordRetryPerformance(
  state: WorkflowState,
  document: Document,
  stageName: string,
  attempt: DocumentStageAttempt,
  reason: "low-plausibility" | "error",
  metadata: Record<string, unknown>,
): void {
  recordDocumentStageRetry(stageName, reason, runWorkload(state.run));
  state.pendingPerformance.push({
    documentId: document.id,
    scope: "document",
    stageName,
    metric: "stage-retry",
    value: attempt.attempt,
    unit: "attempt",
    tags: ["document", "retry", reason],
    metadata: { strategy: attempt.strategy ?? "default", ...metadata }
  });
}

function documentStageFailure(error: unknown): DocumentStageFailure {
  const artifactUri = error instanceof DocumentStageError ? error.artifactUri : undefined;
  const stats = error instanceof DocumentStageError ? error.stats ?? {} : {};
  return {
    error,
    artifactUri,
    stats,
    message: error instanceof Error ? error.message : String(error),
  };
}

function completeDocumentStageInMemory(
  state: WorkflowState,
  document: Document,
  stageName: string,
  attempts: number,
  artifactUri: string,
  stats: Record<string, unknown>,
): void {
  state.setDocumentStage({
    runId: state.run.id,
    documentId: document.id,
    stageName,
    status: "completed",
    attempts,
    artifactUri,
    stats,
    error: "",
    startedAt: null,
    completedAt: null,
    updatedAt: new Date()
  });
  state.refreshStats();
}

/** How stale run counters may get between document completions before a checkpoint is forced. */
export const DOCUMENT_PROGRESS_CHECKPOINT_MS = 2_000;

/**
 * A completed document stage forces a progress checkpoint only when it left
 * something durable to persist (usage to bill, vectors, parser evaluations) or
 * the run counters are older than DOCUMENT_PROGRESS_CHECKPOINT_MS. Otherwise
 * the stage-completion checkpoint, moments later, carries the counters; the
 * live view already has the document.completed event.
 */
/**
 * A stale execution (migration 0205: the run ended, the document was cancelled, or a cancel stops new work) still pays
 * for the provider calls it already made: charge each unit once when processed. flushSummaryUsage writes only the
 * buffered usage events and their credit debit (never progress, documents, vector indexes or the index hash), and
 * settles even for a run that is no longer live. Best effort: the StaleExecutionError it raises after settling, or a
 * failing store, never masks the stale execution itself.
 */
export async function settleUsageAfterStaleExecution(state: WorkflowState, context: string): Promise<void> {
  if (!state.store || state.usageLedger.pendingCount === 0) return;
  await state.store.flushSummaryUsage(state).catch((error: unknown) => {
    if (error instanceof StaleExecutionError) return;
    console.warn(`[checkpoint-debug] ${context} late usage settle failed: ${formatLogError(error)}`);
  });
}

export function needsDocumentProgressCheckpoint(state: WorkflowState, now = Date.now()): boolean {
  return state.usageLedger.pendingCount > 0
    || state.vectorIndexes.length > 0
    || state.pendingParserEvaluations.length > 0
    || state.pendingAssetLedger.size > 0
    || now - state.lastProgressFlushAt >= DOCUMENT_PROGRESS_CHECKPOINT_MS;
}

/** Stats key the first pass stamps on the checkpoints it writes (provisional; see firstPassCheckpointStale). */
export const FIRST_PASS_CHECKPOINT = "firstPass";
/** Stages whose output depends on the document's extracted content: re-run when that content changed after the first pass. */
const FIRST_PASS_CONTENT_STAGES = new Set(["pii-detect", "embed", "index"]);

/**
 * Whether a completed checkpoint the first pass wrote must run again in the ordinary stage loop (council #340 C1):
 * - extract-markdown, when the run's own pipeline extracts PDFs differently from the first pass's (vision evidence, other
 *   extractors or options): the loop extracts it the ordinary way (served from the persisted batch result, no VM);
 * - a content stage (PII, embed, index), when the document's Markdown is no longer the one it read: a later stage replaced
 *   it (vision or OCR reconciliation) or extract-markdown ran again. Stage order keeps PII before embed, so replaced
 *   content is never published before its PII gate passes; the first pass's earlier chunks stay until embed replaces them.
 * Never inside a first-pass shard itself, and never for an ordinary (unstamped) checkpoint.
 */
export function firstPassCheckpointStale(
  state: Pick<WorkflowState, "firstPassShard" | "firstPassExtractionDiffers" | "artifactLedger" | "documentStage">,
  documentId: string,
  stageName: string,
  checkpoint: { stats?: unknown },
): boolean {
  if (state.firstPassShard) return false;
  const stamp = (checkpoint.stats as Record<string, unknown> | undefined)?.[FIRST_PASS_CHECKPOINT] as { markdown?: unknown } | undefined;
  if (!stamp || typeof stamp !== "object") return false;
  if (stageName === "extract-markdown") return state.firstPassExtractionDiffers === true;
  if (!FIRST_PASS_CONTENT_STAGES.has(stageName)) return false;
  // extract-markdown ran again in the loop: stale when its Markdown differs from what this stage read (or is unknown).
  const extracted = (state.documentStage(documentId, "extract-markdown")?.stats as { markdownSha256?: unknown } | undefined)?.markdownSha256 ?? null;
  const read = (stamp as { markdownSha256?: unknown }).markdownSha256 ?? null;
  if (extracted === null || read === null || extracted !== read) return true;
  // A later stage (vision or OCR reconciliation) replaced the document's Markdown.
  return (state.artifactLedger.readDocument(documentId, "markdown") ?? null) !== (stamp.markdown ?? null);
}

export async function runDocumentStage(
  state: WorkflowState,
  document: Document,
  stageName: string,
  artifactSlot: string,
  message: string,
  run: (retryStrategy?: string) => Promise<DocumentStageResult>,
  signal?: AbortSignal,
  options?: RunDocumentStageOptions
): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
  }

  if (hasFailedDocumentStage(state, document.id, stageName)) {
    console.log(
      `[checkpoint-debug] document=${document.id} stage=${stageName} skipped=document-failed-earlier`,
    );
    return;
  }

  const checkpoint = state.documentStage(document.id, stageName);
  // Read now: the attempt below replaces the checkpoint in the state.
  const completedBefore = checkpoint?.status === "completed";
  if (checkpoint?.status === "completed" && options?.rerunCompleted !== true && !firstPassCheckpointStale(state, document.id, stageName, checkpoint)) {
    console.log(
      `[checkpoint-debug] document=${document.id} stage=${stageName} skipped=already-completed ` +
        `artifact=${checkpoint.artifactUri ?? "none"}`,
    );
    // Only into an empty slot, and in memory only: a later stage may have pointed the slot elsewhere (the PII scan at
    // its own copy, a reconciliation at its Markdown), and no attempt of this state wrote the stage's output.
    if (checkpoint.artifactUri && !state.artifactLedger.read(artifactSlot)) {
      state.recordFlushed(artifactSlot, checkpoint.artifactUri);
    }
    return;
  }

  console.log(
    `[checkpoint-debug] document=${document.id} stage=${stageName} ` +
      `checkpointStatus=${checkpoint?.status ?? "none"} message=${message}`,
  );

  if (state.store) {
    // A completed checkpoint reaches here only when it is rerun on purpose (rerunCompleted, or a stale first-pass checkpoint):
    // that rerun may reopen the completion this state read, and nothing else may reopen a completed stage.
    await state.store.startDocumentStage(state, document.id, stageName, { reopenCompleted: completedBefore });
  }

  const attemptsToTry = buildDocumentStageAttempts(options?.retryStrategies ?? []);
  let lastFailure: DocumentStageFailure | undefined;
  // An attempt that does not complete leaves no asset ledger write behind (it describes output that was not kept).
  const ledgerBefore = state.pendingAssetLedger.get(document.id);
  const dropAttemptLedger = () => {
    const attempted = state.pendingAssetLedger.get(document.id);
    if (attempted && attempted !== ledgerBefore) void disposePendingAssetLedger(attempted);
    if (ledgerBefore) state.pendingAssetLedger.set(document.id, ledgerBefore);
    else state.pendingAssetLedger.delete(document.id);
  };

  let attempts = 0;
  let retry: { previous: DocumentStageAttempt; reason: "error" | "low-plausibility"; metadata: Record<string, unknown> } | undefined;
  for (const attempt of attemptsToTry) {
    attempts = attempt.attempt;
    console.log(
      `[checkpoint-debug] document=${document.id} stage=${stageName} ` +
        `attempt=${attempt.attempt}/${attempt.totalAttempts} strategy=${attempt.strategy ?? "default"}`,
    );
    try {
      // Strikes other documents' failures put on this one (council W #2: it broke the job tree they inherited) count too.
      const recorded = Number((checkpoint?.stats as { sandboxInfrastructureStrikes?: unknown } | undefined)?.sandboxInfrastructureStrikes ?? 0);
      if (recorded > SANDBOX_INFRASTRUCTURE_RETRIES) throw new SandboxRepeatedFailureError(recorded, "strikes recorded against this document");
      // Fail closed (council R7-H1): only quarantine touches a document with no parse decision from this build.
      if (stageName !== "quarantine") assertParseSourceDecided(document);
      const watched = await watchSandboxInfrastructure(() => runWithPerfContext({
        runId: state.run.id,
        executionGeneration: state.executionGeneration,
        documentId: document.id,
        orgId: state.run.orgId,
        ...(state.run.projectId ? { projectId: state.run.projectId } : {}),
        pageCount: document.pageCount,
        scope: "document",
        stageName,
        strategyAttempt: attempt.attempt,
        pushPerformance: (event) => state.pendingPerformance.push(event),
        pushUsage: (event) => state.usageLedger.enqueue(event),
      }, async () => await runWithProviderRateScope({ orgId: state.run.orgId, allowChinaProviders: state.run.allowChinaProviders, speedBoost: state.run.pipeline.speedBoost }, () => {
        if (retry) {
          recordRetryPerformance(state, document, stageName, attempt, retry.reason, {
            ...retry.metadata,
            previousStrategy: retry.previous.strategy ?? "default",
            previousAttempt: retry.previous.attempt,
          });
          retry = undefined;
        }
        return run(attempt.strategy);
      })));
      // The sandbox failed under this document (VM creation or hardening, a leftover kill, a control deadline): that is
      // the outcome, even when the stage caught it and fell back or skipped a page. The document neither fails nor
      // completes on it; the activity retries (real-Modal check F1).
      if (watched.infrastructure) {
        // Counted durably, and only when the failure followed this document's own command on its VM (council U #4): a
        // document that breaks a fresh VM every time cannot keep the whole stage retrying (recheck S #2), while a provider
        // outage (session open, VM creation, API errors) is a plain retry and never fails a document.
        const failure = watched.infrastructure as { afterCommand?: unknown; blameDocumentId?: unknown };
        const ownCommand = failure.afterCommand === true;
        // A job tree the previous document of this run left unusable is that document's strike (council W #2); it fails
        // at the limit the next time its stage runs.
        const blamed = typeof failure.blameDocumentId === "string" && failure.blameDocumentId !== document.id ? failure.blameDocumentId : null;
        if (!ownCommand && blamed) {
          // On the blamed document's own row for the stage it last ran (council X #1), never this document's stage name.
          const recorded = state.store
            ? await state.store.noteBlamedSandboxStrike(state, blamed).catch((error: unknown) => {
              console.warn(`[checkpoint-debug] document=${blamed} blamed sandbox strike not recorded: ${formatLogError(error)}`);
              return null;
            })
            : null;
          if (recorded === null) console.warn(`[checkpoint-debug] document=${blamed} run=${state.run.id} blamed sandbox strike not recorded: no stage row for that document in this run`);
        }
        const strikes = (ownCommand || failure.blameDocumentId === document.id) && state.store
          ? await state.store.noteSandboxInfrastructureStrike(state, document.id, stageName).catch((error: unknown) => {
            console.warn(`[checkpoint-debug] document=${document.id} stage=${stageName} sandbox strike not recorded: ${formatLogError(error)}`);
            return 0;
          })
          : 0;
        if (strikes > SANDBOX_INFRASTRUCTURE_RETRIES) throw new SandboxRepeatedFailureError(strikes, watched.infrastructure.message);
        // With no retry left for an OCR outage, the stage's own outcome stands: the document it could not read at all
        // fails (below), and one whose unread pages it recorded as failed completes with the rest. Anything else the
        // sandbox broke is still retried, whatever the stage made of it.
        if ("error" in watched ? !ocrInfrastructureExhausted(watched.error) : !ocrOutageDegraded(document.id)) throw watched.infrastructure;
      }
      if ("error" in watched) throw watched.error;
      const result = watched.result!;
      // A command teardown that failed in this activity ends it, even if the stage swallowed it.
      const latched = latchedTeardownError();
      if (latched) throw latched;
      // The document's OCR escalation record (pages a second read covered, pages the per-document cap left on their first
      // read), so the ingest report sees it on whichever stage read the document.
      const escalation = ocrEscalationStageStats(state.artifactLedger, document.id);
      const resultStats = escalation ? { ...(result.stats ?? {}), [OCR_ESCALATION_STAGE_STAT]: escalation } : result.stats;
      const stats = state.firstPassShard
        // The first pass's checkpoints are provisional: the ordinary loop re-runs them when the content they read changed.
        ? { ...(resultStats ?? {}), [FIRST_PASS_CHECKPOINT]: {
          markdown: state.artifactLedger.readDocument(document.id, "markdown") ?? null,
          markdownSha256: stageName === "extract-markdown"
            ? (result.stats as { markdownSha256?: unknown } | undefined)?.markdownSha256 ?? null
            : (state.documentStage(document.id, "extract-markdown")?.stats as { markdownSha256?: unknown } | undefined)?.markdownSha256 ?? null,
        } }
        : resultStats ?? {};

      const plausibilityDecision = shouldEscalateForLowPlausibility(stats, attempt);
      if (plausibilityDecision.escalate) {
        console.log(
          `[checkpoint-debug] document=${document.id} stage=${stageName} ` +
            `plausibilityScore=${plausibilityDecision.plausibilityScore?.toFixed(3)} below threshold, escalating to next strategy`,
        );
        recordStrategyOutcome(stageName, "scheduled", runWorkload(state.run));
        retry = { previous: attempt, reason: "low-plausibility", metadata: {
          reason: `plausibilityScore < ${PLAUSIBILITY_ESCALATION_THRESHOLD}`,
          plausibilityScore: plausibilityDecision.plausibilityScore,
        } };
        recordRetryCount(state, document.id, attempt.attempt);
        dropAttemptLedger();
        // The rejected attempt's output must not be served by dedup, to this document's retry or to a copy of it.
        releaseDocumentHashes(state, document.id);
        // Its extractor did not serve the document: the ingest report shows the fallback.
        recordExtractorFallback(state.artifactLedger, document.id, stats.extractor, "low-quality");
        continue;
      }

      const artifactUri = result.artifactUri ?? state.artifactLedger.read(artifactSlot) ?? "";
      recordArtifact(state, artifactSlot, artifactUri);
      recordRetryCount(state, document.id, attempt.attempt);
      completeDocumentStageInMemory(state, document, stageName, attempt.attempt, artifactUri, stats);

      console.log(
        `[checkpoint-debug] document=${document.id} stage=${stageName} completed ` +
          `attempts=${attempt.attempt} artifact=${artifactUri || "none"}`,
      );

      if (state.store) {
        await state.store.completeDocumentStage(state, document.id, stageName, artifactUri, stats, result.geoFinalSource);
        // The index checkpoint publishes the document to search. Its pages reach the run row with the next progress
        // checkpoint (no statement of their own); a checkpoint that was already complete added them before.
        if (stageName === "index" && !completedBefore) state.pendingSearchablePages += Math.max(1, document.pageCount);
        await noteDocumentStageComplete(state, stageName, document.pageCount);
        if (needsDocumentProgressCheckpoint(state)) await state.store.updateProgress(state);
        await state.store.appendEvent(
          buildRunProgressEvent(state, {
            kind: "document-stage",
            documentId: document.id,
            stageName,
            outcome: "completed",
          }),
        );
      }
      // A first-pass extract-markdown that the ordinary loop runs again (firstPassCheckpointStale) keeps its OCR batch
      // checkpoints: the loop's run loads them instead of reading every scanned page a second time, and deletes them when
      // it completes. Without this an Auto scan was read twice, the second time from scratch.
      if (!(stageName === "extract-markdown" && state.firstPassShard && state.firstPassExtractionDiffers)) await cleanOcrCheckpoint(state, document.id, stageName).catch(error => {
        console.error(`[ocr] checkpoint-cleanup-failed document=${document.id} stage=${stageName} error=${formatLogError(error)}`);
      });
      if (attempt.attempt > 1) recordStrategyOutcome(stageName, "recovered", runWorkload(state.run));
      return;
    } catch (caught) {
      // A teardown failure (thrown or latched) is the worker's, not the Document's: never retried
      // with another strategy, never persisted as a Document failure, rethrown below.
      const error = latchedTeardownError() ?? caught;
      dropAttemptLedger();
      // A stale execution (the run ended, the document was cancelled, or a cancel stops new work: migration 0205) writes
      // nothing more for this document, not even the progress flush below, which would publish buffered index outputs.
      // The usage it already spent is still settled (usage events and credits only).
      if (error instanceof StaleExecutionError) {
        await settleUsageAfterStaleExecution(state, `document=${document.id} stage=${stageName}`);
        throw error;
      }
      initializeWorkerErrorReporting();
      reportException(error, { runId: state.run.id, documentId: document.id, stage: stageName });
      // Some operations are outside retryTransaction. Report the SQLSTATE at the
      // strategy boundary without retrying a parser or a paid call to repeat a write.
      for (const cause of causeChain(error)) {
        if (!isRetryableTransactionError(cause)) continue;
        console.warn(`[db-conflict] stage=${stageName} code=${(cause as { code: string }).code} ${lockConflictFingerprint(cause)}`);
        break;
      }
      lastFailure = documentStageFailure(error);
      recordArtifact(state, artifactSlot, lastFailure.artifactUri);
      console.warn(
        `[checkpoint-debug] document=${document.id} stage=${stageName} ` +
          `attempt=${attempt.attempt} failed reason=${lastFailure.message} ` +
          `partialArtifact=${lastFailure.artifactUri ?? "none"} ` +
          `hasMoreStrategies=${hasRemainingAttempts(attempt)}`,
      );
      recordStrategyOutcome(stageName, "attempt_failed", runWorkload(state.run));
      recordRetryCount(state, document.id, attempt.attempt);

      // A quarantined source fails the Document at once: another strategy would only try again.
      // So does a document over its sandbox strike limit: another strategy would break another VM.
      // And one whose OCR never became available: another strategy is another reader, not the read that was asked for.
      if (!hasRemainingAttempts(attempt) || !isDocumentLevelFailure(error, signal) || findQuarantinedSourceError(error)
        || error instanceof SandboxRepeatedFailureError || findOcrInfrastructureError(error)) {
        break;
      }
      recordStrategyOutcome(stageName, "scheduled", runWorkload(state.run));
      retry = { previous: attempt, reason: "error", metadata: { reason: lastFailure.message } };
    }
  }

  const finalMessage = lastFailure?.message ?? "document stage failed";
  const finalArtifactUri = lastFailure?.artifactUri;
  const finalStats = lastFailure?.stats;

  // An interruption (shutdown, activity cancellation, a Run-wide abort), a
  // Run-wide policy stop or an infrastructure error is not a verdict on the
  // Document. Persist nothing: the stage checkpoint stays "processing" so the
  // retried activity runs the Document again instead of skipping it as failed.
  // Infrastructure errors that keep recurring still end the Run through
  // failRunStage's ordinary-attempt budget.
  const cause = lastFailure?.error ?? new Error(finalMessage);
  if (!isDocumentLevelFailure(cause, signal)) {
    recordStrategyOutcome(stageName, "interrupted", runWorkload(state.run));
    console.warn(
      `[checkpoint-debug] document=${document.id} stage=${stageName} ` +
        `interrupted=true cause=${errorCauseCode(cause)} reason=${finalMessage} signalAborted=${signal?.aborted === true}`,
    );
    // Still checkpoint what the attempt spent: provider calls already made are
    // billed even though the Document reruns, and stage-execution's
    // interruption path rethrows without a flush. Best-effort so a failing
    // store (often the very infrastructure error) never masks the cause.
    // The document's own vector registrations are not: they publish only with its index completion (completeDocumentStage),
    // and the rerun registers them again. A flush that carried them would publish an unfinished (or cancelled) document.
    state.vectorIndexes = state.vectorIndexes.filter((vector) => vector.documentId !== document.id);
    if (state.store) {
      await state.store.updateProgress(state).catch((flushError: unknown) => console.warn(
        `[checkpoint-debug] document=${document.id} stage=${stageName} interrupted progress flush failed: ` +
          `${formatLogError(flushError)}`,
      ));
    }
    throw cause;
  }

  if (attempts > 1 && !retry) recordStrategyOutcome(stageName, "exhausted", runWorkload(state.run));
  // OCR that never became available through the stage's retries: the Document fails as retryable infrastructure,
  // on its own. One line per Document, so the outage and what it cost are countable.
  if (findOcrInfrastructureError(cause)) {
    recordStrategyOutcome(stageName, "infrastructure_exhausted", runWorkload(state.run));
    console.error(
      `[ocr] document-infrastructure-exhausted run=${state.run.id} document=${document.id} stage=${stageName} ` +
        `cause=${errorCauseCode(cause)} decision=document-failed-retryable reason=${finalMessage.slice(0, 300)}`,
    );
  }
  // All strategies exhausted on the Document's own input.
  console.error(
    `[checkpoint-error] document=${document.id} stage=${stageName} ` +
      `allStrategiesExhausted attempts=${attempts} message=${finalMessage} ` +
      `partialArtifact=${finalArtifactUri ?? "none"} ` +
      `partialStats=${finalStats ? JSON.stringify(finalStats) : "none"}`,
  );

  // Idempotent with the store's own in-memory update; keeps storeless runs
  // and test stores skipping the Document too.
  state.setDocumentStage({
    runId: state.run.id,
    documentId: document.id,
    stageName,
    status: "failed",
    attempts,
    artifactUri: finalArtifactUri ?? "",
    stats: finalStats ?? {},
    error: finalMessage,
    startedAt: null,
    completedAt: null,
    updatedAt: new Date(),
  });
  state.refreshStats();
  if (state.store) {
    // A stale execution records no failure (migration 0205 refuses it); its spent usage is still settled.
    await state.store.failDocumentStage(
      state,
      document.id,
      stageName,
      finalMessage,
      finalArtifactUri,
      finalStats,
      trustedDocumentFailure(cause)
    ).catch(async (error: unknown) => {
      if (error instanceof StaleExecutionError) await settleUsageAfterStaleExecution(state, `document=${document.id} stage=${stageName}`);
      throw error;
    });
    recordDocumentStageFailure(stageName, trustedDocumentFailure(cause)?.code, runWorkload(state.run));
    await state.store.updateProgress(state);
    await state.store.appendEvent(
      buildRunProgressEvent(state, {
        kind: "document-stage",
        documentId: document.id,
        stageName,
        outcome: "failed",
        error: finalMessage,
        payload: {
          error: finalMessage,
          partialArtifactUri: finalArtifactUri ?? null,
          attempts,
        },
      }),
    );
  }
  // The Document is failed and skipped from here on; the stage and Run carry
  // on without it.
}

export function hashContent(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function checkDedup(
  state: WorkflowState,
  contentHash: string,
  artifactSlot: string,
  /** The document asking. An entry its own earlier attempt registered is never reused: a retry runs the next extractor. */
  documentId?: string,
): string | undefined {
  const existing = state.contentHashes.get(contentHash);
  if (existing && documentId !== undefined && state.contentHashOwners.get(contentHash) === documentId) return undefined;
  if (existing) {
    state.artifactLedger.record(artifactSlot, existing);
    return existing;
  }
  return undefined;
}

export function registerHash(
  state: WorkflowState,
  contentHash: string,
  artifactUri: string,
  documentId?: string,
): void {
  state.contentHashes.set(contentHash, artifactUri);
  if (documentId !== undefined) state.contentHashOwners.set(contentHash, documentId);
  else state.contentHashOwners.delete(contentHash);
}

/**
 * Withdraw the content hashes a document's attempt registered: its output was rejected (low plausibility) and the stage
 * retries, so no other document with the same bytes may reuse it either.
 */
export function releaseDocumentHashes(state: WorkflowState, documentId: string): void {
  for (const [hash, owner] of state.contentHashOwners) {
    if (owner !== documentId) continue;
    state.contentHashes.delete(hash);
    state.contentHashOwners.delete(hash);
  }
}

export function skipCompletedPages(completedPages: Set<number>, pageNumbers: number[]): number[] {
  return pageNumbers.filter((p) => !completedPages.has(p));
}

/**
 * Emit real-time page progress for a document stage.
 * Updates in-memory state, persists page checkpoint, emits a run.progress event,
 * and throttles DB progress flushes to avoid excessive writes.
 */
export async function emitDocumentPageProgress(
  state: WorkflowState,
  document: Document,
  stageName: string,
  pageNumber: number,
  pageCount: number,
  status: "completed" | "failed" | "processing",
  extraStats?: Record<string, unknown>,
): Promise<void> {
  noteWorkProgress(`page:${stageName}`);
  recordPageProgress(state, {
    documentId: document.id,
    stageName,
    pageNumber,
    pageCount,
    status,
  });

  if (status === "completed" && state.store) {
    await state.store.setPageStageComplete(state.run.id, document.id, stageName, pageNumber);
    await noteRunPageStage(state, stageName);
  }

  const now = Date.now();
  const shouldFlushProgress = state.store && (now - state.lastProgressFlushAt > 5_000);

  if (state.store) {
    await state.store.appendEvent(
      buildRunProgressEvent(state, {
        kind: "page",
        documentId: document.id,
        stageName,
        pageNumber,
        pageCount,
        pageStatus: status,
        extraStats,
      }),
    );

    if (shouldFlushProgress) {
      state.lastProgressFlushAt = now;
      await state.store.updateProgress(state);
    }
  }
}

/** Persist already-materialized pages in bounded batches; keep live progress without a round trip per page. */
export async function completeDocumentPages(
  state: WorkflowState, document: Document, stageName: string, pages: number[], pageCount: number, emitProgress = true,
): Promise<void> {
  for (let offset = 0; offset < pages.length; offset += 100) {
    const batch = pages.slice(offset, offset + 100);
    if (state.store) await state.store.setPagesStageComplete(state.run.id, document.id, stageName, batch);
    if (batch.length > 0) await noteRunPageStage(state, stageName);
    if (!emitProgress) continue;
    for (const pageNumber of batch) recordPageProgress(state, { documentId: document.id, stageName, pageNumber, pageCount, status: "completed" });
    if (state.store) {
      await state.store.appendEvent(buildRunProgressEvent(state, {
        kind: "page", documentId: document.id, stageName, pageNumber: batch[batch.length - 1]!,
        pageCount, pageStatus: "completed", extraStats: { completedPageNumbers: batch },
      }));
      if (Date.now() - state.lastProgressFlushAt > 5_000) {
        state.lastProgressFlushAt = Date.now();
        await state.store.updateProgress(state);
      }
    }
  }
}
