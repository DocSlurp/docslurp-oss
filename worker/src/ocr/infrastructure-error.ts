import { AsyncLocalStorage } from "node:async_hooks";

import { causeChain } from "../lib/transient-errors.js";
import { isWorkerShuttingDown } from "../lib/worker-lifecycle.js";

/**
 * OCR could not run for a reason that is not the input's: the VM could not be created, capacity, a deadline, a dropped
 * transfer, a provider that is not ready. Retrying later can succeed, so stages rethrow it instead of failing the page:
 * the activity ends as an interruption and Temporal retries it on its own backoff (temporal/failure-classification.ts),
 * possibly on another worker. On the activity's last attempt nothing retries, so the pages or the document it could not
 * read fail on their own and the rest of the run goes on (`ocrInfrastructureExhausted`).
 */
export class OcrInfrastructureError extends Error {
  /**
   * Always retried, never a failed page: the read itself was not at fault (its checkpoint could not be looked up or
   * stored), so nothing says these pages cannot be read.
   */
  readonly retryOnly: boolean;
  constructor(message: string, options?: { cause?: unknown; retryOnly?: boolean }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "OcrInfrastructureError";
    this.retryOnly = options?.retryOnly === true;
  }
}

export function findOcrInfrastructureError(error: unknown): OcrInfrastructureError | null {
  for (const cause of causeChain(error)) {
    if (cause instanceof OcrInfrastructureError) return cause;
  }
  return null;
}

const finalAttempt = new AsyncLocalStorage<{ final: boolean; degraded: Set<string> }>();

/** Run a stage knowing whether the orchestrator retries it again (`StageRuntime.finalAttempt`). */
export function runWithOcrFinalAttempt<T>(final: boolean, fn: () => T): T {
  return finalAttempt.run({ final, degraded: new Set() }, fn);
}

// Failures that are never an OCR outage's to absorb, whatever wraps them: a stop on the run, a replaced execution, a
// command that could not be torn down, a quarantined worker. Matched by class name, as their own modules build on this one.
const NEVER_DEGRADED = new Set(["RunPolicyError", "SpendCheckUnavailableError", "UnfundedPagesError", "StaleExecutionError", "CommandTeardownError", "WorkerQuarantinedError"]);

/**
 * The OCR infrastructure error in `error`, when no retry is left to wait for it: the caller fails what it could not
 * read (those pages, or a document with nothing else to show) instead of failing the stage, and with it every
 * unfinished document of the run. Null on any earlier attempt, where the error is rethrown and retried; null on a worker
 * that is leaving (its work moves to another worker) and for a failure that is not an outage's to absorb.
 *
 * "Last attempt" is the activity's, not a count of OCR failures: attempts already spent on throttling or on worker
 * interruptions leave an outage fewer retries before it degrades.
 */
export function ocrInfrastructureExhausted(error: unknown): OcrInfrastructureError | null {
  if (finalAttempt.getStore()?.final !== true || isWorkerShuttingDown()) return null;
  const found = findOcrInfrastructureError(error);
  if (!found) return null;
  for (const link of causeChain(error)) {
    if (link instanceof OcrInfrastructureError && link.retryOnly) return null;
    if (link instanceof Error && NEVER_DEGRADED.has(link.name)) return null;
  }
  return found;
}

/** A stage failed pages of `documentId` on an exhausted outage and went on: the document's result stands (checkpoints.ts). */
export function noteOcrOutageDegraded(documentId: string): void {
  finalAttempt.getStore()?.degraded.add(documentId);
}

export function ocrOutageDegraded(documentId: string): boolean {
  return finalAttempt.getStore()?.degraded.has(documentId) === true;
}

/** The error classes along a cause chain, outermost first (`OcrInfrastructureError>SandboxRunError`): a stable cause code for logs. */
export function errorCauseCode(error: unknown): string {
  const names = [...causeChain(error)].map((link) => (link instanceof Error ? link.name : typeof link)).slice(0, 4);
  return names.join(">") || "unknown";
}
