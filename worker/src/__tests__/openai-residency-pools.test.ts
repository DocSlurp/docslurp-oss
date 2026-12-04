import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { activeCapabilityPools, defaultVisionConfig, installTestPricing, resetActiveCapabilityPoolsForTests, resetPricingProviderForTests, setActiveOpenAiResidency, visionConfigSchema, visionModelUriProblem } from "@docslurp/shared";

import type { Config } from "../config.js";
import { initializeCapabilityPools, visionFallbackLadder, visionPageRouteRegionProblem } from "../lib/capability-pools.js";
import { guardedVisionCall } from "../lib/guarded-vision-call.js";
import { MemoryVisionAttemptBackend } from "../lib/vision-attempt-guard.js";
import { CommandRunner } from "../tools/runner.js";
import { executeVisionRuntime, resolveVisionApiKey, VisionRouteRegionError } from "../tools/vision-runtime.js";
import { resetStreamingSupportForTest, VisionOutputRejectedError } from "../tools/vision-stream.js";
import { inAllowingRun } from "../test/provider-scope.js";

const US_BASE = "https://us.api.openai.com/v1";
const ATTESTED = { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: US_BASE, OPENAI_API_KEY: "oa-key" };
const DIRECT = "llm://openai/gpt-6-luna";
const GLM = "llm://openrouter/z-ai/glm-5.3-flash";
const LUNA_OPENROUTER = "llm://openrouter/openai/gpt-6-luna";
const QWEN = "llm://deepinfra/Qwen/Qwen3-VL-30B-A3B-Instruct";
const quiet = () => undefined;

