import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CHINA_PROVIDER_SLUGS, NON_CHINA_PROVIDER_SLUGS, providerRegion, speedBoostMaxPrice, visionConfigSchema } from "@docslurp/shared";

import type { Config } from "../config.js";
import { CommandRunner } from "../tools/runner.js";
import { executeVisionRuntime, type VisionPriceCeiling } from "../tools/vision-runtime.js";
import * as visionModelProfiles from "../tools/vision-model-profiles.js";
import { visionMaxPrice } from "../test/vision-max-price.js";
import { alternateRouteBody } from "../tools/vision-stream.js";
import { runWithProviderRateScope } from "../lib/provider-rate-limit.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const cfg = { openRouterApiKey: "or-key", openAiApiKey: "", openAiBaseUrl: "https://api.openai.com/v1" } as Config;
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017";
const MIMO = "xiaomi/mimo-v2.6-flash";
const GLM = "z-ai/glm-5.3-flash";
const LUNA = "openai/gpt-6-luna";

describe("alternateRouteBody", () => {
  it("ignores the failing provider and keeps allow_fallbacks:true preferences intact", () => {
    const body = { provider: { order: ["relace", "deepinfra"], allow_fallbacks: true } };
    expect(alternateRouteBody(body, "Relace", "degenerate")).toEqual({ provider: { order: ["relace", "deepinfra"], allow_fallbacks: true, ignore: ["Relace"] } });
  });

  it("keeps an org's China-provider restriction when a refusal moves to the preferred retry route", () => {
    const body = { provider: { order: ["relace"], allow_fallbacks: true, ignore: ["Wafer", "z-ai", "deepseek"] } };
    expect(alternateRouteBody(body, "Relace", "refusal", { order: ["together"], allow_fallbacks: true })).toEqual({
      provider: { order: ["together"], allow_fallbacks: true, ignore: ["z-ai", "deepseek"] } });
  });

  it("when fallbacks are forbidden, keeps only the remaining order entries", () => {
    const body = { provider: { order: ["deepseek", "together"], allow_fallbacks: false } };
    expect(alternateRouteBody(body, "DeepSeek", "degenerate")).toEqual({ provider: { order: ["together"], allow_fallbacks: false, ignore: ["DeepSeek"] } });
  });

  it("when fallbacks are forbidden and ignore exhausts the order there is no alternate route", () => {
    const body = { provider: { order: ["deepseek"], allow_fallbacks: false } };
    expect(alternateRouteBody(body, "DeepSeek", "degenerate")).toBeNull();
    expect(alternateRouteBody(body, "DeepSeek", "refusal")).toBeNull();
    // A transient provider error is worth one repeat on the same route.
    expect(alternateRouteBody(body, "DeepSeek", "provider-error")).toBe(body);
  });

  it("uses the preferred route for a refusal, minus the failing provider, and plain ignore otherwise", () => {
    const preferred = { order: ["amazon-bedrock/us-east-1", "azure/us"], allow_fallbacks: false };
    expect(alternateRouteBody({}, "OpenAI", "refusal", preferred)).toEqual({ provider: preferred });
    expect(alternateRouteBody({}, "Azure", "refusal", preferred)).toEqual({ provider: { order: ["amazon-bedrock/us-east-1"], allow_fallbacks: false } });
    expect(alternateRouteBody({}, "OpenAI", "degenerate", preferred)).toEqual({ provider: { ignore: ["OpenAI"] } });
  });

  it("does not ignore the only enforced provider family unless a transient error can retry the same request", () => {
    const body = { provider: { only: ["wafer/us"], allow_fallbacks: true } };
    const preferred = { order: ["together"], allow_fallbacks: true };
    expect(alternateRouteBody(body, "Wafer", "refusal", preferred, true)).toBeNull();
    expect(alternateRouteBody(body, "Wafer", "degenerate", undefined, true)).toBeNull();
    expect(alternateRouteBody(body, "Wafer", "provider-error", undefined, true)).toBe(body);
  });

  it("leaves the body alone when the failing provider is unknown", () => {
    const body = { provider: { order: ["a"], allow_fallbacks: false } };
    expect(alternateRouteBody(body, null, "refusal")).toBe(body);
  });
});

