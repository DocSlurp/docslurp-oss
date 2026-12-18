import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  embedPerplexity,
  NativeEmbeddingError,
  NATIVE_EMBEDDING_FAILURE_LIMIT,
  NATIVE_EMBEDDING_PAUSE_MS,
  nativePerplexityTransportFor,
  resetNativeEmbeddingBreaker,
  withNativeEmbeddingFailover,
} from "./perplexity-embeddings.js";
import { embeddingConfigSchema, resolveEmbeddingRoute } from "./embedding.js";

const nativeFailure = (status = 500, code: "http-error" | "transport" = "http-error") =>
  new NativeEmbeddingError(code, "native down", { statusCode: status });
const encoded = () => Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 2 ? 255 : 1)).toString("base64");
const openRouter = { provider: "openrouter", model: "perplexity/pplx-embed-v1-0.6b" };

describe("native Perplexity transport for OpenRouter-routed embeddings", () => {
  beforeEach(() => resetNativeEmbeddingBreaker());
  afterEach(() => vi.restoreAllMocks());

  it("selects the native endpoint only for the registered OpenRouter Perplexity models with a key", () => {
    expect(nativePerplexityTransportFor(openRouter, { PERPLEXITY_API_KEY: "native" })).toEqual({ model: "pplx-embed-v1-0.6b", apiKey: "native" });
    expect(nativePerplexityTransportFor({ provider: "openrouter", model: "perplexity/pplx-embed-v1-4b" }, { PERPLEXITYAI_API_KEY: "alias" }))
      .toEqual({ model: "pplx-embed-v1-4b", apiKey: "alias" });
    // The legacy spelling is the fallback when the new one is set but empty.
    expect(nativePerplexityTransportFor(openRouter, { PERPLEXITY_API_KEY: " ", PERPLEXITYAI_API_KEY: "alias" })?.apiKey).toBe("alias");
  });

  it("keeps the stored route when native cannot serve the same vectors or is not configured", () => {
    const key = { PERPLEXITY_API_KEY: "native" };
    expect(nativePerplexityTransportFor(openRouter, {})).toBeNull();
    expect(nativePerplexityTransportFor(openRouter, { PERPLEXITY_API_KEY: "  " })).toBeNull();
    expect(nativePerplexityTransportFor({ provider: "perplexity", model: "pplx-embed-v1-0.6b" }, key)).toBeNull();
    expect(nativePerplexityTransportFor({ provider: "openrouter", model: "baai/bge-m3" }, key)).toBeNull();
    expect(nativePerplexityTransportFor({ provider: "deepinfra", model: "perplexity/pplx-embed-v1-0.6b" }, key)).toBeNull();
    // Unnormalized OpenRouter floats are the integers over 128: not interchangeable with the native integers.
    expect(nativePerplexityTransportFor({ ...openRouter, normalize: false }, key)).toBeNull();
    for (const off of ["off", "0", "false", "NO"]) {
      expect(nativePerplexityTransportFor(openRouter, { ...key, DOCSLURP_EMBEDDING_NATIVE_PERPLEXITY: off })).toBeNull();
    }
    expect(nativePerplexityTransportFor(openRouter, { ...key, DOCSLURP_EMBEDDING_NATIVE_PERPLEXITY: "on" })).not.toBeNull();
  });

  it("answers from native when it works and never calls the fallback", async () => {
    const fallback = vi.fn();
    const result = await withNativeEmbeddingFailover({ model: openRouter.model, native: async () => "native", fallback });
    expect(result).toEqual({ value: "native", served: "native" });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("fails over to OpenRouter on a native error and logs the model and status, never the input or body", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const secretInput = "confidential contract text";
    const error = new NativeEmbeddingError("http-error", `upstream said: ${secretInput}`, { statusCode: 503, requestId: "req-123" });
    const result = await withNativeEmbeddingFailover({ model: openRouter.model, native: async () => { throw error; }, fallback: async () => "openrouter" });
    expect(result).toEqual({ value: "openrouter", served: "fallback" });
    const line = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(line).toContain("[embedding-failover] from=perplexity to=openrouter");
    expect(line).toContain("code=http-error status=503 request_id=req-123");
    expect(line).not.toContain(secretInput);
  });

  it("does not fail over when the caller aborted, and surfaces a fallback failure", async () => {
    const controller = new AbortController();
    controller.abort();
    const fallback = vi.fn();
    await expect(withNativeEmbeddingFailover({ model: "m", signal: controller.signal, native: async () => { throw nativeFailure(); }, fallback })).rejects.toThrow("native down");
    expect(fallback).not.toHaveBeenCalled();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(withNativeEmbeddingFailover({ model: "m", native: async () => { throw nativeFailure(); }, fallback: async () => { throw new Error("router down"); } })).rejects.toThrow("router down");
  });

  it("pauses the native transport after repeated failures and resumes after the pause", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const env = { PERPLEXITY_API_KEY: "native" };
    const start = 1_000_000;
    const fail = async () => { throw nativeFailure(500); };
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT; attempt++) {
      expect(nativePerplexityTransportFor(openRouter, env, start)).not.toBeNull();
      await withNativeEmbeddingFailover({ model: "m", native: fail, fallback: async () => "ok", now: () => start });
    }
    expect(nativePerplexityTransportFor(openRouter, env, start + 1)).toBeNull();
    expect(nativePerplexityTransportFor(openRouter, env, start + NATIVE_EMBEDDING_PAUSE_MS + 1)).not.toBeNull();
  });

  it("a native success resets the failure count", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const env = { PERPLEXITY_API_KEY: "native" };
    const fail = async () => { throw nativeFailure(); };
    for (let round = 0; round < 3; round++) {
      for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT - 1; attempt++) {
        await withNativeEmbeddingFailover({ model: "m", native: fail, fallback: async () => "ok", now: () => 0 });
      }
      await withNativeEmbeddingFailover({ model: "m", native: async () => "ok", fallback: async () => "x" });
    }
    expect(nativePerplexityTransportFor(openRouter, env, 1)).not.toBeNull();
  });
});

