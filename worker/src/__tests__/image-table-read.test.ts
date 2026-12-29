import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installTestPricing, normalizePipelineFeatures, resetActiveCapabilityPoolsForTests, resetPricingProviderForTests, type AdaptivePageRoutingEntry } from "@docslurp/shared";

import type { Config } from "../config.js";
import { registerExtractorPlugin, resetExtractorPluginsForTest } from "../extractors/plugins.js";
import { RasterFitRefusedError } from "../lib/raster-fit.js";
import { imageScanTableRegion } from "../lib/table-region.js";
import type { Document } from "../models.js";
import { visionStatusForOutcome } from "../pipeline/page-facts.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { readVisionTablesBatch } from "../pipeline/vision-tables-guest.js";
import { SandboxInfrastructureError } from "../sandbox/types.js";
import { VisionExtractStage, type VisionPageSkip } from "../stages/vision-extract.js";
import { jpegWithSize } from "../test/jpeg-header.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";
import { resetStreamingSupportForTest } from "../tools/vision-stream.js";

/**
 * An uploaded image's Auto table region (DOCSLURP_AUTO_IMAGE_TABLE_READS) through the real read path: the stage's region
 * reader, callVisionOnImage, runVisionCall and executeVisionRuntime, with only the VM fit (the raster cache), storage and
 * `fetch` stubbed. What a provider sees is what is asserted.
 */
const cfg = {
  openRouterApiKey: "or-key", openAiApiKey: "", openAiBaseUrl: "https://api.openai.com/v1",
  costPer1kInputTokens: 0.01, costPer1kOutputTokens: 0.03, visionStreaming: false,
} as Config;
const flattened = "Station readings\nStation Reading Change Rank\nNorth 12.4 1.2 1\nSouth 9.8 0.4 2\nWest 7.1 0.9 3\nAll stations reported.";
const scanTable = "<table><thead><tr><th>Station</th><th>Reading</th><th>Change</th><th>Rank</th></tr></thead><tbody>" +
  "<tr><td>North</td><td>12.4</td><td>1.2</td><td>1</td></tr><tr><td>South</td><td>9.8</td><td>0.4</td><td>2</td></tr><tr><td>West</td><td>7.1</td><td>0.9</td><td>3</td></tr></tbody></table>";
const ORIGINAL = jpegWithSize(2400, 1800, 4096);
const FIT = jpegWithSize(1200, 900, 2048);
const COMPACT_PREFIX = "Use only HTML start tags";

const answers = {
  table: [scanTable, "stop"],
  empty: ["", "stop"],
  prose: ["There are no data tables.", "stop"],
  arbitrary: ["The MVIDIA report appears to be about shipments.", "stop"],
  length: ["<table><tr><td>North<td>12.4", "length"],
  unclosed: ["<table><tr><td>North</td><td>12.4</td>", "stop"],
  unrelated: [scanTable.replace(/North|South|West/g, "Depot").replace(/12\.4|9\.8|7\.1/g, "88").replace(/Station|Reading|Change|Rank/g, "Crate"), "stop"],
} as const;
type Answer = keyof typeof answers;
let answer: Answer;
let bodies: Array<Record<string, any>>;
let documents = 0;

beforeEach(() => {
  answer = "table";
  bodies = [];
  resetStreamingSupportForTest();
  resetActiveCapabilityPoolsForTests();
  resetExtractorPluginsForTest();
  vi.stubEnv("AI_PROVIDER_MAX_INLINE_WAIT_MS", "1");
  vi.stubEnv("DOCSLURP_AUTO_COMPACT_TABLES", "on");
  vi.stubEnv("DOCSLURP_AUTO_TABLE_READ_LONG_EDGE", "1200");
  vi.stubEnv("DOCSLURP_AUTO_IMAGE_TABLE_READS", "on");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    bodies.push(body);
    const [content, finish] = answers[answer];
    return new Response(JSON.stringify({ model: body.model, provider: "Host A", choices: [{ message: { content }, finish_reason: finish }],
      usage: { prompt_tokens: 1_600, completion_tokens: finish === "length" ? 3_072 : 300 } }), { headers: { "content-type": "application/json" } });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetPricingProviderForTests();
  resetExtractorPluginsForTest();
});

function registerFitProvider() {
  registerExtractorPlugin({ apiVersion: 1, name: "fit", imageDownscale: { id: "fit", maxCostCents: 1, maxSourceBytes: 100 * 1024 * 1024,
    downscale: vi.fn(async () => { throw new Error("the raster cache is stubbed"); }) } } as never);
}

