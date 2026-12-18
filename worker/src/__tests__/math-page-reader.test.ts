import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BILLABLE_UNIT_METRICS, defaultPipelineFeatures } from "@docslurp/shared";

import {
  createExtractorPluginHost, EXTRACTOR_PLUGIN_API_VERSION, PAGE_IMAGE_READ_FAILURES, loadedPluginCapabilities, mathPageImageReaderProvider, registerExtractorPlugin,
  resetExtractorPluginsForTest, type PageImageReadJob, type PageImageReaderProvider,
} from "../extractors/plugins.js";
import type { Document } from "../models.js";
import { MemoryVisionAttemptBackend, type VisionAttemptBackend } from "../lib/vision-attempt-guard.js";
import { InMemoryPageReaderOrgBudget } from "../ocr/page-reader-budget.js";
import { assertMathPageReaderConfiguration, mathPageReaderMode, mathPageReaderOrgIds } from "../ocr/page-reader-mode.js";
import { pageReaderWarmSnapshot, resetPageReaderWarmForTest } from "../ocr/page-reader-warm.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { encodingReadPageCap, ENCODING_MATH_READ_SIGNAL, ENCODING_TABLE_READ_SIGNAL } from "../stages/classify-route.js";
import { isMathEncodingRead, mathPageReaderDecision } from "../stages/math-page-reader.js";
import { VisionExtractStage, legacyPageHints, type LegacyPageHints } from "../stages/vision-extract.js";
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

  it("shares the budget with the hosted route: a page the reader admitted and did not return is read hosted with its full page bound", async () => {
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
    expect(limits).toEqual([{ documentPageLimit: encodingReadPageCap(6), readerAdmissions: 1 }]);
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
