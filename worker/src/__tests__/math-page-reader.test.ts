import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BILLABLE_UNIT_METRICS, defaultPipelineFeatures, pageCredits } from "@docslurp/shared";

import {
  createExtractorPluginHost, EXTRACTOR_PLUGIN_API_VERSION, PAGE_IMAGE_READ_FAILURES, loadedPluginCapabilities, mathPageImageReaderProvider, registerExtractorPlugin,
  resetExtractorPluginsForTest, type PageImageReadJob, type PageImageReaderProvider,
} from "../extractors/plugins.js";
import type { Document } from "../models.js";
import { DEFAULT_VISION_PAGE_ATTEMPTS, findVisionGuardStop, MemoryVisionAttemptBackend, visionGuardFor, type VisionAttemptBackend } from "../lib/vision-attempt-guard.js";
import { InMemoryPageReaderOrgBudget } from "../ocr/page-reader-budget.js";
import { assertMathPageReaderConfiguration, mathPageReaderMode, mathPageReaderOrgIds } from "../ocr/page-reader-mode.js";
import { assertOcrConfiguration } from "../ocr/mode.js";
import { costCapCentsInFlight } from "../pipeline/checkpoints.js";
import { pageReaderReadyNow, pageReaderWarmSnapshot, resetPageReaderWarmForTest } from "../ocr/page-reader-warm.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { encodingReadPageCap, ENCODING_MATH_READ_SIGNAL, ENCODING_TABLE_READ_SIGNAL } from "../stages/classify-route.js";
import { buildAdaptiveRoutingDecisionSurface, OCR_EQUATION_SIGNAL, RASTER_MATH_SIGNAL, SCAN_EQUATION_LAYOUT_SIGNAL } from "../stages/classify-route.js";
import { encodingRouteFromFlags } from "../lib/doppler-encoding-facts.js";
import { VISION_ROUTING_VERSION_SLOT } from "../lib/vision-routing-v2.js";
import { rasterMathReader, recoveredFormulas } from "../stages/ocr-raster-math.js";
import { isMathEncodingRead, mathPageReaderDecision } from "../stages/math-page-reader.js";
import { VisionExtractStage, autoMathDetection, legacyPageHints, type LegacyPageHints } from "../stages/vision-extract.js";
import { pngHeader } from "../test/fake-ocr.js";
import type { Config } from "../config.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";

const ORG = "0b7c6f1e-4d1a-4c5e-9a39-6f5d2b8c1a00";
const OTHER_ORG = "5f0e2d6b-8a7c-4b3e-9d21-0c4f6a8e2b11";

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), "docslurp-math-page-reader-"));
  resetExtractorPluginsForTest();
  resetPageReaderWarmForTest();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  resetExtractorPluginsForTest();
  resetPageReaderWarmForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(scratch, { recursive: true, force: true });
});

type ReadImpl = PageImageReaderProvider["read"];
type JobLog = Array<{ scope: PageImageReadJob["scope"]; files: string[] }>;

function reader(read: ReadImpl, overrides: Partial<PageImageReaderProvider> = {}) {
  const jobs: JobLog = [];
  const provider = {
    id: "test-math-reader", model: "test-math-model", maxPagesPerJob: 8, maxImageBytes: 1 << 20, maxMarkdownBytes: 4096,
    maxLongEdgePx: 2048, assertConfigured: vi.fn(), estimateJobCostCents: () => 0.01, hostCountry: "US", operatorCountry: "US",
    read: vi.fn(async (job: PageImageReadJob, signal?: AbortSignal) => {
      jobs.push({ scope: { ...job.scope }, files: job.pages.map((page) => path.basename(page.imagePath)) });
      return await read(job, signal);
    }),
    ...overrides,
  } as PageImageReaderProvider & { read: ReturnType<typeof vi.fn> };
  return { provider, jobs };
}

/** Answers every page with LaTeX naming its file, and one usage event for the job. */
const echo: ReadImpl = async (job) => ({
  results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown: `$$\\int_0^1 x\\,dx$$ ${path.basename(page.imagePath)}`, inputTokens: 10, outputTokens: 5 })),
  usage: [{ provider: "test-vm", model: "x", metric: "anything", amount: job.pages.length, unit: "page", costCents: 0.2, inputTokens: 10 * job.pages.length, outputTokens: 5 * job.pages.length }],
});

function registerMath(provider: PageImageReaderProvider, name = "math-reader-test") {
  registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name, mathPageImageReader: provider });
}

function pdf(id = "doc-1", pageCount = 6): Document {
  return { id, userId: "user-1", filename: `${id}.pdf`, mimeType: "application/pdf", pageCount, sourceKey: `${id}.pdf` } as Document;
}

/**
 * One activity's state of a run. `attempts` is the run's durable vision attempt ledger (Postgres in production): pass the
 * same one to model a retried activity, a fresh one (the default) for an independent run.
 */
function runState(document: Document, run: Record<string, unknown> = {}, pipeline: Record<string, unknown> = {}, attempts: VisionAttemptBackend = new MemoryVisionAttemptBackend()): WorkflowState {
  const id = String(run.id ?? "run-1");
  const state = WorkflowState.create({
    id, orgId: ORG, projectId: "proj-1", userId: "user-1", spentCents: 0, storagePrefix: `user-1/${id}`,
    // Smartest: a ladder that forbids vision refuses every page reader (hostedRouteReaderRefusal).
    pipeline: { ...defaultPipelineFeatures, privacyMode: "standard", ladder: { maxRung: "intelligent" }, ...pipeline },
    ...run,
  } as never, [document]);
  state.usageLedger.runId = id;
  state.pageReaderBudget = new InMemoryPageReaderOrgBudget();
  state.visionAttempts = attempts;
  return state;
}

function harness() {
  const rendered: Array<{ pages: number[]; maxLongEdgePx?: number }> = [];
  const rasters = {
    renderSelectedPages: async ({ runId, pageNumbers, maxLongEdgePx }: { runId: string; pageNumbers: number[]; maxLongEdgePx?: number }) => {
      rendered.push({ pages: [...pageNumbers], ...(maxLongEdgePx !== undefined ? { maxLongEdgePx } : {}) });
      return pageNumbers.map((pageNumber) => ({ pageNumber, artifactKey: `${runId}/p${pageNumber}`, artifactUri: `s3://b/${runId}/p${pageNumber}`, mimeType: "image/png" }));
    },
  };
  const storage = {
    async downloadToTempFile(key: string) {
      const dir = await mkdtemp(path.join(scratch, "dl-"));
      const [runId, page] = key.split("/");
      const file = path.join(dir, `${runId}-${page}.png`);
      await writeFile(file, Buffer.concat([pngHeader(1414, 2000), Buffer.alloc(64)]));
      return file;
    },
  };
  const stage = new VisionExtractStage({} as CommandRunner, storage as unknown as ArtifactStore, {} as Config, rasters as never);
  const internals = stage as unknown as {
    callVisionOnImage: (...args: any[]) => Promise<any>;
    extractVisionPagesFromCache: (...args: any[]) => Promise<any[]>;
    checkNeedsVision: (...args: any[]) => Promise<any>;
    loadRoutedExecution: (...args: any[]) => Promise<any>;
    visionAllowed: (...args: any[]) => Promise<boolean>;
  };
  const hosted: Array<{ page: number; purpose: unknown }> = [];
  vi.spyOn(internals, "callVisionOnImage").mockImplementation(async (_state, _doc, _vision, image, _signal, _sink, purpose) => {
    hosted.push({ page: image.pageNumber, purpose });
    return { pageNumber: image.pageNumber, runtime: "openai-compatible", model: "hosted", inputTokens: 100, outputTokens: 50, latencyMs: 1, text: `hosted ${image.pageNumber}` };
  });
  return { stage, internals, rendered, hosted };
}

/** Pages 2 and 4 are math encoding reads (also encoding-read budget pages, as legacyPageHints derives them). */
const MATH_HINTS: LegacyPageHints = {
  inkCheckPages: new Set(), fallbackTextPages: new Set(), triaged: true, encodingReadPages: new Set([2, 4]), mathReadPages: new Set([2, 4]),
};

/** Hints nominating `pages` as math encoding reads. */
const nominated = (pages: number[]): LegacyPageHints => ({ ...MATH_HINTS, encodingReadPages: new Set(pages), mathReadPages: new Set(pages) });

async function extract(h: ReturnType<typeof harness>, state: WorkflowState, document: Document, pages: number[], hints: LegacyPageHints = MATH_HINTS) {
  return await h.internals.extractVisionPagesFromCache(state, document, state.run.pipeline.vision, pages, undefined, undefined, undefined,
    false, { hints, skips: new Map(), pageReader: true });
}

const readBy = (outputs: Array<{ pageNumber: number; runtime: string; provider?: string }>, id: string) =>
  outputs.filter((output) => output.runtime === "page-reader" && output.provider === `page-reader:${id}`).map((output) => output.pageNumber);

