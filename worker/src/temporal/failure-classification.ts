/**
 * Activity failure classes (OP-07, OP-08). Activity-side only: never imported
 * by workflow code.
 *
 * - interruption: the machine is leaving (deploy, autoscaler scale-in, the
 *   WORKER_MAX_RUNTIME recycle). Retryable after a short delay on another
 *   worker; never counts toward STAGE_ORDINARY_ATTEMPTS. A worker killed
 *   outright (SIGKILL after kill_timeout) runs no code: Temporal's heartbeat
 *   timeout retries it, and because ordinary failures are counted from stage
 *   checkpoints rather than `info.attempt`, that attempt costs nothing either.
 *   Transient network and database errors (ECONNRESET, 57P01, connection
 *   terminated) are interruptions too: they must not consume ordinary attempts, and so are parser sandbox
 *   failures (SandboxInfrastructureError, real-Modal F5).
 * - cancelled: Temporal asked this activity to stop (run cancel). Rethrown as is.
 * - throttled: provider 429/5xx that outlasted in-process retries.
 * - hung: a command or stage exceeded its wall-clock or progress budget.
 *   Non-retryable; the run dead-letters at once (HUNG_WORK_MARKER).
 * - teardown: a command's teardown could not be verified (CommandTeardownError),
 *   so its processes may still run here. Non-retryable, and checked before
 *   interruption: the same input could defeat teardown on the next worker too,
 *   and this worker quarantines itself (sandbox/teardown-breaker.ts).
 * - ordinary: everything else; non-retryable once the stage has recorded
 *   STAGE_ORDINARY_ATTEMPTS ordinary failures.
 */

import { ApplicationFailure, CancelledFailure } from "@temporalio/common";

import { findHungWorkError } from "../lib/hung-work.js";
import { findProviderRetryableError } from "../lib/provider-retry.js";
import { isTransientDatabaseError, isTransientNetworkError } from "../lib/transient-errors.js";
import { isWorkerShuttingDown } from "../lib/worker-lifecycle.js";
import { findCommandTeardownError, findWorkerQuarantinedError } from "../sandbox/teardown-breaker.js";
import { findOcrInfrastructureError } from "../ocr/infrastructure-error.js";
import { findSandboxInfrastructureError } from "../sandbox/types.js";

export type ActivityErrorClass = "interruption" | "cancelled" | "throttled" | "hung" | "teardown" | "ordinary";

/** Temporal ApplicationFailure type for infrastructure interruptions. */
export const WORKER_INTERRUPTED = "WorkerInterrupted";
/** Temporal ApplicationFailure type for hung work (non-retryable). */
export const HUNG_WORK_TIMEOUT = "HungWorkTimeout";
/** Temporal ApplicationFailure type for a command whose teardown could not be verified (non-retryable). */
export const COMMAND_TEARDOWN_UNVERIFIED = "CommandTeardownUnverified";
/** Retry quickly: the interrupted work resumes from checkpoints on another worker. */
export const INTERRUPTION_RETRY_DELAY_MS = 2_000;

const SHUTDOWN_MESSAGES = ["WORKER_SHUTDOWN", "Worker is shutting down", "activity did not complete in time"];

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : typeof value === "string" ? value : "";
}

export function isShutdownMessage(message: string): boolean {
  return SHUTDOWN_MESSAGES.some((needle) => message === needle || message.includes(needle));
}

export function classifyActivityError(
  error: unknown,
  context: { signal?: AbortSignal; shuttingDown?: () => boolean } = {},
): ActivityErrorClass {
  const reason: unknown = context.signal?.aborted ? context.signal.reason : undefined;
  if (findCommandTeardownError(error)) return "teardown";
  // A quarantined worker refusing a command: the work runs on another worker.
  if (findWorkerQuarantinedError(error)) return "interruption";
  const shuttingDown = (context.shuttingDown ?? isWorkerShuttingDown)();
  if (shuttingDown || isShutdownMessage(messageOf(reason)) || isShutdownMessage(messageOf(error))) return "interruption";
  if (reason instanceof CancelledFailure || error instanceof CancelledFailure) return "cancelled";
  if (findHungWorkError(error)) return "hung";
  if (findProviderRetryableError(error)) return "throttled";
  // A dropped socket or restarted database is the infrastructure failing, not the document:
  // retry without spending an ordinary attempt (Temporal's maximumAttempts still bounds it).
  if (isTransientNetworkError(error, { includeTimeouts: false })) return "interruption";
  // So is a database statement timeout or a charge check that could not decide: re-authorized from durable state on retry
  // (real-Modal finding F6: a 57014 during re-authorization had failed the document as an ordinary error).
  if (isTransientDatabaseError(error)) return "interruption";
  // The parser sandbox failed (a VM that could not be created or hardened, a leftover kill that did not verify, a control
  // deadline, a transport error): the stage retries on a fresh VM without a failure checkpoint, so no document is failed
  // first (real-Modal F5). Exhausted retries fail the run, which fails its unfinished documents (store.failRun). A
  // document's own staging violation (SandboxOutputError) is not infrastructure and stays a document failure.
  // An ordinary stage failure marks every processing sibling failed before the retry can resume it.
  if (findOcrInfrastructureError(error)) return "interruption";
  if (findSandboxInfrastructureError(error)) return "interruption";
  return "ordinary";
}

function asApplicationFailure(error: unknown, type: string, nonRetryable: boolean, extra: { nextRetryDelay?: number; details?: unknown[] } = {}): ApplicationFailure {
  const message = error instanceof Error ? error.message : String(error);
  return ApplicationFailure.create({
    type,
    message,
    nonRetryable,
    ...(extra.nextRetryDelay !== undefined ? { nextRetryDelay: extra.nextRetryDelay } : {}),
    ...(extra.details ? { details: extra.details } : {}),
    cause: error instanceof Error ? error : undefined,
  });
}

/**
 * Infrastructure interruption: retryable, never an ordinary attempt. Work leaving a worker (shutdown, quarantine, a
 * dropped connection) retries after a short fixed delay, since another worker can take it at once. An OCR outage is not
 * cured by moving: it keeps the activity's own retry policy, whose backoff gives the outage minutes, not seconds, to pass.
 */
export function interruptionFailure(error: unknown, context: { shuttingDown?: () => boolean } = {}): ApplicationFailure {
  const outage = findOcrInfrastructureError(error) !== null
    && !findWorkerQuarantinedError(error)
    && !(context.shuttingDown ?? isWorkerShuttingDown)();
  return asApplicationFailure(error, WORKER_INTERRUPTED, false, outage ? {} : { nextRetryDelay: INTERRUPTION_RETRY_DELAY_MS });
}

/** A command whose processes may outlive it: final, never retried on another worker. */
export function teardownFailure(error: unknown): ApplicationFailure {
  return asApplicationFailure(findCommandTeardownError(error) ?? error, COMMAND_TEARDOWN_UNVERIFIED, true);
}

/** Hung work: one timeout is final. */
export function hungWorkFailure(error: unknown): ApplicationFailure {
  const hung = findHungWorkError(error) ?? error;
  return asApplicationFailure(hung, HUNG_WORK_TIMEOUT, true);
}
