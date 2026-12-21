/**
 * Which stage errors are the Document's fault. A Document that exhausted its
 * strategies on its own input is skipped by later stages so the rest of the
 * Run keeps going; anything that says the platform, not the file, is unwell
 * (database, storage, network, provider throttling, shutdown, cancellation,
 * a stalled stage) still fails the stage so it retries or the Run fails.
 */

import { isShutdownMessage } from "../temporal/failure-classification.js";
import { findArtifactReadError } from "./artifact-read-error.js";
import { findHungWorkError, HungWorkError } from "./hung-work.js";
import { findProviderRetryableError } from "./provider-retry.js";
import { ocrInfrastructureExhausted } from "../ocr/infrastructure-error.js";

/**
 * A Run-wide stop that is not the Document's fault: a spend cap reached, or a
 * project policy (privacy mode, disabled provider) that forbids the work for
 * every Document. It fails the stage instead of skipping one Document.
 */
export class RunPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunPolicyError";
  }
}

const INFRASTRUCTURE_ERROR_CODES = new Set([
  "STORAGE_READ_FAILED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "CONNECT_TIMEOUT",
]);
const INFRASTRUCTURE_ERROR_NAMES = new Set([
  "StaleExecutionError",
  "CancelledFailure",
  "AbortError",
  "PostgresError",
  "NoSuchBucket",
  "CredentialsProviderError",
  // The worker, not the Document: a command's teardown failed here, or this worker is quarantined.
  "CommandTeardownError",
  "WorkerQuarantinedError",
  // OCR could not run (VM creation, capacity, a deadline): retried, never the Document's fault.
  "OcrInfrastructureError",
  // The PII findings table is missing (a worker deployed before its migration): retried until the migration lands.
  "PiiFindingsUnavailableError",
  // The parser sandbox failed (VM creation or hardening, a leftover kill, a control deadline): retried (real-Modal F1).
  "SandboxInfrastructureError",
  // A charge's spend check could not decide (db/spend-check.ts): refused, retried, never a verdict on the Document.
  "SpendCheckUnavailableError",
  // A page basis used before its store was bound (pipeline/page-basis.ts): a spend check that cannot decide, refused and retried.
  "PageBasisUnboundError",
  // The PDF page counter is missing or broke its contract (lib/pdf-page-count.ts): the platform's fault, retried.
  "PdfPageCountUnavailableError",
  // The parser image cannot count text pages (no text answer in its inspection) or no VM runner is configured
  // (lib/text-page-count.ts): the platform's fault, retried, never a host decode and never a permanent document failure.
  "TextPageCountUnavailableError",
]);

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 8; depth++) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

export function isDocumentLevelFailure(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  // A recorded artifact that is missing, malformed or outside the bucket is a verdict on the document (it fails with
  // the reason, no strategy or retry reads it differently). A failed read of a healthy artifact is the store's: the
  // stage reruns the document.
  const unreadable = findArtifactReadError(error);
  if (unreadable) return !unreadable.retryable;
  // OCR was still unavailable on the stage's last attempt: no retry is coming, so this Document fails (retryable, as
  // infrastructure_unavailable) and the rest of the Run goes on. A policy stop or a leaving worker keeps its own path.
  if (ocrInfrastructureExhausted(error)) {
    return !causeChain(error).some((link) => link instanceof RunPolicyError || (link instanceof Error && isShutdownMessage(link.message)));
  }
  for (const link of causeChain(error)) {
    if (!(link instanceof Error)) continue;
    if (link instanceof RunPolicyError) return false;
    const code = (link as { code?: unknown }).code;
    if (typeof code === "string" && INFRASTRUCTURE_ERROR_CODES.has(code)) return false;
    // Postgres SQLSTATE classes 08 (connection), 53 (resources), 57 (operator), XX (internal).
    if (link.name === "PostgresError" && typeof code === "string" && /^(08|53|57|XX)/.test(code)) return false;
    if (INFRASTRUCTURE_ERROR_NAMES.has(link.name)) return false;
    if (isShutdownMessage(link.message)) return false;
  }
  const hung = findHungWorkError(error);
  if (hung instanceof HungWorkError ? hung.kind === "stage-stalled" : hung !== null) return false;
  if (findProviderRetryableError(error)) return false;
  return true;
}