const enc = new TextEncoder();
function sse(chunks: Array<Record<string, unknown>>): Response {
  const events = chunks.map((c) => enc.encode(`data: ${JSON.stringify(c)}\n\n`));
  let i = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) { if (i < events.length) controller.enqueue(events[i++]!); else controller.close(); },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Runs one vision request the way a run does: inside a provider scope (China-based providers allowed by default). */
async function run(model: string, responses: Response[], scope: { allowChinaProviders?: boolean; speedBoost?: boolean } | null = { allowChinaProviders: true }) {
  return scope ? await runWithProviderRateScope({ orgId: "org", ...scope }, () => runUnscoped(model, responses)) : await runUnscoped(model, responses);
}

async function runUnscoped(model: string, responses: Response[], priceCeiling?: VisionPriceCeiling) {
  const bodies: Array<Record<string, any>> = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return responses.shift()!;
  }));
  const dir = await mkdtemp(join(tmpdir(), "vision-routes-"));
  const imagePath = join(dir, "page.png");
  await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const result = await executeVisionRuntime({
    imagePath, outputPath: `${imagePath}.json`, gate: null,
    vision: visionConfigSchema.parse({ modelUri: `llm://openrouter/${model}` }),
    cfg, runner: new CommandRunner(), privacyMode: "standard", priceCeiling,
  });
  return { bodies, result };
}

const filtered = (provider: string) => sse([
  { id: "g", model: "m", provider, choices: [{ delta: { content: "Par" } }] },
  { id: "g", model: "m", provider, choices: [{ delta: { content: "" }, finish_reason: "content_filter" }], usage: { prompt_tokens: 400, completion_tokens: 3 } },
]);

