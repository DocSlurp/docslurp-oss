import { describe, expect, it } from "vitest";

import { fetchWithProviderRetry, ProviderRetryableError } from "../lib/provider-retry.js";

/** A fetch answering each status in turn (200 once the list runs out), counting the requests it served. */
function answering(statuses: number[]) {
  const seen: number[] = [];
  const fetchImpl = (async () => {
    const status = statuses[seen.length] ?? 200;
    seen.push(status);
    return new Response(status === 200 ? "{}" : JSON.stringify({ error: { message: "upstream" } }), { status });
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const options = (fetchImpl: typeof fetch) => ({ provider: "test", label: "test request", fetchImpl, sleep: async () => {}, maxRetries: 4, maxBilledRetries: 0 });

describe("maxBilledRetries", () => {
  it("does not retry a possibly billed failure past the cap", async () => {
    const { fetchImpl, seen } = answering([502, 200]);
    await expect(fetchWithProviderRetry("https://example.test", { method: "POST" }, options(fetchImpl))).rejects.toBeInstanceOf(ProviderRetryableError);
    expect(seen).toEqual([502]);
  });

  it("still retries unbilled throttles up to maxRetries", async () => {
    const { fetchImpl, seen } = answering([429, 503, 200]);
    const response = await fetchWithProviderRetry("https://example.test", { method: "POST" }, options(fetchImpl));
    expect(response.status).toBe(200);
    expect(seen).toEqual([429, 503, 200]);
  });

  it("leaves retries unchanged when unset", async () => {
    const { fetchImpl, seen } = answering([502, 200]);
    const { maxBilledRetries: _unset, ...rest } = options(fetchImpl);
    const response = await fetchWithProviderRetry("https://example.test", { method: "POST" }, rest);
    expect(response.status).toBe(200);
    expect(seen).toEqual([502, 200]);
  });
});