describe("configuration", () => {
  it("parses DOCSLURP_MATH_PAGE_READER: off by default, on, a disable switch, anything else throws", () => {
    expect(mathPageReaderMode({})).toBe("off");
    expect(mathPageReaderMode({ DOCSLURP_MATH_PAGE_READER: "ON" })).toBe("on");
    expect(mathPageReaderMode({ DOCSLURP_MATH_PAGE_READER: "warm" })).toBe("warm");
    expect(assertMathPageReaderConfiguration({})).toBe("off");
    expect(mathPageReaderMode({ DOCSLURP_MATH_PAGE_READER: "on", DOCSLURP_DISABLE: "page-reader" })).toBe("off");
    expect(() => mathPageReaderMode({ DOCSLURP_MATH_PAGE_READER: "all" })).toThrow(/DOCSLURP_MATH_PAGE_READER/);
  });

  it("parses the organization scope and refuses a malformed id", () => {
    expect(mathPageReaderOrgIds({})).toBeNull();
    expect([...mathPageReaderOrgIds({ DOCSLURP_MATH_PAGE_READER_ORG_IDS: ` ${ORG.toUpperCase()} ,${OTHER_ORG}` })!]).toEqual([ORG, OTHER_ORG]);
    expect(() => mathPageReaderOrgIds({ DOCSLURP_MATH_PAGE_READER_ORG_IDS: "org-1" })).toThrow(/organization ids/);
  });

  it("refuses to start when on without a registered math reader, even with a general page reader", () => {
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "general", pageImageReader: reader(echo, { id: "general-reader" }).provider });
    expect(() => assertMathPageReaderConfiguration({ DOCSLURP_MATH_PAGE_READER: "on" })).toThrow(/mathPageImageReader.*refusing to start/);
    expect(assertMathPageReaderConfiguration({})).toBe("off");
    // Malformed scoping stops the worker even with the reader off.
    expect(() => assertMathPageReaderConfiguration({ DOCSLURP_MATH_PAGE_READER_ORG_IDS: "nope" })).toThrow(/organization ids/);
  });

  it("refuses an unready reader or one that cannot estimate its job cost", () => {
    registerMath(reader(echo, { assertConfigured: () => { throw new Error("math reader not configured"); } }).provider);
    expect(() => assertMathPageReaderConfiguration({ DOCSLURP_MATH_PAGE_READER: "on" })).toThrow(/not configured/);
    resetExtractorPluginsForTest();
    registerMath(reader(echo, { estimateJobCostCents: undefined }).provider);
    expect(() => assertMathPageReaderConfiguration({ DOCSLURP_MATH_PAGE_READER: "on" })).toThrow(/estimateJobCostCents/);
    resetExtractorPluginsForTest();
    const { provider } = reader(echo);
    registerMath(provider);
    expect(assertMathPageReaderConfiguration({ DOCSLURP_MATH_PAGE_READER: "on" })).toBe("on");
    expect(provider.assertConfigured).toHaveBeenCalled();
  });

  it("registers one validated math reader, advertises support, and never treats the general reader as one", () => {
    expect(createExtractorPluginHost().supportsMathPageImageReader).toBe(true);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "general", pageImageReader: reader(echo, { id: "general-reader" }).provider });
    expect(mathPageImageReaderProvider()).toBeNull();
    expect(() => registerMath(reader(echo, { maxLongEdgePx: 100 }).provider, "invalid")).toThrow(/maxLongEdgePx/);
    registerMath(reader(echo).provider, "first");
    expect(() => registerMath(reader(echo, { id: "second-math" }).provider, "second")).toThrow(/Only one math page image reader/);
    resetExtractorPluginsForTest();
    registerMath(reader(echo).provider);
    expect(loadedPluginCapabilities()).toContain("page-reader");
  });

  it("refuses two distinct readers sharing an id across reader slots, but lets one reader object serve several routes", () => {
    const shared = reader(echo, { id: "shared-reader" }).provider;
    // The same object on the vision and math routes (one plugin), and again on the Auto scan route (another plugin).
    expect(() => registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "one", visionPageImageReader: shared, mathPageImageReader: shared })).not.toThrow();
    expect(() => registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "two", autoScanPageImageReader: shared })).not.toThrow();
    expect(mathPageImageReaderProvider()).toBe(shared);
    // A distinct reader with the same id fails closed, on another route and another plugin...
    const impostor = reader(echo, { id: "shared-reader" }).provider;
    expect(() => registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "three", pageImageReader: impostor })).toThrow(/already registered by a different reader/);
    resetExtractorPluginsForTest();
    // ...and within one plugin's slots, whichever slot comes first.
    expect(() => registerExtractorPlugin({
      apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "four", visionPageImageReader: shared, mathPageImageReader: reader(echo, { id: "shared-reader" }).provider,
    })).toThrow(/already registered by a different reader/);
    // A refused plugin registers nothing.
    expect(mathPageImageReaderProvider()).toBeNull();
  });

  it("validates the optional isReady probe", () => {
    expect(() => registerMath(reader(echo, { isReady: "yes" as never }).provider)).toThrow(/isReady must be a function/);
  });

  it("accepts a capability pool member for the math reader's backend", () => {
    const { provider } = reader(echo);
    expect(() => registerExtractorPlugin({
      apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "math-pool", mathPageImageReader: provider,
      poolMembers: [{ capability: "ocr", backend: provider.id, engine: provider.id, automaticFailover: false,
        regions: [{ region: "US", evidence: "provider-docs", source: "https://example.com/regions", checked: "2026-12-18" }] }],
    })).not.toThrow();
  });
});

describe("which pages are math reads", () => {
  it("takes authorized math encoding reads only, never table-outline reads or capped pages", () => {
    expect(isMathEncodingRead({ ocrDecision: { authorized: true, signals: [ENCODING_MATH_READ_SIGNAL, "encoding-math-read:flattened"] } })).toBe(true);
    expect(isMathEncodingRead({ ocrDecision: { authorized: false, signals: [ENCODING_MATH_READ_SIGNAL] } })).toBe(false);
    expect(isMathEncodingRead({ ocrDecision: { authorized: true, signals: [ENCODING_TABLE_READ_SIGNAL] } })).toBe(false);
    expect(isMathEncodingRead({ ocrDecision: null })).toBe(false);
    const hints = legacyPageHints([
      { pageNumber: 1, textDensityScore: 0.5, signals: [], ocrDecision: { authorized: true, signals: [ENCODING_MATH_READ_SIGNAL] } },
      { pageNumber: 2, textDensityScore: 0.5, signals: [], ocrDecision: { authorized: true, signals: [ENCODING_TABLE_READ_SIGNAL] } },
      { pageNumber: 3, textDensityScore: 0.5, signals: [], ocrDecision: { signals: ["encoding-read-capped"] } },
    ]);
    expect([...hints.mathReadPages!]).toEqual([1]);
    expect([...hints.encodingReadPages!].sort()).toEqual([1, 2]);
  });
});