describe("per-model provider preferences survive the generic retry", () => {
  it("DeepSeek-1017 keeps the excluded host out of initial and retry requests", async () => {
    const { bodies, result } = await run(DEEPSEEK, [
      filtered("Fireworks"),
      sse([{ id: "g", model: DEEPSEEK, provider: "Parasail", choices: [{ delta: { content: "# Page" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 20 } }]),
    ]);
    const only = ["fireworks"];
    expect(bodies[0]!.provider).toEqual({ only, sort: "latency", allow_fallbacks: true, max_price: visionMaxPrice(DEEPSEEK) });
    expect(bodies[1]!.provider).toEqual({ only, sort: "latency", allow_fallbacks: true, ignore: ["Fireworks"], max_price: visionMaxPrice(DEEPSEEK) });
    for (const body of bodies) expect(body.provider.only).not.toContain("together");
    expect(result).toMatchObject({ text: "# Page", attempts: 2, inputTokens: 1400, outputTokens: 23 });
  });

  it("MiMo is refused before anything is sent (no serving-level image-token evidence)", async () => {
    await expect(run(MIMO, [])).rejects.toThrow(/is not admitted/);
  });

  it("keeps an enforced host and price ceiling on a content-filter retry even when a profile prefers another route", async () => {
    vi.spyOn(visionModelProfiles, "contentFilterRetryProvider").mockReturnValue({ order: ["together"], allow_fallbacks: true });
    const priceCeiling = { inputUsdPerMillion: 0.065, outputUsdPerMillion: 0.24, imageUsd: 0, hosts: ["wafer/us", "morph/fp8"] };
    const { bodies } = await runUnscoped(GLM, [
      filtered("Wafer"),
      sse([{ id: "g", model: GLM, provider: "Morph", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 1 } }]),
    ], priceCeiling);

    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body.provider.only).toEqual(priceCeiling.hosts);
      expect(body.provider.order).toBeUndefined();
      expect(body.provider.max_price).toEqual({ prompt: 0.065, completion: 0.24, image: 0, request: 0 });
    }
  });

  it("makes no alternate request after a billed refusal from the only enforced provider", async () => {
    const responses = [
      sse([{ id: "g", model: GLM, provider: "Wafer", choices: [{ delta: { content: "Partial" }, finish_reason: "content_filter" }],
        usage: { prompt_tokens: 400, completion_tokens: 3, cost: 0.00004 } }]),
      sse([{ id: "unexpected", model: GLM, provider: "Wafer", choices: [{ delta: { content: "This retry must not run" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 1, cost: 0.00001 } }]),
    ];
    await expect(runUnscoped(GLM, responses, { inputUsdPerMillion: 0.065, outputUsdPerMillion: 0.24, imageUsd: 0, hosts: ["wafer/us"] }))
      .rejects.toMatchObject({
        name: "VisionOutputRejectedError",
        attempts: [expect.objectContaining({ attempt: 1, outcome: "refusal" })],
        inputTokens: 400,
        outputTokens: 3,
        costCents: 0.004,
      });
    expect(responses).toHaveLength(1);
  });

  it("Luna's content-filter retry stays inside its US allowlist (no separate retry route: its hosts are the retry hosts)", async () => {
    const { bodies } = await run(LUNA, [
      filtered("Amazon Bedrock"),
      sse([{ id: "g", model: LUNA, provider: "Azure", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }]),
    ]);
    expect(bodies[1]!.provider).toMatchObject({ only: ["amazon-bedrock/us-east-1", "azure/us"], ignore: ["Amazon Bedrock"] });
  });
});

/** Asserts a restricted request body can reach only known non-China providers. */
function expectRestricted(provider: Record<string, any>) {
  expect(provider.only.length).toBeGreaterThan(0);
  for (const slug of provider.only) expect(providerRegion(slug), slug).toBe("other");
  for (const slug of provider.order ?? []) expect(providerRegion(slug), slug).toBe("other");
  expect(provider.ignore).toEqual(expect.arrayContaining([...CHINA_PROVIDER_SLUGS]));
}

describe("China-provider restriction (org or project opt-out)", () => {
  it("keeps China-based and unknown-region providers out of every attempt, retries included", async () => {
    const { bodies } = await run(GLM, [
      filtered("Wafer"),
      sse([{ id: "g", model: GLM, provider: "Friendli", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }]),
    ], { allowChinaProviders: false });
    expect(bodies[0]!.provider).toEqual({ only: ["wafer/us", "friendli", "inference-net/us"], sort: "price", allow_fallbacks: true, ignore: [...CHINA_PROVIDER_SLUGS], max_price: visionMaxPrice(GLM) });
    expect(bodies[1]!.provider).toMatchObject({ only: ["wafer/us", "friendli", "inference-net/us"], ignore: ["Wafer", ...CHINA_PROVIDER_SLUGS] });
    for (const body of bodies) expectRestricted(body.provider);
  });

  it("narrows the DeepSeek route to its US hosts on the first try and on the alternate route", async () => {
    const { bodies } = await run(DEEPSEEK, [
      filtered("Together"),
      sse([{ id: "g", model: DEEPSEEK, provider: "Fireworks", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }]),
    ], { allowChinaProviders: false });
    expect(bodies[0]!.provider).toEqual({ only: ["fireworks"], sort: "latency", allow_fallbacks: true, ignore: [...CHINA_PROVIDER_SLUGS], max_price: visionMaxPrice(DEEPSEEK) });
    expect(bodies[1]!.provider).toMatchObject({ only: ["fireworks"], ignore: ["Together", ...CHINA_PROVIDER_SLUGS] });
    for (const body of bodies) expectRestricted(body.provider);
  });

  it("keeps the restriction on a content-filter retry", async () => {
    const { bodies } = await run(LUNA, [
      filtered("Amazon Bedrock"),
      sse([{ id: "g", model: LUNA, provider: "Azure", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }]),
    ], { allowChinaProviders: false });
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expectRestricted(body.provider);
    expect(bodies[1]!.provider.only).toEqual(["amazon-bedrock/us-east-1", "azure/us"]);
  });

  it("restricts a call made outside any run scope (unknown scope fails closed)", async () => {
    const { bodies } = await run(DEEPSEEK, [
      sse([{ id: "g", model: DEEPSEEK, provider: "Together", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }]),
    ], null);
    expectRestricted(bodies[0]!.provider);
    // A scope without an explicit allow is restricted too.
    const { bodies: implicit } = await run(DEEPSEEK, [
      sse([{ id: "g", model: DEEPSEEK, provider: "Together", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }]),
    ], {});
    expectRestricted(implicit[0]!.provider);
  });

  it("leaves an allowing org's routing unchanged", async () => {
    const { bodies } = await run(GLM, [
      sse([{ id: "g", model: GLM, provider: "Wafer", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1 } }]),
    ]);
    expect(bodies[0]!.provider).toEqual({ only: ["wafer/us", "friendli", "inference-net/us"], sort: "price", allow_fallbacks: true, max_price: visionMaxPrice(GLM) });
  });

  it("labels usage with the served host and its region", async () => {
    const { result } = await run(DEEPSEEK, [
      sse([{ id: "g", model: DEEPSEEK, provider: "StreamLake", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, cost: 0.00001 } }]),
    ]);
    expect(result.costMetadata).toMatchObject({ servedProvider: "StreamLake", servedProviderSlug: "streamlake", servedProviderRegion: "cn" });
  });
});

