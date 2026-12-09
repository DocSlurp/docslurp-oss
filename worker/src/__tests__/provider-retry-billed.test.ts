import { describe, expect, it } from "vitest";

import { fetchWithProviderRetry, ProviderRetryableError, readBoundedResponseBody, RETRYABLE_ERROR_BODY_MAX_BYTES } from "../lib/provider-retry.js";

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

describe("retryable error bodies", () => {
  /** A body that streams `chunks` chunks of 64 KiB, counting how many were pulled. */
  function hugeBody(chunks: number) {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= chunks) { c.close(); return; }
        pulled++;
        c.enqueue(new Uint8Array(64 * 1024).fill(120));
      },
    });
    return { stream, pulled: () => pulled };
  }

  it("reads at most the bound of a huge 503 body and never buffers it whole", async () => {
    const bodies: Array<() => number> = [];
    const fetchImpl = (async () => {
      if (bodies.length >= 2) return new Response("{}", { status: 200 });
      const b = hugeBody(10_000); // 640 MiB if read whole
      bodies.push(b.pulled);
      return new Response(b.stream, { status: 503 });
    }) as typeof fetch;
    const response = await fetchWithProviderRetry("https://example.test", { method: "POST" }, { ...options(fetchImpl), maxBilledRetries: 4 });
    expect(response.status).toBe(200);
    for (const pulled of bodies) expect(pulled()).toBeLessThanOrEqual(4);
  });

  it("reports truncation and keeps only the bound", async () => {
    const { stream } = hugeBody(3);
    const read = await readBoundedResponseBody(new Response(stream), RETRYABLE_ERROR_BODY_MAX_BYTES);
    expect(read.truncated).toBe(true);
    expect(read.text.length).toBe(RETRYABLE_ERROR_BODY_MAX_BYTES);
  });
});
