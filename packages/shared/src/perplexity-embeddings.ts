import { validateHostedEmbeddingVector } from "./embedding.js";
import { noRedirectFetch } from "./model-endpoints.js";

const models = new Map([["pplx-embed-v1-0.6b", 1024], ["pplx-embed-v1-4b", 2560]]);

/**
 * Why a native embedding request failed, as a fixed vocabulary: the only failure text that reaches logs. Provider
 * response bodies, input text and exception messages never do.
 */
export type NativeEmbeddingFailureCode =
  | "input-rejected" | "transport" | "timeout" | "invalid-response" | "http-error"
  | "usage-missing" | "invalid-vectors" | "breaker-open";

/**
 * A failure of the native transport itself (the request, the response or its vectors), as opposed to a failure of the
 * caller's own usage settlement. Only this type fails over to OpenRouter: an error thrown by `onUsage` (a database
 * failure, a reached cost cap) is the caller's and propagates without a second paid call. The message is fixed per
 * code and the error never carries a cause or response text.
 */
export class NativeEmbeddingError extends Error {
  readonly code: NativeEmbeddingFailureCode;
  readonly statusCode?: number;
  /** An allowlisted provider request id (`[A-Za-z0-9._-]{1,64}`), for support lookups. */
  readonly requestId?: string;
  isRetryable?: boolean;
  responseHeaders?: Record<string, string>;
  /** Whether the failure says the native host is unhealthy (counts toward the breaker). */
  readonly countsTowardBreaker: boolean;

  constructor(code: NativeEmbeddingFailureCode, message: string, detail: { statusCode?: number; requestId?: string; isRetryable?: boolean; responseHeaders?: Record<string, string> } = {}) {
    super(message);
    this.name = "NativeEmbeddingError";
    this.code = code;
    this.statusCode = detail.statusCode;
    this.requestId = detail.requestId;
    if (detail.isRetryable !== undefined) this.isRetryable = detail.isRetryable;
    if (detail.responseHeaders) this.responseHeaders = detail.responseHeaders;
    this.countsTowardBreaker = code !== "input-rejected" && code !== "breaker-open"
      && !(code === "http-error" && detail.statusCode !== undefined && isInputStatus(detail.statusCode));
  }
}

