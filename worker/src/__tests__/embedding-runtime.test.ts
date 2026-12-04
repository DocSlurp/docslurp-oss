import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetNativeEmbeddingBreaker } from "@docslurp/shared";
import { fromEnv } from "../config.js";
import { createConcurrencyLimiter } from "../lib/bounded-concurrency.js";
import type { EmbeddingProfile } from "../models.js";
import type { RemoteEmbeddingUsage } from "../stages/embedding-runtime.js";
import {
  buildHeuristicDocumentSummary,
  contextualizeChunksForEmbedding,
  embedTextChunks,
  remoteEmbeddingProviderOptions,
  packEmbeddingBatches,
} from "../stages/embedding-runtime.js";
import {
  MemoryProviderRateStore,
  ProviderRateLimiter,
  readProviderRateLimitConfig,
  setProviderRateLimiterForTests,
} from "../lib/provider-rate-limit.js";

const transformersMock = vi.hoisted(() => ({
  env: { cacheDir: "read-only-package-cache" },
  pipeline: vi.fn(async () => async (input: string | string[]) => {
    const texts = Array.isArray(input) ? input : [input];
    return {
      tolist: () =>
        texts.map((text) =>
          Array.from({ length: 8 }, (_, index) =>
            (text.charCodeAt(index % text.length) || index) / 255,
          ),
        ),
    };
  }),
}));

const aiMock = vi.hoisted(() => ({
  embedMany: vi.fn(async (args: { values: string[] }) => ({
    embeddings: args.values.map((value) =>
      Array.from({ length: 8 }, (_, index) => value.length + index),
    ),
    usage: { tokens: args.values.length * 10 },
  })),
}));
const openAiMock = vi.hoisted(() => ({
  createOpenAI: vi.fn(() => ({
    embedding: (model: string) => ({ model }),
  })),
}));

vi.mock("@huggingface/transformers", () => transformersMock);
vi.mock("ai", () => aiMock);
const textMock = vi.hoisted(() => vi.fn());
vi.mock("../lib/ai.js", () => ({ generateOpenRouterText: textMock }));
vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: openAiMock.createOpenAI,
  openai: {
    embedding: (model: string) => ({ model }),
  },
}));

const originalDtype = process.env.DOCSLURP_LOCAL_TRANSFORMERSJS_DTYPE;