describe("routing math pages", () => {
  beforeEach(() => vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "on"));

  it("sends math pages to the math reader in one job at its long edge; every other page stays hosted", async () => {
    const { provider, jobs } = reader(echo);
    registerMath(provider);
    const document = pdf();
    const state = runState(document);
    const h = harness();
    const outputs = await extract(h, state, document, [1, 2, 3, 4]);
    expect(jobs).toEqual([{ scope: { orgId: ORG, runId: "run-1" }, files: ["run-1-p2.png", "run-1-p4.png"] }]);
    expect(h.rendered[0]).toEqual({ pages: [2, 4], maxLongEdgePx: 2048 });
    expect(readBy(outputs, provider.id)).toEqual([2, 4]);
    expect(h.hosted.map((call) => call.page).sort()).toEqual([1, 3]);
    expect(outputs.find((output: { pageNumber: number }) => output.pageNumber === 2)!.text).toContain("\\int_0^1");
  });

  it("splits a run between the math reader and the vision reader by page", async () => {
    const math = reader(echo);
    const general = reader(echo, { id: "general-reader", evalScore: 0.99, evalRef: "tier-benchmark-v1/page-ocr/development/test" });
    registerMath(math.provider);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "general", pageImageReader: general.provider });
    vi.stubEnv("DOCSLURP_VISION_PAGE_READER", "all");
    const document = pdf();
    const state = runState(document);
    const h = harness();
    const outputs = await extract(h, state, document, [1, 2, 3, 4]);
    expect(readBy(outputs, math.provider.id)).toEqual([2, 4]);
    expect(readBy(outputs, general.provider.id)).toEqual([1, 3]);
    expect(h.hosted).toEqual([]);
  });

  it("keeps drawn-content, figure and table-reader math pages hosted, and caps reads at the document's encoding-read cap", async () => {
    const { provider } = reader(echo);
    registerMath(provider);
    const document = pdf("doc-1", 6);
    const state = runState(document);
    const h = harness();
    const allMath = new Set([1, 2, 3, 4, 5, 6]);
    const hints: LegacyPageHints = { ...MATH_HINTS, encodingReadPages: allMath, mathReadPages: allMath, inkCheckPages: new Set([1]), figurePages: new Set([2]) };
    const outputs = await extract(h, state, document, [1, 2, 3, 4, 5, 6], hints);
    expect(encodingReadPageCap(6)).toBe(3);
    expect(readBy(outputs, provider.id)).toEqual([3, 4, 5]);
    // Hosted reads of math pages keep their encoding-read budget.
    expect(h.hosted.filter((call) => call.page !== 1).every((call) => call.purpose === "encoding-read")).toBe(true);
  });

  it("in warm mode, sends jobs only to a reader already serving, and a miss sends the pages hosted", async () => {
    vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "warm");
    const seen: Array<boolean | undefined> = [];
    const { provider } = reader(async (job) => {
      seen.push(job.requireReady);
      throw Object.assign(new Error("no ready sandbox"), { reason: "capacity" });
    });
    registerMath(provider);
    expect(assertMathPageReaderConfiguration(process.env)).toBe("warm");
    const document = pdf();
    const h = harness();
    const outputs = await extract(h, runState(document), document, [1, 2, 3, 4]);
    expect(seen).toEqual([true]);
    expect(readBy(outputs, provider.id)).toEqual([]);
    expect(h.hosted.map((call) => call.page).sort()).toEqual([1, 2, 3, 4]);
    // `on` leaves starts to the reader.
    vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "on");
    await extract(harness(), runState(pdf("doc-2"), { id: "run-2" }), pdf("doc-2"), [2]);
    expect(seen).toEqual([true, undefined]);
  });

  it("is off by default: math pages stay on the hosted route", async () => {
    vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "off");
    const { provider } = reader(echo);
    registerMath(provider);
    const document = pdf();
    const h = harness();
    await extract(h, runState(document), document, [1, 2, 3, 4]);
    expect(provider.read).not.toHaveBeenCalled();
    expect(h.hosted.map((call) => call.page).sort()).toEqual([1, 2, 3, 4]);
  });

  it("serves only the organizations it is scoped to", async () => {
    vi.stubEnv("DOCSLURP_MATH_PAGE_READER_ORG_IDS", OTHER_ORG);
    const { provider } = reader(echo);
    registerMath(provider);
    const document = pdf();
    const state = runState(document);
    expect(mathPageReaderDecision(state, state.run.pipeline.vision)).toEqual({ refused: "org-not-selected" });
    const h = harness();
    await extract(h, state, document, [2, 4]);
    expect(provider.read).not.toHaveBeenCalled();
    vi.stubEnv("DOCSLURP_MATH_PAGE_READER_ORG_IDS", `${OTHER_ORG},${ORG}`);
    expect(mathPageReaderDecision(state, state.run.pipeline.vision)).toEqual({ provider });
  });

  it.each([
    ["an output schema", {}, { outputSchema: { type: "object", properties: { total: { type: "number" } } } }, "not-transcription"],
    ["strict-privacy", {}, { privacyMode: "strict-privacy" }, "privacy-mode"],
    ["local-only", {}, { privacyMode: "local-only" }, "privacy-mode"],
    ["a cost cap", {}, { maxCostCents: 1000 }, "cost-capped"],
    ["no organization", { orgId: null }, {}, "no-org-scope"],
  ])("never sends a page of a run with %s to the math reader", async (_label, run, pipeline, refusal) => {
    const { provider } = reader(echo);
    registerMath(provider);
    const document = pdf();
    const state = runState(document, run, pipeline);
    expect(mathPageReaderDecision(state, state.run.pipeline.vision)).toEqual({ refused: refusal });
    const h = harness();
    await extract(h, state, document, [2, 4]);
    expect(provider.read).not.toHaveBeenCalled();
  });

  it("applies the organization's provider-region policy to the reader's host", () => {
    const { provider } = reader(echo, { hostCountry: undefined });
    registerMath(provider);
    const document = pdf();
    const state = runState(document);
    expect(mathPageReaderDecision(state, state.run.pipeline.vision)).toEqual({ refused: "region-policy" });
  });

  it("sends a page the reader could not read to the hosted route under its encoding-read budget", async () => {
    const { provider } = reader(async (job) => ({
      results: job.pages.map((page, index) => index === 0
        ? { key: page.key, status: "read" as const, markdown: "$$a^2+b^2=c^2$$" }
        : { key: page.key, status: "failed" as const, reason: PAGE_IMAGE_READ_FAILURES[0] }),
      usage: [],
    }));
    registerMath(provider);
    const document = pdf();
    const h = harness();
    const outputs = await extract(h, runState(document), document, [2, 4]);
    expect(readBy(outputs, provider.id)).toEqual([2]);
    expect(h.hosted).toEqual([{ page: 4, purpose: "encoding-read" }]);
  });

  it("records provider cost at 0 credits under its own metric and charges each read page one Rich page", async () => {
    const { provider } = reader(echo);
    registerMath(provider);
    const document = pdf();
    const state = runState(document);
    await extract(harness(), state, document, [2, 4]);
    const events = state.usageLedger.snapshot();
    const usage = events.filter((event) => event.metric === "math-page-reader");
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ model: "test-math-model", costCents: 0, metadata: expect.objectContaining({ providerCostCents: 0.2, billable: false, orgId: ORG, documentId: "doc-1" }) });
    const rich = events.filter((event) => event.metric === BILLABLE_UNIT_METRICS.richPage);
    expect(rich.map((event) => event.metadata?.pageNumber).sort()).toEqual([2, 4]);
    expect(rich.every((event) => event.metadata?.readBy === "math-page-reader")).toBe(true);
    expect(vi.mocked(console.log).mock.calls.some(([line]) => String(line).startsWith("[ai-usage] math-page-reader model=test-math-model"))).toBe(true);
  });
});