describe("native embedding failover boundaries", () => {
  beforeEach(() => { resetNativeEmbeddingBreaker(); vi.spyOn(console, "warn").mockImplementation(() => undefined); });
  afterEach(() => vi.restoreAllMocks());
  const logged = () => vi.mocked(console.warn).mock.calls.map((call) => call.join(" ")).join("\n");
  const env = { PERPLEXITY_API_KEY: "native" };
  const down = () => new NativeEmbeddingError("transport", "down");

  it("a settlement failure is the caller's error: no second paid call, no breaker count, no secret in logs", async () => {
    const secret = "postgres://user:SENTINEL-SECRET@db/prod";
    const fallback = vi.fn(async () => "openrouter");
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT + 1; attempt++) {
      await expect(withNativeEmbeddingFailover({ model: "m", native: async () => { throw new Error(`journal write failed: ${secret}`); }, fallback }))
        .rejects.toThrow("journal write failed");
    }
    expect(fallback).not.toHaveBeenCalled();
    expect(logged()).not.toContain("SENTINEL-SECRET");
    expect(nativePerplexityTransportFor(openRouter, env)).not.toBeNull();
  });

  it("embedPerplexity lets an onUsage rejection through unchanged, so it cannot read as a transport failure", async () => {
    const journalError = new Error("connection terminated unexpectedly");
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ usage: { prompt_tokens: 5 }, data: [{ index: 0, embedding: encoded() }] }));
    const error = await embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "k", values: ["a"], fetch, onUsage: async () => { throw journalError; } })
      .then(() => null, (caught: unknown) => caught);
    expect(error).toBe(journalError);
    expect(error).not.toBeInstanceOf(NativeEmbeddingError);
  });

  it("logs a malformed upstream body and request ids only through controlled fields", async () => {
    const sentinel = "SENTINEL-CUSTOMER-INPUT Bearer sk-sentinel";
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(`{"error": "bad input ${sentinel}"`, { status: 400, headers: { "x-request-id": "req_abc-1" } }));
    const error = await embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "k", values: [sentinel], fetch, onUsage: vi.fn() })
      .then(() => null, (caught: unknown) => caught as NativeEmbeddingError);
    expect(error).toBeInstanceOf(NativeEmbeddingError);
    expect(error!.code).toBe("invalid-response");
    expect(error!.requestId).toBe("req_abc-1");
    await withNativeEmbeddingFailover({ model: "m", native: async () => { throw error; }, fallback: async () => "ok" });
    expect(logged()).toContain("code=invalid-response status=400 request_id=req_abc-1");
    expect(logged()).not.toContain("SENTINEL");
    expect(logged()).not.toContain("sk-sentinel");
    expect(JSON.stringify(error)).not.toContain("SENTINEL");
  });

  it("drops a request id outside the allowlist", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("x", { status: 502, headers: { "x-request-id": "id with spaces\"; drop" } }));
    const error = await embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "k", values: ["a"], fetch, onUsage: vi.fn() }).then(() => null, (caught: unknown) => caught as NativeEmbeddingError);
    expect(error!.requestId).toBeUndefined();
  });

  it("a billed response with unusable vectors settles its usage once, then fails over", async () => {
    const onUsage = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ usage: { prompt_tokens: 11 }, data: [{ index: 0, embedding: Buffer.alloc(1024).toString("base64") }] }));
    const fallback = vi.fn(async () => "openrouter");
    const result = await withNativeEmbeddingFailover<unknown>({
      model: "m", native: () => embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "k", values: ["a"], fetch, onUsage }), fallback,
    });
    expect(result.served).toBe("fallback");
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(11);
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("a native hang ends at its own deadline as a timeout failure, leaving the caller's signal alive", async () => {
    const caller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }));
    const fallback = vi.fn(async () => "openrouter");
    const result = await withNativeEmbeddingFailover<unknown>({
      model: "m", signal: caller.signal, fallback,
      native: () => embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "k", values: ["a"], fetch, signal: caller.signal, timeoutMs: 20, onUsage: vi.fn() }),
    });
    expect(result.served).toBe("fallback");
    expect(caller.signal.aborted).toBe(false);
    expect(logged()).toContain("code=timeout");
  });

  it("native timeouts count toward the breaker", async () => {
    const timeout = () => new NativeEmbeddingError("timeout", "t");
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT; attempt++) {
      await withNativeEmbeddingFailover({ model: "m", native: async () => { throw timeout(); }, fallback: async () => "ok", now: () => 5 });
    }
    expect(nativePerplexityTransportFor(openRouter, env, 6)).toBeNull();
  });

  it("repeated 4xx input errors do not open the breaker; 5xx and auth failures do", async () => {
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT * 2; attempt++) {
      await withNativeEmbeddingFailover({ model: "m", native: async () => { throw nativeFailure(400); }, fallback: async () => "ok", now: () => 0 });
    }
    expect(nativePerplexityTransportFor(openRouter, env, 1)).not.toBeNull();
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT; attempt++) {
      await withNativeEmbeddingFailover({ model: "m", native: async () => { throw nativeFailure(401); }, fallback: async () => "ok", now: () => 0 });
    }
    expect(nativePerplexityTransportFor(openRouter, env, 1)).toBeNull();
  });

  it("after the pause one probe tests native while concurrent calls use the fallback; a failed probe reopens at once", async () => {
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT; attempt++) {
      await withNativeEmbeddingFailover({ model: "m", native: async () => { throw down(); }, fallback: async () => "ok", now: () => 0 });
    }
    const later = NATIVE_EMBEDDING_PAUSE_MS + 1;
    let release!: () => void;
    const nativeCalls = vi.fn();
    const probe = withNativeEmbeddingFailover({
      model: "m", now: () => later, fallback: async () => "fallback",
      native: () => { nativeCalls(); return new Promise<string>((_resolve, reject) => { release = () => reject(down()); }); },
    });
    const concurrent = await Promise.all([1, 2, 3].map(() => withNativeEmbeddingFailover({
      model: "m", now: () => later, fallback: async () => "fallback", native: async () => { nativeCalls(); return "native"; },
    })));
    expect(concurrent.every((entry) => entry.served === "fallback")).toBe(true);
    expect(nativeCalls).toHaveBeenCalledOnce();
    release();
    await expect(probe).resolves.toMatchObject({ served: "fallback" });
    // The failed probe paused it again for a full window, without needing three more failures.
    expect(nativePerplexityTransportFor(openRouter, env, later + 1)).toBeNull();
    // A successful probe after the next pause closes the breaker.
    const reopened = later + NATIVE_EMBEDDING_PAUSE_MS + 2;
    await expect(withNativeEmbeddingFailover({ model: "m", now: () => reopened, fallback: async () => "fallback", native: async () => "native" })).resolves.toMatchObject({ served: "native" });
    expect(nativePerplexityTransportFor(openRouter, env, reopened + 1)).not.toBeNull();
  });
});

