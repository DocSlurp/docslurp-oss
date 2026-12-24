import { mkdtemp, writeFile } from "node:fs/promises";
import { liveVisionHostRoute } from "@docslurp/shared";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AutomaticCallRefusedError, defaultVisionConfig, GLM_53_FLASH_HOST_SET, installTestPricing, DISTINCT_TEST_PRICING, resetActiveCapabilityPoolsForTests, resetPricingProviderForTests, VISION_GLM_HOSTS, VISION_LUNA_HOSTS, visionConfigSchema } from "@docslurp/shared";

import type { Config } from "../config.js";
import { GEMINI_SCAN_MODEL } from "../lib/scan-vision-model.js";
import { guardedVisionCall } from "../lib/guarded-vision-call.js";
import { MemoryVisionAttemptBackend, visionGuardFor } from "../lib/vision-attempt-guard.js";
import { CommandRunner } from "../tools/runner.js";
import { shouldFailOpenVisionError } from "../stages/vision-extract.js";
import { executeVisionRuntime, VisionLadderExhaustedError } from "../tools/vision-runtime.js";
import { resetStreamingSupportForTest } from "../tools/vision-stream.js";

const LUNA = "llm://openrouter/openai/gpt-6-luna";
const cfg = {
  openRouterApiKey: "or-key", openAiApiKey: "", openAiBaseUrl: "https://api.openai.com/v1",
  costPer1kInputTokens: 0.01, costPer1kOutputTokens: 0.03, visionStreaming: false,
} as Config;

// A 1x1 PNG with a real header, so the runtime can read its size.
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");

let bodies: Array<Record<string, any>>;
/** What Luna answers: a routing refusal (default), a 400 bad request, or a content-filtered page. */
let lunaAnswer: "routing" | "bad-request" | "filtered" = "routing";
let glmOutage: boolean;
/** GLM under its best band answers 502 (its single cheap host is failing); other GLM requests serve. */
let glmBestBandDown: boolean;
/** Qwen on DeepInfra: no host can serve the request. */
let qwenOutage: boolean;
/** Luna: no host can serve the request, even when it is reached as a fallback step. */
let lunaDown: boolean;
/** GLM answers 429 this many times before serving. */
let glmThrottles: number;
let geminiRefused: boolean;
beforeEach(() => {
  glmThrottles = 0;
  geminiRefused = false;
  vi.stubEnv("AI_PROVIDER_MAX_INLINE_WAIT_MS", "1");
  glmBestBandDown = false;
  qwenOutage = false;
  lunaDown = false;
  lunaAnswer = "routing";
  glmOutage = false;
  vi.stubEnv("DOCSLURP_VISION_POOL_FALLBACK", "on");
  resetStreamingSupportForTest();
  resetActiveCapabilityPoolsForTests();
  bodies = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  // Luna: no host can serve the request (a routing refusal, nothing billed). GLM: a page.
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    if (body.model === "openai/gpt-6-luna" && (lunaDown || !glmOutage)) {
      if (lunaAnswer === "bad-request") return new Response(JSON.stringify({ error: { message: "invalid image" } }), { status: 400 });
      if (lunaAnswer === "filtered") {
        return new Response(JSON.stringify({ model: body.model, provider: "Azure", choices: [{ message: { content: "Partial" }, finish_reason: "content_filter" }], usage: { prompt_tokens: 3_000, completion_tokens: 10 } }),
          { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ error: { message: "No endpoints found matching your data policy and max_price" } }), { status: 404 });
    }
    if (body.model === "google/gemini-3.1-flash-lite" && geminiRefused) {
      return new Response(JSON.stringify({ error: { message: "No endpoints found matching your data policy and max_price" } }), { status: 404 });
    }
    if (glmThrottles > 0 && body.model === "z-ai/glm-5.3-flash") {
      glmThrottles -= 1;
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429, headers: { "retry-after": "0" } });
    }
    if (glmBestBandDown && body.model === "z-ai/glm-5.3-flash" && body.provider?.max_price?.prompt === GLM_53_FLASH_HOST_SET.best.inputUsdPerMTok) {
      return new Response(JSON.stringify({ error: { message: "upstream error" } }), { status: 502 });
    }
    if (qwenOutage && String(body.model).startsWith("Qwen/")) {
      return new Response(JSON.stringify({ error: { message: "No endpoints found matching your data policy and max_price" } }), { status: 404 });
    }
    if (glmOutage && body.model === "z-ai/glm-5.3-flash") {
      return new Response(JSON.stringify({ error: { message: "No endpoints found matching your data policy and max_price" } }), { status: 404 });
    }
    const provider = body.model === "openai/gpt-6-luna" ? "Azure" : body.model === "google/gemini-3.1-flash-lite" ? "Google Vertex" : "Wafer";
    return new Response(JSON.stringify({ model: body.model, provider, choices: [{ message: { content: "# Page" }, finish_reason: "stop" }], usage: { prompt_tokens: 3_000, completion_tokens: 300 } }),
      { headers: { "content-type": "application/json" } });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetPricingProviderForTests();
});