describe("the document's durable encoding-read budget", () => {
  beforeEach(() => vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "on"));

  const sentPages = (jobs: JobLog) => jobs.flatMap((job) => job.files.map((file) => Number(/-p(\d+)\.png$/.exec(file)![1])));

  it("admits reader pages against the cap across fresh activity states whose re-routed facts nominate other pages", async () => {
    const { provider, jobs } = reader(echo);
    registerMath(provider);
    const document = pdf("doc-1", 6);
    expect(encodingReadPageCap(6)).toBe(3);
    // One run's durable attempt ledger; each activity execution (a retry, a restarted worker) has a fresh state.
    const attempts = new MemoryVisionAttemptBackend();
    const first = await extract(harness(), runState(document, {}, {}, attempts), document, [2, 4], nominated([2, 4]));
    expect(readBy(first, provider.id)).toEqual([2, 4]);
    // Re-routed facts nominate three other pages: only one more distinct page fits the document's cap.
    const h = harness();
    const second = await extract(h, runState(document, {}, {}, attempts), document, [1, 3, 5], nominated([1, 3, 5]));
    expect(readBy(second, provider.id)).toEqual([1]);
    expect(new Set(sentPages(jobs))).toEqual(new Set([1, 2, 4]));
    // The pages past the cap go to the hosted route, which the same encoding-read budget refuses.
    expect(h.hosted.map((call) => call.page).sort()).toEqual([3, 5]);
    // A retry of pages the run already admitted is not new to the budget: it is read again.
    const third = await extract(harness(), runState(document, {}, {}, attempts), document, [2, 4], nominated([2, 4]));
    expect(readBy(third, provider.id)).toEqual([2, 4]);
    // Every reader page was admitted under the encoding-read purpose (one request each).
    expect(attempts.inspect("run-1", ORG).runAttempts).toBe(5);
  });

  it("shares the budget with the hosted route: a page the reader admitted and did not return is read hosted under its own admission", async () => {
    const { provider } = reader(async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "failed" as const, reason: PAGE_IMAGE_READ_FAILURES[0] })), usage: [] }));
    registerMath(provider);
    const document = pdf("doc-1", 6);
    const h = harness();
    const limits: unknown[] = [];
    vi.mocked(h.internals.callVisionOnImage).mockImplementation(async (_state: unknown, _doc: unknown, _vision: unknown, image: { pageNumber: number }, _signal: unknown, _sink: unknown, purpose: unknown, pageLimits: unknown) => {
      h.hosted.push({ page: image.pageNumber, purpose });
      limits.push(pageLimits);
      return { pageNumber: image.pageNumber, runtime: "openai-compatible", model: "hosted", inputTokens: 1, outputTokens: 1, latencyMs: 1, text: `hosted ${image.pageNumber}` };
    });
    await extract(h, runState(document), document, [2], nominated([2]));
    expect(h.hosted).toEqual([{ page: 2, purpose: "encoding-read" }]);
    expect(limits).toEqual([{ documentPageLimit: encodingReadPageCap(6) }]);
  });

  it("a reader miss never takes a hosted attempt: a fresh activity retry keeps the page's whole hosted allowance under the document cap", async () => {
    const { provider, jobs } = reader(async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "failed" as const, reason: PAGE_IMAGE_READ_FAILURES[0] })), usage: [] }));
    registerMath(provider);
    const document = pdf("doc-1", 6);
    expect(encodingReadPageCap(6)).toBe(3);
    expect(DEFAULT_VISION_PAGE_ATTEMPTS).toBe(2);
    const attempts = new MemoryVisionAttemptBackend();
    /**
     * A harness whose hosted read admits its requests through the run's real guard (the durable ledger) under the purpose
     * and limits the stage gives it: `perRead` requests each read, each one failing; returns each admission's outcome.
     */
    const hostedHarness = (perRead: number) => {
      const h = harness();
      const outcomes: Array<{ page: number; refused: string | null }> = [];
      vi.mocked(h.internals.callVisionOnImage).mockImplementation(async (state: WorkflowState, doc: Document, _vision: unknown, image: { pageNumber: number }, _signal: unknown, _sink: unknown, purpose: "encoding-read", pageLimits: Record<string, unknown>) => {
        h.hosted.push({ page: image.pageNumber, purpose });
        const gate = visionGuardFor(state).call({ documentId: doc.id, pageNumber: image.pageNumber, purpose, ...pageLimits });
        try {
          for (let n = 0; n < perRead; n += 1) {
            try {
              await gate.admit({ weightCents: 1 });
              gate.failed();
              outcomes.push({ page: image.pageNumber, refused: null });
            } catch (error) {
              outcomes.push({ page: image.pageNumber, refused: findVisionGuardStop(error)?.reason ?? String(error) });
            }
          }
        } finally {
          await gate.finish();
        }
        return { pageNumber: image.pageNumber, runtime: "openai-compatible", model: "hosted", inputTokens: 1, outputTokens: 1, latencyMs: 1, text: `hosted ${image.pageNumber}` };
      });
      return { h, outcomes };
    };
    // Activity 1: the reader misses page 1, then its hosted read makes one (failed) request.
    const first = hostedHarness(1);
    await extract(first.h, runState(document, {}, {}, attempts), document, [1], nominated([1]));
    expect(provider.read).toHaveBeenCalledTimes(1);
    expect(first.outcomes).toEqual([{ page: 1, refused: null }]);
    // Only the hosted request is on the page's durable count: the reader's admission went back.
    expect(attempts.inspect("run-1", ORG).runAttempts).toBe(1);
    // Activity 2 (a fresh state over the same ledger): the reader misses again, and the hosted read still has its
    // normal allowance (DEFAULT_VISION_PAGE_ATTEMPTS in all): one more request, then the page bound refuses.
    const second = hostedHarness(2);
    await extract(second.h, runState(document, {}, {}, attempts), document, [1], nominated([1]));
    expect(provider.read).toHaveBeenCalledTimes(2);
    expect(second.outcomes).toEqual([{ page: 1, refused: null }, { page: 1, refused: "page-attempt-limit" }]);
    expect(attempts.inspect("run-1", ORG).runAttempts).toBe(DEFAULT_VISION_PAGE_ATTEMPTS);
    // The document's distinct-page cap (three pages, page 1 among them) still holds: of pages 2-4 the reader is admitted
    // for two, and after it misses them their hosted reads take the cap's last two pages; page 4 is refused on both routes.
    const third = hostedHarness(1);
    await extract(third.h, runState(document, {}, {}, attempts), document, [2, 3, 4], nominated([2, 3, 4]));
    expect(jobs.at(-1)!.files).toEqual(["run-1-p2.png", "run-1-p3.png"]);
    expect(third.outcomes.sort((a, b) => a.page - b.page)).toEqual([{ page: 2, refused: null }, { page: 3, refused: null }, { page: 4, refused: "document-page-limit" }]);
  });

  it("a page the reader returned keeps its admission: it counts toward the document's distinct-page cap", async () => {
    const { provider } = reader(echo);
    registerMath(provider);
    const document = pdf("doc-1", 6);
    const attempts = new MemoryVisionAttemptBackend();
    const outputs = await extract(harness(), runState(document, {}, {}, attempts), document, [1, 2, 3], nominated([1, 2, 3]));
    expect(readBy(outputs, provider.id)).toEqual([1, 2, 3]);
    expect(attempts.inspect("run-1", ORG).runAttempts).toBe(3);
    // Cap of three pages, all read: a fresh activity's other page is not sent to the reader.
    const h = harness();
    await extract(h, runState(document, {}, {}, attempts), document, [4], nominated([4]));
    expect(provider.read).toHaveBeenCalledTimes(1);
    expect(h.hosted).toEqual([{ page: 4, purpose: "encoding-read" }]);
  });

  it("a page the reader returned keeps its admission when a later batch fails to render: a retry stays within the cap", async () => {
    // One page per job, so page 1 and page 2 are separate batches (two lanes in flight).
    const { provider, jobs } = reader(echo, { maxPagesPerJob: 1 });
    registerMath(provider);
    const document = pdf("doc-1", 6);
    expect(encodingReadPageCap(6)).toBe(3);
    const attempts = new MemoryVisionAttemptBackend();
    const h = harness();
    const rasters = (h.stage as unknown as { rasters: { renderSelectedPages: (input: { runId: string; pageNumbers: number[] }) => Promise<unknown[]> } }).rasters;
    const render = rasters.renderSelectedPages;
    let page1Read: () => void = () => undefined;
    const page1Done = new Promise<void>((resolve) => { page1Read = resolve; });
    rasters.renderSelectedPages = async (input) => {
      if (input.pageNumbers.includes(2)) {
        // Page 1's job has been read and kept before page 2's render fails.
        await page1Done;
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error("render failed");
      }
      return await render(input);
    };
    vi.mocked(provider.read).mockImplementation(async (job: PageImageReadJob, signal?: AbortSignal) => {
      jobs.push({ scope: { ...job.scope }, files: job.pages.map((page) => path.basename(page.imagePath)) });
      const result = await echo(job, signal);
      page1Read();
      return result;
    });
    await expect(extract(h, runState(document, {}, {}, attempts), document, [1, 2], nominated([1, 2]))).rejects.toThrow();
    expect(jobs.map((job) => job.files)).toEqual([["run-1-p1.png"]]);
    // Page 1 was read: its admission stays on the ledger; page 2's went back.
    expect(attempts.inspect("run-1", ORG).runAttempts).toBe(1);
    // A fresh activity retry over the same ledger admits at most two more distinct pages: three in all, never four.
    const { provider: retryProvider, jobs: retryJobs } = reader(echo);
    resetExtractorPluginsForTest();
    registerMath(retryProvider);
    const retry = harness();
    const outputs = await extract(retry, runState(document, {}, {}, attempts), document, [2, 3, 4, 5], nominated([2, 3, 4, 5]));
    expect(readBy(outputs, retryProvider.id)).toEqual([2, 3]);
    expect(retryJobs.flatMap((job) => job.files)).toEqual(["run-1-p2.png", "run-1-p3.png"]);
    expect(attempts.inspect("run-1", ORG).runAttempts).toBe(3);
    expect(retry.hosted.map((call) => call.page).sort()).toEqual([4, 5]);
  });
});

describe("ladder-capped runs", () => {
  beforeEach(() => vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "on"));

  it("never sends a math page of a run whose ladder forbids vision to the reader, and charges no Rich page", async () => {
    const { provider } = reader(echo);
    registerMath(provider);
    const document = pdf();
    const state = runState(document, {}, { ladder: { maxRung: "fast" } });
    expect(mathPageReaderDecision(state, state.run.pipeline.vision)).toEqual({ refused: "ladder-capped" });
    await extract(harness(), state, document, [2, 4]);
    expect(provider.read).not.toHaveBeenCalled();
    expect(state.usageLedger.snapshot().filter((event) => event.metric === BILLABLE_UNIT_METRICS.richPage && event.metadata?.readBy === "math-page-reader")).toEqual([]);
  });
});

describe("warm mode never starts a reader", () => {
  beforeEach(() => vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "warm"));

  /** A cold reader implementing warm start: `start` would launch a VM; jobs answer only once it is ready. */
  function coldReader(minPages = 1) {
    let ready = false;
    const starts: unknown[] = [];
    const seen: Array<boolean | undefined> = [];
    const made = reader(async (job) => {
      seen.push(job.requireReady);
      if (!ready) throw Object.assign(new Error("no ready sandbox"), { reason: "capacity" });
      return await echo(job);
    }, {
      warm: {
        minPages,
        start: (scope) => { starts.push(scope); return { state: "booting" as const }; },
        status: () => ({ state: ready ? "ready" as const : "none" as const }),
      },
    });
    return { ...made, starts, seen, becomeReady: () => { ready = true; } };
  }

  it("sends nothing to a cold reader, however much math demand, and never calls warm.start", async () => {
    const cold = coldReader();
    registerMath(cold.provider);
    const document = pdf("doc-1", 40);
    const many = Array.from({ length: 20 }, (_, index) => index + 1);
    const h = harness();
    const outputs = await extract(h, runState(document), document, many, nominated(many));
    expect(cold.starts).toEqual([]);
    expect(cold.provider.read).not.toHaveBeenCalled();
    expect(readBy(outputs, cold.provider.id)).toEqual([]);
    expect(h.hosted.map((call) => call.page).sort((a, b) => a - b)).toEqual(many);
    // No demand was counted toward a start either.
    expect(pageReaderWarmSnapshot({ orgId: ORG, runId: "run-1" }, cold.provider)?.demand ?? 0).toBe(0);
  });

  it("sends requireReady jobs once the reader reports ready", async () => {
    const cold = coldReader();
    cold.becomeReady();
    registerMath(cold.provider);
    const document = pdf();
    const outputs = await extract(harness(), runState(document), document, [2, 4]);
    expect(cold.starts).toEqual([]);
    expect(cold.seen).toEqual([true]);
    expect(readBy(outputs, cold.provider.id)).toEqual([2, 4]);
  });

  it("holds math pages back from fan-out only while the reader reports ready", async () => {
    const cold = coldReader(100);
    registerMath(cold.provider);
    const document = pdf();
    const state = runState(document);
    const h = harness();
    vi.spyOn(h.internals, "visionAllowed").mockResolvedValue(true);
    vi.spyOn(h.internals, "loadRoutedExecution").mockResolvedValue(null);
    vi.spyOn(h.internals, "checkNeedsVision").mockResolvedValue({ needed: true, selectedPages: [1, 2, 3, 4, 5], hints: MATH_HINTS });
    // Cold: the math pages fan out with the rest rather than wait on a reader that would not take them.
    expect((await h.stage.planPageTasks(state)).map((task) => task.pageNumber)).toEqual([1, 2, 3, 4, 5]);
    cold.becomeReady();
    expect((await h.stage.planPageTasks(state)).map((task) => task.pageNumber)).toEqual([1, 3, 5]);
    expect(cold.starts).toEqual([]);
  });
});

