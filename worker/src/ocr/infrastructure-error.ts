import { AsyncLocalStorage } from "node:async_hooks";

import { causeChain } from "../lib/transient-errors.js";

/**
 * OCR could not run for a reason that is not the input's: the VM could not be created, capacity, a deadline, a dropped
 * transfer, a provider that is not ready. Retrying later can succeed, so stages rethrow it instead of failing the page:
 * the activity ends as an interruption and Temporal retries it on its own backoff (temporal/failure-classification.ts),
 * possibly on another worker. On the activity's last attempt nothing retries, so the pages or the document it could not
 * read fail on their own and the rest of the run goes on (`ocrInfrastructureExhausted`).
 */
export class OcrInfrastructureError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OcrInfrastructureError";
  }
}

export function findOcrInfrastructureError(error: unknown): OcrInfrastructureError | null {
  for (const cause of causeChain(error)) {
    if (cause instanceof OcrInfrastructureError) return cause;
  }
  return null;
}

const finalAttempt = new AsyncLocalStorage<boolean>();

/** Run a stage knowing whether the orchestrator retries it again (`StageRuntime.finalAttempt`). */
export function runWithOcrFinalAttempt<T>(final: boolean, fn: () => T): T {
  return finalAttempt.run(final, fn);
}

/**
 * The OCR infrastructure error in `error`, when no retry is left to wait for it: the caller fails what it could not
 * read (those pages, or a document with nothing else to show) instead of failing the stage, and with it every
 * unfinished document of the run. Null on any earlier attempt, where the error is rethrown and retried.
 */
export function ocrInfrastructureExhausted(error: unknown): OcrInfrastructureError | null {
  return finalAttempt.getStore() === true ? findOcrInfrastructureError(error) : null;
}

/** The error classes along a cause chain, outermost first (`OcrInfrastructureError>SandboxRunError`): a stable cause code for logs. */
export function errorCauseCode(error: unknown): string {
  const names = [...causeChain(error)].map((link) => (link instanceof Error ? link.name : typeof link)).slice(0, 4);
  return names.join(">") || "unknown";
}
