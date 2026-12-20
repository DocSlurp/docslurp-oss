import { describe, expect, it, vi } from "vitest";
import { aiAttemptMetadata, aiRetryDelayMs, failedAiCallAttempts, retryableAiCallStatus, withObservedAiRetries } from "../ai-call-retry.js";

const apiError = (statusCode: number | undefined, isRetryable: boolean) =>
  Object.assign(new Error(`HTTP ${statusCode}`), { name: "AI_APICallError", statusCode, isRetryable });

describe("withObservedAiRetries", () => {
  it("retries what the AI SDK would retry, counts each retry and backs off 2 s then 4 s", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const onRetry = vi.fn();
    let calls = 0;
    const result = await withObservedAiRetries({ provider: "openrouter", operation: "worker.text.test", sleep, onRetry }, async () => {
      calls += 1;
      if (calls === 1) throw apiError(429, true);
      if (calls === 2) throw apiError(502, true);
      return "ok";
    });
    expect(result).toMatchObject({ value: "ok", attempts: 3 });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2_000, 4_000]);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(aiAttemptMetadata(result)).toEqual({ attempts: 3, retriedStatuses: [429, 502] });
    expect(warn.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining("[ai-retry] provider=openrouter operation=worker.text.test attempt=1 status=429"),
      expect.stringContaining("attempt=2 status=502"),
    ]);
    warn.mockRestore();
  });

  it("does not retry a non-retryable error or an abort, and reports a call that was not retried as one attempt", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const bad = apiError(400, false);
    await expect(withObservedAiRetries({ provider: "p", operation: "o", sleep }, async () => { throw bad; })).rejects.toBe(bad);
    expect(failedAiCallAttempts(bad)).toBe(1);
    const aborted = Object.assign(new Error("aborted"), { name: "AbortError", isRetryable: true });
    await expect(withObservedAiRetries({ provider: "p", operation: "o", sleep }, async () => { throw aborted; })).rejects.toBe(aborted);
    expect(sleep).not.toHaveBeenCalled();
    expect(aiAttemptMetadata({ attempts: 1, retries: [] })).toEqual({});
  });

  it("stops at maxRetries, records the attempts on the error, and honours the caller's retryable veto", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = apiError(500, true);
    await expect(withObservedAiRetries({ provider: "p", operation: "o", sleep, maxRetries: 1 }, async () => { throw failure; })).rejects.toBe(failure);
    expect(failedAiCallAttempts(failure)).toBe(2);
    const streamed = apiError(503, true);
    await expect(withObservedAiRetries({ provider: "p", operation: "o", sleep, retryable: () => false }, async () => { throw streamed; })).rejects.toBe(streamed);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("finds a retryable status through a RetryError's lastError and an error's cause", () => {
    expect(retryableAiCallStatus({ name: "AI_RetryError", lastError: apiError(503, true) })).toBe(503);
    expect(retryableAiCallStatus(new Error("wrapped", { cause: apiError(undefined, true) }))).toBeNull();
    expect(retryableAiCallStatus(new Error("plain"))).toBeUndefined();
  });
});

describe("aiRetryDelayMs", () => {
  const throttled = (headers: Record<string, string>) => Object.assign(apiError(429, true), { responseHeaders: headers });
  it("honours retry-after-ms and retry-after under 60 s, as the AI SDK does, else backs off", () => {
    expect(aiRetryDelayMs(throttled({ "retry-after-ms": "750" }), 0)).toBe(750);
    expect(aiRetryDelayMs(throttled({ "Retry-After": "20" }), 0)).toBe(20_000);
    expect(aiRetryDelayMs(throttled({ "retry-after": "600" }), 1)).toBe(4_000);
    expect(aiRetryDelayMs(apiError(503, true), 1)).toBe(4_000);
    expect(aiRetryDelayMs({ name: "AI_RetryError", lastError: throttled({ "retry-after": "3" }) }, 0)).toBe(3_000);
  });
});
