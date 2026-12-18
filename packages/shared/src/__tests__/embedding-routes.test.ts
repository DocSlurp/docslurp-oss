import { describe, expect, it } from "vitest";
import {
  defaultEmbeddingConfig,
  embeddingConfigSchema,
  embeddingModelBaseUri,
  embeddingPoolingProblem,
  localEmbeddingPooling,
  openRouterEmbeddingRoute,
  resolveEmbeddingRoute,
  validateDeepInfraEmbedding,
  validateHostedEmbeddingVector,
} from "../embedding.js";
import { buildPricedAiUsageLedgerEvent, estimateAiUsageCostCents } from "../usage.js";

describe("DeepInfra BGE-M3 contract", () => {
  it("resolves an explicit fixed-size provider route and refuses arbitrary resizing", () => {
    const config = embeddingConfigSchema.parse({ modelUri: "llm://deepinfra/BAAI/bge-m3" });
    expect(resolveEmbeddingRoute(config)).toMatchObject({ provider: "deepinfra", model: "BAAI/bge-m3", dimensions: 1024, supportsCustomDimensions: false, baseUrl: "https://api.deepinfra.com/v1/openai" });
    expect(embeddingConfigSchema.safeParse({ modelUri: "llm://deepinfra/BAAI/bge-m3", dimensions: 512 }).success).toBe(false);
  });

  it("normalizes full vectors and rejects wrong sizes, nonfinite values and zero vectors", () => {
    const full = Array(1024).fill(1);
    expect(Math.hypot(...validateDeepInfraEmbedding(full))).toBeCloseTo(1, 12);
    expect(validateDeepInfraEmbedding(full, 1024, false)).toBe(full);
    for (const vector of [Array(512).fill(1), Array(1536).fill(1), Array(1024).fill(0), Array(1024).fill(NaN)]) expect(() => validateDeepInfraEmbedding(vector)).toThrow();
  });

  it("prices actual token usage from the verified route instead of fallback", () => {
    const event = buildPricedAiUsageLedgerEvent({ provider: "deepinfra", model: "BAAI/bge-m3", metric: "embed-query", inputTokens: 1_000_000 });
    expect(event.costCents).toBe(1);
  });
});

describe("registered hosted embedding spaces", () => {
  it.each([["0.6b", 1024, 0.4], ["4b", 2560, 3]])("resolves and prices Perplexity %s with the Perplexity 0.6B default", (size, dimensions, costCents) => {
    const model = `perplexity/pplx-embed-v1-${size}`;
    const route = resolveEmbeddingRoute(embeddingConfigSchema.parse({ profile: "cheapest-hosted", target: "hosted", modelUri: `llm://openrouter/${model}` }));
    expect(route).toMatchObject({ provider: "openrouter", runtime: "remote", model, dimensions, baseUrl: "https://openrouter.ai/api/v1", supportsCustomDimensions: false });
    expect(estimateAiUsageCostCents({ provider: "openrouter", model, inputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(costCents);
    expect(defaultEmbeddingConfig.modelUri).toBe("llm://openrouter/perplexity/pplx-embed-v1-0.6b");
  });

  it("rejects alternate endpoints, dimension changes and unregistered models", () => {
    const modelUri = "llm://openrouter/perplexity/pplx-embed-v1-0.6b";
    expect(embeddingConfigSchema.safeParse({ modelUri, dimensions: 512 }).success).toBe(false);
    expect(embeddingConfigSchema.safeParse({ modelUri: `${modelUri}?baseUrl=https://example.invalid` }).success).toBe(false);
    expect(() => openRouterEmbeddingRoute("unknown/model")).toThrow("Unregistered");
  });

  it("normalizes exact vectors and rejects truncation, padding, zero and nonfinite values", () => {
    expect(validateHostedEmbeddingVector([3, 4], 2)).toEqual([0.6, 0.8]);
    for (const vector of [[1], [1, 2, 3], [0, 0], [NaN, 1], [Infinity, 1]]) expect(() => validateHostedEmbeddingVector(vector, 2)).toThrow();
  });
});

describe("embedding pooling routes", () => {
  it("reads ?pooling= on local routes and keeps mean (the vectors existing indexes hold) when absent", () => {
    expect(localEmbeddingPooling("llm://transformers.js/Xenova/bge-m3")).toBe("mean");
    expect(localEmbeddingPooling("llm://transformers.js/Xenova/bge-m3?pooling=cls")).toBe("cls");
    expect(localEmbeddingPooling("llm://transformers.js/Xenova/bge-m3?pooling=mean")).toBe("mean");
    expect(embeddingModelBaseUri("llm://transformers.js/Xenova/bge-m3?pooling=cls")).toBe("llm://transformers.js/Xenova/bge-m3");
  });

  it("keeps the good-fast-local profile on mean so profile-resolved configs never change vectors silently", () => {
    expect(resolveEmbeddingRoute(embeddingConfigSchema.parse({ profile: "good-fast-local" })).modelUri).toBe("llm://transformers.js/Xenova/bge-m3");
    expect(localEmbeddingPooling(resolveEmbeddingRoute(embeddingConfigSchema.parse({ profile: "good-fast-local" })).modelUri)).toBe("mean");
  });

  it("accepts only the pooling a hosted provider returns", () => {
    expect(embeddingPoolingProblem("llm://deepinfra/BAAI/bge-m3")).toBeNull();
    expect(embeddingPoolingProblem("llm://deepinfra/BAAI/bge-m3?pooling=cls")).toBeNull();
    expect(embeddingPoolingProblem("llm://deepinfra/BAAI/bge-m3?pooling=mean")).toContain("cls-pooled by the provider");
    expect(embeddingPoolingProblem("llm://openai/text-embedding-3-small?pooling=cls")).toContain("remove ?pooling=");
    expect(embeddingPoolingProblem("llm://transformers.js/Xenova/bge-m3?pooling=max")).toContain("use mean or cls");
    expect(embeddingPoolingProblem("llm://vllm/BAAI/bge-m3?pooling=cls")).toContain("pools on its server");
  });

  it("validates project config and keeps catalog facts for parameterized routes", () => {
    const local = embeddingConfigSchema.parse({ profile: "good-fast-local", modelUri: "llm://transformers.js/Xenova/bge-m3?pooling=cls" });
    expect(resolveEmbeddingRoute(local)).toMatchObject({ dimensions: 1024, model: "Xenova/bge-m3", modelUri: "llm://transformers.js/Xenova/bge-m3?pooling=cls" });
    expect(embeddingConfigSchema.safeParse({ profile: "cheapest-hosted", modelUri: "llm://deepinfra/BAAI/bge-m3?pooling=mean" }).success).toBe(false);
  });
});