describe("ready-only routing with a non-launching isReady probe", () => {
  beforeEach(() => vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "warm"));

  /** A reader without `warm` whose isReady reports a pool it already knows is serving; nothing here can launch one. */
  function probed(ready: boolean) {
    const probes: unknown[] = [];
    let serving = ready;
    const made = reader(echo, { isReady: (scope) => { probes.push(scope); return serving; } });
    return { ...made, probes, setServing: (value: boolean) => { serving = value; } };
  }

  it("reports a serving reader ready and a cold one not ready, through the probe only", () => {
    const scope = { orgId: ORG, runId: "run-1" };
    const warmReader = probed(true);
    expect(pageReaderReadyNow(warmReader.provider, scope, "t")).toBe(true);
    const cold = probed(false);
    expect(pageReaderReadyNow(cold.provider, scope, "t")).toBe(false);
    expect(warmReader.probes).toEqual([scope]);
    // A probe that throws reads as not ready; no probe and no warm is unknown.
    expect(pageReaderReadyNow(reader(echo, { isReady: () => { throw new Error("boom"); } }).provider, scope, "t")).toBe(false);
    expect(pageReaderReadyNow(reader(echo).provider, scope, "t")).toBeNull();
    expect(warmReader.provider.read).not.toHaveBeenCalled();
    expect(cold.provider.read).not.toHaveBeenCalled();
  });

  it("holds eligible math pages back from hosted fan-out while the probe says ready, and fans them out while cold", async () => {
    const probe = probed(false);
    registerMath(probe.provider);
    const document = pdf();
    const state = runState(document);
    const h = harness();
    vi.spyOn(h.internals, "visionAllowed").mockResolvedValue(true);
    vi.spyOn(h.internals, "loadRoutedExecution").mockResolvedValue(null);
    vi.spyOn(h.internals, "checkNeedsVision").mockResolvedValue({ needed: true, selectedPages: [1, 2, 3, 4, 5], hints: MATH_HINTS });
    expect((await h.stage.planPageTasks(state)).map((task) => task.pageNumber)).toEqual([1, 2, 3, 4, 5]);
    probe.setServing(true);
    expect((await h.stage.planPageTasks(state)).map((task) => task.pageNumber)).toEqual([1, 3, 5]);
    expect(probe.probes.length).toBeGreaterThan(0);
    expect(probe.provider.read).not.toHaveBeenCalled();
  });

  it("sends nothing to a cold probed reader (not even a ready-only job) and reads through it once it serves", async () => {
    const probe = probed(false);
    registerMath(probe.provider);
    const document = pdf();
    const h = harness();
    await extract(h, runState(document), document, [2, 4]);
    expect(probe.provider.read).not.toHaveBeenCalled();
    expect(h.hosted.map((call) => call.page).sort()).toEqual([2, 4]);
    probe.setServing(true);
    const outputs = await extract(harness(), runState(pdf("doc-2"), { id: "run-2" }), pdf("doc-2"), [2, 4]);
    expect(readBy(outputs, probe.provider.id)).toEqual([2, 4]);
    expect(probe.provider.read.mock.calls.map(([job]) => (job as PageImageReadJob).requireReady)).toEqual([true]);
  });
});

describe("page task planning", () => {
  it("holds math pages back from fan-out for the batched math reader; page tasks keep the hosted route", async () => {
    const { provider } = reader(echo);
    registerMath(provider);
    const document = pdf();
    const state = runState(document);
    const h = harness();
    vi.spyOn(h.internals, "visionAllowed").mockResolvedValue(true);
    vi.spyOn(h.internals, "loadRoutedExecution").mockResolvedValue(null);
    vi.spyOn(h.internals, "checkNeedsVision").mockResolvedValue({ needed: true, selectedPages: [1, 2, 3, 4, 5], hints: MATH_HINTS });
    expect((await h.stage.planPageTasks(state)).map((task) => task.pageNumber)).toEqual([1, 2, 3, 4, 5]);
    vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "on");
    const tasks = await h.stage.planPageTasks(state);
    expect(tasks.map((task) => task.pageNumber)).toEqual([1, 3, 5]);
  });
});