describe("malformed native response shapes", () => {
  beforeEach(() => { resetNativeEmbeddingBreaker(); vi.spyOn(console, "warn").mockImplementation(() => undefined); });
  afterEach(() => vi.restoreAllMocks());
  const call = (body: unknown, onUsage = vi.fn(), values = ["a"], status = 200) => embedPerplexity({
    model: "pplx-embed-v1-0.6b", apiKey: "k", values, onUsage,
    fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status })),
  }).then(() => null, (caught: unknown) => caught);

  it.each([
    ["a null root", null],
    ["a string root", "oops"],
    ["an array root", []],
    ["a number root", 7],
  ])("%s is a typed invalid-response failure, so failover and the breaker see it", async (_name, body) => {
    const error = await call(body);
    expect(error).toBeInstanceOf(NativeEmbeddingError);
    expect((error as NativeEmbeddingError).code).toBe("invalid-response");
    expect((error as NativeEmbeddingError).countsTowardBreaker).toBe(true);
    const fallback = vi.fn(async () => "openrouter");
    const result = await withNativeEmbeddingFailover({ model: "m", native: async () => { throw error; }, fallback });
    expect(result.served).toBe("fallback");
  });

  it("a null root on an HTTP error still reports the HTTP failure, and a null usage is not dereferenced", async () => {
    expect(((await call(null, vi.fn(), ["a"], 503)) as NativeEmbeddingError).code).toBe("http-error");
    expect(((await call({ usage: null, data: [] })) as NativeEmbeddingError).code).toBe("usage-missing");
  });

  it.each([
    ["a null item", [null]],
    ["a string item", ["x"]],
    ["a missing index", [{ embedding: encoded() }]],
    ["a fractional index", [{ index: 0.5, embedding: encoded() }]],
    ["a non-string embedding", [{ index: 0, embedding: 5 }]],
    ["a wrong-length vector", [{ index: 0, embedding: Buffer.alloc(512, 1).toString("base64") }]],
    ["a zero vector", [{ index: 0, embedding: Buffer.alloc(1024).toString("base64") }]],
  ])("%s settles the billed usage once, then fails as typed invalid-vectors", async (_name, data) => {
    const onUsage = vi.fn();
    const error = await call({ usage: { prompt_tokens: 9 }, data }, onUsage);
    expect(error).toBeInstanceOf(NativeEmbeddingError);
    expect((error as NativeEmbeddingError).code).toBe("invalid-vectors");
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(9);
  });

  it("a null item among valid ones fails the whole response typed, and counts toward the breaker", async () => {
    const error = await call({ usage: { prompt_tokens: 4 }, data: [{ index: 0, embedding: encoded() }, null] }, vi.fn(), ["a", "b"]);
    expect(error).toBeInstanceOf(NativeEmbeddingError);
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT; attempt++) {
      await withNativeEmbeddingFailover({ model: "m", native: async () => { throw error; }, fallback: async () => "ok", now: () => 0 });
    }
    expect(nativePerplexityTransportFor(openRouter, { PERPLEXITY_API_KEY: "k" }, 1)).toBeNull();
  });

  it("a rejected settlement with a null-item body is still the caller's own error (receipt first, no failover)", async () => {
    const journal = new Error("journal down");
    const error = await call({ usage: { prompt_tokens: 3 }, data: [null] }, vi.fn(async () => { throw journal; }));
    expect(error).toBe(journal);
  });
});