async function readPage(options: { pageRead?: boolean; visionModelFromProfile?: true; automaticScanPage?: true; boundedTableRead?: true; auto?: true; onPrepareImage?: () => Promise<void> } = {}, vision = visionConfigSchema.parse({ modelUri: LUNA })) {
  const dir = await mkdtemp(join(tmpdir(), "pool-vision-"));
  const imagePath = join(dir, "page.png");
  await writeFile(imagePath, PNG);
  const { onPrepareImage, auto, ...routeOptions } = options;
  const prepareImage = onPrepareImage && (async () => { await onPrepareImage(); return { imagePath }; });
  const host = { run: { id: "run-1", orgId: "org-a" }, visionAttempts: new MemoryVisionAttemptBackend(),
    ...(auto ? { usageLedger: { optionPageClass: () => "ocr" as const } } : {}) };
  const result = await guardedVisionCall({
    host, vision, cfg, target: { documentId: "doc", pageNumber: 1, purpose: "page" }, record: () => null,
    call: (gate) => executeVisionRuntime({ imagePath, outputPath: `${imagePath}.json`, vision, cfg, runner: new CommandRunner(), privacyMode: "standard", gate, ...routeOptions, prepareImage }),
  }).catch((error: unknown) => error);
  return { result, host };
}

describe("automatic scan vision route", () => {
  const selected = visionConfigSchema.parse({
    modelUri: GEMINI_SCAN_MODEL, prompt: "page-table-grid", remoteFallbackModelUri: defaultVisionConfig.modelUri,
  });
  const options = { pageRead: true, automaticScanPage: true as const };

  it("prices the admitted scan read on the pinned Vertex hosts before dispatch", async () => {
    const calls: unknown[] = [];
    installTestPricing({ automaticCallValueUsd: (call) => { calls.push(call); return 1; } });
    const { result } = await readPage(options, selected);
    expect(result).toMatchObject({ result: { text: "# Page" } });
    expect(calls).toEqual([expect.objectContaining({ kind: "page-transcription", role: "pick" })]);
    expect(bodies.map((body) => body.model)).toEqual(["google/gemini-3.1-flash-lite"]);
    expect(bodies[0]!.provider).toMatchObject({
      only: ["google-vertex/us", "google-vertex/eu"], max_price: { prompt: 0.275, completion: 1.65 },
    });
  });

  it("refuses both scan and fallback routes before sending when neither meets the margin", async () => {
    installTestPricing({ automaticCallValueUsd: () => Number.NaN });
    const onPrepareImage = vi.fn(async () => {});
    const { result } = await readPage({ ...options, onPrepareImage }, selected);
    expect(shouldFailOpenVisionError(result)).toBe(true);
    expect(onPrepareImage).not.toHaveBeenCalled();
    expect(bodies).toEqual([]);
  });

  it.each([false, true])("uses the guarded default fallback after a refused primary (dispatched=%s)", async (dispatched) => {
    geminiRefused = dispatched;
    const calls: unknown[] = [];
    installTestPricing({ automaticCallValueUsd: (call) => {
      calls.push(call);
      return dispatched || call.role === "fallback" ? 1 : Number.NaN;
    } });
    const { result } = await readPage(options, selected);
    expect(result).toMatchObject({ result: { text: "# Page", fallbackUsed: true } });
    expect(bodies.map((body) => body.model)).toEqual(dispatched
      ? ["google/gemini-3.1-flash-lite", "z-ai/glm-5.3-flash"] : ["z-ai/glm-5.3-flash"]);
    expect(calls).toEqual([
      expect.objectContaining({ kind: "page-transcription", role: "pick" }),
      expect.objectContaining({ kind: "page-transcription", role: "fallback", primaryBilled: false }),
    ]);
  });
});