describe("served model and provider from a streamed result", () => {
  it("reads model from chunks and provider from the final usage chunk (string or {name})", async () => {
    for (const provider of ["DeepSeek", { name: "DeepSeek" }]) {
      const { result } = await run("deepseek/deepseek-v4.1-flash-1017", [sse([
        { id: "g", model: "deepseek/deepseek-v4.1-flash-0925", choices: [{ delta: { content: "hi" } }] },
        { id: "g", provider, choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
      ])]);
      expect(result.servedModel).toBe("deepseek/deepseek-v4.1-flash-0925");
      expect(result.servedProvider).toBe("DeepSeek");
      expect(result.modelSwap).toMatchObject({ requested: "deepseek/deepseek-v4.1-flash-1017", served: "deepseek/deepseek-v4.1-flash-0925", provider: "DeepSeek" });
    }
  });
});



it("routes opted-in vision through Nitro with bounded prices and actual route attribution", async () => {
  const { bodies, result } = await run(GLM, [sse([{ id: "g", model: GLM, provider: "Together", choices: [{ delta: { content: "# Page" }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 20, cost: 0.01 } }])], { allowChinaProviders: false, speedBoost: true });
  expect(bodies[0]).toMatchObject({ model: GLM, provider: { sort: "price", quantizations: ["fp8", "fp16", "bf16", "fp32", "unknown"], preferred_max_latency: { p50: 1, p90: 2.5 } } });
  const visionCap = visionMaxPrice(GLM);
  const speedBoostCap = speedBoostMaxPrice(GLM);
  expect(bodies[0]!.provider.max_price).toEqual({
    ...visionCap,
    prompt: Math.min(visionCap.prompt, speedBoostCap.prompt),
    completion: Math.min(visionCap.completion, speedBoostCap.completion),
  });
  // Speed boost keeps the profile's evidenced US hosts (never the whole non-China list).
  expect(bodies[0]!.provider.only).toEqual(["wafer/us", "friendli", "inference-net/us"]);
  expect(result.route.model).toBe(`${GLM}:nitro`);
  expect(result.costCents).toBe(1);
});
