/**
 * Guarded hosted vision completion: streams the response, aborts degenerate
 * output early (repetition loops, whitespace padding) and retries once on a
 * different route when the output is degenerate, refused, truncated or the
 * provider returned an error body.
 *
 * Usage is accounted per attempt (`[vision-attempt] ...`, deliberately not an
 * `[ai-usage]` line) and summed into the returned totals, so a discarded attempt
 * is still billed honestly; the caller logs the single `[ai-usage]` total.
 */
import { applyOpenRouterProviderPolicy, CHINA_PROVIDER_SLUGS, currentOpenRouterProviderPolicy, readPromptCacheTokens, readProviderCharge, resolveOpenRouterUsage } from "@docslurp/shared";

import { fetchWithProviderRetry, isRoutingExclusion, ProviderRoutingExclusionError } from "../lib/provider-retry.js";
import type { ProviderRateLease } from "../lib/provider-rate-limit.js";
import type { VisionRequestGate } from "../lib/vision-attempt-guard.js";

export type DegenerateReason = "repeated-pattern" | "low-diversity" | "whitespace-run" | "leader-run";
export interface DegenerateSignal {
  reason: DegenerateReason;
  /** Characters of output received when the detector fired. */
  atChars: number;
}

// --- degeneration detector -------------------------------------------------

/** Trailing whitespace / `&nbsp;` run that no real page produces. */
const WHITESPACE_RUN_CHARS = 1_500;
/** Trailing leader characters (`. `, `·`, `…`, `-`, `_`) with no word or number; real leaders stay under ~120. */
const LEADER_RUN_CHARS = 250;
/** Periods up to this length use the tighter span threshold (`| | |`, `&nbsp;`, one Hebrew word). */
const SHORT_PERIOD_MAX = 12;
const SHORT_PERIOD_SPAN = 1_500;
const LONG_PERIOD_MAX = 240;
/** Dot leaders, rules and repeated table rows stay far below this; observed loops run to tens of thousands. */
const LONG_PERIOD_SPAN = 4_000;
const DIVERSITY_WINDOW = 2_000;
const DIVERSITY_MIN_TOKENS = 150;
const DIVERSITY_MAX_RATIO = 0.05;
const CHECK_EVERY_CHARS = 256;
const TAIL_CHARS = 6_000;

function trailingWhitespaceRun(tail: string): number {
  let i = tail.length;
  while (i > 0) {
    const code = tail.charCodeAt(i - 1);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 0xa0) {
      i -= 1;
    } else if (tail.startsWith("&nbsp;", i - 6) && i >= 6) {
      i -= 6;
    } else {
      break;
    }
  }
  return tail.length - i;
}

function trailingLeaderRun(tail: string): number {
  let i = tail.length;
  while (i > 0 && /[.·…_\-\s\u00a0]/.test(tail[i - 1]!)) i -= 1;
  return tail.length - i;
}

/** Length of the tail that repeats with period p (compares each char with the one p earlier). */
function periodicSpan(tail: string, p: number): number {
  let i = tail.length - 1;
  while (i - p >= 0 && tail.charCodeAt(i) === tail.charCodeAt(i - p)) i -= 1;
  return tail.length - 1 - i + p;
}

/** Inspects the end of `text`; returns a signal when it looks like a generation loop. */
export function detectDegeneration(text: string): DegenerateSignal | null {
  const tail = text.length > TAIL_CHARS ? text.slice(-TAIL_CHARS) : text;
  const atChars = text.length;

  if (trailingWhitespaceRun(tail) >= WHITESPACE_RUN_CHARS) return { reason: "whitespace-run", atChars };

  if (trailingLeaderRun(tail) >= LEADER_RUN_CHARS) return { reason: "leader-run", atChars };

  for (let p = 1; p <= LONG_PERIOD_MAX; p++) {
    const need = p <= SHORT_PERIOD_MAX ? SHORT_PERIOD_SPAN : LONG_PERIOD_SPAN;
    if (tail.length < need) break;
    if (periodicSpan(tail, p) >= need) return { reason: "repeated-pattern", atChars };
  }

  if (tail.length >= DIVERSITY_WINDOW) {
    const window = tail.slice(-DIVERSITY_WINDOW);
    const tokens = window.split(/\s+/).filter(Boolean);
    if (tokens.length >= DIVERSITY_MIN_TOKENS && new Set(tokens).size / tokens.length < DIVERSITY_MAX_RATIO) {
      // Dense tables reuse a small vocabulary too, but their rows differ; loops repeat lines or are one long line.
      const lines = window.split("\n").filter((line) => line.trim());
      if (lines.length < 20 || new Set(lines).size / lines.length < 0.3) return { reason: "low-diversity", atChars };
    }
  }
  return null;
}

/** Incremental wrapper: runs the (tail-bounded) check every few hundred characters. */
export function createDegenerationDetector() {
  let text = "";
  let checkedAt = 0;
  return {
    push(delta: string): DegenerateSignal | null {
      text += delta;
      if (text.length - checkedAt < CHECK_EVERY_CHARS) return null;
      checkedAt = text.length;
      return detectDegeneration(text);
    },
  };
}

// --- SSE -------------------------------------------------------------------