/** A 4xx that blames the request (bad input, unknown route), not the host: 401, 402, 403, 408 and 429 still do. */
function isInputStatus(status: number): boolean {
  return status >= 400 && status < 500 && ![401, 402, 403, 408, 429].includes(status);
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function requestIdFrom(response: Response): string | undefined {
  for (const name of ["x-request-id", "request-id", "cf-ray"]) {
    const value = response.headers.get(name)?.trim();
    if (value && REQUEST_ID_PATTERN.test(value)) return value;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectedInput(message: string): NativeEmbeddingError {
  return new NativeEmbeddingError("input-rejected", message);
}

/** Native endpoint returns signed INT8 vectors. Usage must settle before vector validation. */
export async function embedPerplexity(args: {
  model: string;
  dimensions?: number;
  apiKey: string;
  values: string[];
  normalize?: boolean;
  /** The caller's signal: its abort is rethrown as is and never counts as a native failure. */
  signal?: AbortSignal;
  /** Native-only deadline inside the caller's budget; expiry is a `timeout` failure (the caller's signal is untouched). */
  timeoutMs?: number;
  onUsage: (tokens: number) => void | Promise<void>;
  fetch?: typeof globalThis.fetch;
}): Promise<{ embeddings: number[][]; usage: { tokens: number } }> {
  const dimensions = models.get(args.model);
  if (!dimensions) throw rejectedInput("Unregistered native Perplexity embedding model");
  if (args.dimensions !== undefined && args.dimensions !== dimensions) throw rejectedInput("Native Perplexity embedding dimensions do not match the registered model");
  if (!args.apiKey) throw rejectedInput("PERPLEXITY_API_KEY is required for native Perplexity embeddings");
  const encoder = new TextEncoder();
  if (!args.values.length || args.values.length > 128 || args.values.some(value => !value.trim())
    || args.values.reduce((sum, value) => sum + encoder.encode(value).length + 8, 0) > 120_000) {
    throw rejectedInput("Native Perplexity embedding inputs exceed the request budget");
  }
  const deadline = args.timeoutMs !== undefined ? AbortSignal.timeout(args.timeoutMs) : undefined;
  const signal = deadline && args.signal ? AbortSignal.any([args.signal, deadline]) : deadline ?? args.signal;
  const timedOut = () => new NativeEmbeddingError("timeout", "Native Perplexity embedding request timed out", { isRetryable: true });
  let response: Response;
  try {
    // Carries the key: never follows a redirect.
    response = await noRedirectFetch(args.fetch ?? globalThis.fetch)("https://api.perplexity.ai/v1/embeddings", {
      method: "POST",
      headers: { Authorization: `Bearer ${args.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: args.model, input: args.values, encoding_format: "base64_int8" }),
      signal,
    });
  } catch (cause) {
    if (args.signal?.aborted) throw cause;
    if (deadline?.aborted) throw timedOut();
    throw new NativeEmbeddingError("transport", "Native Perplexity embedding transport failed", { isRetryable: true });
  }
  const requestId = requestIdFrom(response);
  const retryAfter = { "retry-after": response.headers.get("retry-after") ?? "" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch (error) {
    if (args.signal?.aborted) throw error;
    if (deadline?.aborted) throw timedOut();
    // Neither the body nor the parser's message (which quotes it) is kept: the error has a fixed message and no cause.
    throw new NativeEmbeddingError("invalid-response", "Native Perplexity embedding response could not be decoded", {
      statusCode: response.status, requestId, responseHeaders: retryAfter,
      isRetryable: response.ok || response.status === 429 || response.status >= 500,
    });
  }
  // Valid JSON is not a valid response: `null`, a scalar or an array root has nothing to read. On an HTTP error it is still
  // that error (below); on a success it is a typed failure, never a TypeError that skips failover and the breaker.
  const body = isRecord(parsed) ? parsed : undefined;
  if (!body && response.ok) {
    throw new NativeEmbeddingError("invalid-response", "Native Perplexity embedding response was not a JSON object", {
      statusCode: response.status, requestId, responseHeaders: retryAfter, isRetryable: true,
    });
  }
  const usage = isRecord(body?.usage) ? body.usage : undefined;
  const tokens = usage?.prompt_tokens ?? usage?.input_tokens;
  // Receipt first: usage is settled before the status or the vectors are judged, and a settlement failure is the caller's
  // own error (not a NativeEmbeddingError), so it never triggers a second provider call. It stays outside every
  // classification below: only the response's own shape is judged after it.
  if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0) await args.onUsage(tokens);
  if (!response.ok) {
    throw new NativeEmbeddingError("http-error", `Native Perplexity embedding request failed (HTTP ${response.status})`, {
      statusCode: response.status, requestId, responseHeaders: retryAfter,
    });
  }
  if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || !(tokens > 0)) {
    throw new NativeEmbeddingError("usage-missing", "Native Perplexity embedding response omitted actual usage", { requestId });
  }
  const invalidVectors = (message: string) => new NativeEmbeddingError("invalid-vectors", message, { requestId });
  const data = body?.data;
  if (!Array.isArray(data) || data.length !== args.values.length) throw invalidVectors("Native Perplexity embedding response omitted vectors");
  // Every item is checked structurally before any is dereferenced (a `null` item must not reach the sort or the mapper).
  const items: Array<{ index: number; embedding: string }> = [];
  for (const item of data) {
    if (!isRecord(item) || typeof item.index !== "number" || !Number.isSafeInteger(item.index) || typeof item.embedding !== "string"
      || item.embedding.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(item.embedding)) {
      throw invalidVectors("Native Perplexity embedding returned invalid encoded vectors");
    }
    items.push({ index: item.index, embedding: item.embedding });
  }
  const embeddings = items.sort((a, b) => a.index - b.index).map((item, index) => {
    if (item.index !== index) throw invalidVectors("Native Perplexity embedding returned invalid encoded vectors");
    const decoded = atob(item.embedding);
    const vector = Array.from(decoded, character => {
      const byte = character.charCodeAt(0);
      return byte > 127 ? byte - 256 : byte;
    });
    try {
      return validateHostedEmbeddingVector(vector, dimensions, args.normalize);
    } catch {
      throw invalidVectors("Native Perplexity embedding returned invalid encoded vectors");
    }
  });
  return { embeddings, usage: { tokens } };
}

// Native transport for OpenRouter-routed Perplexity embeddings -------------------------------------------------------
//
// `llm://openrouter/perplexity/pplx-embed-v1-*` and `llm://perplexity/pplx-embed-v1-*` name one model. The native
// endpoint returns signed INT8 vectors, and OpenRouter relays them divided by 128. Normalization gives both
// transports the same scale, so existing indexes and stored model routes stay valid. With the native key set,
// the adapter tries the native endpoint first and falls back to OpenRouter on a native transport failure.

const OPENROUTER_TO_NATIVE_MODEL = new Map([
  ["perplexity/pplx-embed-v1-0.6b", "pplx-embed-v1-0.6b"],
  ["perplexity/pplx-embed-v1-4b", "pplx-embed-v1-4b"],
]);

type NativeEmbeddingEnv = Partial<Record<"PERPLEXITY_API_KEY" | "PERPLEXITYAI_API_KEY" | "DOCSLURP_EMBEDDING_NATIVE_PERPLEXITY", string | undefined>>;

/** Native failures in a row that pause the native transport, and how long it stays paused. */
export const NATIVE_EMBEDDING_FAILURE_LIMIT = 3;
export const NATIVE_EMBEDDING_PAUSE_MS = 60_000;
/** Native deadline when OpenRouter can answer instead; a hung native host costs this much, not the caller's whole budget. */
export const NATIVE_EMBEDDING_REQUEST_TIMEOUT_MS = 30_000;
/**
 * Breaker state. `pausedUntil > 0` means the breaker has opened; once that time passes it is half open and admits one
 * recovery probe at a time (`probing`): the probe's success closes it, its failure reopens it for a full pause.
 * `generation` changes whenever the breaker opens, admits a probe, closes or is reset. Every admission carries the
 * generation it was admitted in, and a completion from an older generation is ignored: a request that was already in
 * flight when the breaker opened can neither close it (late success) nor count toward or reopen a later window (late failure).
 */
const nativeBreaker = { failures: 0, pausedUntil: 0, probing: false, generation: 0 };

/** Test hook: clears the native transport's failure count and pause. */
export function resetNativeEmbeddingBreaker(): void {
  nativeBreaker.failures = 0;
  nativeBreaker.pausedUntil = 0;
  nativeBreaker.probing = false;
  nativeBreaker.generation += 1;
}

/** Whether the native transport is inside a pause. A probe in flight does not count: the breaker is half open. */
export function nativeEmbeddingBreakerOpen(now: number = Date.now()): boolean {
  return now < nativeBreaker.pausedUntil;
}

/**
 * The native endpoint model and key that should serve an OpenRouter-routed Perplexity embedding, or null to use the
 * route as stored: another route or model, `DOCSLURP_EMBEDDING_NATIVE_PERPLEXITY=off`, no native key, or the native
 * transport paused after repeated failures.
 */
export function nativePerplexityTransportFor(
  route: { provider: string; model: string; normalize?: boolean },
  env: NativeEmbeddingEnv = process.env,
  now: number = Date.now(),
): { model: string; apiKey: string } | null {
  if (route.provider !== "openrouter") return null;
  // OpenRouter's unnormalized floats are the integers over 128; the native adapter returns the integers: only normalized vectors are interchangeable.
  if (route.normalize === false) return null;
  const model = OPENROUTER_TO_NATIVE_MODEL.get(route.model);
  if (!model) return null;
  if (/^(0|false|off|no)$/i.test(env.DOCSLURP_EMBEDDING_NATIVE_PERPLEXITY?.trim() ?? "")) return null;
  const apiKey = env.PERPLEXITY_API_KEY?.trim() || env.PERPLEXITYAI_API_KEY?.trim();
  if (!apiKey) return null;
  if (nativeEmbeddingBreakerOpen(now)) return null;
  return { model, apiKey };
}

type NativeAdmission = { admitted: boolean; probe: boolean; generation: number };

/** Admission for one native attempt: false while paused, and for every caller but one while a probe is in flight. */
function admitNative(now: number): NativeAdmission {
  if (nativeBreaker.pausedUntil === 0) return { admitted: true, probe: false, generation: nativeBreaker.generation };
  if (now < nativeBreaker.pausedUntil || nativeBreaker.probing) return { admitted: false, probe: false, generation: nativeBreaker.generation };
  // The half-open generation: the completions of everything admitted before it are stale.
  nativeBreaker.probing = true;
  nativeBreaker.generation += 1;
  return { admitted: true, probe: true, generation: nativeBreaker.generation };
}

/** A native attempt succeeded: only a completion from the current generation closes the breaker (a probe) or resets the count. */
function settleNativeSuccess(admission: NativeAdmission): void {
  if (admission.generation !== nativeBreaker.generation) return;
  nativeBreaker.failures = 0;
  if (admission.probe) {
    nativeBreaker.pausedUntil = 0;
    nativeBreaker.probing = false;
    nativeBreaker.generation += 1;
  }
}

/** A native attempt failed with a typed error; returns whether it opened the breaker. A stale completion changes nothing. */
function settleNativeFailure(admission: NativeAdmission, error: NativeEmbeddingError, now: number): boolean {
  if (admission.generation !== nativeBreaker.generation) return false;
  let opened = false;
  if (error.countsTowardBreaker) {
    nativeBreaker.failures += 1;
    if (admission.probe || nativeBreaker.failures >= NATIVE_EMBEDDING_FAILURE_LIMIT) {
      nativeBreaker.pausedUntil = now + NATIVE_EMBEDDING_PAUSE_MS;
      nativeBreaker.failures = 0;
      nativeBreaker.generation += 1;
      opened = true;
    }
  }
  if (admission.probe) nativeBreaker.probing = false;
  return opened;
}

/**
 * Runs `native`; when it fails with a `NativeEmbeddingError`, logs and runs `fallback` (the same request through
 * OpenRouter). Only that type fails over: a caller abort or any other error (a failed usage journal write, a cost cap)
 * is rethrown with no second provider call. The failure line carries the model, a fixed failure code, an HTTP status and
 * an allowlisted request id, never the input, the response body or an error message. After
 * `NATIVE_EMBEDDING_FAILURE_LIMIT` host-health failures in a row the native transport is skipped for
 * `NATIVE_EMBEDDING_PAUSE_MS`; afterwards one probe request tests it while everything else keeps using the fallback.
 */
export async function withNativeEmbeddingFailover<T>(args: {
  model: string;
  signal?: AbortSignal;
  native: () => Promise<T>;
  fallback: () => Promise<T>;
  now?: () => number;
}): Promise<{ value: T; served: "native" | "fallback" }> {
  const clock = args.now ?? Date.now;
  const admission = admitNative(clock());
  if (!admission.admitted) return { value: await args.fallback(), served: "fallback" };
  try {
    const value = await args.native();
    settleNativeSuccess(admission);
    return { value, served: "native" };
  } catch (error) {
    // Anything that is not a native transport failure says nothing about the host: leave the breaker as it was (a probe
    // that ended this way releases its slot so the next caller probes).
    if (!(error instanceof NativeEmbeddingError) || args.signal?.aborted) {
      if (admission.probe && admission.generation === nativeBreaker.generation) nativeBreaker.probing = false;
      throw error;
    }
    const paused = settleNativeFailure(admission, error, clock());
    console.warn(`[embedding-failover] from=perplexity to=openrouter model=${args.model} code=${error.code}`
      + `${error.statusCode !== undefined ? ` status=${error.statusCode}` : ""}${error.requestId ? ` request_id=${error.requestId}` : ""}`
      + `${paused ? ` native_paused_ms=${NATIVE_EMBEDDING_PAUSE_MS}` : ""}`);
    return { value: await args.fallback(), served: "fallback" };
  }
}
