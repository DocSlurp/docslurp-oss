import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createOpenRouterRoutingFetch, currentOpenRouterProviderPolicy, openRouterProviderPreferences, OUTPUT_PRICE_CEILING_USD_PER_MTOK, ProviderRegionRefusedError,
  restrictToNonChinaProviders, setOpenRouterProviderPolicyResolver, withOpenRouterProviderPreferences,
} from "../openrouter-routing.js";
import { createOpenRouterPromptCacheFetch, needsExplicitPromptCache, withOpenRouterClaudeChatShape, withPromptCacheBreakpoints } from "../openrouter-prompt-cache.js";
import { CHINA_PROVIDER_SLUGS, NON_CHINA_PROVIDER_SLUGS, providerRegion } from "../provider-regions.js";

afterEach(() => setOpenRouterProviderPolicyResolver(undefined));

const RESTRICTED = { allowChinaProviders: false };
const PRICE = { sort: "price", quantizations: ["fp8", "fp16", "bf16", "fp32", "unknown"], allow_fallbacks: true };

/** Every slug a restricted request could reach: its allowlist minus its ignore list. */
function reachable(provider: Record<string, unknown>): string[] {
  const ignore = new Set(provider.ignore as string[]);
  return (provider.only as string[]).filter((slug) => !ignore.has(slug.split("/")[0]!));
}