describe("native breaker generations", () => {
  beforeEach(() => { resetNativeEmbeddingBreaker(); vi.spyOn(console, "warn").mockImplementation(() => undefined); });
  afterEach(() => vi.restoreAllMocks());
  const env = { PERPLEXITY_API_KEY: "native" };
  const down = () => new NativeEmbeddingError("transport", "down");
  const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
  const open = async (at: number) => {
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT; attempt++) {
      await withNativeEmbeddingFailover({ model: "m", native: async () => { throw down(); }, fallback: async () => "ok", now: () => at });
    }
  };

  it("a late success from before the breaker opened does not clear the pause", async () => {
    const slow = deferred<string>();
    const first = withNativeEmbeddingFailover({ model: "m", now: () => 0, native: () => slow.promise, fallback: async () => "fallback" });
    await open(0);
    expect(nativePerplexityTransportFor(openRouter, env, 1)).toBeNull();
    slow.resolve("native");
    await expect(first).resolves.toMatchObject({ served: "native" });
    expect(nativePerplexityTransportFor(openRouter, env, 1)).toBeNull();
  });

  it("a late success does not close the breaker while its half-open probe is in flight, and the probe still decides", async () => {
    const slow = deferred<string>();
    const first = withNativeEmbeddingFailover({ model: "m", now: () => 0, native: () => slow.promise, fallback: async () => "fallback" });
    await open(0);
    const later = NATIVE_EMBEDDING_PAUSE_MS + 1;
    const probe = deferred<string>();
    const probing = withNativeEmbeddingFailover({ model: "m", now: () => later, native: () => probe.promise, fallback: async () => "fallback" });
    slow.resolve("native");
    await first;
    // Not closed by the stale success: a second caller during the probe still goes to the fallback.
    const nativeCalls = vi.fn();
    const other = await withNativeEmbeddingFailover({ model: "m", now: () => later, native: async () => { nativeCalls(); return "native"; }, fallback: async () => "fallback" });
    expect(other.served).toBe("fallback");
    expect(nativeCalls).not.toHaveBeenCalled();
    probe.reject(down());
    await expect(probing).resolves.toMatchObject({ served: "fallback" });
    expect(nativePerplexityTransportFor(openRouter, env, later + 1)).toBeNull();
  });

  it("a late failure from an older generation neither reopens a closed breaker nor counts toward the next window", async () => {
    const slow = deferred<string>();
    const first = withNativeEmbeddingFailover({ model: "m", now: () => 0, native: () => slow.promise, fallback: async () => "fallback" });
    await open(0);
    const later = NATIVE_EMBEDDING_PAUSE_MS + 1;
    await expect(withNativeEmbeddingFailover({ model: "m", now: () => later, native: async () => "native", fallback: async () => "x" })).resolves.toMatchObject({ served: "native" });
    expect(nativePerplexityTransportFor(openRouter, env, later + 1)).not.toBeNull();
    slow.reject(down());
    await expect(first).resolves.toMatchObject({ served: "fallback" });
    expect(nativePerplexityTransportFor(openRouter, env, later + 2)).not.toBeNull();
    // It was ignored, not counted: a full limit of fresh failures is still needed to open again.
    for (let attempt = 0; attempt < NATIVE_EMBEDDING_FAILURE_LIMIT - 1; attempt++) {
      await withNativeEmbeddingFailover({ model: "m", native: async () => { throw down(); }, fallback: async () => "ok", now: () => later });
    }
    expect(nativePerplexityTransportFor(openRouter, env, later + 3)).not.toBeNull();
  });

  it("a late failure during the half-open probe does not reopen or release it", async () => {
    const slow = deferred<string>();
    const first = withNativeEmbeddingFailover({ model: "m", now: () => 0, native: () => slow.promise, fallback: async () => "fallback" });
    await open(0);
    const later = NATIVE_EMBEDDING_PAUSE_MS + 1;
    const probe = deferred<string>();
    const probing = withNativeEmbeddingFailover({ model: "m", now: () => later, native: () => probe.promise, fallback: async () => "fallback" });
    slow.reject(down());
    await first;
    // The stale failure did not release the probe slot: another caller still cannot take native.
    const nativeCalls = vi.fn();
    await withNativeEmbeddingFailover({ model: "m", now: () => later, native: async () => { nativeCalls(); return "native"; }, fallback: async () => "fallback" });
    expect(nativeCalls).not.toHaveBeenCalled();
    probe.resolve("native");
    await expect(probing).resolves.toMatchObject({ served: "native" });
    expect(nativePerplexityTransportFor(openRouter, env, later + 1)).not.toBeNull();
  });
});

