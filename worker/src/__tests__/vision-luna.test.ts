import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { visionConfigSchema } from "@docslurp/shared";

import type { Config } from "../config.js";
import { CommandRunner } from "../tools/runner.js";
import { unwrapWholeMarkdownFence } from "../tools/vision-markdown-fence.js";
import { postProcessVisionText, visionModelProfile, visionPromptKeyForModel, visionReasoningParams, visionTemperature } from "../tools/vision-model-profiles.js";
import { executeVisionRuntime, visionPromptTemplates } from "../tools/vision-runtime.js";
import { visionMaxPrice } from "../test/vision-max-price.js";
import { inAllowingRun } from "../test/provider-scope.js";

const LUNA = "openai/gpt-6-luna";
const cfg = { openRouterApiKey: "or-key", openAiApiKey: "", openAiBaseUrl: "https://api.openai.com/v1" } as Config;

afterEach(() => {
  vi.unstubAllGlobals();
});

async function page() {
  const dir = await mkdtemp(join(tmpdir(), "vision-luna-"));
  const imagePath = join(dir, "page.png");
  await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return imagePath;
}

async function run(model: string, prompt: string | undefined, responses: Array<Record<string, unknown>>) {
  const bodies: Array<Record<string, any>> = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(responses[Math.min(bodies.length, responses.length) - 1]), { status: 200, headers: { "content-type": "application/json" } });
  }));
  const imagePath = await page();
  const result = await inAllowingRun(() => executeVisionRuntime({
    imagePath,
    outputPath: `${imagePath}.json`, gate: null,
    vision: visionConfigSchema.parse({ modelUri: `llm://openrouter/${model}`, ...(prompt ? { prompt } : {}) }),
    cfg,
    runner: new CommandRunner(),
    privacyMode: "standard",
  }));
  return { bodies, result };
}