/** Yields the `data:` payload of each SSE event (comments and `[DONE]` skipped). */
export async function* readSseData(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const drain = function* (final: boolean) {
    let index: number;
    while ((index = buffer.search(/\r?\n\r?\n/)) >= 0 || (final && buffer.trim())) {
      const raw = index >= 0 ? buffer.slice(0, index) : buffer;
      buffer = index >= 0 ? buffer.slice(index).replace(/^\r?\n\r?\n/, "") : "";
      const data = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
      if (data && data.trim() !== "[DONE]") yield data;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    yield* drain(false);
  }
  buffer += decoder.decode();
  yield* drain(true);
}

// --- attempt model ---------------------------------------------------------

interface ChatUsage { prompt_tokens?: number; completion_tokens?: number; cost?: number; [key: string]: unknown }
interface ChoiceError { code?: number | string; message?: string; metadata?: { error_type?: string } & Record<string, unknown> }

export interface VisionAttempt {
  text: string;
  finishReason: string | null;
  model: string | null;
  provider: string | null;
  usage: ChatUsage | null;
  receiptMetadata?: Record<string, unknown>;
  /** `choices[0].error` or a top-level `error` object. */
  error: ChoiceError | null;
  hadChoices: boolean;
  degenerate: DegenerateSignal | null;
  streamed: boolean;
  id: string | null;
}

export type RetryableOutcome = "degenerate" | "refusal" | "length" | "provider-error";

export function classifyAttempt(attempt: VisionAttempt, options: { rejectEmpty?: boolean } = {}): { kind: RetryableOutcome; detail: string } | null {
  if (attempt.degenerate) return { kind: "degenerate", detail: `${attempt.degenerate.reason} after ${attempt.degenerate.atChars} chars` };
  const message = attempt.error?.message ?? "";
  const refusal = attempt.finishReason === "content_filter"
    || attempt.error?.metadata?.error_type === "refusal"
    || /content[ -]?filter|blocked|refus/i.test(message);
  if (refusal) return { kind: "refusal", detail: "provider content filtered" };
  if (attempt.finishReason === "error" || attempt.error) {
    return { kind: "provider-error", detail: "provider returned an error body" };
  }
  if (attempt.finishReason === "length") return { kind: "length", detail: "finish_reason=length" };
  // An image read that came back with no text is a failed read (another host, then the fallback model, then OCR), never an
  // empty page billed as a success.
  if (options.rejectEmpty && !attempt.text.trim()) return { kind: "provider-error", detail: "empty output" };
  return null;
}

/** The body with its output cap replaced: `max_completion_tokens` when it sends that (OpenAI's own API), else `max_tokens`. */
export function withOutputCap(body: Record<string, unknown>, maxTokens: number): Record<string, unknown> {
  return "max_completion_tokens" in body ? { ...body, max_completion_tokens: maxTokens } : { ...body, max_tokens: maxTokens };
}

/** Merges `provider.ignore` into any existing provider preferences without dropping them. */
export function withIgnoredProvider(body: Record<string, unknown>, provider: string): Record<string, unknown> {
  const existing = (body.provider && typeof body.provider === "object" ? body.provider : {}) as Record<string, unknown>;
  const ignore = Array.isArray(existing.ignore) ? existing.ignore.map(String) : [];
  return { ...body, provider: { ...existing, ignore: [...new Set([...ignore, provider])] } };
}

export interface RetryRoute {
  order: string[];
  allow_fallbacks: boolean;
}

/** Provider names come back as display names ("Amazon Bedrock") while routing slugs are "amazon-bedrock/us-east-1". */
function providerKey(value: string): string {
  return value.toLowerCase().split("/")[0]!.replace(/[^a-z0-9]/g, "");
}

function sameProvider(a: string, b: string): boolean {
  const x = providerKey(a), y = providerKey(b);
  return Boolean(x) && x === y;
}

/**
 * Request body for the single alternate-route retry, or null when no other route exists.
 *
 * - A refusal or content filter with a profile-preferred retry route sends
 *   `provider: {order: <route minus the failing provider>, allow_fallbacks}` (replacing the first-attempt preferences).
 * - Otherwise the failing provider goes into `provider.ignore`, merged with existing preferences. When those
 *   preferences forbid fallbacks, the ignored provider is also dropped from `order`; if that exhausts the list
 *   there is no alternate route (null) and a repeat on the same route is only worth it for a transient provider error.
 */
export function alternateRouteBody(
  body: Record<string, unknown>,
  failingProvider: string | null,
  kind: RetryableOutcome,
  preferred?: RetryRoute,
): Record<string, unknown> | null {
  if (!failingProvider) return body;
  const existing = (body.provider && typeof body.provider === "object" ? body.provider : {}) as Record<string, unknown>;
  if (kind === "refusal" && preferred) {
    const order = preferred.order.filter((p) => !sameProvider(p, failingProvider));
    if (order.length > 0) {
      // The retry route replaces the first attempt's routing (its allowlist, sort and failure-based ignores); an org's
      // China-provider restriction and the price ceiling stay.
      const { ignore, only: _only, sort: _sort, ...rest } = existing;
      const kept = Array.isArray(ignore) ? ignore.filter((p) => (CHINA_PROVIDER_SLUGS as readonly unknown[]).includes(p)) : [];
      return { ...body, provider: { ...rest, order, allow_fallbacks: preferred.allow_fallbacks, ...(kept.length ? { ignore: kept } : {}) } };
    }
  }
  const ignored = withIgnoredProvider(body, failingProvider);
  if (existing.allow_fallbacks !== false || !Array.isArray(existing.order)) return ignored;
  const order = existing.order.map(String).filter((p) => !sameProvider(p, failingProvider));
  if (order.length === 0) return kind === "provider-error" ? body : null;
  return { ...ignored, provider: { ...(ignored.provider as Record<string, unknown>), order } };
}

/** A vision request the endpoint answered with an error status, before serving it (the message names only the status). */
export class VisionRequestStatusError extends Error {
  override readonly name = "VisionRequestStatusError";
  /**
   * The provider said the image was too large: a 413, or a 400 whose bounded body (the first 4 KiB, classified before it is
   * discarded) names the image's size (isImageSizeRefusalBody). Any other 400 is not a size refusal.
   */
  readonly imageSizeRefusal: boolean;
  constructor(readonly status: number, options: { imageSizeRefusal?: boolean } = {}) {
    super(`vision request failed: ${status}`);
    this.imageSizeRefusal = options.imageSizeRefusal ?? status === 413;
  }
}

/** The part of an error body that is read to classify a 400 (the rest is never read). */
export const VISION_ERROR_BODY_CLASSIFY_BYTES = 4_096;

/**
 * The part of an error body read for its receipt and classification; a longer body is cancelled unread past it, and its
 * accounting is uncertain (never classified as a size refusal, never handed back).
 */
export const VISION_ERROR_BODY_MAX_BYTES = 64 * 1024;

/**
 * Phrases that name the image's own size, dimensions or byte count as over a limit, and explicit image-size error codes.
 * Generic "too large" wording about a payload, a file or a request, and image errors about anything else (a URL, a
 * redirect, a format), are not size refusals: a smaller fit could not fix them.
 */
const IMAGE_SIZE_REFUSAL_PATTERNS: readonly RegExp[] = [
  /\bimage_(?:too_large|size_exceeded|dimensions_exceeded)\b/i,
  /\bimage(?: file| data)? (?:is )?too (?:large|big)\b/i,
  /\bimage(?: file| data)? (?:exceeds?|exceeded|is (?:larger|bigger) than)\b[^.]{0,40}?(?:\b(?:size|dimensions?|resolution|pixels|bytes)\b|\b\d+(?:\.\d+)? ?(?:[kmg]i?b|bytes|px)\b)/i,
  /\bimage(?:'s)? (?:size|dimensions?|resolution|width|height|bytes|pixels?|file size)\b[^.]{0,40}\b(?:exceeds?|exceeded|too (?:large|big)|larger than|greater than|over the|above the)\b/i,
  /\b(?:exceeds?|exceeded)\b[^.]{0,30}\b(?:max(?:imum)?|limit)\b[^.]{0,20}\bimage (?:size|dimensions?|resolution|bytes|pixels)\b/i,
  /\b(?:max(?:imum)?|limit)\b[^.]{0,10}\bimage (?:size|dimensions?|resolution|bytes|pixels)\b[^.]{0,30}\b(?:exceeds?|exceeded)\b/i,
];

/** True when a provider's error body (its first 4 KiB) says the request's image was too large (its size, bytes or dimensions). */
export function isImageSizeRefusalBody(body: string): boolean {
  const text = body.slice(0, VISION_ERROR_BODY_CLASSIFY_BYTES);
  return IMAGE_SIZE_REFUSAL_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * At most `limit` bytes of a response body as text, and whether more followed; the rest is cancelled unread. Each chunk is
 * cut to the bytes still wanted before it is kept, so a single large chunk is never retained whole.
 */
export async function readBoundedBody(response: Response, limit: number = VISION_ERROR_BODY_CLASSIFY_BYTES): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const room = limit - kept;
      if (value.byteLength > room) {
        if (room > 0) chunks.push(value.subarray(0, room));
        kept += Math.max(0, room);
        truncated = true;
        break;
      }
      chunks.push(value);
      kept += value.byteLength;
    }
  } catch {
    // An unreadable body: its accounting is uncertain.
    truncated = true;
  } finally {
    void reader.cancel().catch(() => {});
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

export class VisionOutputRejectedError extends Error {
  constructor(
    message: string,
    readonly attempts: AttemptSummary[],
    readonly inputTokens: number,
    readonly outputTokens: number,
    /** Provider-reported charge only (never an estimate), covering `chargedTokens`. */
    readonly costCents: number | undefined,
    readonly degenerate: DegenerateSignal | null = null,
    readonly chargedTokens?: TokenCounts,
  ) {
    super(message);
    this.name = "VisionOutputRejectedError";
  }
}

/** The rejection behind `error` (it may be wrapped as a `cause`), whose summed usage was billed but produced no page. */
export function findVisionOutputRejected(error: unknown): VisionOutputRejectedError | null {
  for (let cur: unknown = error, depth = 0; cur && depth < 8; depth += 1) {
    if (cur instanceof VisionOutputRejectedError) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

const acceptedAttemptErrors = new WeakSet<object>();
/** What an accepted stream delivered before it broke (text so far, usage if a usage chunk arrived). */
const partialAttempts = new WeakMap<object, VisionAttempt>();

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
}

/** Provider usage a failed (not rejected) vision call was still billed for. */
export interface VisionBilledUsage {
  costMetadata?: Record<string, unknown>;
  inputTokens: number;
  outputTokens: number;
  /**
   * Provider-reported charge for `chargedTokens` (all tokens when unset), never an estimate; the caller prices
   * every other token on the route that served it (lib/vision-pricing.ts `priceVisionServedUsage`).
   */
  costCents?: number;
  chargedTokens?: TokenCounts;
  /** Token counts came from the provider's usage, or were estimated (prompt estimate, streamed text). */
  usageSource?: "provider" | "estimated";
}

const billedUsage = new WeakMap<object, VisionBilledUsage>();

/** Record on `error` the usage a failed vision call was billed for (first annotation wins). */
export function attachVisionBilledUsage(error: unknown, usage: VisionBilledUsage): void {
  if (error && typeof error === "object" && !billedUsage.has(error)) billedUsage.set(error, usage);
}

/** Usage billed for the failed vision call behind `error` (it may be wrapped as a `cause`), or null. */
export function findVisionBilledUsage(error: unknown): VisionBilledUsage | null {
  for (let cur: unknown = error, depth = 0; cur && depth < 8; depth += 1) {
    if (typeof cur === "object" && billedUsage.has(cur)) return billedUsage.get(cur)!;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

const failedCallConfig = new WeakMap<object, Record<string, unknown>>();

/** Records the request settings of the vision call that raised `error`, for the usage row of a billed failure. */
export function attachVisionModelConfig(error: unknown, modelConfig: Record<string, unknown>): void {
  if (error && typeof error === "object" && !failedCallConfig.has(error)) failedCallConfig.set(error, modelConfig);
}

/** The request settings of the failed vision call behind `error` (it may be wrapped as a `cause`), or null. */
export function findVisionModelConfig(error: unknown): Record<string, unknown> | null {
  for (let cur: unknown = error, depth = 0; cur && depth < 8; depth += 1) {
    if (typeof cur === "object" && failedCallConfig.has(cur)) return failedCallConfig.get(cur)!;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

export interface AttemptSummary {
  generationId?: string | null;
  /** Prompt tokens of this attempt served from / written to the provider's prompt cache (included in inputTokens). */
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  costMetadata?: Record<string, unknown>;
  attempt: number;
  provider: string | null;
  model: string | null;
  streamed: boolean;
  /** `stream-failed`: the provider accepted a streaming request that broke before its first chunk. */
  outcome: RetryableOutcome | "ok" | "stream-failed";
  finishReason: string | null;
  inputTokens: number;
  outputTokens: number;
  /** Provider-reported charge only. */
  costCents?: number;
  usageSource: "provider" | "estimated";
}

class StreamStartError extends Error {}

/**
 * The endpoint refused the streaming request itself (400/404/405/415/422/501) before accepting it: a
 * capability answer, not a billed failure. Its request is handed back to the vision guard.
 */
class StreamUnsupportedError extends StreamStartError {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const STREAM_UNSUPPORTED_STATUSES: ReadonlySet<number> = new Set([400, 404, 405, 415, 422, 501]);
/**
 * Statuses that say the endpoint or method itself is unsupported. 400 and 422 are left out: they
 * usually describe the request (a bad image, a schema), so they never turn streaming off.
 */
const STREAM_MEMO_STATUSES: ReadonlySet<number> = new Set([404, 405, 415, 501]);
/** Refusals (each followed by a successful non-streaming retry) before streaming is turned off. */
const STREAM_MEMO_OBSERVATIONS = 2;
/** How long an endpoint stays non-streaming, and how far apart its two observations may be. */
const STREAM_MEMO_TTL_MS = 10 * 60_000;

/**
 * Endpoints (chat completions URL + model) whose streaming request was refused with a capability
 * status while the same request without streaming then succeeded, twice within the TTL: calls in this
 * process go straight to non-streaming until the TTL ends. Learned only from that pair, so a refusal
 * caused by the request itself never turns streaming off, and one stray answer cannot either.
 */
const streamingUnsupported = new Map<string, { observations: number; firstAt: number; disabledUntil: number }>();

function streamingKey(args: { url: string; model: string }): string {
  return `${args.url}\u0000${args.model}`;
}

function streamingDisabled(key: string, now = Date.now()): boolean {
  const entry = streamingUnsupported.get(key);
  return Boolean(entry && entry.disabledUntil > now);
}

/** Records one refused-then-served pair; true when it turns streaming off for this endpoint. */
function noteStreamingUnsupported(key: string, status: number, now = Date.now()): boolean {
  if (!STREAM_MEMO_STATUSES.has(status)) return false;
  const previous = streamingUnsupported.get(key);
  const entry = previous && now - previous.firstAt <= STREAM_MEMO_TTL_MS && previous.disabledUntil <= now
    ? { ...previous, observations: previous.observations + 1 }
    : { observations: 1, firstAt: now, disabledUntil: 0 };
  if (entry.observations >= STREAM_MEMO_OBSERVATIONS) entry.disabledUntil = now + STREAM_MEMO_TTL_MS;
  streamingUnsupported.set(key, entry);
  return entry.disabledUntil > now;
}

/** Test hook: forget which endpoints refused streaming. */
export function resetStreamingSupportForTest(): void {
  streamingUnsupported.clear();
}

function chatText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((item) => (typeof item === "string" ? item : typeof (item as { text?: unknown })?.text === "string" ? (item as { text: string }).text : "")).join("");
  }
  return "";
}

function blankAttempt(streamed: boolean): VisionAttempt {
  return { text: "", finishReason: null, model: null, provider: null, usage: null, error: null, hadChoices: false, degenerate: null, streamed, id: null };
}


/**
 * A short label the remote sends about itself (`provider`, `model`, `finish_reason`, a generation id): kept only when
 * it is 1-80 characters of letters, digits, spaces and `._:/()+-`, else null. These reach stored attempt summaries
 * and logs, so arbitrary response text never does.
 */
const REMOTE_LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,79}$/;
export function readRemoteLabel(value: unknown): string | null {
  return typeof value === "string" && REMOTE_LABEL.test(value) ? value : null;
}

/** OpenRouter sends `provider` as a name string on chunks; some gateways send `{ name }`. */
function readProviderName(value: unknown): string | null {
  return readRemoteLabel(value) ?? readRemoteLabel((value as { name?: unknown } | null)?.name);
}

async function consumeStream(response: Response, abort: () => void): Promise<VisionAttempt> {
  const attempt = blankAttempt(true);
  const detector = createDegenerationDetector();
  const reader = response.body?.getReader();
  if (!reader) throw new StreamStartError("stream response has no body");
  let sawChunk = false;
  try {
    for await (const data of readSseData(reader)) {
      sawChunk = true;
      let chunk: Record<string, any>;
      try { chunk = JSON.parse(data); } catch { continue; }
      attempt.id = readRemoteLabel(chunk.id) ?? attempt.id;
      attempt.model = readRemoteLabel(chunk.model) ?? attempt.model;
      attempt.provider = readProviderName(chunk.provider) ?? attempt.provider;
      if (chunk.usage && typeof chunk.usage === "object") attempt.usage = chunk.usage;
      if (chunk.error && typeof chunk.error === "object") attempt.error = chunk.error;
      const choice = chunk.choices?.[0];
      if (choice) {
        attempt.hadChoices = true;
        if (choice.finish_reason) attempt.finishReason = readRemoteLabel(choice.finish_reason) ?? "other";
        if (choice.error && typeof choice.error === "object") attempt.error = choice.error;
        const delta = chatText(choice.delta?.content ?? choice.message?.content);
        if (delta) {
          attempt.text += delta;
          const signal = detector.push(delta);
          if (signal) {
            attempt.degenerate = signal;
            abort();
            await reader.cancel().catch(() => {});
            break;
          }
        }
      }
    }
  } catch (error) {
    if (attempt.degenerate) return attempt;
    if (!sawChunk && !(error instanceof Error && error.name === "AbortError")) throw new StreamStartError(error instanceof Error ? error.message : String(error));
    // Interrupted mid-stream: keep what arrived so the usage record counts the streamed output.
    if (error && typeof error === "object") partialAttempts.set(error, attempt);
    throw error;
  }
  return attempt;
}

async function consumeJson(response: Response, guardTranscription = false): Promise<VisionAttempt> {
  return parseJsonAttempt(await response.text(), response.status, guardTranscription);
}

function parseJsonAttempt(body: string, status: number, guardTranscription = false): VisionAttempt {
  const attempt = blankAttempt(false);
  // A body that is not JSON fails with a fixed message: the parser's own message quotes the start of the body.
  let payload: Record<string, any>;
  try {
    payload = JSON.parse(body) as Record<string, any>;
  } catch {
    console.warn(`[provider-error] label="vision response" code=invalid-json status=${status} detail=${JSON.stringify(body.replace(/\s+/g, " ").slice(0, 500))}`);
    throw new Error("vision response was not valid JSON");
  }
  attempt.id = readRemoteLabel(payload.id);
  attempt.model = readRemoteLabel(payload.model);
  attempt.provider = readProviderName(payload.provider);
  attempt.usage = payload.usage && typeof payload.usage === "object" ? payload.usage : null;
  const choice = payload.choices?.[0];
  attempt.hadChoices = Boolean(choice);
  const text = chatText(choice?.message?.content);
  // Read windows of the parsed string directly, including the last fragment before trimming.
  if (guardTranscription) {
    for (let end = CHECK_EVERY_CHARS; end < text.length && !attempt.degenerate; end += CHECK_EVERY_CHARS) {
      const signal = detectDegeneration(text.slice(Math.max(0, end - TAIL_CHARS), end));
      if (signal) attempt.degenerate = { ...signal, atChars: end };
    }
    attempt.degenerate ??= detectDegeneration(text);
  }
  attempt.text = text.trim();
  attempt.finishReason = choice?.finish_reason ? readRemoteLabel(choice.finish_reason) ?? "other" : null;
  attempt.error = (choice?.error && typeof choice.error === "object" ? choice.error : null)
    ?? (payload.error && typeof payload.error === "object" ? payload.error : null);
  return attempt;
}

export function estimateTokens(text: string): number {
  const normalized = text.trim();
  return normalized ? Math.max(1, Math.ceil(normalized.length / 4)) : 0;
}

export interface GuardedCompletionArgs {
  url: string;
  headers: Record<string, string>;
  /** Request body without streaming fields; `provider` preferences, if any, are merged on retry. */
  body: Record<string, unknown>;
  model: string;
  providerLabel: string;
  openRouter: boolean;
  /** Streaming on unless VISION_STREAMING=off. */
  streaming: boolean;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Prompt plus image estimate, used for the rate reservation and for aborted streams without usage. */
  inputTokenEstimate: number;
  /*
   * No cost estimate is made here: `costCents` is only a provider-reported charge, and every uncharged token is
   * priced by the caller on the route that served it, so an estimate can never stand in for a route's price.
   */
  /** Profile-preferred route for the retry after a refusal or content filter (see `alternateRouteBody`). */
  preferredRetryRoute?: RetryRoute;
  /**
   * The retry after an answer cut off at its output cap (`finish_reason=length`) is sent with this larger cap and
   * admitted through this gate (weighted at that cap), so a dense page whose transcription does not fit the first cap
   * is read whole instead of failing. Still at most two requests per call. Unset: the retry keeps the first cap.
   */
  lengthRetry?: { maxTokens: number; gate: VisionRequestGate | null };
  /**
   * Reads the provider-reported charge from a response's `usage` on this route; unset: `readProviderCharge`
   * (OpenRouter's `usage.cost`). DeepInfra reports `usage.estimated_cost` instead (lib/vision-pricing.ts).
   */
  providerCharge?: (usage: unknown) => ReturnType<typeof readProviderCharge>;
  /**
   * The vision attempt guard's admission for every HTTP request this call sends (first try, inline
   * retries, the streaming fallback, the alternate-route retry); null only outside a run (benchmarks).
   */
  gate: VisionRequestGate | null;
  /**
   * One attempt only, and an answer cut off at its output cap (`finish_reason=length`) is returned, not retried or
   * rejected: the caller decides what a cut-off means (chart export retries once at a larger cap). Any other rejected
   * outcome (refusal, degenerate, provider error) throws after that one attempt. The caller sends no streaming body
   * (no streaming fallback attempt), so the call is exactly one billed request.
   */
  singleAttempt?: boolean;
  /**
   * false: a refusal or content filter is the answer, not retried (a route with no alternate host, where the same
   * request would be resent unchanged and billed again). Unset: retried once like any rejected outcome.
   */
  retryRefusals?: boolean;
  /** Treat an attempt with no text as a failed one (retried on another route, then rejected): uploaded image reads. */
  rejectEmptyOutput?: boolean;
  /**
   * Retries after a failure that may have been billed (5xx, network, timeout) inside one attempt; unset: the provider
   * retry default. Unbilled throttles (429, 503/529) keep their usual backoff.
   */
  billedRetries?: number;
}

export interface GuardedCompletion {
  text: string;
  raw: unknown;
  finishReason: string | null;
  model: string | null;
  provider: string | null;
  inputTokens: number;
  outputTokens: number;
  usageSource: "provider" | "estimated";
  /** Provider-reported charge only, covering `chargedTokens`. */
  costCents?: number;
  chargedTokens?: TokenCounts;
  costMetadata?: Record<string, unknown>;
  attempts: number;
  attemptLog: AttemptSummary[];
  degenerate: DegenerateSignal | null;
}

/**
 * The body as sent: on OpenRouter the current organization/project provider policy is applied to every
 * attempt (first try, inline retries, alternate route, streaming fallback), whatever routing built the body.
 * Every attempt also carries `data_collection: "deny"`: an image only reaches hosts whose policy is not to store or train
 * on prompts, whatever the routing account's own setting. Every routed vision host served under it (2026-12-04), so it
 * shrinks no pool today; a host that changes its policy refuses the request unbilled and the next route is tried.
 * Throws ProviderRegionRefusedError, before anything is sent, when no allowed provider is left.
 */
async function withProviderPolicy(args: GuardedCompletionArgs, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!args.openRouter) return body;
  const own = body.provider && typeof body.provider === "object" ? body.provider as Record<string, unknown> : undefined;
  const provider = { ...own, data_collection: OPENROUTER_VISION_DATA_COLLECTION };
  const policy = await currentOpenRouterProviderPolicy();
  if (!policy || policy.allowChinaProviders) return { ...body, provider };
  return { ...body, provider: applyOpenRouterProviderPolicy(provider, policy) };
}

/** The OpenRouter `provider.data_collection` every vision attempt carries. */
export const OPENROUTER_VISION_DATA_COLLECTION = "deny";

async function runAttempt(args: GuardedCompletionArgs, body: Record<string, unknown>, streaming: boolean, history: Array<ReturnType<typeof summarize>>): Promise<VisionAttempt> {
  body = await withProviderPolicy(args, body);
  const controller = new AbortController();
  const onCaller = () => controller.abort(args.signal?.reason);
  if (args.signal?.aborted) controller.abort(args.signal.reason);
  else args.signal?.addEventListener("abort", onCaller, { once: true });
  let lease: ProviderRateLease | null = null;
  let attempt: VisionAttempt | null = null;
  // The error body as read once (bounded) for its receipt, and whether that read found billed usage or could not finish.
  let errorBody: { text: string; truncated: boolean } | null = null;
  let errorBilled = false;
  try {
    const response = await fetchWithProviderRetry(args.url, {
      method: "POST",
      redirect: "error",
      headers: args.headers,
      body: JSON.stringify(streaming ? { ...body, stream: true, stream_options: { include_usage: true } } : body),
    }, {
      provider: args.providerLabel,
      onHttpError: async (response) => {
        // Read once, bounded: a provider's error body is never buffered whole for its receipt.
        errorBody = await readBoundedBody(response, VISION_ERROR_BODY_MAX_BYTES);
        errorBilled = false;
        if (errorBody.truncated) {
          console.warn(`[usage-uncertain] label="vision response" model=${args.model} status=${response.status}: error body over ${VISION_ERROR_BODY_MAX_BYTES} bytes or unreadable; its receipt is unread and the request stays counted`);
          return false;
        }
        let failed: VisionAttempt;
        try { failed = parseJsonAttempt(errorBody.text, response.status); } catch { return false; }
        if (!failed.id && !failed.usage) return false;
        errorBilled = true;
        await attachGenerationReceipt(args, failed);
        await observeUsage(args, failed);
        const summary = summarize(args, failed, history.length + 1, "provider-error");
        history.push(summary);
        logAttempt(summary, args.model);
        return true;
      },
      fetchImpl: args.fetchImpl,
      label: "vision request",
      signal: controller.signal,
      rateLimit: { model: args.model, tokens: args.inputTokenEstimate, onLease: (l) => { lease = l; } },
      ...(args.gate ? { gate: args.gate } : {}),
      ...(args.billedRetries !== undefined ? { maxBilledRetries: args.billedRetries } : {}),
    });
    if (!response.ok) {
      // The receipt hook's bounded read, else one here: an error body is read once and never whole.
      const body: { text: string; truncated: boolean } = (errorBody as { text: string; truncated: boolean } | null)
        ?? await readBoundedBody(response.clone(), VISION_ERROR_BODY_MAX_BYTES);
      const routingBody = response.status === 503 || response.status === 404 ? body.text : "";
      void response.body?.cancel().catch(() => {});
      // Billed, or of uncertain accounting (a body too long to read): kept counted, never handed back or resent.
      const uncertain = errorBilled || body.truncated;
      // A size refusal (a 413, or a 400 whose first 4 KiB names the image's size) is decided before the streaming fallback,
      // so a streamed request refused for its image goes to the smaller-image retry instead of resending the same image.
      const imageSizeRefusal = !uncertain && (response.status === 413 || (response.status === 400 && isImageSizeRefusalBody(body.text)));
      if (routingBody && isRoutingExclusion(response.status, routingBody)) {
        // Refused before acceptance, nothing billed: handed back, never a failed request (a no-op when the retry layer
        // already handed it back).
        await args.gate?.unbilled("routing", { provider: args.providerLabel, status: response.status });
        throw new ProviderRoutingExclusionError(response.status, routingBody);
      }
      if (streaming && STREAM_UNSUPPORTED_STATUSES.has(response.status) && !imageSizeRefusal && !uncertain) {
        // Refused before acceptance: no page admission, no breaker failure, no org count.
        await args.gate?.unbilled("unsupported", { provider: args.providerLabel, status: response.status });
        throw new StreamUnsupportedError(`vision stream unsupported: ${response.status}`, response.status);
      }
      args.gate?.failed();
      throw new VisionRequestStatusError(response.status, { imageSizeRefusal });
    }
    const isSse = streaming && (response.headers.get("content-type") ?? "").includes("text/event-stream");
    try {
      // Single-attempt chart extraction can return valid long runs of identical values.
      attempt = isSse
        ? await consumeStream(response, () => controller.abort(new Error("degenerate vision output")))
        : await consumeJson(response, !args.singleAttempt);
    } catch (error) {
      args.gate?.failed();
      // The provider accepted the request: it may bill the input even though no usage came back.
      if (error && typeof error === "object") acceptedAttemptErrors.add(error);
      const partial = error && typeof error === "object" ? partialAttempts.get(error) ?? null : null;
      // A stream cut off before its usage chunk: its charge by generation id, when OpenRouter has one.
      if (partial) await attachGenerationReceipt(args, partial);
      // A stream cut off after its usage chunk (or with a receipt) reports what it billed.
      await observeUsage(args, partial);
      throw error;
    }
    // A stream without a usage chunk (a degenerate-output abort included): its charge by generation id.
    await attachGenerationReceipt(args, attempt);
    await observeUsage(args, attempt);
    return attempt;
  } finally {
    args.signal?.removeEventListener("abort", onCaller);
    // Settle this attempt's reservation with what it actually used (estimate when aborted without usage).
    const used = attempt?.usage
      ? (attempt.usage.prompt_tokens ?? 0) + (attempt.usage.completion_tokens ?? 0)
      : attempt ? args.inputTokenEstimate + estimateTokens(attempt.text) : null;
    (lease as ProviderRateLease | null)?.settle(used);
  }
}

/**
 * An OpenRouter attempt that ended without usage (a stream aborted for degenerate output or cut off before its usage
 * chunk): look its charge up by generation id (`resolveOpenRouterUsage`, OpenRouter's /generation receipt) and attach
 * it as the attempt's provider usage, so it is reconciled against the request's weight and recorded as billed. Only
 * a provider receipt is attached; without one the attempt keeps no usage and is recorded from estimates, labelled
 * `usage_source=estimated`. Never throws.
 */
async function attachGenerationReceipt(args: GuardedCompletionArgs, attempt: VisionAttempt): Promise<void> {
  if (!args.openRouter || !attempt.id || readProviderCharge(attempt.usage).costCents !== undefined) return;
  const apiKey = (args.headers.Authorization ?? args.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  if (!apiKey) return;
  try {
    const receipt = await resolveOpenRouterUsage({
      apiKey, model: args.model, generationId: attempt.id,
      providerName: attempt.provider ?? undefined,
      receiptRetryDelaysMs: [0, 250],
      usage: { inputTokens: attempt.usage?.prompt_tokens ?? args.inputTokenEstimate,
        outputTokens: attempt.usage?.completion_tokens ?? estimateTokens(attempt.text), raw: attempt.usage },
    });
    attempt.receiptMetadata = receipt.metadata;
    if (receipt.metadata?.costSource !== "provider" || receipt.costCents === undefined) {
      console.warn(`[vision-stream] model=${args.model} generation=${attempt.id} no usage and no receipt; recording estimated usage`);
      return;
    }
    // Preserve separately billed BYOK components; combined spend is not a router charge.
    attempt.usage = { ...attempt.usage,
      ...(receipt.metadata.providerUsage as Record<string, unknown>),
      prompt_tokens: receipt.inputTokens, completion_tokens: receipt.outputTokens, generation_receipt: true };
    attempt.provider = readRemoteLabel(receipt.metadata.providerName) ?? attempt.provider;
  } catch (error) {
    console.warn(`[vision-stream] model=${args.model} generation=${attempt.id} receipt lookup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The route's provider-reported charge in `usage` (`GuardedCompletionArgs.providerCharge`). */
function chargeOf(args: GuardedCompletionArgs, usage: unknown): ReturnType<typeof readProviderCharge> {
  return (args.providerCharge ?? readProviderCharge)(usage);
}

/** Report a request's provider usage to the gate, which compares it with the weight it was admitted at. */
async function observeUsage(args: GuardedCompletionArgs, attempt: VisionAttempt | null): Promise<void> {
  const usage = attempt?.usage;
  if (!usage || !args.gate?.observed) return;
  const charge = chargeOf(args, usage);
  const inputTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const outputTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
  if (inputTokens + outputTokens === 0 && charge.costCents === undefined) return;
  try {
    await args.gate.observed({ inputTokens, outputTokens, ...(charge.costCents !== undefined ? { costCents: charge.costCents } : {}), servedProvider: attempt.provider });
  } catch (error) {
    console.warn(`[vision-weight] usage check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function summarize(args: GuardedCompletionArgs, attempt: VisionAttempt, index: number, outcome: RetryableOutcome | null): AttemptSummary & { charge: ReturnType<typeof readProviderCharge> } {
  const charge = chargeOf(args, attempt.usage);
  const hasUsage = Boolean(attempt.usage);
  const inputTokens = attempt.usage?.prompt_tokens ?? args.inputTokenEstimate;
  const outputTokens = attempt.usage?.completion_tokens ?? estimateTokens(attempt.text);
  const costCents = charge.costCents;
  return {
    generationId: attempt.id, costMetadata: { ...attempt.receiptMetadata, ...charge.metadata },
    attempt: index, provider: attempt.provider, model: attempt.model, streamed: attempt.streamed, outcome: outcome ?? "ok",
    finishReason: attempt.finishReason, inputTokens, outputTokens, costCents, usageSource: hasUsage ? "provider" : "estimated", charge,
    ...readPromptCacheTokens(attempt.usage),
  };
}

/** A streaming request the provider accepted (200) that broke before any chunk: input estimated, no output. */
function acceptedWithoutOutput(args: GuardedCompletionArgs, index: number): AttemptSummary & { charge: ReturnType<typeof readProviderCharge> } {
  const inputTokens = args.inputTokenEstimate;
  return {
    attempt: index, provider: null, model: null, streamed: true, outcome: "stream-failed", finishReason: null,
    inputTokens, outputTokens: 0, usageSource: "estimated", charge: readProviderCharge(null),
  };
}

function logAttempt(s: AttemptSummary, model: string) {
  console.log(`[vision-attempt] model=${model} input_tokens=${s.inputTokens} output_tokens=${s.outputTokens} attempt=${s.attempt} outcome=${s.outcome} usage_source=${s.usageSource}`);
}

/** One guarded call: stream (with non-streaming fallback), classify, retry once on another route. */
export async function runGuardedChatCompletion(args: GuardedCompletionArgs): Promise<GuardedCompletion> {
  let streaming = args.streaming && !streamingDisabled(streamingKey(args));
  const log: Array<ReturnType<typeof summarize>> = [];
  let body = args.body;
  let last: VisionAttempt | null = null;
  let degenerate: DegenerateSignal | null = null;

  const rejected = (attempts: number, verdict: { kind: RetryableOutcome; detail: string }) => {
    const totals = totalsOf(log, args);
    // The per-attempt trail (which host served each attempt) goes to the worker log; the error message, which can be
    // stored, carries only fixed text.
    const trail = log.map((s) => `attempt ${s.attempt}: ${s.outcome} via ${s.provider ?? "unknown provider"}`).join("; ");
    console.warn(`[vision-stream] rejected after ${attempts} attempt(s): ${trail}`);
    return new VisionOutputRejectedError(
      `vision output rejected after ${attempts} attempt${attempts === 1 ? "" : "s"} (${verdict.kind}: ${verdict.detail})`,
      log.map(stripCharge), totals.inputTokens, totals.outputTokens, totals.costCents, degenerate, totals.chargedTokens,
    );
  };

  const maxAttempts = args.singleAttempt ? 1 : 2;
  // The arguments of the attempt being sent: the length retry swaps in its own gate.
  let current = args;
  for (let index = 1; index <= maxAttempts; index++) {
    let attempt: VisionAttempt;
    try {
      try {
        attempt = await runAttempt(current, body, streaming, log);
      } catch (error) {
        if (!(error instanceof StreamStartError)) throw error;
        // A 200 stream that broke before its first chunk was still accepted (and may be billed): count it.
        if (acceptedAttemptErrors.has(error)) {
          const summary = acceptedWithoutOutput(args, index);
          log.push(summary);
          logAttempt(summary, args.model);
        }
        // Endpoint rejects or fails streaming before the first chunk: one non-streaming retry of the same attempt.
        console.warn(`[vision-stream] streaming unavailable (${error.message}); retrying without streaming`);
        streaming = false;
        attempt = await runAttempt(current, body, false, log);
        if (error instanceof StreamUnsupportedError && noteStreamingUnsupported(streamingKey(args), error.status)) {
          console.warn(`[vision-stream] model=${args.model} streaming unsupported by this endpoint (${error.status}); non-streaming for ${STREAM_MEMO_TTL_MS / 60_000} min in this process`);
        }
      }
    } catch (error) {
      // Earlier attempts (and an accepted one that broke mid-response) were billed: keep that for the caller.
      const accepted = error !== null && typeof error === "object" && acceptedAttemptErrors.has(error);
      const totals = log.length > 0 ? totalsOf(log, args) : null;
      const partial = accepted ? partialAttempts.get(error as object) ?? null : null;
      // An interrupted stream counts its streamed output (provider usage when a usage chunk arrived).
      const estimate = accepted ? {
        inputTokens: partial?.usage?.prompt_tokens ?? args.inputTokenEstimate,
        outputTokens: partial?.usage?.completion_tokens ?? estimateTokens(partial?.text ?? ""),
      } : null;
      if (totals || estimate) {
        const inputTokens = (totals?.inputTokens ?? 0) + (estimate?.inputTokens ?? 0);
        const outputTokens = (totals?.outputTokens ?? 0) + (estimate?.outputTokens ?? 0);
        // Only provider-reported charges are summed; the caller prices every other token on the served route.
        const partialCharge = estimate ? chargeOf(args, partial?.usage ?? null).costCents : undefined;
        const charged = totals?.costCents !== undefined || partialCharge !== undefined;
        const chargedTokens = {
          inputTokens: (totals?.chargedTokens?.inputTokens ?? 0) + (partialCharge !== undefined ? estimate!.inputTokens : 0),
          outputTokens: (totals?.chargedTokens?.outputTokens ?? 0) + (partialCharge !== undefined ? estimate!.outputTokens : 0),
        };
        const providerUsage = (!totals || totals.usageSource === "provider") && (!estimate || Boolean(partial?.usage));
        attachVisionBilledUsage(error, {
          inputTokens, outputTokens,
          costMetadata: { reconciliationRequired: true, visionAttempts: [
            ...log.map(stripCharge),
            ...(partial ? [stripCharge(summarize(args, partial, log.length + 1, "provider-error"))]
              : accepted ? [stripCharge(acceptedWithoutOutput(args, log.length + 1))] : []),
          ] },
          ...(charged ? { costCents: (totals?.costCents ?? 0) + (partialCharge ?? 0), chargedTokens } : {}),
          usageSource: providerUsage ? "provider" : "estimated",
        });
      }
      throw error;
    }
    last = attempt;
    degenerate ??= attempt.degenerate;
    const verdict = classifyAttempt(attempt, { rejectEmpty: args.rejectEmptyOutput === true });
    const summary = summarize(args, attempt, index, verdict?.kind ?? null);
    log.push(summary);
    logAttempt(summary, args.model);
    if (!verdict) break;
    // A single-attempt caller takes a cut-off answer as it is (its own tokens and finish reason).
    if (args.singleAttempt && verdict.kind === "length") break;
    current.gate?.failed();
    console.warn(`[vision-stream] attempt ${index} rejected: ${verdict.kind} (${verdict.detail}) provider=${attempt.provider ?? "unknown"}`);
    if (index === maxAttempts || (verdict.kind === "refusal" && args.retryRefusals === false)) throw rejected(index, verdict);
    // A cut-off answer is the page's length, not its host: the retry gets a larger cap on the first attempt's own routing
    // (excluding that host could leave a narrow allowlist with no host to serve it).
    const longer = verdict.kind === "length" && args.lengthRetry ? args.lengthRetry : null;
    if (args.openRouter) {
      const next = longer ? args.body : alternateRouteBody(args.body, attempt.provider, verdict.kind, args.preferredRetryRoute);
      if (!next) {
        console.warn(`[vision-stream] no alternate route left after ${attempt.provider}; not retrying`);
        throw rejected(index, verdict);
      }
      body = next;
    }
    if (longer) {
      body = withOutputCap(body, longer.maxTokens);
      current = { ...args, gate: longer.gate };
      console.warn(`[vision-stream] length retry max_tokens=${longer.maxTokens}`);
    }
  }

  const finalAttempt = last!;
  const totals = totalsOf(log, args);
  return {
    text: finalAttempt.text.trim(),
    raw: {
      id: finalAttempt.id, model: finalAttempt.model, provider: finalAttempt.provider, usage: finalAttempt.usage ?? undefined,
      choices: [{ message: { content: finalAttempt.text }, finish_reason: finalAttempt.finishReason }],
    },
    finishReason: finalAttempt.finishReason,
    model: finalAttempt.model,
    provider: finalAttempt.provider,
    ...totals,
    // Attempts that returned output; a stream broken before its first chunk is only in the log (and usage).
    attempts: log.filter((s) => s.outcome !== "stream-failed").length,
    attemptLog: log.map(stripCharge),
    /** The signal that triggered a retry (the accepted output itself is never degenerate). */
    degenerate,
  };
}

function stripCharge(s: AttemptSummary & { charge?: unknown }): AttemptSummary {
  const { charge: _charge, ...rest } = s;
  return rest;
}

function totalsOf(log: Array<ReturnType<typeof summarize>>, args: GuardedCompletionArgs) {
  const inputTokens = log.reduce((n, s) => n + s.inputTokens, 0);
  const outputTokens = log.reduce((n, s) => n + s.outputTokens, 0);
  const charged = log.filter((s) => s.charge.costCents !== undefined);
  const anyCharge = charged.length > 0;
  // Provider-reported charges only, with the tokens they cover; the caller prices the rest on the served route.
  const costCents = anyCharge ? charged.reduce((n, s) => n + s.charge.costCents!, 0) : undefined;
  const chargedTokens = anyCharge
    ? { inputTokens: charged.reduce((n, s) => n + s.inputTokens, 0), outputTokens: charged.reduce((n, s) => n + s.outputTokens, 0) }
    : undefined;
  const usageSource: "provider" | "estimated" = log.every((s) => s.usageSource === "provider") ? "provider" : "estimated";
  // Summed over every attempt, like the tokens; the usage ledger reads them from the top level of the metadata.
  const cachedInputTokens = log.reduce((n, s) => n + (s.cachedInputTokens ?? 0), 0);
  const cacheWriteInputTokens = log.reduce((n, s) => n + (s.cacheWriteInputTokens ?? 0), 0);
  const cache = { ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}), ...(cacheWriteInputTokens > 0 ? { cacheWriteInputTokens } : {}) };
  const costMetadata = anyCharge ? {
    ...cache,
    costSource: charged.length === log.length ? "provider" : "mixed",
    reconciliationRequired: charged.length !== log.length,
    providerCostUsd: log.reduce((n, s) => n + (s.charge.costCents ?? 0), 0) / 100,
    visionAttempts: log.map(stripCharge),
  } : { costSource: "estimate", reconciliationRequired: true, ...cache, visionAttempts: log.map(stripCharge) };
  return { inputTokens, outputTokens, usageSource, costCents, ...(chargedTokens ? { chargedTokens } : {}), costMetadata };
}
