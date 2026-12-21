import { causeChain } from "../lib/transient-errors.js";

/**
 * OCR could not run for a reason that is not the input's: the VM could not be created, capacity, a deadline, a dropped
 * transfer, a provider that is not ready. Retrying later (Temporal backs off and retries the activity, possibly on another
 * worker) can succeed, so stages rethrow it instead of failing the page.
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