describe("OpenRouter provider routing", () => {
  it("keeps vision request and image caps for Nitro routes", () => {
    const request = withOpenRouterProviderPreferences({
      model: "z-ai/glm-5.3-flash:nitro",
      provider: { max_price: { prompt: 1, completion: 1, request: 0, image: 0.001 } },
    });
    expect(request.provider).toMatchObject({ max_price: { request: 0, image: 0.001 } });
  });

  it("caps every routed request's output price under $50 per 1M, and a caller can lower it but not raise it", () => {
    expect(withOpenRouterProviderPreferences({ model: "openai/gpt-6.1-sol" }).provider).toEqual({ max_price: { completion: 49.99 } });
    expect(withOpenRouterProviderPreferences({ model: "openai/gpt-6.1-sol", provider: { max_price: { completion: 80, prompt: 3 } } }).provider)
      .toEqual({ max_price: { completion: 49.99, prompt: 3 } });
    expect(withOpenRouterProviderPreferences({ model: "openai/gpt-6.1-sol", provider: { max_price: { completion: 12 } } }).provider)
      .toEqual({ max_price: { completion: 12 } });
  });

  it("sends GLM and DeepSeek to their cheapest FP8-or-better host and leaves other models alone", () => {
    for (const model of ["z-ai/glm-5.3-flash", "deepseek/deepseek-v4.1-flash-1017"]) {
      expect(openRouterProviderPreferences(model)).toEqual(PRICE);
    }
    expect(openRouterProviderPreferences("anthropic/claude-haiku-5.5")).toBeUndefined();
  });

  it("allows China-based hosts by default: a price-routed request is not restricted", () => {
    const body = { model: "deepseek/deepseek-v4.1-flash-1017" };
    expect(withOpenRouterProviderPreferences(body, { allowChinaProviders: true }).provider).toEqual({ ...PRICE, max_price: { completion: 49.99 } });
    const plain = { model: "anthropic/claude-haiku-5.5" };
    expect(withOpenRouterProviderPreferences(plain, { allowChinaProviders: true })).toEqual({ ...plain, provider: { max_price: { completion: 49.99 } } });
  });

  it("restricts an opted-out request to providers with a known non-China headquarters, for any model", () => {
    const provider = withOpenRouterProviderPreferences({ model: "openai/gpt-6-luna" }, RESTRICTED).provider as Record<string, unknown>;
    expect(provider.only).toEqual([...NON_CHINA_PROVIDER_SLUGS]);
    expect(provider.ignore).toEqual([...CHINA_PROVIDER_SLUGS]);
    for (const slug of reachable(provider)) expect(providerRegion(slug), slug).toBe("other");
    // Price routing still applies inside the allowlist.
    expect(withOpenRouterProviderPreferences({ model: "z-ai/glm-5.3-flash" }, RESTRICTED).provider).toMatchObject({ sort: "price", only: [...NON_CHINA_PROVIDER_SLUGS] });
  });

  it("never reaches a China-based or unknown-region provider when opted out, whatever the caller asked for", () => {
    for (const slug of ["deepseek", "streamlake", "z-ai/fp8", "alibaba", "seed", "siliconflow/fp8"]) expect(providerRegion(slug), slug).toBe("cn");
    for (const slug of ["akashml", "typesafe", "cosine", "liquid", "brand-new-host"]) expect(providerRegion(slug), slug).toBe("unknown");
    const caller = { only: ["streamlake", "akashml", "together", "amazon-bedrock/us-east-1"], order: ["deepseek", "akashml", "together"], ignore: ["fireworks"], allow_fallbacks: false };
    const provider = restrictToNonChinaProviders(caller);
    expect(provider).toEqual({ only: ["together", "amazon-bedrock/us-east-1"], order: ["together"], ignore: ["fireworks", ...CHINA_PROVIDER_SLUGS], allow_fallbacks: false });
    expect(NON_CHINA_PROVIDER_SLUGS).not.toContain("akashml");
    expect(NON_CHINA_PROVIDER_SLUGS.some((slug) => providerRegion(slug) !== "other")).toBe(false);
  });

  it("refuses rather than sends when nothing the caller allowed is in a known non-China region", () => {
    expect(() => restrictToNonChinaProviders({ only: ["deepseek", "akashml"] })).toThrow(ProviderRegionRefusedError);
    // An order with no allowed entry falls back to the full allowlist, never to an empty `only`.
    expect(restrictToNonChinaProviders({ order: ["streamlake"], allow_fallbacks: false })).toEqual({ only: [...NON_CHINA_PROVIDER_SLUGS], ignore: [...CHINA_PROVIDER_SLUGS], allow_fallbacks: false });
  });

  it("applies the registered policy to each JSON request and fails closed when it cannot place the call", async () => {
    const base = vi.fn<typeof fetch>(async () => new Response("{}"));
    const routed = createOpenRouterRoutingFetch(base);
    const url = "https://openrouter.ai/api/v1/chat/completions";
    setOpenRouterProviderPolicyResolver(async () => RESTRICTED);
    await routed(url, { method: "POST", body: JSON.stringify({ model: "openai/gpt-6-luna", messages: [] }) });
    expect(JSON.parse(base.mock.calls[0]![1]!.body as string).provider).toEqual({ only: [...NON_CHINA_PROVIDER_SLUGS], ignore: [...CHINA_PROVIDER_SLUGS], max_price: { completion: 49.99 } });
    // A restricted body that cannot carry the restriction is never sent.
    await expect(routed(url, { method: "POST", body: "not json" })).rejects.toThrow(ProviderRegionRefusedError);
    expect(base).toHaveBeenCalledTimes(1);
    // A resolver that cannot place the call in a scope restricts it.
    setOpenRouterProviderPolicyResolver(() => undefined);
    expect(await currentOpenRouterProviderPolicy()).toEqual(RESTRICTED);
    await routed(url, { method: "POST", body: JSON.stringify({ model: "deepseek/deepseek-v4.1-flash" }) });
    expect(JSON.parse(base.mock.calls[1]![1]!.body as string).provider).toMatchObject({ only: [...NON_CHINA_PROVIDER_SLUGS] });
    // Allowed: no China restriction, only the output-price ceiling.
    setOpenRouterProviderPolicyResolver(() => ({ allowChinaProviders: true }));
    const init = { method: "POST", body: JSON.stringify({ model: "openai/gpt-6-luna" }) };
    await routed(url, init);
    expect(JSON.parse(base.mock.calls[2]![1]!.body as string).provider).toEqual({ max_price: { completion: 49.99 } });
    await routed(url, { method: "POST", body: "not json" });
    expect(base.mock.calls[3]![1]!.body).toBe("not json");
    // No resolver at all (scripts, benchmarks): allowed.
    setOpenRouterProviderPolicyResolver(undefined);
    expect(await currentOpenRouterProviderPolicy()).toBeUndefined();
  });
  it("enforces the policy on Request bodies and refuses restricted audio before sending", async () => {
    const base = vi.fn<typeof fetch>(async () => new Response("{}"));
    const routed = createOpenRouterRoutingFetch(base);
    setOpenRouterProviderPolicyResolver(() => RESTRICTED);
    await routed(new Request("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST", body: JSON.stringify({ model: "qwen/qwen3.5-flash-02-23" }),
    }));
    expect(JSON.parse(base.mock.calls[0]![1]!.body as string).provider.only).toEqual([...NON_CHINA_PROVIDER_SLUGS]);
    await expect(routed(new Request("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST", body: "malformed",
    }))).rejects.toThrow(ProviderRegionRefusedError);
    await expect(routed("https://openrouter.ai/api/v1/audio/transcriptions", {
      method: "POST", body: JSON.stringify({ model: "voice", input_audio: "customer audio" }),
    })).rejects.toThrow(ProviderRegionRefusedError);
    expect(base).toHaveBeenCalledTimes(1);
  });
});