/** One image upload's whole-frame table region, read by the stage. `fit` is what the VM fit does when it is asked. */
async function readRegion(fit: "ok" | "refused" | "unavailable" = "ok", pageText = flattened) {
  const dir = await mkdtemp(join(tmpdir(), "image-table-read-"));
  // Its own document: the attempt guard counts a page's attempts across the reads of one process.
  const document = { id: `doc-${++documents}`, userId: "user", filename: "manifest.jpg", mimeType: "image/jpeg", pageCount: 1,
    sourceKey: "manifest.jpg", sourceSha256: "a".repeat(64), parseSourceDecision: "original" } as Document;
  const pipeline = { ...normalizePipelineFeatures({ visionFallback: true, ladder: { maxRung: "ocr" } }), visionModelFromProfile: true };
  const state = WorkflowState.create({ id: "run", orgId: "org", userId: "user", storagePrefix: "user/run", pipeline } as never, [document]);
  state.usageLedger.optionPageClass = () => "ocr";
  const renders: Array<{ rasterFit?: { boundToEdge?: true }; maxLongEdgePx?: number }> = [];
  const rasters = {
    renderSelectedPages: vi.fn(async (args: { rasterFit?: { boundToEdge?: true }; maxLongEdgePx?: number }) => {
      renders.push({ ...(args.rasterFit ? { rasterFit: args.rasterFit } : {}), ...(args.maxLongEdgePx ? { maxLongEdgePx: args.maxLongEdgePx } : {}) });
      if (!args.rasterFit) return [{ artifactKey: "original", mimeType: "image/jpeg", customerOriginal: true }];
      if (fit === "refused") throw new RasterFitRefusedError("image fit refused: pixel bomb", "pixels");
      if (fit === "unavailable") throw new SandboxInfrastructureError("modal sandbox creation failed: no capacity");
      return [{ artifactKey: "fit", mimeType: "image/jpeg", customerOriginal: true, longEdgeBoundPx: 1_200 }];
    }),
  };
  const downloads: string[] = [];
  const storage = {
    downloadToTempFile: async (key: string) => {
      downloads.push(key);
      const path = join(dir, `${key}-${Math.random().toString(36).slice(2)}.jpg`);
      await writeFile(path, key === "fit" ? FIT : ORIGINAL);
      return path;
    },
  };
  const runner = { run: vi.fn(async (plan: { args: string[] }) => {
    const strict = plan.args.at(-1) === "--strict-region";
    const pages = JSON.parse(await readFile(plan.args.at(strict ? -3 : -2)!, "utf8"));
    await writeFile(plan.args.at(strict ? -2 : -1)!, JSON.stringify(readVisionTablesBatch(pages, strict)));
    return { stdout: "", stderr: "" };
  }) };
  const stage = new VisionExtractStage(runner as unknown as CommandRunner, storage as unknown as ArtifactStore, cfg, rasters as never);
  stage["canonicalPageTexts"] = async () => new Map([[1, pageText]]);
  const regions = new Map<number, NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>>([[1, imageScanTableRegion(flattened)!]]);
  const skips = new Map<number, VisionPageSkip>();
  const outputs = await stage["readMixedRasterRegions"](state, document, pipeline.vision, regions, skips);
  const sentImages = bodies.map((body) => JSON.stringify(body).includes(FIT.toString("base64")) ? "fit"
    : JSON.stringify(body).includes(ORIGINAL.toString("base64")) ? "original" : "other");
  return { outputs, skips, renders, sentImages, downloads };
}