describe("buildHeuristicDocumentSummary", () => {
  it("selects the first sentence through normalized whitespace", () => {
    expect(buildHeuristicDocumentSummary("Brief", "# Brief\nVersion 3.1 is ready!\nDetails follow.")).toBe("Version 3.1 is ready!");
    expect(buildHeuristicDocumentSummary("Brief", "? A prose summary. Second sentence.")).toBe("? A prose summary.");
  });

  it("truncates long text without a sentence terminator", () => {
    const text = "quarterly results by region ".repeat(1_280);
    const started = performance.now();
    expect(buildHeuristicDocumentSummary("Brief", text)).toBe(`${text.slice(0, 237).trimEnd()}...`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("embedTextChunks", () => {
  beforeEach(() => {
    // The OpenAI key is passed to the SDK explicitly (never read from the environment by the SDK); a test-only value.
    vi.stubEnv("OPENAI_API_KEY", "openai-test-only");
    // The vLLM fixtures below listen on a non-standard port, so the operator allows it.
    vi.stubEnv("DOCSLURP_TENANT_LOCAL_MODEL_PORTS", "11434,8000,1234,18100");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    transformersMock.pipeline.mockClear();
    aiMock.embedMany.mockClear();
    openAiMock.createOpenAI.mockClear();

    if (originalDtype === undefined) {
      delete process.env.DOCSLURP_LOCAL_TRANSFORMERSJS_DTYPE;
    } else {
      process.env.DOCSLURP_LOCAL_TRANSFORMERSJS_DTYPE = originalDtype;
    }
  });

  it("uses isolated DeepInfra credentials and journals usage before rejecting malformed vectors", async () => {
    const profile: EmbeddingProfile = { profile: "cheapest-hosted", target: "hosted", modelUri: "llm://deepinfra/BAAI/bge-m3", runtime: "remote", provider: "deepinfra", model: "BAAI/bge-m3", baseUrl: "https://api.deepinfra.com/v1/openai", dimensions: 1024, task: "document", normalize: true, batchSize: 2, lateChunking: false, lateChunkingWindow: 2 };
    const onRemoteUsage = vi.fn();
    aiMock.embedMany.mockResolvedValueOnce({ embeddings: [Array(1024).fill(1)], usage: { tokens: 17 } });
    const args = { privacyMode: "standard" as const, chunks: ["generic document passage"], profile, config: { ...fromEnv(), deepInfraApiKey: "deepinfra-test-only" }, onRemoteUsage };
    const result = await embedTextChunks(args);
    expect(openAiMock.createOpenAI).toHaveBeenCalledWith({ apiKey: "deepinfra-test-only", baseURL: "https://api.deepinfra.com/v1/openai", fetch: expect.any(Function) });
    expect(remoteEmbeddingProviderOptions(profile)).toBeUndefined();
    expect(result.totalTokens).toBe(17);
    expect(Math.hypot(...result.vectors[0]!)).toBeCloseTo(1, 12);
    aiMock.embedMany.mockResolvedValueOnce({ embeddings: [Array(768).fill(1)], usage: { tokens: 19 } });
    await expect(embedTextChunks(args)).rejects.toThrow("exactly 1024");
    expect(onRemoteUsage).toHaveBeenLastCalledWith(expect.objectContaining({ inputTokens: 19 }));
  });

  it("rejects hosted OpenAI vectors that cannot be fitted to the requested dimensions", async () => {
    const profile: EmbeddingProfile = { profile: "cheapest-hosted", target: "hosted", modelUri: "llm://openai/text-embedding-3-small", runtime: "remote", provider: "openai", model: "text-embedding-3-small", baseUrl: null, dimensions: 4, task: "document", normalize: true, batchSize: 1, lateChunking: false, lateChunkingWindow: 2, supportsCustomDimensions: true };
    const onRemoteUsage = vi.fn();
    aiMock.embedMany.mockResolvedValueOnce({ embeddings: [Array(2).fill(1)], usage: { tokens: 9 } });
    await expect(embedTextChunks({ chunks: ["generic text"], profile, config: fromEnv(), privacyMode: "standard", onRemoteUsage })).rejects.toThrow("match requested dimensions");
    expect(onRemoteUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 9 }));
    aiMock.embedMany.mockResolvedValueOnce({ embeddings: [Array(4).fill(Number.MAX_VALUE)], usage: { tokens: 11 } });
    await expect(embedTextChunks({ chunks: ["generic text"], profile, config: fromEnv(), privacyMode: "standard", onRemoteUsage })).rejects.toThrow("finite nonzero vectors");
    expect(onRemoteUsage).toHaveBeenLastCalledWith(expect.objectContaining({ inputTokens: 11 }));
  });

  it("packs hosted requests by count and UTF-8 upper bound without dropping inputs", () => {
    const chunks = ["a".repeat(60_000), "b".repeat(60_000), "é".repeat(20_000), "last"];
    const batches = packEmbeddingBatches(chunks, 128, 120_000);
    expect(batches.flat()).toEqual(chunks);
    expect(batches).toHaveLength(2);
    for (const batch of batches) expect(batch.reduce((sum, text) => sum + new TextEncoder().encode(text).byteLength + 8, 0)).toBeLessThanOrEqual(120_000);
    expect(packEmbeddingBatches(["a", "b", "c"], 2)).toEqual([["a", "b"], ["c"]]);
    expect(() => packEmbeddingBatches(["a".repeat(120_000)], 128, 120_000)).toThrow("reduce chunk size");
  });

  it("uses registered OpenRouter embeddings with exact vectors and actual usage", async () => {
    const profile: EmbeddingProfile = { profile: "cheapest-hosted", target: "hosted", modelUri: "llm://openrouter/perplexity/pplx-embed-v1-0.6b", runtime: "remote", provider: "openrouter", model: "perplexity/pplx-embed-v1-0.6b", baseUrl: null, dimensions: 1024, task: "document", normalize: true, batchSize: 32, lateChunking: false, lateChunkingWindow: 2 };
    const onRemoteUsage = vi.fn();
    const args = { chunks: ["A guide requires two replaceable batteries."], profile, privacyMode: "standard" as const, config: { ...fromEnv(), openRouterApiKey: "router-key", perplexityApiKey: undefined }, onRemoteUsage };
    aiMock.embedMany.mockResolvedValueOnce({ embeddings: [Array.from({ length: 1024 }, () => 1)], usage: { tokens: 12 } });
    const result = await embedTextChunks(args);
    expect(openAiMock.createOpenAI).toHaveBeenCalledWith({ apiKey: "router-key", baseURL: "https://openrouter.ai/api/v1", fetch: expect.any(Function) });
    expect(result.vectors[0]).toHaveLength(1024);
    expect(Math.hypot(...result.vectors[0]!)).toBeCloseTo(1);
    expect(onRemoteUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 12, chunks: 1 }));
    aiMock.embedMany.mockResolvedValueOnce({ embeddings: [[1, 2]], usage: { tokens: 14 } });
    await expect(embedTextChunks(args)).rejects.toThrow("invalid dimensions");
    expect(onRemoteUsage).toHaveBeenLastCalledWith(expect.objectContaining({ inputTokens: 14 }));
    await expect(embedTextChunks({ ...args, config: { ...args.config, openRouterApiKey: "" } })).rejects.toThrow("OPENROUTER_API_KEY");
  });

  it("meters native Perplexity batches once before validating signed INT8 vectors", async () => {
    const profile: EmbeddingProfile = { profile: "cheapest-hosted", target: "hosted", modelUri: "llm://perplexity/pplx-embed-v1-0.6b", runtime: "remote",
      provider: "perplexity", model: "pplx-embed-v1-0.6b", baseUrl: null, dimensions: 1024, task: "document", normalize: true, batchSize: 32,
      lateChunking: false, lateChunkingWindow: 2 };
    const onRemoteUsage = vi.fn();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 12 }, data: [{ index: 0, embedding: Buffer.alloc(1024, 1).toString("base64") }] }))
      .mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 14 }, data: [] }));
    vi.stubGlobal("fetch", fetch);
    const args = { chunks: ["A guide requires two batteries."], profile, privacyMode: "standard" as const,
      config: { ...fromEnv(), perplexityApiKey: "native-key" }, onRemoteUsage };
    try {
      const result = await embedTextChunks(args);
      expect(result.vectors[0]).toHaveLength(1024);
      expect(Math.hypot(...result.vectors[0]!)).toBeCloseTo(1);
      expect(onRemoteUsage).toHaveBeenCalledExactlyOnceWith({ inputTokens: 12, chunks: 1 });
      await expect(embedTextChunks(args)).rejects.toThrow("omitted vectors");
      expect(onRemoteUsage).toHaveBeenLastCalledWith({ inputTokens: 14, chunks: 1 });
    } finally { vi.unstubAllGlobals(); }
  });

  describe("native-first transport for an OpenRouter-routed Perplexity embedding", () => {
    const profile: EmbeddingProfile = { profile: "cheapest-hosted", target: "hosted", modelUri: "llm://openrouter/perplexity/pplx-embed-v1-0.6b", runtime: "remote",
      provider: "openrouter", model: "perplexity/pplx-embed-v1-0.6b", baseUrl: null, dimensions: 1024, task: "document", normalize: true, batchSize: 32,
      lateChunking: false, lateChunkingWindow: 2 };
    const nativeBody = (tokens: number) => Response.json({ usage: { prompt_tokens: tokens }, data: [{ index: 0, embedding: Buffer.alloc(1024, 1).toString("base64") }] });
    const baseArgs = (onRemoteUsage: ReturnType<typeof vi.fn>, perplexityApiKey?: string) => ({ chunks: ["A guide requires two batteries."], profile, privacyMode: "standard" as const,
      config: { ...fromEnv(), openRouterApiKey: "router-key", perplexityApiKey },
      onRemoteUsage: onRemoteUsage as unknown as (usage: RemoteEmbeddingUsage) => Promise<void> });
    beforeEach(() => { resetNativeEmbeddingBreaker(); aiMock.embedMany.mockClear(); vi.stubEnv("DOCSLURP_EMBEDDING_NATIVE_PERPLEXITY", ""); });
    afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

    it("serves the batch from the native endpoint with the same index space and usage naming the native host", async () => {
      const fetch = vi.fn().mockResolvedValueOnce(nativeBody(12));
      vi.stubGlobal("fetch", fetch);
      const onRemoteUsage = vi.fn();
      const result = await embedTextChunks(baseArgs(onRemoteUsage, "native-key"));
      expect(aiMock.embedMany).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0]![0])).toBe("https://api.perplexity.ai/v1/embeddings");
      expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toMatchObject({ model: "pplx-embed-v1-0.6b", encoding_format: "base64_int8" });
      expect(result.vectors[0]).toHaveLength(1024);
      expect(Math.hypot(...result.vectors[0]!)).toBeCloseTo(1);
      // Metered once, by the native call, and named for the host that answered.
      expect(onRemoteUsage).toHaveBeenCalledExactlyOnceWith({ inputTokens: 12, chunks: 1, served: { provider: "perplexity", model: "pplx-embed-v1-0.6b" } });
    });

    it("gives the vectors OpenRouter would: the integers over 128 normalize to the native vector", async () => {
      const ints = Array.from({ length: 1024 }, (_, index) => ((index * 37) % 255) - 127);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 5 },
        data: [{ index: 0, embedding: Buffer.from(Int8Array.from(ints)).toString("base64") }] })));
      aiMock.embedMany.mockResolvedValueOnce({ embeddings: [ints.map((value) => value / 128)], usage: { tokens: 5 } });
      const native = await embedTextChunks(baseArgs(vi.fn(), "native-key"));
      const viaOpenRouter = await embedTextChunks(baseArgs(vi.fn(), undefined));
      native.vectors[0]!.forEach((value, index) => expect(value).toBeCloseTo(viaOpenRouter.vectors[0]![index]!, 9));
    });

    it("fails over to OpenRouter on a native error without failing the embedding, and records both calls", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      // A paid but empty native response (usage then no vectors), then an HTTP error: both fall back.
      const fetch = vi.fn().mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 14 }, data: [] }))
        .mockResolvedValueOnce(new Response("{}", { status: 503 }));
      vi.stubGlobal("fetch", fetch);
      aiMock.embedMany.mockResolvedValue({ embeddings: [Array.from({ length: 1024 }, () => 1)], usage: { tokens: 12 } });
      const onRemoteUsage = vi.fn();
      const first = await embedTextChunks(baseArgs(onRemoteUsage, "native-key"));
      expect(first.vectors[0]).toHaveLength(1024);
      expect(onRemoteUsage).toHaveBeenNthCalledWith(1, { inputTokens: 14, chunks: 1, served: { provider: "perplexity", model: "pplx-embed-v1-0.6b" } });
      expect(onRemoteUsage).toHaveBeenNthCalledWith(2, expect.objectContaining({ inputTokens: 12, chunks: 1, nativeFailover: true }));
      expect(onRemoteUsage.mock.calls[1]![0].served).toBeUndefined();
      const second = await embedTextChunks(baseArgs(vi.fn(), "native-key"));
      expect(second.vectors[0]).toHaveLength(1024);
      expect(aiMock.embedMany).toHaveBeenCalledTimes(2);
      aiMock.embedMany.mockReset();
    });

    it("stays on OpenRouter without a native key or when the native route is switched off", async () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      aiMock.embedMany.mockResolvedValue({ embeddings: [Array.from({ length: 1024 }, () => 1)], usage: { tokens: 12 } });
      const onRemoteUsage = vi.fn();
      await embedTextChunks(baseArgs(onRemoteUsage, undefined));
      vi.stubEnv("DOCSLURP_EMBEDDING_NATIVE_PERPLEXITY", "off");
      await embedTextChunks(baseArgs(onRemoteUsage, "native-key"));
      expect(fetch).not.toHaveBeenCalled();
      expect(aiMock.embedMany).toHaveBeenCalledTimes(2);
      expect(onRemoteUsage).toHaveBeenCalledWith(expect.not.objectContaining({ served: expect.anything() }));
      aiMock.embedMany.mockReset();
    });

    const okVectors = () => ({ embeddings: [Array.from({ length: 1024 }, () => 1)], usage: { tokens: 12 } });
    const withSpiedLimiter = async (run: (spies: { acquire: ReturnType<typeof vi.spyOn>; reportThrottle: ReturnType<typeof vi.spyOn> }) => Promise<void>) => {
      const limiter = new ProviderRateLimiter(new MemoryProviderRateStore(), readProviderRateLimitConfig({}));
      setProviderRateLimiterForTests(limiter);
      try { await run({ acquire: vi.spyOn(limiter, "acquire"), reportThrottle: vi.spyOn(limiter, "reportThrottle") }); }
      finally { setProviderRateLimiterForTests(null); aiMock.embedMany.mockReset(); }
    };

    it("accounts each transport on its own limiter bucket: a native 429 throttles Perplexity only, OpenRouter's answer settles on OpenRouter", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 429, headers: { "retry-after": "1" } })));
      aiMock.embedMany.mockResolvedValue(okVectors());
      await withSpiedLimiter(async ({ acquire, reportThrottle }) => {
        await embedTextChunks(baseArgs(vi.fn(), "native-key"));
        expect(acquire.mock.calls.map((call: unknown[]) => (call[0] as { provider: string }).provider)).toEqual(["perplexity", "openrouter"]);
        expect(reportThrottle.mock.calls.map((call: unknown[]) => (call[0] as { provider: string }).provider)).toEqual(["perplexity"]);
      });
    });

    it("an OpenRouter 429 throttles OpenRouter, never Perplexity, and the retry loop does not call native again", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 503 }));
      vi.stubGlobal("fetch", fetch);
      const throttled = Object.assign(new Error("Rate limit reached"), { statusCode: 429, responseBody: "rate_limit_exceeded", responseHeaders: { "retry-after-ms": "5" }, isRetryable: true });
      aiMock.embedMany.mockRejectedValueOnce(throttled).mockResolvedValue(okVectors());
      await withSpiedLimiter(async ({ acquire, reportThrottle }) => {
        await embedTextChunks(baseArgs(vi.fn(), "native-key"));
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(aiMock.embedMany).toHaveBeenCalledTimes(2);
        expect(acquire.mock.calls.map((call: unknown[]) => (call[0] as { provider: string }).provider)).toEqual(["perplexity", "openrouter", "openrouter"]);
        expect(reportThrottle.mock.calls.map((call: unknown[]) => (call[0] as { provider: string }).provider)).toEqual(["openrouter"]);
      });
    });

    it("a usage-journal failure after a valid native response is not a transport failure: no OpenRouter call, no breaker count", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fetch = vi.fn().mockImplementation(async () => nativeBody(12));
      vi.stubGlobal("fetch", fetch);
      const journalFailure = Object.assign(new Error("connection terminated unexpectedly"), { isRetryable: true });
      for (let attempt = 0; attempt < 4; attempt++) {
        await expect(embedTextChunks(baseArgs(vi.fn().mockRejectedValue(journalFailure), "native-key"))).rejects.toBe(journalFailure);
      }
      expect(aiMock.embedMany).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(4);
    });

    it("a hung native host times out on its own deadline and OpenRouter answers; both receipts are journaled independently", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.stubEnv("WORKER_AI_REQUEST_TIMEOUT_MS", "30");
      vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      })));
      aiMock.embedMany.mockResolvedValue(okVectors());
      const onRemoteUsage = vi.fn();
      const result = await embedTextChunks(baseArgs(onRemoteUsage, "native-key"));
      expect(result.vectors[0]).toHaveLength(1024);
      expect(onRemoteUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ inputTokens: 12, nativeFailover: true }));
      aiMock.embedMany.mockReset();
    });

    it("never tries the native host for a project's private-privacy refusal", async () => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      await expect(embedTextChunks({ ...baseArgs(vi.fn(), "native-key"), privacyMode: "local-only" as const })).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("uses the cached JS transformers pipeline for local embeddings", async () => {
    const profile: EmbeddingProfile = {
      profile: "good-fast-local",
      target: "local",
      modelUri: "llm://transformers.js/Xenova/bge-m3",
      runtime: "local",
      provider: "transformers.js",
      model: "Xenova/bge-m3",
      baseUrl: null,
      dimensions: 8,
      task: "document",
      normalize: true,
      batchSize: 2,
      lateChunking: false,
      lateChunkingWindow: 2,
    };

    const first = await embedTextChunks({ privacyMode: "standard",
      chunks: ["alpha chunk", "beta chunk"],
      profile,
      config: fromEnv(),
    });
    const second = await embedTextChunks({ privacyMode: "standard",
      chunks: ["gamma chunk"],
      profile,
      config: fromEnv(),
    });

    expect(transformersMock.env.cacheDir).toBe(join(homedir(), ".cache", "docslurp", "transformers"));
    expect(transformersMock.pipeline).toHaveBeenCalledTimes(1);
    expect(transformersMock.pipeline).toHaveBeenCalledWith(
      "feature-extraction",
      "Xenova/bge-m3",
      { dtype: "q8", cache_dir: join(homedir(), ".cache", "docslurp", "transformers") },
    );

    expect(first.vectors).toHaveLength(2);
    expect(first.vectors[0]).toHaveLength(8);
    expect(first.usage.runtime).toBe("local");
    expect(first.usage.provider).toBe("transformers.js");
    expect(first.usage.cache_hit).toBe(false);
    expect(first.totalTokens).toBeGreaterThan(0);

    expect(second.vectors).toHaveLength(1);
    expect(second.vectors[0]).toHaveLength(8);
    expect(second.usage.cache_hit).toBe(true);
  });

  it("batches remote embeddings with the tuned profile batch size", async () => {
    const profile: EmbeddingProfile = {
      profile: "cheapest-hosted",
      target: "hosted",
      modelUri: "llm://openai/text-embedding-3-small",
      runtime: "remote",
      provider: "openai",
      model: "text-embedding-3-small",
      baseUrl: null,
      dimensions: 8,
      task: "document",
      normalize: true,
      batchSize: 2,
      lateChunking: false,
      lateChunkingWindow: 2,
      supportsCustomDimensions: true,
    };

    const persisted: Array<{ inputTokens: number; chunks: number; requests: number }> = [];
    const result = await embedTextChunks({ privacyMode: "standard",
      onRemoteUsage: async (usage) => { persisted.push({ ...usage, requests: aiMock.embedMany.mock.calls.length }); },
      chunks: ["a", "bb", "ccc", "dddd", "eeeee"],
      profile,
      config: fromEnv(),
    });

    expect(aiMock.embedMany).toHaveBeenCalledTimes(3);
    expect(aiMock.embedMany.mock.calls.map(([args]) => args.values)).toEqual([
      ["a", "bb"],
      ["ccc", "dddd"],
      ["eeeee"],
    ]);
    expect(result.vectors).toHaveLength(5);
    expect(result.totalTokens).toBe(50);
    expect(persisted).toEqual([
      { inputTokens: 20, chunks: 2, requests: 1 },
      { inputTokens: 20, chunks: 2, requests: 2 },
      { inputTokens: 10, chunks: 1, requests: 3 },
    ]);
    aiMock.embedMany.mockClear();
    await expect(embedTextChunks({ privacyMode: "standard", chunks: ["a", "b", "c"], profile, config: fromEnv(),
      onRemoteUsage: async () => { throw new Error("ledger unavailable"); },
    })).rejects.toThrow("ledger unavailable");
    expect(aiMock.embedMany).toHaveBeenCalledTimes(1);
    expect(result.usage).toMatchObject({
      runtime: "remote",
      provider: "openai",
      batchSize: 2,
      tokens: 50,
    });
  });

  it("overlaps remote batches up to batchConcurrency, keeps vector order and stops after a refused usage write", async () => {
    const profile: EmbeddingProfile = {
      profile: "cheapest-hosted", target: "hosted", modelUri: "llm://openai/text-embedding-3-small", runtime: "remote",
      provider: "openai", model: "text-embedding-3-small", baseUrl: null, dimensions: 8, task: "document", normalize: false,
      batchSize: 1, lateChunking: false, lateChunkingWindow: 2, supportsCustomDimensions: true,
    };
    let inFlight = 0;
    let peak = 0;
    const slowEmbed = async (args: { values: string[] }) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Later batches finish first, so completion order differs from input order.
      await new Promise((resolve) => setTimeout(resolve, 40 - args.values[0]!.length * 5));
      inFlight--;
      return { embeddings: args.values.map((value) => Array.from({ length: 8 }, () => value.length)), usage: { tokens: 10 } };
    };
    aiMock.embedMany.mockImplementation(slowEmbed as never);
    try {
      const chunks = ["a", "bb", "ccc", "dddd", "eeeee", "ffffff"];
      const usageCalls: number[] = [];
      const result = await embedTextChunks({ privacyMode: "standard", chunks, profile, config: fromEnv(), batchConcurrency: 3,
        onRemoteUsage: async () => { usageCalls.push(inFlight); } });
      expect(peak).toBe(3);
      expect(result.vectors.map((vector) => vector[0])).toEqual([1, 2, 3, 4, 5, 6]);
      expect(result.totalTokens).toBe(60);
      expect(usageCalls).toHaveLength(6);
      expect((result.usage.batches as Array<{ batchIndex: number }>).map((batch) => batch.batchIndex)).toEqual([1, 2, 3, 4, 5, 6]);

      aiMock.embedMany.mockClear();
      let recorded = 0;
      await expect(embedTextChunks({ privacyMode: "standard", chunks, profile, config: fromEnv(), batchConcurrency: 2,
        onRemoteUsage: async () => { recorded++; throw new Error("cost cap reached"); } })).rejects.toThrow("cost cap reached");
      // The two batches already in flight are paid for and recorded; no third batch starts.
      expect(aiMock.embedMany).toHaveBeenCalledTimes(2);
      expect(recorded).toBe(2);
    } finally {
      aiMock.embedMany.mockReset();
      aiMock.embedMany.mockImplementation((async (args: { values: string[] }) => ({
        embeddings: args.values.map((value) => Array.from({ length: 8 }, (_, index) => value.length + index)),
        usage: { tokens: args.values.length * 10 },
      })) as never);
    }
  });

  it("runs beforeBatch inside the shared slot, so queued batches of sibling callers are never sent after a stop", async () => {
    const profile: EmbeddingProfile = {
      profile: "cheapest-hosted", target: "hosted", modelUri: "llm://openai/text-embedding-3-small", runtime: "remote",
      provider: "openai", model: "text-embedding-3-small", baseUrl: null, dimensions: 8, task: "document", normalize: false,
      batchSize: 1, lateChunking: false, lateChunkingWindow: 2, supportsCustomDimensions: true,
    };
    aiMock.embedMany.mockImplementation((async (args: { values: string[] }) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { embeddings: args.values.map(() => Array.from({ length: 8 }, () => 1)), usage: { tokens: 10 } };
    }) as never);
    try {
      // Two "windows" share a 2-slot pool, each with 4 batches queued on it.
      const limiter = createConcurrencyLimiter(2);
      let capped = false;
      let recorded = 0;
      const call = (prefix: string) => embedTextChunks({
        privacyMode: "standard", chunks: [1, 2, 3, 4].map((n) => `${prefix}${n}`), profile, config: fromEnv(),
        batchConcurrency: 4, batchLimiter: limiter,
        beforeBatch: () => { if (capped) throw new Error("cost cap reached before sending"); },
        onRemoteUsage: async () => { recorded++; capped = true; },
      });
      const results = await Promise.allSettled([call("a"), call("b")]);
      expect(results.every((result) => result.status === "rejected")).toBe(true);
      // Only the two requests already holding slots were sent, and both were billed.
      expect(aiMock.embedMany).toHaveBeenCalledTimes(2);
      expect(recorded).toBe(2);
    } finally {
      aiMock.embedMany.mockReset();
      aiMock.embedMany.mockImplementation((async (args: { values: string[] }) => ({
        embeddings: args.values.map((value) => Array.from({ length: 8 }, (_, index) => value.length + index)),
        usage: { tokens: args.values.length * 10 },
      })) as never);
    }
  });

  it("retries a 429 under the fleet limiter instead of the AI SDK and feeds it to AIMD", async () => {
    const store = new MemoryProviderRateStore();
    const limiter = new ProviderRateLimiter(store, readProviderRateLimitConfig({ AI_RATE_LIMITS: "openai:text-embedding-*=tpm:6000000" }));
    setProviderRateLimiterForTests(limiter);
    const throttled = Object.assign(new Error("Rate limit reached"), {
      statusCode: 429, responseBody: "rate_limit_exceeded", responseHeaders: { "retry-after-ms": "5" }, isRetryable: true,
    });
    aiMock.embedMany.mockRejectedValueOnce(throttled);
    try {
      const result = await embedTextChunks({ privacyMode: "standard",
        chunks: ["alpha", "beta"],
        profile: {
          profile: "cheapest-hosted", target: "hosted", modelUri: "llm://openai/text-embedding-3-small", runtime: "remote", provider: "openai", model: "text-embedding-3-small",
          baseUrl: null, dimensions: 8, task: "document", normalize: true, batchSize: 8, lateChunking: false, lateChunkingWindow: 2,
          supportsCustomDimensions: true,
        },
        config: fromEnv(),
      });
      expect(result.vectors).toHaveLength(2);
      expect(aiMock.embedMany).toHaveBeenCalledTimes(2);
      expect(aiMock.embedMany.mock.calls.every(([args]) => (args as { maxRetries?: number }).maxRetries === 0)).toBe(true);
      const probe = await store.consume({ metaKey: "ai-rl:{openai:text-embedding-3-small}:meta", activeOrgsKey: "probe", orgId: null,
        now: Date.now(), maxReserveMs: 0, burstMs: 1_000, orgShareFactor: 1, activeOrgWindowMs: 1_000, recoverPerMs: 0, buckets: [] });
      expect(probe.factor).toBeLessThan(1);
    } finally {
      setProviderRateLimiterForTests(null);
    }
  });

  it("routes local-service URIs through their OpenAI-compatible endpoint", async () => {
    const profile: EmbeddingProfile = {
      profile: "good-fast-local",
      target: "local",
      modelUri: "llm://ollama/nomic-embed-text",
      runtime: "remote",
      provider: "ollama",
      model: "nomic-embed-text",
      baseUrl: "http://127.0.0.1:11434/v1",
      dimensions: 8,
      task: "document",
      normalize: true,
      batchSize: 2,
      lateChunking: false,
      lateChunkingWindow: 2,
    };

    vi.stubEnv("DOCSLURP_ALLOW_TENANT_LOCAL_MODEL_ENDPOINTS", "false");
    await expect(embedTextChunks({ privacyMode: "standard",
      chunks: ["local service"], profile, config: fromEnv(),
    })).rejects.toThrow("Tenant-selected local model endpoints are disabled");
    expect(openAiMock.createOpenAI).not.toHaveBeenCalled();
    expect(aiMock.embedMany).not.toHaveBeenCalled();

    vi.stubEnv("DOCSLURP_ALLOW_TENANT_LOCAL_MODEL_ENDPOINTS", "true");
    await embedTextChunks({ privacyMode: "standard",
      chunks: ["local service"],
      profile,
      config: fromEnv(),
    });

    expect(transformersMock.pipeline).not.toHaveBeenCalled();
    expect(openAiMock.createOpenAI).toHaveBeenCalledWith({
      apiKey: "local",
      baseURL: "http://127.0.0.1:11434/v1",
      fetch: expect.any(Function),
    });
    expect(aiMock.embedMany).toHaveBeenCalledOnce();
    expect(aiMock.embedMany.mock.calls[0]?.[0]).toMatchObject({ providerOptions: undefined });
  });

  it("requests explicit dimensions from vLLM and stores unit-length vectors of that size", async () => {
    const profile: EmbeddingProfile = {
      profile: "good-fast-local",
      target: "local",
      modelUri: "llm://vllm/nomic-embed-text-v1.5?baseUrl=http://127.0.0.1:18100/v1",
      runtime: "remote",
      provider: "vllm",
      model: "nomic-embed-text-v1.5",
      baseUrl: "http://127.0.0.1:18100/v1",
      dimensions: 4,
      requestedDimensions: 4,
      task: "document",
      normalize: true,
      batchSize: 8,
      lateChunking: false,
      lateChunkingWindow: 2,
      supportsCustomDimensions: true,
    };

    vi.stubEnv("DOCSLURP_ALLOW_TENANT_LOCAL_MODEL_ENDPOINTS", "true");
    // The mock server ignores `dimensions` and returns 8 values, forcing a client-side cut.
    const result = await embedTextChunks({ privacyMode: "standard", chunks: ["matryoshka"], profile, config: fromEnv() });

    expect(aiMock.embedMany.mock.calls[0]?.[0]).toMatchObject({
      providerOptions: { openai: { dimensions: 4 } },
    });
    expect(result.vectors[0]).toHaveLength(4);
    expect(Math.hypot(...result.vectors[0]!)).toBeCloseTo(1, 12);
    expect(remoteEmbeddingProviderOptions({ ...profile, requestedDimensions: undefined, dimensions: 1536 })).toBeUndefined();
  });

  it("renormalizes local transformers.js vectors after a Matryoshka cut", async () => {
    const result = await embedTextChunks({ privacyMode: "standard",
      chunks: ["local matryoshka"],
      profile: {
        profile: "good-fast-local", target: "local", modelUri: "llm://transformers.js/Xenova/bge-m3", runtime: "local",
        provider: "transformers.js", model: "Xenova/bge-m3", baseUrl: null, dimensions: 3, requestedDimensions: 3,
        task: "document", normalize: true, batchSize: 2, lateChunking: false, lateChunkingWindow: 2,
      },
      config: fromEnv(),
    });
    expect(result.vectors[0]).toHaveLength(3);
    expect(Math.hypot(...result.vectors[0]!)).toBeCloseTo(1, 12);
    expect(aiMock.embedMany).not.toHaveBeenCalled();
  });
});