describe("native INT8 and OpenRouter float vectors share one index space", () => {
  const cosine = (a: number[], b: number[]) => a.reduce((sum, value, index) => sum + value * b[index]!, 0) / (Math.hypot(...a) * Math.hypot(...b));
  // Deterministic pseudo-random sample: a fixed LCG, so the assertion never flakes.
  const sample = (seed: number) => { let state = seed; return Array.from({ length: 1024 }, () => { state = (state * 1664525 + 1013904223) % 2 ** 32; return (state / 2 ** 32 - 0.5) * 254; }); };

  it("native integers normalize to the same unit vector as OpenRouter's floats (the integers over 128)", async () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const ints = sample(seed).map((value) => Math.max(-127, Math.min(127, Math.round(value))));
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ usage: { prompt_tokens: 3 },
        data: [{ index: 0, embedding: Buffer.from(Int8Array.from(ints)).toString("base64") }] }));
      const { embeddings } = await embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "k", values: ["a"], fetch, onUsage: vi.fn() });
      const openRouterFloats = ints.map((value) => value / 128);
      const norm = Math.hypot(...openRouterFloats);
      expect(cosine(embeddings[0]!, openRouterFloats.map((value) => value / norm))).toBeGreaterThanOrEqual(0.999999);
    }
  });

  it("even against unquantized floats, INT8 quantization keeps cosine above 0.999 (bounds mixed-transport index error)", async () => {
    for (const seed of [11, 12, 13]) {
      const floats = sample(seed);
      const ints = floats.map((value) => Math.max(-127, Math.min(127, Math.round(value))));
      expect(cosine(ints, floats)).toBeGreaterThan(0.999);
    }
  });
});