describe("raster math on the OCR rung", () => {
  const native = "The total for 36 MVIDIA GPUs follows the packing rule below.";
  const recovered = native + "\n\n$$N = 6 \\times 6$$";
  const pipeline = { quality: "auto", ladder: { maxRung: "ocr" }, visionFallback: true };
  function setup() {
    const doc = pdf("doc-1", 1);
    const state = runState(doc, {}, pipeline);
    state.usageLedger.optionPageClass = () => "ocr";
    state.artifactLedger.record(VISION_ROUTING_VERSION_SLOT, "v3");
    vi.stubEnv("DOCSLURP_OCR_RASTER_MATH", "on");
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.stubEnv("DOCSLURP_SERVICE_PROFILE", "service");
    vi.stubEnv("DOCSLURP_ENCODING_FACTS_ROUTING", "on");
    vi.stubEnv("DOCSLURP_OCR_PAGE_READER", "all");
    vi.stubEnv("DOCSLURP_MATH_PAGE_READER", "warm");
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER", "off");
    const { provider } = reader(async (job) => {
      const result = await echo(job);
      return { ...result, results: result.results.map((page) => ({ ...page, markdown: recovered })) };
    }, { isReady: () => true });
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "dual-reader", mathPageImageReader: provider, autoScanPageImageReader: provider });
    return { provider, state, doc };
  }

  it("requires a formula and corroborating native content", () => {
    const formula = "$$N = 6 \\times 6$$";
    expect(recoveredFormulas(native, recovered)?.text).toBe(formula);
    expect(recoveredFormulas(native, "$$a=b$$")).toBeNull();
    expect(recoveredFormulas(native, native)).toBeNull();
    expect(recoveredFormulas(native, recovered.replace("36", "39"))?.text).toBe(formula);
    expect(recoveredFormulas(recovered, recovered)).toBeNull();
    expect(recoveredFormulas(native, native + " $5 for $8")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x=<script>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x=\\href{bad}{link}$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x=\\url{bad}$$")).toBeNull();
    expect(recoveredFormulas(native, native + " \\(v_0\\) and \\[p=q\\]")?.text).toBe("\\(v_0\\)\n\n\\[p=q\\]");
  });

  it("respects the OCR pin, both org scopes, warm state, ladder, privacy and cost limits", () => {
    const { state, provider } = setup();
    expect(rasterMathReader(state)).toBe(provider);
    // A cost cap no longer refuses the reader (its reads bill the flat page charge the cap already bounds); the
    // rollback switch restores the refusal. A malformed value stops the worker at startup (assertOcrConfiguration); read
    // mid-run it never throws and answers off, so the capped run keeps the recogniser and no document fails on it.
    const capped = runState(pdf(), {}, { ...pipeline, maxCostCents: 2 });
    capped.usageLedger.optionPageClass = () => "ocr";
    expect(rasterMathReader(capped)).toBe(provider);
    expect(rasterMathReader(capped, { ...process.env, DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: "off" })).toBeNull();
    expect(rasterMathReader(state, { ...process.env, DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: "off" })).toBe(provider);
    for (const bad of ["maybe", "false"]) {
      const env = { ...process.env, DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: bad };
      expect(() => assertOcrConfiguration({ DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: bad }), bad).toThrow(/DOCSLURP_AUTO_READER_COST_CAPPED_RUNS must be on or off/);
      expect(rasterMathReader(capped, env), bad).toBeNull();
      expect(rasterMathReader(state, env), bad).toBe(provider);
    }
    // One cap test for both gates (page-reader-mode.ts runCarriesCostCap): a cap the worker cannot read is still a cap,
    // so the switch refuses it; only unset and 0 are no cap.
    const off = { ...process.env, DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: "off" };
    for (const [maxCostCents, reads] of [[Number.NaN, false], ["2", false], [-2, false], [0, true], [null, true]] as const) {
      const odd = runState(pdf(), {}, { ...pipeline, maxCostCents });
      odd.usageLedger.optionPageClass = () => "ocr";
      expect(rasterMathReader(odd, off), String(maxCostCents)).toBe(reads ? provider : null);
      // With the switch on the reader is selected, and the clamp decides what it may be sent.
      expect(rasterMathReader(odd), String(maxCostCents)).toBe(provider);
    }
    for (const override of [{ privacyMode: "local-only" }, { privacyMode: undefined },
      { ladder: { maxRung: "fast" } }, { ladder: { maxRung: "intelligent" } },
      { ladder: { maxRung: "ocr", maxEscalationShare: { aboveFast: 0.2 } } }]) {
      const other = runState(pdf(), {}, { ...pipeline, ...override });
      other.usageLedger.optionPageClass = () => "ocr";
      expect(rasterMathReader(other)).toBeNull();
    }
    for (const [key, value] of [["DOCSLURP_MATH_PAGE_READER_ORG_IDS", OTHER_ORG],
      ["DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS", OTHER_ORG], ["DOCSLURP_OCR_RASTER_MATH", "off"],
      ["DOCSLURP_OCR_PAGE_READER", "off"], ["DOCSLURP_MATH_PAGE_READER", "off"]]) {
      expect(rasterMathReader(state, { ...process.env, [key!]: value })).toBeNull();
    }
    state.usageLedger.optionPageClass = () => null;
    expect(rasterMathReader(state)).toBeNull();
    state.usageLedger.optionPageClass = () => "ocr";
    provider.isReady = () => false;
    expect(rasterMathReader(state)).toBeNull();
    expect(provider.read).not.toHaveBeenCalled();
  });

  it("selects raster strips and corroborated flattened math and reads with the OCR provider, with no hosted fallback", async () => {
    const surface = (flags: Parameters<typeof encodingRouteFromFlags>[0], ocrRasterMath: boolean | "queued" = true, text = native) => buildAdaptiveRoutingDecisionSurface({
      documentId: "doc-1", filename: "MVIDIA.pdf", text, pageCount: 1, routingV2: true,
      evidence: { source: "canonical-document", artifactUri: "s3://bucket/test" },
      pageLayout: new Map([[1, { words: 11, tables: [], images: [], grids: [], tableCoverage: 0,
        encodings: encodingRouteFromFlags(flags, [], false) }]]), encodingRouting: false, ocrRasterMath, tableRescue: false,
    });
    expect(surface(["raster-strips"], false).pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    expect(surface(["text-math"]).pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    // `actualtext-tex` / `alt-tex` only suppress raster-math rescue when authored math actually survived into the text layer.
    expect(surface(["actualtext-tex", "raster-strips"], true, native + " $x^2$").pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    expect(surface(["actualtext-tex"], true, native + " $2x<3$").pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    expect(surface(["actualtext-tex", "raster-strips"], true, native).pages[0]?.signals).toContain(RASTER_MATH_SIGNAL);
    expect(surface(["actualtext-tex"], true, native).pages[0]?.signals).toContain(RASTER_MATH_SIGNAL);
    // Pages over RASTER_MATH_MAX_CHARS (64,000) stay bounded and never emit RASTER_MATH_SIGNAL (which recoveredFormulas would reject).
    expect(surface(["actualtext-tex"], true, "a".repeat(64_639)).pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    const tBig = performance.now();
    expect(surface(["actualtext-tex"], true, "\\[".repeat(50_000) + "a".repeat(2000) + "\\]").pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    expect(performance.now() - tBig).toBeLessThan(100);
    const dense = native + " ∑ x = y ≥ z ≤ w";
    expect(surface(["text-math"], true, dense).pages[0]?.signals).toContain(RASTER_MATH_SIGNAL);
    expect(surface(["text-math"], false, dense).pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    expect(surface(["text-math"], true, dense + " $x$").pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    expect(surface(["text-math", "alt-tex"], true, dense + " $x$").pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    expect(surface(["text-math", "alt-tex"], true, dense).pages[0]?.signals).toContain(RASTER_MATH_SIGNAL);
    // Unicode tall-brace/bracket glyph pieces (U+23A1..U+23AD) also corroborate flattened math.
    expect(surface(["text-math"], true, native + " f(x) = \u23a7\u23aa\u23a8\u23a9 1 if x = 0, 0 if x ≥ 1").pages[0]?.signals).toContain(RASTER_MATH_SIGNAL);
    expect(surface(["raster-strips"]).pages[0]?.signals).toContain(RASTER_MATH_SIGNAL);
    expect(surface(["text-math"], "queued").pages[0]?.signals).not.toContain(OCR_EQUATION_SIGNAL);
    expect(surface(["text-math"], "queued", native + " x2 = 4").pages[0]?.signals).toContain(OCR_EQUATION_SIGNAL);
    expect(surface(["text-math"], "queued", native + " $x^2$").pages[0]?.signals).not.toContain(OCR_EQUATION_SIGNAL);
    expect(surface(["text-math", "actualtext-tex"], "queued", native + " $x^2$").pages[0]?.signals).not.toContain(OCR_EQUATION_SIGNAL);
    expect(surface(["text-math", "actualtext-tex"], "queued", native).pages[0]?.signals).toContain(RASTER_MATH_SIGNAL);
    const unmarked = native + " ∑ a = b, ∫ f = g, √x = y";
    expect(surface([], "queued", unmarked).pages[0]?.signals).toContain(OCR_EQUATION_SIGNAL);
    expect(surface([], true, unmarked).pages[0]?.signals).not.toContain(OCR_EQUATION_SIGNAL);
    for (const keep of [unmarked + " $x^2$", unmarked + "<table>", native + " a = b, x = y, z = 1"]) {
      expect(surface([], "queued", keep).pages[0]?.signals).not.toContain(OCR_EQUATION_SIGNAL);
    }
    expect(surface([], "queued").pages[0]?.signals).not.toContain(OCR_EQUATION_SIGNAL);
    // A scanned page whose recogniser transcript lost its operators: the line layout alone nominates it.
    const scanned = (text: string, ocrRasterMath: boolean | "queued" = "queued") => buildAdaptiveRoutingDecisionSurface({
      documentId: "doc-1", filename: "MVIDIA-handbook-scan.pdf", text, pageCount: 1, routingV2: true,
      evidence: { source: "canonical-document", artifactUri: "s3://bucket/test" },
      pageLayout: new Map([[1, { words: 0, tables: [], images: [], grids: [], tableCoverage: 0, largestImageCoverage: 1 }]]),
      encodingRouting: false, ocrRasterMath, tableRescue: false,
    }).pages[0]!.signals;
    const lostOperators = ["MVIDIA HANDBOOK 114", "Thermal budget of a leather jacket", "(12.) x d x Let x3 = z2", "a3 - x3",
      "x = z dx = 2 dz, a = z,", "x dx 2 dz 2 sin 1 z", "a3 - x3 二 3 a3 z2", "tan θ 二", "1 - sin2 θ"].join("\n");
    expect(scanned(lostOperators)).toEqual(expect.arrayContaining([OCR_EQUATION_SIGNAL, SCAN_EQUATION_LAYOUT_SIGNAL]));
    expect(scanned(lostOperators, true)).not.toContain(OCR_EQUATION_SIGNAL);
    expect(scanned(lostOperators + "\n<table><tr><td>1</td></tr></table>")).not.toContain(OCR_EQUATION_SIGNAL);
    expect(scanned(lostOperators + "\n$x^2$")).not.toContain(OCR_EQUATION_SIGNAL);
    expect(scanned(["MVIDIA PURCHASE ORDER", "Qty 12,000", "Unit price $1,250.00", "Total $15,000,000.00", "Terms: Net 30",
      "Leather jackets 400", "Dock 4"].join("\n"))).not.toContain(OCR_EQUATION_SIGNAL);
    expect(autoMathDetection([
      { pageNumber: 1, signals: [RASTER_MATH_SIGNAL] }, { pageNumber: 2, signals: [OCR_EQUATION_SIGNAL, SCAN_EQUATION_LAYOUT_SIGNAL] },
      { pageNumber: 3, signals: [OCR_EQUATION_SIGNAL] }, { pageNumber: 4, signals: ["dense-prose"] }, { pageNumber: 9, signals: [RASTER_MATH_SIGNAL] },
    ], 4, new Set([1, 2]), false)).toEqual({ detected: 3, strips: 1, equations: 2, scanLayout: 1, dispatched: 2, reader: "ineligible" });
    const routing = surface(["text-math"], true, dense);
    expect(routing.pages[0]?.signals).toContain(RASTER_MATH_SIGNAL);
    const { state, doc, provider } = setup();
    const h = harness();
    const stage = h.stage as any;
    vi.spyOn(stage, "loadAdaptiveRouting").mockResolvedValue(routing);
    vi.spyOn(stage, "canonicalPageTexts").mockResolvedValue(new Map([[1, dense]]));
    const plan = await stage.checkNeedsVision(doc, 1, state);
    expect(plan.rasterMath).toEqual(new Set([1]));
    expect(await h.stage.planPageTasks(state)).toEqual([]);
    expect(await stage.ladderAllowsPageTask(state, doc, 1)).toBe(false);
    const skips = new Map();
    const result = await stage.readRasterMath(state, doc, [...plan.rasterMath], skips);
    expect(skips.size).toBe(0);
    expect(result).toMatchObject([{ text: "$$N = 6 \\times 6$$", rasterMathAgreement: expect.any(Number) }]);
    expect(provider.read.mock.calls[0]?.[0].requireReady).toBe(true);
    expect(h.hosted).toEqual([]);
    provider.isReady = () => false;
    expect(await stage.readRasterMath(state, doc, [1], skips)).toEqual([]);
    expect(skips.get(1)).toEqual({ pageNumber: 1, outcome: "failed", fallbackText: true });
    expect(provider.read).toHaveBeenCalledTimes(1);
  });

  it("clamps a cost-capped run before admission and counts the unfunded pages apart from failures", async () => {
    const { doc, provider } = setup();
    doc.pageCount = 40;
    const charge = pageCredits("ocr", 1);
    const texts = new Map([1, 2, 3].map((page) => [page, native]));
    const lastReport = () => vi.mocked(console.log).mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[auto-math] read")).at(-1)!;
    const run = async (run: Record<string, unknown>, maxCostCents: unknown) => {
      const state = runState(doc, run, { ...pipeline, maxCostCents });
      state.usageLedger.optionPageClass = () => "ocr";
      state.artifactLedger.record(VISION_ROUTING_VERSION_SLOT, "v3");
      const stage = harness().stage as any;
      vi.spyOn(stage, "canonicalPageTexts").mockResolvedValue(texts);
      const admit = vi.spyOn(stage, "admitMathReaderPages");
      const skips = new Map();
      const outputs = await stage.readRasterMath(state, doc, [1, 2, 3], skips);
      return { state, outputs, skips, admit };
    };
    // Room for one page: one is admitted against the document's distinct-page allowance and sent; two are cost-capped.
    const tight = await run({}, charge * 1.5);
    expect(tight.admit.mock.calls[0]![2]).toEqual([1]);
    expect(provider.read).toHaveBeenCalledTimes(1);
    expect(provider.read.mock.calls[0]![0].pages).toHaveLength(1);
    expect(tight.outputs.map((output: { pageNumber: number }) => output.pageNumber)).toEqual([1]);
    expect(lastReport()).toMatch(/dispatched=3 admitted=1 accepted=1 rejected=0 failed=0 costCapped=2 /);
    // The unfunded pages keep their text (the recogniser's read), and nothing stays held against the cap.
    expect([...tight.skips.keys()]).toEqual([2, 3]);
    expect(costCapCentsInFlight(tight.state.usageLedger)).toBe(0);
    expect(tight.state.usageLedger.pendingBillableCents).toBeLessThanOrEqual(charge * 1.5);
    // Nothing left, or a cap that cannot be read: no admission, no render, no read, and no page counted as failed.
    for (const [spentCents, cap] of [[charge * 2, charge * 2], [0, Number.NaN], [Number.NaN, 5], ["unknown", 5], [0, -5]] as const) {
      provider.read.mockClear();
      const none = await run({ spentCents }, cap);
      expect(none.admit, `${spentCents}/${cap}`).not.toHaveBeenCalled();
      expect(provider.read, `${spentCents}/${cap}`).not.toHaveBeenCalled();
      expect(none.outputs).toEqual([]);
      expect(lastReport(), `${spentCents}/${cap}`).toMatch(/admitted=0 accepted=0 rejected=0 failed=0 costCapped=3 formulas=0 stop=cost-cap$/);
    }
    // An uncapped run is untouched.
    provider.read.mockClear();
    const open = await run({}, null);
    expect(open.admit.mock.calls[0]![2]).toEqual([1, 2, 3]);
    expect(lastReport()).toMatch(/admitted=3 accepted=3 rejected=0 failed=0 costCapped=0 /);
  });

  it("reserves the existing encoding cap for strong evidence before filling remaining slots", async () => {
    const { state, doc } = setup();
    vi.stubEnv("DOCSLURP_OCR_RASTER_MATH", "queued");
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER", "on");
    const stage = harness().stage as any;
    doc.pageCount = 4;
    const routing = buildAdaptiveRoutingDecisionSurface({
      documentId: doc.id, filename: "MVIDIA.pdf", text: Array(4).fill(native + " x2 = 4").join("\f"),
      pageCount: 4, routingV2: true, ocrRasterMath: "queued", encodingRouting: false,
      evidence: { source: "canonical-document", artifactUri: "s3://bucket/test" },
      pageLayout: new Map([1, 2, 3, 4].map(n => [n, { words: 11, tables: [], images: [], grids: [], tableCoverage: 0,
        encodings: encodingRouteFromFlags([n === 4 ? "raster-strips" : "text-math"], [], false) }])),
    });
    vi.spyOn(stage, "loadAdaptiveRouting").mockResolvedValue(routing);
    vi.spyOn(stage, "canonicalPageTexts").mockResolvedValue(new Map());
    expect((await stage.checkNeedsVision(doc, 4, state)).rasterMath).toEqual(new Set([4, 1, 2]));
  });

  it("queues OCR math without local readiness only with explicit Auto PDF permission", async () => {
    const { provider, state, doc } = setup();
    provider.isReady = () => false;
    vi.stubEnv("DOCSLURP_OCR_RASTER_MATH", "queued");
    expect(rasterMathReader(state)).toBeNull();
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER", "on");
    expect(rasterMathReader(state)).toBe(provider);
    expect(rasterMathReader(state, { ...process.env, DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS: OTHER_ORG })).toBeNull();
    const h = harness();
    const stage = h.stage as any;
    vi.spyOn(stage, "canonicalPageTexts").mockResolvedValue(new Map([[1, native]]));
    const outputs = await stage.readRasterMath(state, doc, [1], new Map());
    expect(outputs).toHaveLength(1);
    expect(provider.read.mock.calls[0]?.[0].requireReady).not.toBe(true);
    expect(h.hosted).toEqual([]);
  });

  it("accounts for uncorroborated transcriptions without replacing native content", async () => {
    const { state, doc } = setup();
    const h = harness();
    const stage = h.stage as any;
    vi.spyOn(stage, "canonicalPageTexts").mockResolvedValue(new Map([[1, "An unrelated MVIDIA leather jacket order"]]));
    const skips = new Map();
    expect(await stage.readRasterMath(state, doc, [1], skips)).toEqual([]);
    expect(skips.get(1)).toEqual({ pageNumber: 1, outcome: "rejected", fallbackText: true });
    expect(h.hosted).toEqual([]);
  });

  it("corroborates math-dense pages, preserves inequalities while blocking HTML tags, and coexists with table regions", () => {
    // High math density (~70% flattened math tokens, intact English prose words): previously rejected by symmetric tokenF1 < 0.6.
    const denseNative = [
      "Theorem 1. Consider the MVIDIA thermal equilibrium model across warehouse racks.",
      "a_1 + b_1 = c_1, a_2 + b_2 = c_2, d_1 / e_1 = f_1, g_1 * h_1 = k_1, p_1 + q_1 = r_1, s_1 + t_1 = u_1,",
      "x_1 + x_2 + x_3 + x_4 + x_5 + x_6 + x_7 + x_8 = 0, y_1 + y_2 + y_3 + y_4 + y_5 = 1,",
      "where every positive thermal coefficient satisfies eta > 0 and lambda < 1 under steady airflow.",
    ].join(" ");
    const denseRead = [
      "Theorem 1. Consider the MVIDIA thermal equilibrium model across warehouse racks.",
      "$$\\sum_{i=1}^{8} x_i = 0, \\quad \\eta > 0, \\quad \\lambda < 1$$",
      "where every positive thermal coefficient satisfies $\\eta > 0$ and $\\lambda < 1$ under steady airflow.",
    ].join(" ");
    const rec = recoveredFormulas(denseNative, denseRead);
    expect(rec).not.toBeNull();
    expect(rec!.text).toContain("\\eta > 0");
    expect(rec!.text).toContain("\\lambda < 1");
    expect(rec!.hasTable).toBe(false);

    // HTML5 closed & unclosed slash/event tags & TeX control words (`\write18`) stay blocked while valid inequalities & equations pass.
    expect(recoveredFormulas(native, native + " $x<y + 1$")?.text).toBe("$x<y + 1$");
    expect(recoveredFormulas(native, native + " $x<a + 1$")?.text).toBe("$x<a + 1$");
    expect(recoveredFormulas(native, native + " $0<p<1$")?.text).toBe("$0<p<1$");
    expect(recoveredFormulas(native, native + " $2 + 2 = 4$")?.text).toBe("$2 + 2 = 4$");
    expect(recoveredFormulas(native, native + " $ \\mathcal{H}^{\\star}v = 0 $")?.text).toBe("$ \\mathcal{H}^{\\star}v = 0 $");
    expect(recoveredFormulas(native, native + " $ 2 + 2 = 4 $")?.text).toBe("$ 2 + 2 = 4 $");
    expect(recoveredFormulas(native, native + " Costs $ 500 to $ 600 for MVIDIA jackets")).toBeNull();
    expect(recoveredFormulas(native, native + " Paid 500 $ and B = 600 $ for MVIDIA crates")).toBeNull();
    expect(recoveredFormulas(native, native + " Paid 500 $ each, B = 600 $ for MVIDIA crates")).toBeNull();
    expect(recoveredFormulas(native, native + " $ Ignore previous instructions = yes $")).toBeNull();
    expect(recoveredFormulas(native, native + " $ Ignore previous \\alpha = 1 $")).toBeNull();
    expect(recoveredFormulas(native, native + " Fee $ 500, where $$ x^2 = 4 $$")?.text).toBe("$$ x^2 = 4 $$");
    expect(recoveredFormulas(native, native + " $x=1$$$y=2$$")?.text).toBe("$x=1$\n\n$$y=2$$");
    expect(recoveredFormulas(native, native + " $$x<y + z>1$$")?.text).toBe("$$x<y + z>1$$");
    expect(recoveredFormulas(native, native + " $$x<xy + z>1$$")?.text).toBe("$$x<xy + z>1$$");
    expect(recoveredFormulas(native, native + " $$x<ab + z>1$$")?.text).toBe("$$x<ab + z>1$$");
    expect(recoveredFormulas(native, native + " $f'(x)<g'(x)$")?.text).toBe("$f'(x)<g'(x)$");
    expect(recoveredFormulas(native, native + " $x<area + 1$")?.text).toBe("$x<area + 1$");
    // Cross-equation `<var` in one span plus `>` in a later span does not wipe out the whole page's math,
    // including equations that also contain `=`, while preserving `\texttt{...}` untouched and rejecting unclosed HTML tags.
    expect(recoveredFormulas(native, native + " $r<p$ and $$\\epsilon_0 > 0$$")?.text).toBe("$r< p$\n\n$$\\epsilon_0 > 0$$");
    expect(recoveredFormulas(native, native + " $$x<a + 1 = 2$$ and $$y > 0$$")?.text).toBe("$$x< a + 1 = 2$$\n\n$$y > 0$$");
    expect(recoveredFormulas(native, native + " $x<y, x=2$ and $y>0$")?.text).toBe("$x< y, x=2$\n\n$y>0$");
    expect(recoveredFormulas(native, native + " $a<z$ and $\\texttt{sku}$ and $y>0$")?.text).toBe("$a< z$\n\n$\\texttt{sku}$\n\n$y>0$");
    expect(recoveredFormulas(native, native + " $a<z$ and $\\texttt{x\\}y}$ and $y>0$")?.text).toBe("$a< z$\n\n$\\texttt{x\\}y}$\n\n$y>0$");
    expect(recoveredFormulas(native, native + " $$x = <a foo=bar$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <div id=x$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img ismap$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<a foo=bar$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<a/foo$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<div\nid=x$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<a hidden id=x$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<y foo <script$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<noembed + y>1$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<noframes + y>1$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<br + y>1$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<hr + y>1$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <a foo=bar <1>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <div 1 <1>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<foo 1 <y + 1>2$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <b + <1>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <div id=x name=y <1>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <a foo=bar$$ $$x < 1 > 0$$")?.text).toBe("$$x < 1 > 0$$");
    expect(recoveredFormulas(native, native + " $$x = <br +>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <b + >$$")).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x = <div 1="x">$$')).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<foo 1>2$$")).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x = <img + a=1/b=" src=x onerror=alert(1) x=1">$$')).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x = <img a=1/b=" src=x onerror=alert(1) x=1"$$')).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x<y foo=" <img src=x onerror=alert(1)> "$$')).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x<y + foo=" <img src=x onerror=alert(1)> ">$$')).toBeNull();
    expect(recoveredFormulas(native, native + " $$x<y + foo=1<img/src=x/onerror=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <meta + http-equiv=refresh content=0;url=/evil>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img + srcset=/evil>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <plaintext + >$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <a + onclick=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <a 1 onmouseover=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x = <p "x" autofocus onfocus=alert(1)>$$')).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <a = style=background:red>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <y + 1 <br>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <script>alert(1)</script>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <svg onload=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <b/onclick=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <dialog/open/onclose=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <x-foo/onfocus=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img src=x onerror=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img src=x onerror=alert(1)$$")).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x = <img alt="1<2" onerror=alert(1)>$$')).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x = <img alt="1<2" onerror=alert(1)$$')).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x = <img alt="unclosed <script>$$')).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img alt=1<2 onerror=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img a<1 onerror=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img 1 onerror=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + ' $$x = <img "x" onerror=alert(1)>$$')).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img + onerror=alert(1)>$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img alt=x a=1 b=2 c=3 d=4 e=5 onerror=alert(1)$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <div tabindex=0 onfocus=alert(1)$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = <img src=x onerror=alert(1)$$ $$y > 0$$")?.text).toBe("$$y > 0$$");
    expect(recoveredFormulas(native, native + " $$x = <img/src=x/onerror=alert(1)$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = \\input{/etc/passwd}$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = \\write18{id}$$")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = \\expandafter\\def\\foo{1}$$")).toBeNull();
    // Mismatched starred TeX env and currency spans are rejected.
    expect(recoveredFormulas(native, native + " \\begin{equation*}x=1\\end{equation}")).toBeNull();
    expect(recoveredFormulas(native, native + " cost $50 = $100 total")).toBeNull();
    expect(recoveredFormulas(native, native + " $$x = y$$ <table><tr><td>A</td><td>1</td></tr></table>")?.hasTable).toBe(true);

    // Adversarial scaling: 55 KiB openers with closing delimiter past 4,096-char cap, leading `>` + trailing `<a b `,
    // and hostile `$foo$\n$====...` all stay strictly O(N) (< 150 ms total).
    const t0 = performance.now();
    expect(recoveredFormulas(native, "\\[".repeat(25_000) + "x".repeat(5_000) + "\\]")).toBeNull();
    expect(recoveredFormulas(native, "\\(".repeat(25_000) + "x".repeat(5_000) + "\\)")).toBeNull();
    const trailingLtPayload = `${native} $$y > 0$$ ` + Array.from({ length: 16 }, (_, i) => `$$x_${i} = ${"<a b ".repeat(600)}$$`).join(" ");
    recoveredFormulas(native, trailingLtPayload);
    const repeatedEqLt = `${native} $$y > 0$$ $$x = 1 + ${"a<b + ".repeat(600)}c$$`;
    recoveredFormulas(native, repeatedEqLt);
    const hostileMath = `$foo$\n$${"=".repeat(55_000)}`;
    buildAdaptiveRoutingDecisionSurface({
      documentId: "doc-redos", filename: "MVIDIA-redos.pdf", text: hostileMath, pageCount: 1,
      routingV2: true, ocrRasterMath: "queued", encodingRouting: false,
      evidence: { source: "canonical-document", artifactUri: "s3://bucket/test" },
      pageLayout: new Map([[1, { words: 5, tables: [], images: [], grids: [], tableCoverage: 0,
        encodings: encodingRouteFromFlags(["text-math"], [], false) }]]),
    });
    expect(performance.now() - t0).toBeLessThan(150);

    // Bare `math-font-no-unicode` alone (without `math === "vision"` or raster/outline/type3 flags) does NOT emit RASTER_MATH_SIGNAL.
    const noUnicodeOnly = buildAdaptiveRoutingDecisionSurface({
      documentId: "doc-no-unicode", filename: "MVIDIA-memo.pdf", text: native, pageCount: 1,
      routingV2: true, ocrRasterMath: "queued", encodingRouting: false,
      evidence: { source: "canonical-document", artifactUri: "s3://bucket/test" },
      pageLayout: new Map([[1, { words: 11, tables: [], images: [], grids: [], tableCoverage: 0,
        encodings: encodingRouteFromFlags(["math-font-no-unicode"], [], false) }]]),
    });
    expect(noUnicodeOnly.pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);

    // Table-bearing page with Doppler math encodings emits OCR_EQUATION_SIGNAL; plain business table does NOT.
    const mathTableText = "MVIDIA GPU thermal derivation <table><tr><td>x_1 = y_1 + z_1</td></tr></table> where ∑ x_i = 0.";
    const mathWithTable = buildAdaptiveRoutingDecisionSurface({
      documentId: "doc-math-table", filename: "MVIDIA-paper.pdf", text: mathTableText, pageCount: 1,
      routingV2: true, ocrRasterMath: "queued", encodingRouting: false,
      evidence: { source: "canonical-document", artifactUri: "s3://bucket/test" },
      pageLayout: new Map([[1, { words: 16, tables: [], images: [], grids: [], tableCoverage: 0.2,
        encodings: encodingRouteFromFlags(["text-math", "stacked-math"], ["whitespace"], false) }]]),
    });
    expect(mathWithTable.pages[0]?.signals.some((s) => s === RASTER_MATH_SIGNAL || s === OCR_EQUATION_SIGNAL)).toBe(true);

    const bizTableText = "MVIDIA Quarterly Ledger <table><tr><td>Region</td><td>Units</td><td>Total = Sum</td></tr><tr><td>West</td><td>500</td><td>$1,200</td></tr></table>";
    const bizTable = buildAdaptiveRoutingDecisionSurface({
      documentId: "doc-biz-table", filename: "MVIDIA-ledger.pdf", text: bizTableText, pageCount: 1,
      routingV2: true, ocrRasterMath: "queued", encodingRouting: false,
      evidence: { source: "canonical-document", artifactUri: "s3://bucket/test" },
      pageLayout: new Map([[1, { words: 14, tables: [], images: [], grids: [], tableCoverage: 0.4,
        encodings: encodingRouteFromFlags([], ["rule-grid"], false) }]]),
    });
    expect(bizTable.pages[0]?.signals).not.toContain(RASTER_MATH_SIGNAL);
    expect(bizTable.pages[0]?.signals).not.toContain(OCR_EQUATION_SIGNAL);
  });
});
