import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { activeCapabilityPools, defaultVisionConfig, openAiResidency, installTestPricing, resetActiveCapabilityPoolsForTests, resetPricingProviderForTests, setActiveOpenAiResidency, visionConfigSchema, visionModelUriProblem } from "@docslurp/shared";

import type { Config } from "../config.js";
import { initializeCapabilityPools, visionFallbackLadder, visionPageRouteRegionProblem } from "../lib/capability-pools.js";
import { guardedVisionCall } from "../lib/guarded-vision-call.js";
import { OPENAI_GEOGRAPHY_PROBE_URL, probeOpenAiProjectGeography, resetOpenAiResidencyProbeForTests, verifyOpenAiResidency } from "../lib/openai-residency-probe.js";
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
const openAiResidencyOf = (env: Record<string, string>) => openAiResidency(env)!;
const PROBE_MESSAGE_US = "Attempted to access resource with incorrect regional hostname. Please make your request to us.api.openai.com";
/** OpenAI's global endpoint answering a US data-residency project's key (probe 2026-12-04). */
const usProjectAnswer = (async () => new Response(JSON.stringify({ error: { message: PROBE_MESSAGE_US, type: "invalid_request_error", code: "incorrect_hostname" } }), { status: 401 })) as unknown as typeof fetch;
/** Verifies the key's project geography (a US residency project) and initializes the pools, as worker startup does. */
async function attest(env: Record<string, string> = ATTESTED) {
  resetOpenAiResidencyProbeForTests();
  await verifyOpenAiResidency(env, { fetchImpl: usProjectAnswer });
  return initializeCapabilityPools(env, quiet);
}