describe("contextualizeChunksForEmbedding", () => {
  it("sends the configured task model and attributes usage to that model", async () => {
    textMock.mockClear();
    textMock.mockResolvedValue({ text: "A short document summary.", usage: { inputTokens: 10, outputTokens: 5 } });
    const result = await contextualizeChunksForEmbedding({ privacyMode: "standard",
      documentTitle: "document", documentText: "Some document content", chunks: [{ text: "Some content" }],
      config: { ...fromEnv(), openRouterApiKey: "test", textGenerationModel: "vendor/deployment" },
      textGeneration: { model: "vendor/project", models: { "contextual-chunk-preamble": "vendor/task" } },
    });
    expect(textMock).toHaveBeenCalledWith(expect.objectContaining({ model: "vendor/task" }));
    expect(result.usage?.model).toBe("vendor/task");
  });

  it("discards an overlong reasoning response but retains actual billed usage", async () => {
    textMock.mockResolvedValue({ text: "Thinking Process: " + "Analyze the request. ".repeat(30),
      usage: { inputTokens: 90, outputTokens: 96, costCents: 0.0048, metadata: { costSource: "provider", generationId: "test-generation" } } });
    const config = fromEnv();
    config.openRouterApiKey = "test-key";
    const result = await contextualizeChunksForEmbedding({ privacyMode: "standard",
      documentTitle: "handbook.pdf", documentText: "Employee benefits and leave policies.",
      chunks: [{ text: "Leave accrues monthly." }], config,
    });
    expect(result.chunks[0].text).not.toContain("Thinking Process");
    expect(result.chunks[0].contextPreamble).toContain("Employee benefits");
    expect(result.usage).toMatchObject({ inputTokens: 90, outputTokens: 96, costCents: 0.0048, metadata: { costSource: "provider", generationId: "test-generation" } });
  });
  it("retries a cut-off preamble once with a larger limit and bills both attempts", async () => {
    textMock.mockReset();
    textMock
      .mockResolvedValueOnce({ text: "", finishReason: "length", usage: { inputTokens: 90, outputTokens: 96, costCents: 0.01, metadata: { generationId: "gen-a", reasoningTokens: 96 } } })
      .mockResolvedValueOnce({ text: "Employee handbook covering benefits and leave.", finishReason: "stop", usage: { inputTokens: 90, outputTokens: 120, costCents: 0.012, metadata: { generationId: "gen-b", reasoningTokens: 110 } } });
    const config = fromEnv();
    config.openRouterApiKey = "test-key";
    const result = await contextualizeChunksForEmbedding({ privacyMode: "standard",
      documentTitle: "handbook.pdf", documentText: "Leave accrues monthly. Benefits start on day one.",
      chunks: [{ text: "Leave accrues monthly." }], config,
    });
    expect(textMock.mock.calls.map((call) => call[0].maxOutputTokens)).toEqual([96, 192]);
    expect(result.chunks[0].contextPreamble).toContain("Employee handbook covering benefits and leave.");
    expect(result.usage).toMatchObject({ inputTokens: 180, outputTokens: 216, metadata: { attempts: 2, generationIds: ["gen-a", "gen-b"], reasoningTokens: 206 } });
    expect(result.usage?.costCents).toBeCloseTo(0.022, 10);
  });

  it("never indexes a preamble that is still cut off after the retry", async () => {
    textMock.mockReset();
    textMock.mockResolvedValue({ text: "Employee handbook covering", finishReason: "length", usage: { inputTokens: 90, outputTokens: 96 } });
    const config = fromEnv();
    config.openRouterApiKey = "test-key";
    const result = await contextualizeChunksForEmbedding({ privacyMode: "standard",
      documentTitle: "handbook.pdf", documentText: "Leave accrues monthly for full-time staff.",
      chunks: [{ text: "Leave accrues monthly." }], config,
    });
    expect(textMock).toHaveBeenCalledTimes(2);
    expect(result.chunks[0].contextPreamble).not.toContain("Employee handbook covering");
    expect(result.chunks[0].contextPreamble).toContain("Leave accrues monthly for full-time staff.");
  });

  it("trims a complete over-length sentence to the limit instead of discarding it", async () => {
    textMock.mockReset();
    const sentence = "Documents the account recovery and password safety design, covering email OTP reset, breached-password rejection, rate limits, verification bindings, session credential fingerprints and SSO domain enforcement built on the authentication library plugins.";
    expect(sentence.length).toBeGreaterThan(240);
    textMock.mockResolvedValue({ text: sentence, finishReason: "stop", usage: { inputTokens: 90, outputTokens: 60 } });
    const config = fromEnv();
    config.openRouterApiKey = "test-key";
    const result = await contextualizeChunksForEmbedding({ privacyMode: "standard",
      documentTitle: "recovery.md", documentText: "Status: draft.",
      chunks: [{ text: "Reset codes expire." }], config,
    });
    expect(textMock).toHaveBeenCalledTimes(1);
    expect(result.chunks[0].contextPreamble).toContain("Documents the account recovery and password safety design");
    expect(result.chunks[0].contextPreamble).not.toContain(sentence);
  });
  it("builds a local contextual preamble without an LLM key and preserves raw chunk text", async () => {
    const config = fromEnv();
    config.openRouterApiKey = "";

    const result = await contextualizeChunksForEmbedding({ privacyMode: "standard",
      documentTitle: "handbook.pdf",
      documentText:
        "Acme employee handbook for benefits, leave policy, and payroll support.",
      chunks: [
        {
          text: "Paid time off accrues monthly for full-time employees.",
          headingPath: ["Benefits", "Time Off"],
          pageNumber: 4,
          pageNumbers: [4],
        },
      ],
      config,
    });

    expect(result.usage).toMatchObject({
      provider: "heuristic",
      source: "heuristic",
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks[0]?.rawText).toBe(
      "Paid time off accrues monthly for full-time employees.",
    );
    expect(result.chunks[0]?.contextPreamble).toContain("handbook.pdf");
    expect(result.chunks[0]?.contextPreamble).toContain("Time Off");
    expect(result.chunks[0]?.text).toContain(
      "Paid time off accrues monthly for full-time employees.",
    );
  });
});