const ok = { choices: [{ message: { content: "# Page" }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 300, cost: 0.0004 } };

describe("GPT-6 Luna vision profile", () => {
  it("replaces only an unset or <OCR> prompt with its template", () => {
    expect(visionPromptKeyForModel("<OCR>", LUNA)).toBe("page-markdown-latex");
    expect(visionPromptKeyForModel(undefined, LUNA)).toBe("page-markdown-latex");
    expect(visionPromptKeyForModel("layout", LUNA)).toBe("layout");
    expect(visionPromptKeyForModel("<OCR>", "google/gemini-3.1-flash-lite")).toBe("<OCR>");
    expect(visionModelProfile(LUNA)!.defaultPrompt! in visionPromptTemplates).toBe(true);
  });

  it("unwraps only a Markdown-tagged fence around the whole transcription", () => {
    expect(unwrapWholeMarkdownFence("```markdown\n# Receipt\n\n| A | B |\n|---|---|\n```")).toBe("# Receipt\n\n| A | B |\n|---|---|");
    expect(unwrapWholeMarkdownFence("```gfm\n# Page\n```")).toBe("# Page");
    const listing = "```\nint main() {}\n```";
    expect(unwrapWholeMarkdownFence(listing)).toBe(listing);
    const nested = "```md\nIntro\n```js\nx()\n```\n```";
    expect(unwrapWholeMarkdownFence(nested)).toBe(nested);
    expect(unwrapWholeMarkdownFence("# Page\n\n```js\nx()\n```")).toBe("# Page\n\n```js\nx()\n```");
  });

  it("attaches the fence unwrap to Luna only", () => {
    expect(postProcessVisionText(LUNA, "```markdown\n# Page\n```")).toBe("# Page");
    expect(postProcessVisionText("google/gemini-3.1-flash-lite", "```markdown\n# Page\n```")).toBe("```markdown\n# Page\n```");
  });

  it("reads pages at a vision-only effort of low", () => {
    expect(visionReasoningParams(LUNA)).toEqual({ reasoning: { effort: "low" } });
  });

  it("sends its template, effort low, high image detail, 8k output ceiling, no temperature and no other params", async () => {
    const { bodies } = await run(LUNA, undefined, [ok]);
    const body = bodies[0]!;
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(body.messages[1].content[0].text).toBe(visionPromptTemplates["page-markdown-latex"]);
    expect(body.messages[1].content[1].image_url.detail).toBe("high");
    expect(body.max_tokens).toBe(8_192);
    // GPT-6 takes a temperature only at effort none: OpenAI's API rejects 0 at low (HTTP 400, probe 2026-12-05).
    expect(body).not.toHaveProperty("temperature");
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "provider", "reasoning", "stream", "stream_options"]);
    // Only the price cap the guard weighed the request at.
    // Pinned to OpenAI and the content-filter retry hosts, never OpenAI Flex; max_price at the route price admits them all.
    expect(body.provider).toEqual({ only: ["amazon-bedrock/us-east-1", "azure/us"], sort: "price", allow_fallbacks: true, data_collection: "deny", max_price: visionMaxPrice(LUNA) });
    expect(visionMaxPrice(LUNA)).toMatchObject({ prompt: 0.11, completion: 0.55 });
  });

  it("keeps temperature 0 when a caller pins Luna to effort none", async () => {
    const bodies: Array<Record<string, any>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(ok), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const imagePath = await page();
    for (const reasoning of [{ effort: "none" as const }, { enabled: false as const }]) {
      await inAllowingRun(() => executeVisionRuntime({
        imagePath, outputPath: `${imagePath}.json`, gate: null, reasoning,
        vision: visionConfigSchema.parse({ modelUri: `llm://openrouter/${LUNA}` }), cfg, runner: new CommandRunner(), privacyMode: "standard",
      }));
    }
    expect(bodies.map((body) => [body.reasoning, body.temperature])).toEqual([[{ effort: "none" }, 0], [{ enabled: false }, 0]]);
  });

  it("omits temperature only for profiles that ask, and only above effort none", () => {
    expect(visionTemperature(LUNA, "low")).toBeUndefined();
    expect(visionTemperature(LUNA, "minimal")).toBeUndefined();
    expect(visionTemperature(LUNA, undefined)).toBeUndefined();
    expect(visionTemperature(LUNA, "none")).toBe(0);
    expect(visionTemperature(LUNA, "low", 0.2)).toBe(0.2);
    expect(visionTemperature("z-ai/glm-5.3-flash", "minimal")).toBe(0);
    expect(visionTemperature("google/gemini-3.1-flash-lite", undefined)).toBe(0);
  });

  it("matches the golden default-prompt request body", async () => {
    const golden = JSON.parse(await readFile(join(import.meta.dirname, "fixtures/vision-request-bodies-luna.json"), "utf8")) as Record<string, unknown>;
    const { bodies } = await run(LUNA, undefined, [ok]);
    bodies[0]!.messages[1].content[1].image_url.url = "<image>";
    expect(bodies[0]).toEqual(golden[`${LUNA}|`]);
  });

  it("keeps an explicitly chosen template but still sends detail and reasoning", async () => {
    const { bodies } = await run(LUNA, "layout", [ok]);
    expect(bodies[0]!.messages[1].content[0].text).toBe(visionPromptTemplates.layout);
    expect(bodies[0]!.messages[1].content[1].image_url.detail).toBe("high");
  });

  it("unwraps a whole-page markdown fence in the result", async () => {
    const { result } = await run(LUNA, undefined, [{ ...ok, choices: [{ message: { content: "```markdown\n# Page\n```" }, finish_reason: "stop" }] }]);
    expect(result.text).toBe("# Page");
  });

  it("leaves unprofiled models without detail", async () => {
    const { bodies } = await run("google/gemini-3.1-flash-lite", undefined, [ok]);
    expect(bodies[0]!.messages[1].content[1].image_url.detail).toBeUndefined();
  });

  it("retries a content-filtered page once inside its US allowlist, ignoring the filtering host, keeps the retry text and sums both calls", async () => {
    const { bodies, result } = await run(LUNA, undefined, [
      { provider: "Azure", choices: [{ message: { content: "Partial" }, finish_reason: "content_filter" }], usage: { prompt_tokens: 400, completion_tokens: 0, cost: 0.00004 } },
      { provider: "Amazon Bedrock", choices: [{ message: { content: "# Full page" }, finish_reason: "stop" }], usage: { prompt_tokens: 2000, completion_tokens: 600, cost: 0.00055 } },
    ]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.provider).toEqual({ only: ["amazon-bedrock/us-east-1", "azure/us"], sort: "price", allow_fallbacks: true, data_collection: "deny", max_price: visionMaxPrice(LUNA) });
    // No separate retry route (its hosts are the old retry hosts): the retry keeps the allowlist and ignores the filtering host.
    expect(bodies[1]!.provider).toMatchObject({ only: ["amazon-bedrock/us-east-1", "azure/us"], ignore: ["Azure"], max_price: visionMaxPrice(LUNA) });
    expect(result).toMatchObject({ text: "# Full page", finishReason: "stop", inputTokens: 2400, outputTokens: 600, attempts: 2 });
    expect(result.costCents).toBeCloseTo(0.059, 10);
  });

  it("rejects a page filtered on both routes with the summed spend, and does not retry other finish reasons twice", async () => {
    const filtered = { choices: [{ message: { content: "Partial" }, finish_reason: "content_filter" }], usage: { prompt_tokens: 400, completion_tokens: 0, cost: 0.00004 } };
    const error = await run(LUNA, undefined, [filtered, filtered]).catch((e) => e);
    expect(error).toMatchObject({ name: "VisionOutputRejectedError", inputTokens: 800, outputTokens: 0 });
    expect(error.costCents).toBeCloseTo(0.008, 10);
    const length = { ...ok, choices: [{ message: { content: "x" }, finish_reason: "length" }] };
    expect((await run(LUNA, undefined, [length, ok])).bodies).toHaveLength(2);
  });

  it("retries a content-filtered page for a routing-only profile by ignoring the failing provider", async () => {
    const { bodies, result } = await run("google/gemini-3.1-flash-lite", undefined, [
      { provider: "Google AI Studio", choices: [{ message: { content: "Partial" }, finish_reason: "content_filter" }], usage: { prompt_tokens: 400, completion_tokens: 0 } },
      ok,
    ]);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.provider).toMatchObject({ only: ["google-vertex/us", "google-vertex/eu"], ignore: ["Google AI Studio"], max_price: visionMaxPrice("google/gemini-3.1-flash-lite") });
    expect(result.finishReason).toBe("stop");
  });
});
