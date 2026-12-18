import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySpeedBoostUnitCharge, chatModelTier, priceAiUsageEvent, speedBoostMultiplier, unitChargeMetadata } from "../billing.js";
import {
  SPEED_BOOST_PERFORMANCE,
  createOpenRouterRoutingFetch,
  isSpeedBoostEligible,
  setOpenRouterProviderPolicyResolver,
  speedBoostMaxPrice,
  speedBoostModel,
  withOpenRouterProviderPreferences,
} from "../openrouter-routing.js";
import { lowestOpenRouterReasoning, resolveOpenRouterUsage } from "../openrouter-usage.js";
import { assertPipelineSpeedBoost, pipelineFeaturesSchema } from "../pipeline.js";
import { resetPricingProviderForTests } from "../pricing-provider.js";
import { installTestPricing } from "../pricing-testing.js";
import { isProjectChatModelId, nitroBaseModel, normalizeChatModelRef, parseChatModelOptions, withChatReasoning } from "../project-chat-models.js";

describe("pipeline speed boost opt-in", () => {
  const model = "z-ai/glm-5.3-flash:nitro";
  for (const configured of [
    { vision: { model } }, { vision: { modelUri: `llm://openrouter/${model}` } },
    { vision: { remoteFallbackModelUri: `llm://openrouter/${model}` } },
    { textGeneration: { model } }, { textGeneration: { models: { "document-summary": model } } },
    { pageRouter: { decisionModel: model } }, { pageRouter: { decisionModel: ["openai/gpt-6-luna", model] } },
  ]) {
    it(`requires explicit opt-in for ${JSON.stringify(configured)}`, () => {
      expect(() => assertPipelineSpeedBoost(configured)).toThrow("speedBoost");
      expect(() => assertPipelineSpeedBoost({ ...configured, speedBoost: false })).toThrow("speedBoost");
      expect(() => assertPipelineSpeedBoost({ ...configured, speedBoost: true })).not.toThrow();
      const saved = { ...configured, speedBoost: true };
      expect(() => assertPipelineSpeedBoost({ ...saved, speedBoost: false })).toThrow("speedBoost");
    });
  }

  it("schema refuses hosted Nitro without opt-in and leaves private model names alone", () => {
    expect(pipelineFeaturesSchema.safeParse({ textGeneration: { model } }).success).toBe(false);
    expect(pipelineFeaturesSchema.safeParse({ textGeneration: { model }, speedBoost: true }).success).toBe(true);
    expect(() => assertPipelineSpeedBoost({ textGeneration: { model: "llm://private/local/custom:nitro" } })).not.toThrow();
  });
});

describe("Speed boost credit policy", () => {
  const unit = () => ({ provider: "docslurp", metric: "chat-answer", costCents: 2, metadata: unitChargeMetadata() });
  beforeEach(() => { installTestPricing({ speedBoostMultiplier: (boost) => (boost ? 4 : 1) }); });
  afterEach(() => resetPricingProviderForTests());

  it("is off on omission and applies the provider multiplier only on opt-in", () => {
    expect(speedBoostMultiplier()).toBe(1);
    expect(speedBoostMultiplier(false)).toBe(1);
    expect(speedBoostMultiplier(true)).toBe(4);
    expect(applySpeedBoostUnitCharge(unit()).costCents).toBe(2);
    expect(applySpeedBoostUnitCharge(unit(), true).costCents).toBe(8);
    for (const value of ["true", 4, 0, null, {}, []]) {
      expect(() => Reflect.apply(speedBoostMultiplier, undefined, [value])).toThrow("boolean");
    }
  });

  it("is idempotent at buffer and persistence seams and ignores arbitrary multipliers", () => {
    const once = applySpeedBoostUnitCharge(unit(), true);
    expect(applySpeedBoostUnitCharge(once, true)).toEqual(once);
    expect(applySpeedBoostUnitCharge(once, false).costCents).toBe(2);
    expect(applySpeedBoostUnitCharge({ ...unit(), metadata: unitChargeMetadata({ multiplier: 1000 }) }, true).costCents).toBe(8);
  });

  it("preserves provider dollars and never multiplies non-unit events", () => {
    const receipt = priceAiUsageEvent({ provider: "openrouter", metric: "chat", costCents: 0.73, metadata: {} as Record<string, unknown>, inputTokens: 12, outputTokens: 9 });
    expect(applySpeedBoostUnitCharge(receipt, true)).toEqual(receipt);
    expect(receipt.metadata).toMatchObject({ providerCostCents: 0.73, billable: false });
    expect(applySpeedBoostUnitCharge({ ...unit(), provider: "openrouter" }, true).costCents).toBe(2);
  });
});

