import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { activeCapabilityPools, resetActiveCapabilityPoolsForTests, setActiveOpenAiResidency, visionConfigSchema, visionModelUriProblem } from "@docslurp/shared";

import type { Config } from "../config.js";
import { initializeCapabilityPools, visionFallbackLadder, visionPageRouteRegionProblem } from "../lib/capability-pools.js";
import { CommandRunner } from "../tools/runner.js";
import { executeVisionRuntime, resolveVisionApiKey } from "../tools/vision-runtime.js";
import { inAllowingRun } from "../test/provider-scope.js";

const US_BASE = "https://us.api.openai.com/v1";
const ATTESTED = { OPENAI_DATA_RESIDENCY: "us", OPENAI_BASE_URL: US_BASE };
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
  vi.restoreAllMocks();
});

describe("GPT-6 Luna on OpenAI's regional API (attested data residency)", () => {
  it("replaces the OpenRouter Luna member and sits between GLM and Qwen on the ladder", () => {
    const pools = initializeCapabilityPools(ATTESTED, quiet);
    const ids = pools.vision.map((member) => member.id);
    expect(ids).toContain("vision.llm.gpt-6-luna+openai.us");
    expect(pools.vision.some((member) => member.kind === "llm" && member.model === LUNA_OPENROUTER)).toBe(false);
    const direct = pools.vision.find((member) => member.id === "vision.llm.gpt-6-luna+openai.us")!;
    expect(direct.regions).toEqual([expect.objectContaining({ region: "US", evidence: "deployment" })]);
    expect(direct.automaticFailover).toBe(true);
    expect(visionFallbackLadder(GLM, {}, undefined, true).map((member) => member.model)).toEqual([GLM, DIRECT, QWEN]);
    expect(visionPageRouteRegionProblem(DIRECT)).toBeNull();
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
});
