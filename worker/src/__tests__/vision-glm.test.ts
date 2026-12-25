import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { liveVisionHostRoute, openRouterReasoningParams, setEndpointPricesForTests, visionConfigSchema } from "@docslurp/shared";

import type { Config } from "../config.js";
import { CommandRunner } from "../tools/runner.js";
import { insertMissingTableDelimiters } from "../tools/vision-table-delimiter.js";
import { openRouterProviderParams, postProcessVisionText, visionModelProfile, visionOutputCapForModel, visionPromptKeyForModel, visionReasoningParams } from "../tools/vision-model-profiles.js";
import { executeVisionRuntime, visionPromptTemplates, type VisionPriceCeiling } from "../tools/vision-runtime.js";
import { ProviderRoutingExclusionError } from "../lib/provider-retry.js";
import { visionMaxPrice } from "../test/vision-max-price.js";
import { inAllowingRun } from "../test/provider-scope.js";

const GLM = "z-ai/glm-5.3-flash";
const cfg = { openRouterApiKey: "or-key", openAiApiKey: "", openAiBaseUrl: "https://api.openai.com/v1" } as Config;

afterEach(() => {
  vi.unstubAllGlobals();
  setEndpointPricesForTests(null);
});

async function requestBody(model: string, prompt?: string, extra: { uploadedImagePage?: true; mathPage?: true; priceCeiling?: VisionPriceCeiling; response?: () => Response; avoidProvider?: string } = {}) {
  const bodies: Array<Record<string, any>> = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    if (extra.response) return extra.response();
    return new Response(JSON.stringify({ choices: [{ message: { content: "x" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  }));
  const dir = await mkdtemp(join(tmpdir(), "vision-glm-"));
  const imagePath = join(dir, "page.png");
  await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await inAllowingRun(() => executeVisionRuntime({
    imagePath,
    outputPath: `${imagePath}.json`, gate: null,
    vision: visionConfigSchema.parse({ modelUri: `llm://openrouter/${model}`, ...(prompt ? { prompt } : {}) }),
    cfg,
    runner: new CommandRunner(),
    privacyMode: "standard",
    ...(extra.uploadedImagePage ? { uploadedImagePage: true } : {}),
    ...(extra.mathPage ? { mathPage: true } : {}),
    ...(extra.priceCeiling ? { priceCeiling: extra.priceCeiling } : {}),
    ...(extra.avoidProvider ? { avoidProvider: extra.avoidProvider } : {}),
  }));
  const body = bodies[0]!;
  body.messages[1].content[1].image_url.url = "<image>";
  return body;
}

describe("GLM 5.3 Flash vision profile", () => {
  it("replaces only an unset or <OCR> prompt with the transcription template", () => {
    expect(visionPromptKeyForModel(undefined, GLM)).toBe("page-table-grid");
    expect(visionPromptKeyForModel("<OCR>", GLM)).toBe("page-table-grid");
    expect(visionPromptKeyForModel("layout", GLM)).toBe("layout");
    expect(visionModelProfile(GLM)!.defaultPrompt! in visionPromptTemplates).toBe(true);
  });

  it("keeps the chat reasoning floor unchanged and pins the same minimal effort for vision", () => {
    expect(openRouterReasoningParams(GLM)).toEqual({ reasoning: { effort: "minimal" } });
    expect(visionReasoningParams(GLM)).toEqual({ reasoning: { effort: "minimal" } });
  });

  it("routes to its live hosts in our price order, with failover confined to those hosts", () => {
    expect(openRouterProviderParams(GLM)).toEqual({ provider: { only: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.only], order: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.order], allow_fallbacks: true } });
  });

  it("caps output at 8k and never raises a smaller shared cap", () => {
    expect(visionOutputCapForModel(GLM, { value: 16_384, configured: false })).toBe(8_192);
    expect(visionOutputCapForModel(GLM, { value: 16_384, configured: true })).toBe(8_192);
    expect(visionOutputCapForModel(GLM, { value: 4_096, configured: true })).toBe(4_096);
  });

  it("inserts a missing delimiter row after the first row of a pipe-table run", () => {
    expect(insertMissingTableDelimiters("Prices\n\n| Wheat | 82c |\n| Corn | 34c |\n\nEnd")).toBe("Prices\n\n| Wheat | 82c |\n| --- | --- |\n| Corn | 34c |\n\nEnd");
    expect(insertMissingTableDelimiters("| A \\| B | C | D |\n| 1 | 2 | 3 |")).toBe("| A \\| B | C | D |\n| --- | --- | --- |\n| 1 | 2 | 3 |");
  });

  it("leaves complete tables, single pipe lines, fenced code and prose unchanged", () => {
    for (const text of [
      "| A | B |\n|---|---|\n| 1 | 2 |",
      "| A | B |\n| :-- | --: |\n| 1 | 2 |",
      "| only one row |",
      "```\n| a | b |\n| c | d |\n```",
      "a | b\nc | d",
      "A = $x^2$\n\n    indented",
    ]) expect(insertMissingTableDelimiters(text)).toBe(text);
  });

  it("keeps a wide aligned separator row", () => {
    const text = `|${" Label |".repeat(4_096)}\n|${" :--: |".repeat(4_096)}\n|${" Value |".repeat(4_096)}`;
    const started = performance.now();
    expect(insertMissingTableDelimiters(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("applies the delimiter repair to GLM only", () => {
    const text = "| a | b |\n| c | d |";
    expect(postProcessVisionText(GLM, text)).toBe("| a | b |\n| --- | --- |\n| c | d |");
    expect(postProcessVisionText("google/gemini-3.1-flash-lite", text)).toBe(text);
  });

  it("keeps independent grids separate on image pages without changing PDF or specialized requests", async () => {
    const prompt = (body: Awaited<ReturnType<typeof requestBody>>) => body.messages[1].content[0].text;
    const image = prompt(await requestBody(GLM, undefined, { uploadedImagePage: true }));
    expect(image).toContain("independent headers in separate <table> elements");
    expect(image).toContain("both rowspan and colspan");
    expect(image).toContain("Never insert blank cells in slots it covers");
    expect(prompt(await requestBody(GLM))).toBe(visionPromptTemplates["page-table-grid"]);
    expect(prompt(await requestBody(GLM, "scan-tables", { uploadedImagePage: true }))).toBe(visionPromptTemplates["scan-tables"]);
  });

  it("sends a math page the figure-text variant of the default prompt, and every other prompt unchanged", async () => {
    const prompt = (body: Awaited<ReturnType<typeof requestBody>>) => body.messages[1].content[0].text;
    const math = prompt(await requestBody(GLM, undefined, { mathPage: true }));
    expect(math).toContain("Do not describe, summarise or explain a figure");
    expect(math).not.toContain("one line per visible relationship");
    // The text, formula and table rules are the default prompt's own.
    const grid = visionPromptTemplates["page-table-grid"];
    expect(math.slice(0, grid.indexOf("Charts and diagrams"))).toBe(grid.slice(0, grid.indexOf("Charts and diagrams")));
    expect(prompt(await requestBody(GLM, "layout", { mathPage: true }))).toBe(visionPromptTemplates.layout);
    expect(prompt(await requestBody(GLM, undefined, { mathPage: true, uploadedImagePage: true }))).toContain("independent headers in separate <table> elements");
  });

  it("matches the golden default-prompt request body", async () => {
    const golden = JSON.parse(await readFile(join(import.meta.dirname, "fixtures/vision-request-bodies-glm.json"), "utf8")) as Record<string, unknown>;
    expect(await requestBody(GLM)).toEqual(golden[`${GLM}|`]);
  });

  it("keeps an explicitly chosen template but still sends the profile routing, reasoning and cap", async () => {
    const body = await requestBody(GLM, "layout");
    expect(body.messages[1].content[0].text).toBe(visionPromptTemplates.layout);
    expect(body.provider).toEqual({ only: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.only], order: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.order], allow_fallbacks: true, data_collection: "deny", max_price: visionMaxPrice(GLM) });
    expect(body.reasoning).toEqual({ effort: "minimal" });
    expect(body.max_tokens).toBe(8_192);
  });

  it("sends the live listing's hosts in page-shape price order, an unmeasured host last and never under speed boost", async () => {
    const listed = (tag: string, input: number, output: number) => ({ endpoint: tag, inputUsdPerMTok: input, outputUsdPerMTok: output, listedPromptUsdPerMTok: input, listedCompletionUsdPerMTok: output });
    setEndpointPricesForTests({ [GLM]: { endpoints: [
      listed("groq", 0.005, 0.02), listed("coreweave/nvfp4", 0.12, 0.38), listed("pareto-inference/nvfp4", 0.0585, 0.235),
      listed("fireworks/flex", 0.075, 0.25), listed("wafer/us", 0.042, 0.184), listed("z-ai/fp8", 0.01, 0.01),
    ] } });
    const order = ["pareto-inference/nvfp4", "fireworks/flex", "coreweave/nvfp4", "groq"];
    expect(openRouterProviderParams(GLM)).toEqual({ provider: { only: order, order, allow_fallbacks: true } });
    expect(openRouterProviderParams(`${GLM}:nitro`)).toEqual({ provider: { only: order.slice(0, 3), allow_fallbacks: true } });
    const body = await requestBody(GLM);
    expect(body.provider).toMatchObject({ only: order, order, allow_fallbacks: true });
    expect(body.provider.sort).toBeUndefined();
  });

  it("a price-ceiling request sends max_price at the ceiling over GLM's live hosts, never a denied one", async () => {
    // The ceiling's band bounds which hosts can serve; a live host set keeps its own hosts and order.
    const ceiling = { inputUsdPerMillion: 0.065, outputUsdPerMillion: 0.24, imageUsd: 0, hosts: ["wafer/us"] };
    const body = await requestBody(GLM, undefined, { priceCeiling: ceiling });
    expect(body.provider).toMatchObject({ only: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.only], order: [...liveVisionHostRoute("z-ai/glm-5.3-flash")!.order], allow_fallbacks: true,
      max_price: { prompt: 0.065, completion: 0.24, image: 0 } });
    expect(body.provider.sort).toBeUndefined();
    expect(body.provider.only).not.toContain("wafer/us");
  });

  it("a read that avoids a host keeps the live hosts and their order and adds that host to provider.ignore", async () => {
    const plain = await requestBody(GLM);
    const body = await requestBody(GLM, undefined, { avoidProvider: "Particle AI" });
    expect(body.provider).toEqual({ ...plain.provider, ignore: ["Particle AI"] });
    expect(plain.provider.ignore).toBeUndefined();
  });

  it("a request no host can serve under its ceiling fails as a routing exclusion, not a model failure", async () => {
    const ceiling = { inputUsdPerMillion: 0.001, outputUsdPerMillion: 0.001, imageUsd: 0, hosts: ["wafer/us"] };
    await expect(requestBody(GLM, undefined, { priceCeiling: ceiling, response: () => new Response(JSON.stringify({ error: { message: "No endpoints found matching your data policy and max_price" } }), { status: 404 }) }))
      .rejects.toSatisfy((error: unknown) => {
        for (let current = error, depth = 0; current && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
          if (current instanceof ProviderRoutingExclusionError) return true;
        }
        return false;
      });
  });

  it("refuses a price-ceiling request on a route that cannot carry it, sending nothing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const dir = await mkdtemp(join(tmpdir(), "vision-glm-"));
    const imagePath = join(dir, "page.png");
    await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const ceiling = { inputUsdPerMillion: 0.065, outputUsdPerMillion: 0.24, imageUsd: 0, hosts: ["wafer/us"] };
    // DeepInfra's own API takes no max_price or host allowlist.
    await expect(inAllowingRun(() => executeVisionRuntime({
      imagePath, outputPath: `${imagePath}.json`, gate: null,
      vision: visionConfigSchema.parse({ modelUri: "llm://deepinfra/Qwen/Qwen3-VL-30B-A3B-Instruct" }),
      cfg: { ...cfg, deepInfraApiKey: "di-key" } as Config, runner: new CommandRunner(), privacyMode: "standard", priceCeiling: ceiling,
    }))).rejects.toThrow(/cannot carry the request's price ceiling/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