describe("Speed boost routing", () => {
  afterEach(() => setOpenRouterProviderPolicyResolver(undefined));

  it("maps only reviewed eligible identities on explicit opt-in", () => {
    for (const base of ["z-ai/glm-5.3-flash", "deepseek/deepseek-v4.1-flash-1017", "openai/gpt-6-luna"]) {
      expect(isSpeedBoostEligible(base)).toBe(true);
      expect(speedBoostModel(base, false)).toBe(base);
      expect(speedBoostModel(base, true)).toBe(`${base}:nitro`);
      expect(speedBoostModel(`${base}:nitro`, true)).toBe(`${base}:nitro`);
    }
    for (const model of ["unknown/model", "openai/gpt-6-pro", "openai/gpt-6-ultra", "z-ai/glm-5.3-flash:nitro:nitro"]) {
      expect(isSpeedBoostEligible(model)).toBe(false);
      expect(speedBoostModel(model, true)).toBe(model);
    }
  });

  it("boosts generation but never embeddings and preserves negative provider constraints", async () => {
    setOpenRouterProviderPolicyResolver(() => ({ allowChinaProviders: false, speedBoost: true }));
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({}));
    const wrapped = createOpenRouterRoutingFetch(send);
    await wrapped("https://openrouter.ai/api/v1/chat/completions", { body: JSON.stringify({ model: "z-ai/glm-5.3-flash", provider: { quantizations: ["fp16"], max_price: { prompt: 0.2, completion: 0.3 } } }) });
    const body = JSON.parse(send.mock.calls[0]![1]!.body as string);
    expect(body).toMatchObject({ model: "z-ai/glm-5.3-flash", provider: { sort: "price", quantizations: ["fp16"], max_price: { prompt: 0.15, completion: 0.3 },
      preferred_max_latency: { p50: 1, p90: 2.5 }, preferred_min_throughput: { p50: 120, p90: 50 } } });
    expect(body.provider.only.length).toBeGreaterThan(0);
    await wrapped("https://openrouter.ai/api/v1/embeddings", { body: JSON.stringify({ model: "openai/gpt-6-luna", input: "text" }) });
    expect(JSON.parse(send.mock.calls[1]![1]!.body as string).model).toBe("openai/gpt-6-luna");
    await expect(wrapped("https://openrouter.ai/api/v1/chat/completions", { body: JSON.stringify({ model: "z-ai/glm-5.3-flash", provider: { only: ["z-ai"] } }) })).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("refuses direct Nitro for explicitly unboosted calls but preserves standalone policies", () => {
    expect(() => speedBoostModel("z-ai/glm-5.3-flash:nitro", false)).toThrow("speedBoost");
    expect(speedBoostModel("z-ai/glm-5.3-flash:nitro", undefined)).toBe("z-ai/glm-5.3-flash:nitro");
  });

  it("retries a Nitro 404 once on the base model's normal route", async () => {
    setOpenRouterProviderPolicyResolver(() => ({ allowChinaProviders: false, speedBoost: true }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const send = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      JSON.parse(init!.body as string).provider?.preferred_max_latency ? new Response("no endpoints", { status: 404 }) : Response.json({ ok: true }));
    const wrapped = createOpenRouterRoutingFetch(send);
    const response = await wrapped("https://openrouter.ai/api/v1/chat/completions", { body: JSON.stringify({ model: "z-ai/glm-5.3-flash" }) });
    expect(response.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
    const retry = JSON.parse(send.mock.calls[1]![1]!.body as string);
    expect(retry.model).toBe("z-ai/glm-5.3-flash");
    expect(retry.provider.sort).toBe("price");
    expect(retry.provider.max_price).toEqual({ completion: 49.99 });
    expect(retry.provider.preferred_max_latency).toBeUndefined();
    expect(retry.provider.only.length).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("nitro_fallback"));
    warn.mockRestore();
  });

  it("does not retry other Nitro failures or non-Nitro 404s", async () => {
    setOpenRouterProviderPolicyResolver(() => ({ allowChinaProviders: true, speedBoost: true }));
    const send = vi.fn(async () => new Response("", { status: 500 }));
    const wrapped = createOpenRouterRoutingFetch(send);
    expect((await wrapped("https://openrouter.ai/api/v1/chat/completions", { body: JSON.stringify({ model: "z-ai/glm-5.3-flash" }) })).status).toBe(500);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockImplementation(async () => new Response("", { status: 404 }));
    expect((await wrapped("https://openrouter.ai/api/v1/chat/completions", { body: JSON.stringify({ model: "unknown/model" }) })).status).toBe(404);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("reviewed Nitro variants", () => {
  for (const base of ["z-ai/glm-5.3-flash", "deepseek/deepseek-v4.1-flash-1017", "openai/gpt-6-luna"]) {
    it(`keeps ${base} attribution and enforces endpoint ceilings`, () => {
      const model = `${base}:nitro`;
      expect(isProjectChatModelId(model)).toBe(true);
      expect(nitroBaseModel(model)).toBe(base);
      expect(chatModelTier(model)).toBe(chatModelTier(base));
      expect(lowestOpenRouterReasoning(model)).toEqual(lowestOpenRouterReasoning(base));
      const body = withOpenRouterProviderPreferences({ model, provider: { max_price: { prompt: 500, completion: 500 }, sort: "throughput" } });
      expect(body.model).toBe(base);
      expect(body.provider).toMatchObject({ sort: "price", max_price: speedBoostMaxPrice(base), ...SPEED_BOOST_PERFORMANCE });
    });
  }

  it("rejects arbitrary and prohibited variants", () => {
    for (const model of ["openai/gpt-6-pro:nitro", "openai/gpt-6-ultra:nitro", "unknown/model:nitro", "z-ai/glm-5.3-flash:nitro:nitro"]) {
      expect(isProjectChatModelId(model)).toBe(false);
      expect(nitroBaseModel(model)).toBeUndefined();
      expect(() => withOpenRouterProviderPreferences({ model })).toThrow("Unsupported");
    }
  });

  it("retains stricter prices and regional restrictions", () => {
    const body = withOpenRouterProviderPreferences({ model: "z-ai/glm-5.3-flash:nitro", provider: { max_price: { prompt: 0.1, completion: 0.3 } } }, { allowChinaProviders: false });
    expect(body.provider).toMatchObject({ max_price: { prompt: 0.1, completion: 0.3 } });
    expect(body.provider?.only).toBeDefined();
    expect(() => withOpenRouterProviderPreferences({ model: "z-ai/glm-5.3-flash:nitro", provider: { only: ["z-ai"] } }, { allowChinaProviders: false })).toThrow();
  });

  it("never widens caller quantizations", () => {
    const model = "z-ai/glm-5.3-flash:nitro";
    expect(withOpenRouterProviderPreferences({ model, provider: { quantizations: ["fp16"] } }).provider?.quantizations).toEqual(["fp16"]);
    expect(() => withOpenRouterProviderPreferences({ model, provider: { quantizations: ["fp4"] } })).toThrow("quantization");
    expect(() => withOpenRouterProviderPreferences({ model, provider: { quantizations: [] } })).toThrow("quantization");
  });

  it("uses actual provider charges rather than base catalog prices", async () => {
    const actual = await resolveOpenRouterUsage({ apiKey: "unused", model: "z-ai/glm-5.3-flash:nitro", providerName: "host", usage: { inputTokens: 100, outputTokens: 20, raw: { cost: 0.123 } } });
    expect(actual.costCents).toBeCloseTo(12.3);
    expect(actual.metadata).toMatchObject({ costSource: "provider", providerName: "host" });
  });

  it("preserves usage with a marked ceiling estimate when receipts are missing", async () => {
    const actual = await resolveOpenRouterUsage({ apiKey: "unused", model: "z-ai/glm-5.3-flash:nitro", usage: { inputTokens: 100, outputTokens: 20 } });
    expect(actual).toMatchObject({ inputTokens: 100, outputTokens: 20 });
    expect(actual.costCents).toBeCloseTo(0.0025);
    expect(actual.metadata).toMatchObject({ costSource: "estimate", reconciliationRequired: true, pricingSource: "nitro-endpoint-ceiling-estimate" });
  });

  it("caps every Speed boost model at its first-party list price, below the old $1 / $5 ceiling", () => {
    expect(speedBoostMaxPrice("deepseek/deepseek-v4.1-flash-1017")).toEqual({ prompt: 0.3, completion: 1.2 });
    expect(speedBoostMaxPrice("z-ai/glm-5.3-flash")).toEqual({ prompt: 0.15, completion: 0.5 });
    expect(speedBoostMaxPrice("openai/gpt-6-luna")).toEqual({ prompt: 0.1, completion: 0.5 });
  });
});

describe("chat model reasoning options", () => {
  it("reads ?reasoning= and the native reasoning_effort / effort keys", () => {
    expect(parseChatModelOptions("llm://openrouter/z-ai/glm-5.3-flash?reasoning=high")).toEqual({ model: "llm://openrouter/z-ai/glm-5.3-flash", reasoning: "high" });
    expect(parseChatModelOptions("openai/gpt-6-luna?reasoning_effort=low")).toEqual({ model: "openai/gpt-6-luna", reasoning: "low" });
    expect(parseChatModelOptions("openai/gpt-6-luna?effort=MINIMAL")).toEqual({ model: "openai/gpt-6-luna", reasoning: "minimal" });
    expect(parseChatModelOptions("openai/gpt-6-luna?reasoning=off")).toEqual({ model: "openai/gpt-6-luna", reasoning: "none" });
    expect(parseChatModelOptions("openai/gpt-6-luna")).toEqual({ model: "openai/gpt-6-luna" });
  });

  it("refuses unknown options, unknown or conflicting levels and fragments", () => {
    for (const ref of ["a/b?reasoning=max", "a/b?temperature=1", "a/b?reasoning=low&effort=high", "a/b#x", "a/b?reasoning="]) {
      expect(parseChatModelOptions(ref), ref).toBeNull();
    }
    expect(parseChatModelOptions("a/b?reasoning=low&effort=low")).toEqual({ model: "a/b", reasoning: "low" });
  });

  it("keeps the model identity without its options", () => {
    expect(normalizeChatModelRef("llm://openrouter/deepseek/deepseek-v4.1-flash?reasoning=high")).toBe("deepseek/deepseek-v4.1-flash-1017");
    expect(withChatReasoning("z-ai/glm-5.3-flash?reasoning=low", "high")).toBe("z-ai/glm-5.3-flash?reasoning=high");
    expect(withChatReasoning("z-ai/glm-5.3-flash?reasoning=low", "none")).toBe("z-ai/glm-5.3-flash");
  });
});
