import { addActiveSpanEvent, recordAiCallRetryTelemetry, recordAiRetriedCallTelemetry, setActiveSpanAttributes } from "./telemetry.js";

/**
 * Retries of AI SDK model calls, made visible.
 *
 * The AI SDK retries a failed call on its own (`maxRetries`, default 2) and reports none of it: the extra requests,
 * their wait and their status never reach a log, a metric or the usage row. Callers pass `maxRetries: 0` to the SDK and
 * wrap the call in `withObservedAiRetries`, which applies the SDK's policy: an `APICallError` the SDK marks retryable
 * (408, 409, 429 or 5xx, a dropped connection, or a retryable error frame in a stream), backoff of 2 s then 4 s, and a
 * `retry-after-ms` or `retry-after` header under 60 s when the error carries one. Each retry is counted:
 * `docslurp.ai.call_retries{provider, operation, status}`, an `[ai-retry]` log line, an `ai.retry` event and
 * `docslurp.ai.attempts` on the active span, and `attempts` in the result for the usage row; a retried call that ends
 * counts once on `docslurp.ai.retried_calls{provider, operation, outcome}`.
 *
 * Most retried failures are HTTP errors, which hosted providers do not bill. A stream that started before it failed
 * was billed: the caller prices and records that attempt itself (the hosted chat answer path does).
 */
export interface ObservedAiRetryOptions {
  provider: string;
  /** A bounded call label (`worker.text.summary`, `api.chat.documents`), never a prompt or id. */
  operation: string;
  /** The model asked for, for the log line only (never a metric label). */
  model?: string;
  signal?: AbortSignal;
  /** Retries after the first attempt. Default `AI_CALL_MAX_RETRIES`, else 2 (the AI SDK default). */
  maxRetries?: number;
  /** Retry this failure? Default: `retryableAiCallStatus(error) !== undefined`. Streams pass false once output was sent. */
  retryable?: (error: unknown, attempt: number) => boolean;
  /** Called after a failed attempt that will be retried, before the wait. */
  onRetry?: (info: AiCallRetry) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface AiCallRetry {
  /** 1-based number of the attempt that failed. */
  attempt: number;
  /** HTTP status of the failed attempt; null for a dropped connection. */
  status: number | null;
  delayMs: number;
}

export interface ObservedAiResult<T> {
  value: T;
  /** Requests sent, the successful one included. */
  attempts: number;
  retries: AiCallRetry[];
}

const INITIAL_DELAY_MS = 2_000;
const BACKOFF_FACTOR = 2;

/**
 * The status of an AI SDK error the SDK itself would retry (`APICallError` with `isRetryable`), searched through
 * `cause` and a `RetryError`'s `lastError`: a number, null for a dropped connection, undefined when not retryable.
 */
export function retryableAiCallStatus(error: unknown): number | null | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; current && typeof current === "object" && depth < 8 && !seen.has(current); depth += 1) {
    seen.add(current);
    const candidate = current as { name?: unknown; isRetryable?: unknown; statusCode?: unknown; cause?: unknown; lastError?: unknown };
    if (candidate.name === "AbortError" || candidate.name === "TimeoutError" || candidate.name === "ResponseAborted") return undefined;
    if (candidate.isRetryable === true) return typeof candidate.statusCode === "number" ? candidate.statusCode : null;
    current = candidate.lastError ?? candidate.cause;
  }
  return undefined;
}

/**
 * The wait before retry `attempt` (0-based), as the AI SDK computes it: `retry-after-ms`, else `retry-after` (seconds
 * or an HTTP date), from the error's response headers when it is between 0 and 60 s (or below the backoff), else the
 * exponential backoff.
 */
export function aiRetryDelayMs(error: unknown, attempt: number): number {
  const backoff = INITIAL_DELAY_MS * BACKOFF_FACTOR ** attempt;
  const headers = responseHeadersOf(error);
  if (!headers) return backoff;
  let ms: number | undefined;
  const retryAfterMs = headers["retry-after-ms"];
  if (retryAfterMs) { const parsed = parseFloat(retryAfterMs); if (!Number.isNaN(parsed)) ms = parsed; }
  const retryAfter = headers["retry-after"];
  if (retryAfter && ms === undefined) {
    const seconds = parseFloat(retryAfter);
    ms = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1_000;
  }
  return ms !== undefined && !Number.isNaN(ms) && ms >= 0 && (ms < 60_000 || ms < backoff) ? ms : backoff;
}