describe("an uploaded image's compact table read (DOCSLURP_AUTO_IMAGE_TABLE_READS)", () => {
  it("is off by default: the region reads the upload as before, with no VM fit and the full prompt", async () => {
    vi.stubEnv("DOCSLURP_AUTO_IMAGE_TABLE_READS", undefined);
    registerFitProvider();
    const { outputs, renders, sentImages } = await readRegion();
    expect(renders).toEqual([{ maxLongEdgePx: 1_200 }]);
    expect(sentImages).toEqual(["original"]);
    expect(bodies[0]!.messages[1].content[0].text).not.toContain(COMPACT_PREFIX);
    expect(bodies[0]!.max_tokens).not.toBe(3_072);
    expect(outputs).toHaveLength(1);
  });

  it("when on, fits the upload in the VM after admission and sends the fit once, compact and capped at 3,072 tokens", async () => {
    registerFitProvider();
    const profiles: unknown[] = [];
    installTestPricing({ automaticCallValueUsd: () => 1, automaticCallExpectedUse: (call) => { profiles.push(call.readProfile); return null; } });
    const { outputs, renders, sentImages, downloads } = await readRegion();
    expect(downloads).toEqual(["fit"]);
    expect(renders).toEqual([{ maxLongEdgePx: 1_200, rasterFit: { boundToEdge: true } }]);
    expect(sentImages).toEqual(["fit"]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.messages[1].content[0].text).toContain(COMPACT_PREFIX);
    expect(bodies[0]!.max_tokens).toBe(3_072);
    // Priced as an image read: the provider's image profile (tokens measured on images, plus the fit).
    expect(profiles[0]).toBe("compact-scan-tables-image-1200");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.text).toContain("<table");
  });

  it.each(["empty", "length"] as const)("sends one request on a %s answer: no resend to another host, the page keeps its OCR text", async (kind) => {
    registerFitProvider();
    answer = kind;
    const { outputs, skips, sentImages } = await readRegion();
    expect(sentImages).toEqual(["fit"]);
    expect(bodies).toHaveLength(1);
    expect(outputs).toEqual([]);
    expect(skips.get(1)?.fallbackText).toBe(true);
  });

  it.each<[Answer, string]>([
    ["empty", "a complete empty answer"],
    ["prose", "a complete answer in words"],
  ])("records %s (%s) as no-new-table, which the ingest report does not warn about", async (given) => {
    registerFitProvider();
    answer = given;
    const { outputs, skips } = await readRegion();
    expect(outputs).toEqual([]);
    expect(skips.get(1)).toEqual({ pageNumber: 1, outcome: "no-new-table", fallbackText: true });
    expect(visionStatusForOutcome(skips.get(1)!)).toBe("not-selected");
  });

  it("records a table the page already holds as no-new-table", async () => {
    registerFitProvider();
    const { outputs, skips } = await readRegion("ok", `Station readings\n\n${scanTable}`);
    expect(outputs).toEqual([]);
    expect(skips.get(1)?.outcome).toBe("no-new-table");
  });

  it.each<Answer>(["length", "unclosed", "unrelated", "arbitrary"])("still warns when a table may be missing (%s)", async (given) => {
    registerFitProvider();
    answer = given;
    const { outputs, skips } = await readRegion();
    expect(outputs).toEqual([]);
    expect(skips.get(1)?.outcome).toBe("rejected");
    expect(visionStatusForOutcome(skips.get(1)!)).toBe("rejected");
  });

  it("runs no VM fit for a read the margin gate refuses", async () => {
    registerFitProvider();
    installTestPricing({ automaticCallValueUsd: () => Number.NaN });
    const { outputs, renders, downloads } = await readRegion();
    expect(downloads).toEqual([]);
    expect(renders).toEqual([]);
    expect(bodies).toEqual([]);
    expect(outputs).toEqual([]);
  });

  it.each([
    ["compact reads off", { DOCSLURP_AUTO_COMPACT_TABLES: "off" }, true],
    ["the default 1,400 px edge", { DOCSLURP_AUTO_TABLE_READ_LONG_EDGE: undefined }, true],
    ["no fit provider", {}, false],
  ] as const)("runs no VM fit and sends the full prompt with %s", async (_label, env, provider) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    if (provider) registerFitProvider();
    const { renders, sentImages } = await readRegion();
    expect(renders.every((render) => render.rasterFit === undefined)).toBe(true);
    expect(sentImages.every((image) => image === "original")).toBe(true);
    for (const body of bodies) expect(body.messages[1].content[0].text).not.toContain(COMPACT_PREFIX);
  });

  it.each(["refused", "unavailable"] as const)("keeps the OCR text when the VM fit is %s: no read, no stage failure, one warning", async (fit) => {
    registerFitProvider();
    const { outputs, skips, renders } = await readRegion(fit);
    expect(renders).toHaveLength(1);
    expect(bodies).toEqual([]);
    expect(outputs).toEqual([]);
    expect(skips.get(1)).toMatchObject({ outcome: "failed", fallbackText: true });
    const warnings = vi.mocked(console.warn).mock.calls.map(([line]) => String(line)).filter((line) => line.includes("image fit unavailable"));
    expect(warnings).toHaveLength(1);
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("ALERT"));
  });
});