describe("OpenRouter output-price ceiling", () => {
  async function sentBody(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    let sent: Record<string, unknown> = {};
    const upstream = async (_input: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response("{}", { status: 200 });
    };
    await createOpenRouterRoutingFetch(upstream as unknown as typeof fetch)(`https://openrouter.ai${path}`, { method: "POST", body: JSON.stringify(body) });
    return sent;
  }

  it("applies to generation, embeddings and any other endpoint, including ones added later", async () => {
    for (const path of ["/api/v1/chat/completions", "/api/v1/responses", "/api/v1/embeddings", "/api/v1/rerank", "/api/v1/images/generations"]) {
      const body = await sentBody(path, { model: "acme/model", input: "x" });
      expect({ path, ceiling: (body.provider as { max_price?: { completion?: number } } | undefined)?.max_price?.completion })
        .toEqual({ path, ceiling: OUTPUT_PRICE_CEILING_USD_PER_MTOK });
    }
  });

  it("is left off audio transcription only (billed per audio input, no output tokens)", async () => {
    const body = await sentBody("/api/v1/audio/transcriptions", { model: "acme/transcribe", input_audio: { data: "", format: "wav" } });
    expect(body).not.toHaveProperty("provider");
  });
});

describe("prompt-cache breakpoints", () => {
  const MARK = { type: "ephemeral" };

  it("applies only to models that cache at explicit markers", () => {
    expect(needsExplicitPromptCache("anthropic/claude-haiku-5.5")).toBe(true);
    expect(needsExplicitPromptCache("openai/gpt-6-luna")).toBe(false);
    expect(needsExplicitPromptCache("z-ai/glm-5.3-flash")).toBe(false);
    const body = { model: "openai/gpt-6-luna", messages: [{ role: "system", content: "rules" }, { role: "user", content: "q" }] };
    expect(withPromptCacheBreakpoints(body)).toBe(body);
  });

  it("marks only the system prompt, never per-request content", () => {
    const body = { model: "anthropic/claude-haiku-5.5", messages: [
      { role: "system", content: "rules" },
      { role: "user", content: [{ type: "text", text: "evidence" }, { type: "text", text: "question" }] },
    ] };
    const marked = withPromptCacheBreakpoints(body) as any;
    expect(marked.messages[0].content).toEqual([{ type: "text", text: "rules", cache_control: MARK }]);
    expect(marked.messages[1].content[0]).toEqual({ type: "text", text: "evidence" });
    expect(marked.messages[1].content[1]).toEqual({ type: "text", text: "question" });
    expect(body.messages[0].content).toBe("rules");
  });

  it("leaves a one-part question unmarked and respects markers the caller placed", () => {
    const single = withPromptCacheBreakpoints({ model: "anthropic/claude-haiku-5.5", messages: [{ role: "system", content: "rules" }, { role: "user", content: "q" }] }) as any;
    expect(single.messages[1].content).toBe("q");
    const own = { model: "anthropic/claude-haiku-5.5", messages: [{ role: "system", content: [{ type: "text", text: "r", cache_control: MARK }] }, { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }] };
    expect(withPromptCacheBreakpoints(own)).toBe(own);
    const topLevel = { model: "anthropic/claude-haiku-5.5", cache_control: MARK, messages: [{ role: "system", content: "r" }] };
    expect(withPromptCacheBreakpoints(topLevel)).toBe(topLevel);
  });

  it("rewrites only Chat Completions bodies", async () => {
    const base = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(String(init?.body)));
    const cached = createOpenRouterPromptCacheFetch(base as unknown as typeof fetch);
    const body = JSON.stringify({ model: "anthropic/claude-haiku-5.5", messages: [{ role: "system", content: "rules" }] });
    const cc = await (await cached("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body })).json();
    expect(cc.messages[0].content[0].cache_control).toEqual(MARK);
    const responses = await (await cached("https://openrouter.ai/api/v1/responses", { method: "POST", body })).text();
    expect(responses).toBe(body);
  });

  it("marks a developer-role system prompt (reasoning requests) and maps Claude's reasoning and cap to OpenRouter's fields", () => {
    const body = { model: "anthropic/claude-haiku-5.5", reasoning_effort: "low", max_completion_tokens: 900,
      messages: [{ role: "developer", content: "rules" }, { role: "user", content: [{ type: "text", text: "evidence" }, { type: "text", text: "q" }] }] };
    const shaped = withPromptCacheBreakpoints(withOpenRouterClaudeChatShape(body)) as any;
    expect(shaped.reasoning).toEqual({ effort: "low" });
    expect(shaped.reasoning_effort).toBeUndefined();
    expect(shaped.max_tokens).toBe(900);
    expect(shaped.max_completion_tokens).toBeUndefined();
    expect(shaped.messages[0].content).toEqual([{ type: "text", text: "rules", cache_control: MARK }]);
    expect(shaped.messages[1].content[0].cache_control).toBeUndefined();
    const luna = { model: "openai/gpt-6-luna", reasoning_effort: "low", max_completion_tokens: 900, messages: [] };
    expect(withOpenRouterClaudeChatShape(luna)).toBe(luna);
  });
});