describe("vision capability pool: the deployment's default fallback", () => {
  it.each(["table-region", "scan-tables"])("prices and sends the same compact %s prompt on the default route and its fallback", async (prompt) => {
    glmOutage = true;
    vi.stubEnv("DOCSLURP_AUTO_COMPACT_TABLES", "on");
    const calls: unknown[] = [];
    installTestPricing({
      automaticCallValueUsd: () => 1,
      automaticCallExpectedUse: (call) => { calls.push(call); return null; },
    });
    const vision = visionConfigSchema.parse({ ...defaultVisionConfig, prompt });
    const { result } = await readPage({ auto: true, boundedTableRead: true, pageRead: true, visionModelFromProfile: true }, vision);
    expect(result).toMatchObject({ result: { fallbackUsed: true, text: "# Page" } });
    const readProfile = `compact-${prompt}-1200`;
    expect(calls).toEqual([
      expect.objectContaining({ role: "pick", pageClass: "ocr", readProfile }),
      expect.objectContaining({ role: "fallback", pageClass: "ocr", readProfile }),
    ]);
    const sent = bodies.map((body) => body.messages[1].content[0].text);
    expect(sent).toEqual([expect.stringContaining("Use only HTML start tags"), sent[0]]);
  });

  it("steps down the ladder on a routing outage: GLM over every measured host, then Luna on its US hosts", async () => {
    glmOutage = true;
    const calls: unknown[] = [];
    installTestPricing({ automaticCallValueUsd: (call) => { calls.push(call); return 1; } });

    const onPrepareImage = vi.fn(async () => {});
    const { result } = await readPage({ pageRead: true, visionModelFromProfile: true, onPrepareImage }, defaultVisionConfig);

    expect(onPrepareImage).toHaveBeenCalledTimes(1);
    // Luna is an automatic step on its probed US hosts (measured 2026-12-04), ahead of the OCR pool's Qwen.
    expect(result).toMatchObject({ result: { fallbackUsed: true, text: "# Page", poolMemberId: "vision.llm.gpt-6-luna.us" } });
    // The default read already reached every measured GLM host (OpenRouter fails over among them), so the ladder's
    // same-model step is not sent again: the next model is.
    expect(bodies.map((body) => body.model)).toEqual(["z-ai/glm-5.3-flash", "openai/gpt-6-luna"]);
    expect(bodies[1]!.provider.only).toEqual(["amazon-bedrock/us-east-1", "azure/us"]);
    // GLM routes live: every allowed host, in our price order (with no listing read, its measured hosts).
    expect(bodies[0]!.provider).toMatchObject({ only: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.only], order: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.order], allow_fallbacks: true });
    // GLM's list price, so no measured host is priced out; no image fee.
    expect(bodies[0]!.provider.max_price).toEqual(
      expect.objectContaining({ prompt: GLM_53_FLASH_HOST_SET.wide.inputUsdPerMTok, completion: GLM_53_FLASH_HOST_SET.wide.outputUsdPerMTok, image: 0 }));
    expect(calls).toEqual([
      expect.objectContaining({ kind: "page-transcription", role: "pick" }),
      expect.objectContaining({ kind: "page-transcription", role: "fallback", primaryBilled: false }),
    ]);
  });

  it("reaches the OCR pool's Qwen when GLM and Luna are both down", async () => {
    glmOutage = true;
    lunaDown = true;
    installTestPricing({ automaticCallValueUsd: () => 1 });
    const { result } = await readPage({ pageRead: true, visionModelFromProfile: true }, defaultVisionConfig);
    expect(result).toMatchObject({ result: { fallbackUsed: true, text: "# Page", poolMemberId: "ocr.llm.qwen4-35b-a3b+deepinfra.us" } });
    expect(bodies.map((body) => body.model)).toEqual(["z-ai/glm-5.3-flash", "openai/gpt-6-luna", "Qwen/Qwen4-35B-A3B"]);
  });

  // Owner 2026-12-09: the default read is never limited to one host. Sent at GLM's list price, it reaches every
  // measured host, so a best-band host that fails is OpenRouter's failover, not a ladder step: one request, no fallback.
  it("serves the default read from GLM's other hosts when its cheapest host fails, in one request", async () => {
    glmBestBandDown = true;
    installTestPricing({ automaticCallValueUsd: () => 1 });
    const { result, host } = await readPage({ pageRead: true, visionModelFromProfile: true }, defaultVisionConfig);
    expect(result).toMatchObject({ result: { text: "# Page" } });
    expect(result).not.toMatchObject({ result: { fallbackUsed: true } });
    expect(bodies.map((body) => body.provider.max_price.prompt)).toEqual([GLM_53_FLASH_HOST_SET.wide.inputUsdPerMTok]);
    expect(visionGuardFor(host as never).stop).toBeNull();
  });

  // Council re-review NEW-1: an unbilled throttle on the primary still backs off and retries inline (it never counts
  // toward the page's attempt bound); only a possibly billed failure skips the retry.
  it("retries a throttled primary inline instead of failing the stage", async () => {
    glmThrottles = 1;
    installTestPricing({ automaticCallValueUsd: () => 1 });
    const { result } = await readPage({ pageRead: true, visionModelFromProfile: true }, defaultVisionConfig);
    expect(result).toMatchObject({ result: { text: "# Page" } });
    expect(bodies.map((body) => body.provider.max_price.prompt)).toEqual([GLM_53_FLASH_HOST_SET.wide.inputUsdPerMTok, GLM_53_FLASH_HOST_SET.wide.inputUsdPerMTok]);
  });

  // Council M1: a ladder that runs out on unbilled routing refusals keeps the page's text; it never fails the document.
  it("keeps the page's text, failing open, when every step is refused or unavailable unbilled", async () => {
    glmOutage = true;
    lunaDown = true;
    qwenOutage = true;
    installTestPricing({ automaticCallValueUsd: (call) => (call.role === "fallback" ? 1 : Number.NaN) });
    const { result } = await readPage({ pageRead: true, visionModelFromProfile: true }, defaultVisionConfig);
    expect(result).toBeInstanceOf(VisionLadderExhaustedError);
    expect(shouldFailOpenVisionError(result)).toBe(true);
    expect(bodies.map((body) => body.model)).toEqual(["z-ai/glm-5.3-flash", "openai/gpt-6-luna", "Qwen/Qwen4-35B-A3B"]);
  });

  it("serves the inherited default from GLM's other hosts when its profile is refused on margin (no drop to text)", async () => {
    // The production failure of 2026-12-01: the profile's dearest host priced the read below the margin.
    installTestPricing({ automaticCallValueUsd: (call) => (call.role === "fallback" ? 1 : Number.NaN) });
    const { result } = await readPage({ pageRead: true, visionModelFromProfile: true }, defaultVisionConfig);
    expect(result).toMatchObject({ result: { fallbackUsed: true, fallbackReason: "admission", text: "# Page", poolMemberId: "vision.llm.glm-5.3-flash.eu+us" } });
    expect(bodies.map((body) => body.model)).toEqual(["z-ai/glm-5.3-flash"]);
    expect(bodies[0]!.provider.only).toEqual([...liveVisionHostRoute("z-ai/glm-5.3-flash")!.only]);
  });

  it("narrows a fallback step the gate refuses at the model's list price to its best band before moving on", async () => {
    vi.stubEnv("DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN", "0.8"); // an operator floor (the default accepts any margin)
    // A fallback valued below GLM's list-price worst case (a billed primary, say): refused there, admitted under the best band.
    glmOutage = false;
    const values: Array<{ role: string; primaryBilled?: boolean }> = [];
    installTestPricing({ automaticCallValueUsd: (call) => {
      values.push(call);
      return call.role === "fallback" ? 0.0012 : Number.NaN;
    } });
    const { result } = await readPage({ pageRead: true, visionModelFromProfile: true }, defaultVisionConfig);
    expect(result).toMatchObject({ result: { fallbackUsed: true, text: "# Page", poolMemberId: "vision.llm.glm-5.3-flash.eu+us" } });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.provider.max_price).toMatchObject({ prompt: GLM_53_FLASH_HOST_SET.best.inputUsdPerMTok, completion: GLM_53_FLASH_HOST_SET.best.outputUsdPerMTok });
    expect(values.filter((call) => call.role === "fallback")).toHaveLength(2);
  });

  it("keeps a page's text only after every step is refused, and says so in the log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installTestPricing({ automaticCallValueUsd: () => Number.NaN });
    const { result } = await readPage({ pageRead: true }, visionConfigSchema.parse({ modelUri: LUNA }));
    expect(result).toBeInstanceOf(Error);
    expect(warn.mock.calls.some(([line]) => String(line).startsWith("[vision-ladder] exhausted"))).toBe(true);
  });

  it.each([true, false])("refuses the inherited default with pool routing %s if pricing cannot evaluate it", async pageRead => {
    installTestPricing({ automaticCallValueUsd: () => Number.NaN });
    const onPrepareImage = vi.fn(async () => {});
    const { result } = await readPage({ pageRead, visionModelFromProfile: true, onPrepareImage }, defaultVisionConfig);
    expect(onPrepareImage).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(AutomaticCallRefusedError);
    expect(bodies).toHaveLength(0);
  });

  it.each([true, false])("tries and prepares an admitted fallback after refusing the inherited default (explicit page routing %s)", async pageRead => {
    glmOutage = true;
    const calls: unknown[] = [];
    installTestPricing({ automaticCallValueUsd: call => {
      calls.push(call);
      return call.role === "fallback" ? 1 : Number.NaN;
    } });

    const onPrepareImage = vi.fn(async () => {});
    const { result } = await readPage({ pageRead, visionModelFromProfile: true, onPrepareImage }, defaultVisionConfig);

    expect(onPrepareImage).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ result: { fallbackUsed: true, fallbackReason: "admission", text: "# Page" } });
    // GLM's other hosts are down too, so the ladder reaches Luna on its US hosts.
    expect(bodies.map(body => body.model)).toEqual(["z-ai/glm-5.3-flash", "openai/gpt-6-luna"]);
    expect(calls[1]).toMatchObject({ role: "fallback", primaryBilled: false });
  });

  it("keeps an explicitly pinned GLM read outside inherited-default admission", async () => {
    const automaticCallValueUsd = vi.fn(() => Number.NaN);
    installTestPricing({ automaticCallValueUsd });
    const pinned = visionConfigSchema.parse({ modelUri: defaultVisionConfig.modelUri });
    const { result } = await readPage({ pageRead: true }, pinned);

    expect(result).toMatchObject({ result: { fallbackUsed: false, text: "# Page" } });
    expect(automaticCallValueUsd).not.toHaveBeenCalled();
  });

  it("fails a page read over from Luna to GLM on Luna's routing refusal, on GLM's live hosts, and stamps the member", async () => {
    const { result } = await readPage({ pageRead: true });
    expect((result as { result: unknown }).result).toMatchObject({ fallbackUsed: true, poolMemberId: "vision.llm.glm-5.3-flash.eu+us", text: "# Page" });
    expect(bodies.map((body) => body.model)).toEqual(["openai/gpt-6-luna", "z-ai/glm-5.3-flash"]);
    expect(bodies[0]!.provider.only).toEqual(["amazon-bedrock/us-east-1", "azure/us"]);
    // The fallback is sent on GLM's live route under its list price.
    expect(bodies[1]!.provider).toMatchObject({ only: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.only], order: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.order] });
    expect(VISION_GLM_HOSTS).not.toContain("morph/fp8");
  });

  it("is on by default; DOCSLURP_VISION_POOL_FALLBACK=off turns it off", async () => {
    vi.stubEnv("DOCSLURP_VISION_POOL_FALLBACK", "off");
    const { result } = await readPage({ pageRead: true });
    expect(result).toBeInstanceOf(Error);
    expect(bodies).toHaveLength(1);
  });

  it("never fails over a refused input (400) or a content-filtered answer: those are the page's answer, not an outage", async () => {
    lunaAnswer = "bad-request";
    expect((await readPage({ pageRead: true })).result).toBeInstanceOf(Error);
    expect(bodies.map((body) => body.model)).toEqual(["openai/gpt-6-luna"]);
    bodies = [];
    lunaAnswer = "filtered";
    expect((await readPage({ pageRead: true })).result).toBeInstanceOf(Error);
    expect(bodies.every((body) => body.model === "openai/gpt-6-luna")).toBe(true);
  });

  it("values the failover of an unbilled primary as the page's only billed read (primaryBilled false)", async () => {
    const calls: unknown[] = [];
    installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: (call) => { calls.push(call); return 1; } });
    await readPage({ pageRead: true });
    expect(calls).toEqual([expect.objectContaining({ kind: "page-transcription", role: "fallback", primaryBilled: false })]);
  });

  it("an unbilled routing refusal never counts toward the breaker", async () => {
    const { host } = await readPage({ pageRead: true });
    expect(visionGuardFor(host as never).stop).toBeNull();
  });

  it("never falls back for a call that is not a page read (chart reads, OCR second reads)", async () => {
    const { result } = await readPage();
    expect(result).toBeInstanceOf(Error);
    expect(bodies.map((body) => body.model)).toEqual(["openai/gpt-6-luna"]);
  });

  it("DOCSLURP_VISION_FALLBACK_MODEL=off turns the default fallback off", async () => {
    vi.stubEnv("DOCSLURP_VISION_FALLBACK_MODEL", "off");
    const { result } = await readPage({ pageRead: true });
    expect(result).toBeInstanceOf(Error);
    expect(bodies).toHaveLength(1);
  });

  it("admits the fallback member only through the margin gate: a value that does not cover it refuses the failover", async () => {
    vi.stubEnv("DOCSLURP_AUTOMATIC_FALLBACK_MIN_MARGIN", "0.8"); // an operator floor (the default accepts any margin)
    installTestPricing({ ...DISTINCT_TEST_PRICING, automaticCallValueUsd: () => 0.000_001 });
    const { result } = await readPage({ pageRead: true });
    expect(result).toBeInstanceOf(Error);
    expect(bodies.map((body) => body.model)).toEqual(["openai/gpt-6-luna"]);
  });
});