beforeEach(() => {
  resetOpenAiResidencyProbeForTests();
  resetActiveCapabilityPoolsForTests();
  setActiveOpenAiResidency(null);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  resetActiveCapabilityPoolsForTests();
  resetOpenAiResidencyProbeForTests();
  setActiveOpenAiResidency(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetPricingProviderForTests();
});

describe("GPT-6 Luna on OpenAI's regional API (attested data residency)", () => {
  it("takes the automatic Luna place between GLM and Qwen; OpenRouter Luna stays behind it, not automatic", async () => {
    const pools = await attest();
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

  it("shapes the direct request for OpenAI's API: max_completion_tokens, reasoning_effort low without temperature, no OpenRouter fields", async () => {
    await attest();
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
    expect(body.reasoning_effort).toBe("low");
    // OpenAI rejects any temperature but its default above effort none (HTTP 400, probe 2026-12-05).
    expect(body).not.toHaveProperty("temperature");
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

  it("lifts the region gate only for direct Luna, and only on the attested endpoint", async () => {
    await attest();
    expect(visionPageRouteRegionProblem(DIRECT, US_BASE)).toBeNull();
    expect(visionPageRouteRegionProblem("llm://openai/gpt-4.1-mini", US_BASE)).toMatch(/no US or EU region/);
    expect(visionPageRouteRegionProblem(DIRECT, "https://api.openai.com/v1")).toMatch(/no US or EU region/);
  });

  it("keeps an explicit OpenRouter Luna pick and DOCSLURP_VISION_FALLBACK_MODEL=openai/gpt-6-luna working, never reading Luna twice", async () => {
    await attest();
    expect(visionFallbackLadder(LUNA_OPENROUTER, {}).map((member) => member.model)).toEqual([GLM, QWEN]);
    expect((await attest({ ...ATTESTED, DOCSLURP_VISION_FALLBACK_MODEL: "openai/gpt-6-luna" })).vision.length).toBeGreaterThan(0);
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

  beforeEach(async () => {
    direct = "serve";
    sent = [];
    vi.stubEnv("DOCSLURP_VISION_POOL_FALLBACK", "on");
    vi.stubEnv("VISION_STREAMING", "false");
    vi.stubEnv("AI_PROVIDER_MAX_INLINE_WAIT_MS", "1");
    resetStreamingSupportForTest();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    installTestPricing({ automaticCallValueUsd: () => 1 });
    await attest();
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
    expect(directCalls()[0]!.body.reasoning_effort).toBe("low");
    expect(directCalls()[0]!.body).not.toHaveProperty("temperature");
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
    await attest();
    const vision = visionConfigSchema.parse(config);
    const result = await inAllowingRun(() => readPage(vision, { visionModelFromProfile: undefined }));
    expect(result).toBeInstanceOf(VisionRouteRegionError);
    expect(String((result as Error).message)).toMatch(/only as the vision pool's fallback step/);
    expect(directCalls()).toHaveLength(0);
  });
});

describe("the startup probe of the key's project geography", () => {
  const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("admits the direct member on 401 incorrect_hostname naming the attested host, probing once per process", async () => {
    const fetchImpl = vi.fn(usProjectAnswer);
    await expect(verifyOpenAiResidency(ATTESTED, { fetchImpl })).resolves.toMatchObject({ region: "US" });
    await expect(verifyOpenAiResidency(ATTESTED, { fetchImpl })).resolves.toMatchObject({ region: "US" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const pools = initializeCapabilityPools(ATTESTED, quiet);
    expect(pools.vision.map((member) => member.id)).toContain("vision.llm.gpt-6-luna+openai.us");
  });

  it.each([
    ["a 200 (a project without data residency)", answer(200, { object: "list", data: [] })],
    ["a 401 naming another region's host", answer(401, { error: { code: "incorrect_hostname", message: PROBE_MESSAGE_US.replace("us.api", "eu.api") } })],
    ["a 401 naming a look-alike host", answer(401, { error: { code: "incorrect_hostname", message: PROBE_MESSAGE_US.replace("us.api.openai.com", "xus.api.openai.com") } })],
    ["a 401 for a bad key", answer(401, { error: { code: "invalid_api_key", message: "Incorrect API key provided" } })],
    ["a 403", answer(403, { error: { code: "incorrect_hostname", message: PROBE_MESSAGE_US } })],
    ["a non-JSON body", (async () => new Response("<html>us.api.openai.com</html>", { status: 401 })) as unknown as typeof fetch],
    ["a network error", (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch],
  ])("keeps Luna on OpenRouter, starting normally and logging an error, on %s", async (_label, fetchImpl) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(verifyOpenAiResidency(ATTESTED, { fetchImpl })).resolves.toBeNull();
    const pools = initializeCapabilityPools(ATTESTED, quiet);
    expect(pools.vision.some((member) => member.kind === "llm" && member.model === DIRECT)).toBe(false);
    expect(pools.vision.find((member) => member.kind === "llm" && member.model === LUNA_OPENROUTER)?.automaticFailover).toBe(true);
    expect(visionModelUriProblem(DIRECT)).toMatch(/not admitted/);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("project geography NOT verified"));
    expect(error.mock.calls.flat().join(" ")).not.toContain("oa-key");
  });

  it("refuses on a timeout", async () => {
    const hang = ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    })) as unknown as typeof fetch;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(probeOpenAiProjectGeography(openAiResidencyOf(ATTESTED), "oa-key", { fetchImpl: hang, timeoutMs: 20 })).resolves.toMatchObject({ admitted: false, status: null, reason: "timeout" });
  });

  it("without a probe at startup (initializeCapabilityPools alone), never builds the direct member", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pools = initializeCapabilityPools(ATTESTED, quiet);
    expect(pools.vision.some((member) => member.kind === "llm" && member.model === DIRECT)).toBe(false);
  });

  it("still refuses to start for an empty key or a mismatched URL, before probing", async () => {
    const fetchImpl = vi.fn(usProjectAnswer);
    expect(() => verifyOpenAiResidency({ ...ATTESTED, OPENAI_API_KEY: "" }, { fetchImpl })).toThrow(/OPENAI_API_KEY is empty/);
    expect(() => verifyOpenAiResidency({ ...ATTESTED, OPENAI_BASE_URL: "https://api.openai.com/v1" }, { fetchImpl })).toThrow(/OPENAI_DATA_RESIDENCY=us needs/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends the key only to the fixed probe URL, with redirects refused", async () => {
    const fetchImpl = vi.fn(usProjectAnswer);
    await verifyOpenAiResidency(ATTESTED, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/models");
    expect(OPENAI_GEOGRAPHY_PROBE_URL).toBe("https://api.openai.com/v1/models");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer oa-key");
    // Page reads take the key only to the configured (attested) base URL.
    const cfg = { openRouterApiKey: "or", openAiApiKey: "oa-key", deepInfraApiKey: "di", openAiBaseUrl: US_BASE };
    expect(resolveVisionApiKey("openai", US_BASE, cfg)).toBe("oa-key");
    expect(resolveVisionApiKey("openai", "https://api.openai.com/v1", cfg)).toBe("");
  });
});