function responseHeadersOf(error: unknown): Record<string, string> | undefined {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 8; depth += 1) {
    const candidate = current as { responseHeaders?: unknown; cause?: unknown; lastError?: unknown };
    if (candidate.responseHeaders && typeof candidate.responseHeaders === "object") {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(candidate.responseHeaders as Record<string, unknown>)) if (typeof value === "string") headers[key.toLowerCase()] = value;
      return headers;
    }
    current = candidate.lastError ?? candidate.cause;
  }
  return undefined;
}

function defaultMaxRetries(): number {
  const value = Number(process.env.AI_CALL_MAX_RETRIES);
  return Number.isInteger(value) && value >= 0 ? value : 2;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Run `call(attempt)` (0-based), retrying as the AI SDK would, and count each retry. See the module comment. */
export async function withObservedAiRetries<T>(options: ObservedAiRetryOptions, call: (attempt: number) => Promise<T>): Promise<ObservedAiResult<T>> {
  const maxRetries = options.maxRetries ?? defaultMaxRetries();
  const sleep = options.sleep ?? abortableSleep;
  const retries: AiCallRetry[] = [];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const value = await call(attempt);
      if (retries.length > 0) {
        setActiveSpanAttributes({ "docslurp.ai.attempts": attempt + 1 });
        recordAiRetriedCallTelemetry({ provider: options.provider, operation: options.operation, outcome: "succeeded" });
      }
      return { value, attempts: attempt + 1, retries };
    } catch (error) {
      const status = retryableAiCallStatus(error);
      const retry = attempt < maxRetries && !options.signal?.aborted && status !== undefined
        && (options.retryable ? options.retryable(error, attempt) : true);
      if (!retry) {
        if (retries.length > 0) {
          setActiveSpanAttributes({ "docslurp.ai.attempts": attempt + 1 });
          recordAiRetriedCallTelemetry({ provider: options.provider, operation: options.operation, outcome: "failed" });
          attachAttempts(error, attempt + 1, retries);
        }
        throw error;
      }
      const info: AiCallRetry = { attempt: attempt + 1, status: status ?? null, delayMs: aiRetryDelayMs(error, attempt) };
      retries.push(info);
      recordAiCallRetryTelemetry({ provider: options.provider, operation: options.operation, status: info.status });
      addActiveSpanEvent("ai.retry", { "docslurp.ai.attempt": info.attempt, "http.response.status_code": info.status ?? undefined,
        "error.type": info.status === null ? "network" : String(info.status), "docslurp.ai.retry_delay_ms": info.delayMs });
      console.warn(`[ai-retry] provider=${options.provider} operation=${options.operation}${options.model ? ` model=${options.model}` : ""} attempt=${info.attempt} status=${info.status ?? "network"} delay_ms=${info.delayMs}`);
      options.onRetry?.(info);
      await sleep(info.delayMs, options.signal);
    }
  }
}

const FAILED_ATTEMPTS = new WeakMap<object, { attempts: number; retries: AiCallRetry[] }>();

function attachAttempts(error: unknown, attempts: number, retries: AiCallRetry[]): void {
  if (error !== null && typeof error === "object") FAILED_ATTEMPTS.set(error, { attempts, retries: [...retries] });
}

/** Requests a call that finally failed had sent (retries included); 1 when it was not retried. */
export function failedAiCallAttempts(error: unknown): number {
  return error !== null && typeof error === "object" ? FAILED_ATTEMPTS.get(error)?.attempts ?? 1 : 1;
}

/** The usage metadata for a call's attempts: `{attempts, retriedStatuses}` when it was retried, else nothing. */
export function aiAttemptMetadata(result: Pick<ObservedAiResult<unknown>, "attempts" | "retries">): Record<string, unknown> {
  return result.retries.length === 0 ? {} : { attempts: result.attempts, retriedStatuses: result.retries.map((retry) => retry.status ?? "network") };
}