describe("native Perplexity embeddings", () => {
  const response = (body: unknown, status = 200) => vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status, headers: { "retry-after": "3" } }));

  it("resolves an explicit native route while preserving full dimensions", () => {
    const config = embeddingConfigSchema.parse({ modelUri: "llm://perplexity/pplx-embed-v1-0.6b", target: "hosted" });
    expect(resolveEmbeddingRoute(config)).toMatchObject({ provider: "perplexity", model: "pplx-embed-v1-0.6b", dimensions: 1024, runtime: "remote" });
    expect(() => embeddingConfigSchema.parse({ ...config, dimensions: 512 })).toThrow();
  });

  it("decodes signed INT8, restores input order and normalizes after metering actual tokens", async () => {
    const order: string[] = [];
    const fetch = response({ usage: { prompt_tokens: 73 }, data: [{ index: 1, embedding: encoded() }, { index: 0, embedding: encoded() }] });
    const result = await embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "test", values: ["first", "second"], fetch,
      onUsage: tokens => { order.push(`usage:${tokens}`); } });
    expect(order).toEqual(["usage:73"]);
    expect(result.usage.tokens).toBe(73);
    expect(result.embeddings[0]!.slice(0, 2)).toEqual([1 / 32, -1 / 32]);
    expect(Math.hypot(...result.embeddings[0]!)).toBeCloseTo(1);
    expect(fetch.mock.calls[0]![0]).toBe("https://api.perplexity.ai/v1/embeddings");
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body))).toEqual({ model: "pplx-embed-v1-0.6b", input: ["first", "second"], encoding_format: "base64_int8" });
  });

  it.each([
    { data: [] },
    { data: [{ index: 0, embedding: "invalid" }] },
    { data: [{ index: 0, embedding: Buffer.alloc(1024).toString("base64") }] },
    { data: [{ index: 1, embedding: encoded() }] },
  ])("meters malformed paid responses before rejecting vectors", async ({ data }) => {
    const onUsage = vi.fn();
    await expect(embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "test", values: ["first"], onUsage,
      fetch: response({ usage: { prompt_tokens: 19 }, data }) })).rejects.toThrow();
    expect(onUsage).toHaveBeenCalledExactlyOnceWith(19);
  });

  it("keeps a body that is not JSON out of the error and its cause, and never follows a redirect", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const marker = "INTERNAL-ONLY-BODY service-token=abc123";
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(`<html>${marker}</html>`, { status: 502 }));
    const error = await embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "test", values: ["first"], onUsage: vi.fn(), fetch })
      .then(() => new Error("resolved"), (caught: unknown) => caught as Error & { cause?: unknown });
    expect(error.message).toBe("Native Perplexity embedding response could not be decoded");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toContain(marker);
    expect(fetch.mock.calls[0]![1]!.redirect).toBe("error");
    warn.mockRestore();
  });

  it("exposes status and retry delay without reflecting provider response content", async () => {
    const onUsage = vi.fn();
    await expect(embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "test", values: ["first"], onUsage,
      fetch: response({ error: "private response" }, 429) })).rejects.toMatchObject({ statusCode: 429, responseHeaders: { "retry-after": "3" } });
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("preserves throttling metadata for a non-JSON error body", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("upstream unavailable", { status: 429, headers: { "retry-after": "7" } }));
    await expect(embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "test", values: ["first"], onUsage: vi.fn(), fetch }))
      .rejects.toMatchObject({ statusCode: 429, isRetryable: true, responseHeaders: { "retry-after": "7" } });
  });

  it("rejects unsupported spaces and oversized inputs before making a paid request", async () => {
    const fetch = response({});
    for (const override of [{ dimensions: 512 }, { model: "unregistered" }, { values: ["x".repeat(120_001)] }, { values: [] }]) {
      await expect(embedPerplexity({ model: "pplx-embed-v1-0.6b", apiKey: "test", values: ["first"], onUsage: vi.fn(), fetch, ...override })).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