beforeEach(() => {
  resetActiveCapabilityPoolsForTests();
  setActiveOpenAiResidency(null);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  resetActiveCapabilityPoolsForTests();
  setActiveOpenAiResidency(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetPricingProviderForTests();
});

describe("GPT-6 Luna on OpenAI's regional API (attested data residency)", () => {
  it("takes the automatic Luna place between GLM and Qwen; OpenRouter Luna stays behind it, not automatic", () => {
    const pools = initializeCapabilityPools(ATTESTED, quiet);
    const ids = pools.vision.map((member) => member.id);
    expect(ids.slice(0, 2)).toEqual(["vision.llm.gpt-6-luna+openai.us", "vision.llm.gpt-6-luna.us"]);
    expect(pools.vision.find((member) => member.kind === "llm" && member.model === LUNA_OPENROUTER)?.automaticFailover).toBe(false);
    const direct = pools.vision.find((member) => member.id === "vision.llm.gpt-6-luna+openai.us")!;
    expect(direct.regions).toEqual([expect.objectContaining({ region: "US", evidence: "deployment" })]);
    expect(direct.automaticFailover).toBe(true);
    expect(visionFallbackLadder(GLM, {}, undefined, true).map((member) => member.model)).toEqual([GLM, DIRECT, QWEN]);
    expect(visionPageRouteRegionProblem(DIRECT, US_BASE)).toBeNull();
    expect(visionModelUriProblem(DIRECT)).toBeNull();
  });

  it("without the attestation keeps Luna on OpenRouter and refuses OpenAI's own API for page reads", () => {
    const pools = initializeCapabilityPools({ OPENAI_BASE_URL: US_BASE }, quiet);
    expect(pools.vision.some((member) => member.kind === "llm" && member.model === LUNA_OPENROUTER)).toBe(true);
    expect(pools.vision.some((member) => member.kind === "llm" && member.model === DIRECT)).toBe(false);
    expect(visionFallbackLadder(GLM, {}, undefined, true).map((member) => member.model)).toEqual([GLM, LUNA_OPENROUTER, QWEN]);
    expect(visionPageRouteRegionProblem(DIRECT)).toMatch(/no US or EU region/);
    expect(visionModelUriProblem(DIRECT)).toMatch(/not admitted/);
    expect(() => visionConfigSchema.parse({ modelUri: DIRECT })).toThrow();
  });

  it.each([
    ["the global endpoint", { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://api.openai.com/v1" }],
    ["no base URL", { OPENAI_DATA_RESIDENCY: "us" }],
    ["an EU attestation on the US endpoint", { OPENAI_DATA_RESIDENCY: "eu", OPENAI_BASE_URL: US_BASE }],
    ["a US attestation on the EU endpoint", { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://eu.api.openai.com/v1" }],
    ["plain http", { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "http://us.api.openai.com/v1" }],
    ["user info", { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://x@us.api.openai.com/v1" }],
    ["a query", { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v1?x=1" }],
    ["a port", { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com:8443/v1" }],
    ["a look-alike host", { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com.example/v1" }],
    ["another path", { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: "https://us.api.openai.com/v2" }],
    ["an unknown region", { OPENAI_DATA_RESIDENCY: "global", OPENAI_BASE_URL: US_BASE }],
  ])("refuses to start with %s", (_label, env) => {
    expect(() => initializeCapabilityPools(env, quiet)).toThrow(/refusing to start/);
  });

  it("sends the platform OpenAI key only to the configured base URL", () => {
    const cfg = { openRouterApiKey: "or", openAiApiKey: "oa-key", deepInfraApiKey: "di", openAiBaseUrl: US_BASE };
    expect(resolveVisionApiKey("openai", null, cfg)).toBe("oa-key");
    expect(resolveVisionApiKey("openai", "https://api.openai.com/v1", cfg)).toBe("");
    expect(resolveVisionApiKey("openai", "https://evil.example/v1", cfg)).toBe("");
  });

  it("shapes the direct request for OpenAI's API: max_completion_tokens, reasoning_effort none, no OpenRouter fields", async () => {
    initializeCapabilityPools(ATTESTED, quiet);
    const sent: Array<{ url: string; body: Record<string, any>; auth: string | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") });
      return new Response(JSON.stringify({ choices: [{ message: { content: "# Page" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3 } }));
    }));
    const dir = await mkdtemp(join(tmpdir(), "openai-residency-"));
    const imagePath = join(dir, "page.png");
    await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await inAllowingRun(() => executeVisionRuntime({
      imagePath, outputPath: `${imagePath}.json`, gate: null,
      vision: visionConfigSchema.parse({ modelUri: DIRECT }),
      cfg: { openRouterApiKey: "or-key", openAiApiKey: "oa-key", openAiBaseUrl: US_BASE } as Config,
      runner: new CommandRunner(), privacyMode: "standard",
    }));
    expect(sent).toHaveLength(1);
    const { url, body, auth } = sent[0]!;
    expect(url).toBe(`${US_BASE}/chat/completions`);
    expect(auth).toBe("Bearer oa-key");
    expect(body.model).toBe("gpt-6-luna");
    expect(body.max_completion_tokens).toBe(8192);
    expect(body).not.toHaveProperty("max_tokens");
    expect(body.reasoning_effort).toBe("none");
    expect(body.temperature).toBe(0);
    expect(body).not.toHaveProperty("reasoning");
    expect(body).not.toHaveProperty("provider");
    expect(body.messages[1].content[1].image_url.detail).toBe("high");
  });

  it("the lazy default pools (no worker startup) never include the direct member", () => {
    expect(activeCapabilityPools().vision.some((member) => member.kind === "llm" && member.model === DIRECT)).toBe(false);
  });

  it("refuses to start with the attestation but no OpenAI key", () => {
    expect(() => initializeCapabilityPools({ ...ATTESTED, OPENAI_API_KEY: " " }, quiet)).toThrow(/OPENAI_API_KEY is empty; refusing to start/);
  });

  it.each([
    ["an uppercase host", "https://US.API.OPENAI.COM/v1"],
    ["an explicit :443", "https://us.api.openai.com:443/v1"],
    ["dot segments", "https://us.api.openai.com/x/../v1"],
  ])("refuses at startup a base URL the send-time check would skip: %s", (_label, url) => {
    expect(() => initializeCapabilityPools({ ...ATTESTED, OPENAI_BASE_URL: url }, quiet)).toThrow(/refusing to start/);
  });

  it("lifts the region gate only for direct Luna, and only on the attested endpoint", () => {
    initializeCapabilityPools(ATTESTED, quiet);
    expect(visionPageRouteRegionProblem(DIRECT, US_BASE)).toBeNull();
    expect(visionPageRouteRegionProblem("llm://openai/gpt-4.1-mini", US_BASE)).toMatch(/no US or EU region/);
    expect(visionPageRouteRegionProblem(DIRECT, "https://api.openai.com/v1")).toMatch(/no US or EU region/);
  });

  it("keeps an explicit OpenRouter Luna pick and DOCSLURP_VISION_FALLBACK_MODEL=openai/gpt-6-luna working, never reading Luna twice", () => {
    initializeCapabilityPools(ATTESTED, quiet);
    expect(visionFallbackLadder(LUNA_OPENROUTER, {}).map((member) => member.model)).toEqual([GLM, QWEN]);
    expect(initializeCapabilityPools({ ...ATTESTED, DOCSLURP_VISION_FALLBACK_MODEL: "openai/gpt-6-luna" }, quiet).vision.length).toBeGreaterThan(0);
    expect(visionFallbackLadder(GLM, { DOCSLURP_VISION_FALLBACK_MODEL: "openai/gpt-6-luna" }, undefined, true).map((member) => member.model))
      .toEqual([LUNA_OPENROUTER, GLM, QWEN]);
  });
});

describe("the direct Luna step inside a run", () => {
  const cfg = { openRouterApiKey: "or-key", openAiApiKey: "oa-key", openAiBaseUrl: US_BASE, deepInfraApiKey: "di-key", visionStreaming: false } as Config;
  const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  let sent: Array<{ url: string; body: Record<string, any> }>;
  /** What OpenAI's API answers the direct step. */
  let direct: "serve" | 401 | 403 | 400 | 404 | "filtered";

  beforeEach(() => {
    direct = "serve";
    sent = [];
    vi.stubEnv("DOCSLURP_VISION_POOL_FALLBACK", "on");
    vi.stubEnv("VISION_STREAMING", "false");
    vi.stubEnv("AI_PROVIDER_MAX_INLINE_WAIT_MS", "1");
    resetStreamingSupportForTest();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    installTestPricing({ automaticCallValueUsd: () => 1 });
    initializeCapabilityPools(ATTESTED, quiet);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push({ url: String(url), body });
      // GLM: no host can serve (an unbilled routing outage), so the ladder runs.
      if (body.model === "z-ai/glm-5.3-flash") {
        return new Response(JSON.stringify({ error: { message: "No endpoints found matching your data policy and max_price" } }), { status: 404 });
      }
      if (String(url).startsWith(US_BASE)) {
        if (typeof direct === "number") return new Response(JSON.stringify({ error: { message: "nope", code: "incorrect_hostname" } }), { status: direct });
        const finish = direct === "filtered" ? "content_filter" : "stop";
        return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: "# Direct" }, finish_reason: finish }], usage: { prompt_tokens: 3_000, completion_tokens: 30 } }),
          { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: "# Qwen" }, finish_reason: "stop" }], usage: { prompt_tokens: 3_000, completion_tokens: 30 } }),
        { headers: { "content-type": "application/json" } });
    }));
  });

  async function readPage(vision = defaultVisionConfig, extra: Record<string, unknown> = {}) {
    const dir = await mkdtemp(join(tmpdir(), "openai-residency-ladder-"));
    const imagePath = join(dir, "page.png");
    await writeFile(imagePath, PNG);
    const host = { run: { id: "run-1", orgId: "org-a" }, visionAttempts: new MemoryVisionAttemptBackend() };
    return guardedVisionCall({
      host, vision, cfg, target: { documentId: "doc", pageNumber: 1, purpose: "page" }, record: () => null,
      call: (gate) => executeVisionRuntime({ imagePath, outputPath: `${imagePath}.json`, vision, cfg, runner: new CommandRunner(), privacyMode: "standard", gate, pageRead: true, visionModelFromProfile: true, ...extra }),
    }).catch((error: unknown) => error);
  }
  const directCalls = () => sent.filter((call) => call.url.startsWith(US_BASE));

  it("serves GLM's failed page from Luna on OpenAI's API, with the direct model's own reasoning (never the caller's)", async () => {
    const result = await inAllowingRun(() => readPage(defaultVisionConfig, { reasoning: { effort: "high" } }));
    expect(result).toMatchObject({ result: { fallbackUsed: true, text: "# Direct", poolMemberId: "vision.llm.gpt-6-luna+openai.us" } });
    expect(directCalls()).toHaveLength(1);
    expect(directCalls()[0]!.body.reasoning_effort).toBe("none");
    expect(directCalls()[0]!.body).not.toHaveProperty("reasoning");
  });

  it.each([401, 403, 400, 404] as const)("steps on to Qwen, loudly, when OpenAI's API refuses the direct step with %s", async (status) => {
    direct = status;
    const result = await inAllowingRun(() => readPage());
    expect(result).toMatchObject({ result: { fallbackUsed: true, text: "# Qwen", poolMemberId: "ocr.llm.qwen3-vl-30b-a3b+deepinfra.us" } });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`OpenAI direct step refused status=${status}`));
  });

  it("sends a content-filtered direct read once, never resent to the same endpoint", async () => {
    direct = "filtered";
    const result = await inAllowingRun(() => readPage());
    expect(directCalls()).toHaveLength(1);
    expect(result).toBeInstanceOf(VisionOutputRejectedError);
  });

  it.each([
    ["a project's model", { modelUri: DIRECT }],
    ["a named fallback", { modelUri: GLM, remoteFallbackModelUri: DIRECT }],
  ])("refuses direct Luna as %s inside a run: it runs only as the pool's ladder step", async (_label, config) => {
    setActiveOpenAiResidency(null);
    initializeCapabilityPools(ATTESTED, quiet);
    const vision = visionConfigSchema.parse(config);
    const result = await inAllowingRun(() => readPage(vision, { visionModelFromProfile: undefined }));
    expect(result).toBeInstanceOf(VisionRouteRegionError);
    expect(String((result as Error).message)).toMatch(/only as the vision pool's fallback step/);
    expect(directCalls()).toHaveLength(0);
  });
});
