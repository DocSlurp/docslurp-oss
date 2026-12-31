import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BILLABLE_UNIT_METRICS, DISTINCT_TEST_PRICING, installTestPricing, pageCredits, resetPricingProviderForTests, setPrivateModelEndpointRegistryForTests, speedBoostMultiplier, UNIT_CHARGE_PROVIDER } from "@docslurp/shared";
import { costCapCentsInFlight, costCapPagesRemaining, reserveCostCapCents } from "../../pipeline/checkpoints.js";

import {
  autoScanPageImageReaderProvider, createExtractorPluginHost, EXTRACTOR_PLUGIN_API_VERSION, loadedPluginCapabilities, PAGE_READER_NO_COMPUTE_PROPERTY, PAGE_READER_USAGE_PROPERTY, pageReaderUsageOf, registerExtractorPlugin, resetExtractorPluginsForTest,
  type PageImageReadJob, type PageImageReaderProvider, type SandboxedOcrProvider,
} from "../../extractors/plugins.js";
import type { ProjectRun, UsageEvent } from "../../models.js";
import { WorkflowState } from "../../pipeline/pipeline.js";
import { fakeOcrRunner, pngHeader } from "../../test/fake-ocr.js";
import type { OcrPageRead, OcrReadOutcome } from "../engine.js";
import type { HostedOcrReader } from "../hosted-reader.js";
import { assertOcrConfiguration, OcrRefusedError } from "../mode.js";
import {
  assertOcrPageReaderConfiguration, readerKeepsRecognisedWords, DEFAULT_OCR_PAGE_READER_MAX_PAGES, ocrPageReaderMaxPages, ocrPageReaderMode, readPagesWithProvider, validatePageReadResults,
  readOcrPagesWithConfiguredReader, MAX_PAGE_READER_TOKENS_PER_PAGE, PAGE_READER_MAX_RELEASES_PER_ORG_DAY, pageReaderPagesRemaining, readPageImagesWithProvider,
  resetPageReaderReleasesForTest, pageReaderCostCapPagesRemaining, pageReaderImageBounds, readerPageChargeCents, type PageReaderContext,
} from "../page-reader.js";
import { assertAutoReaderCostCappedRunsConfiguration, autoReaderServesCostCappedRuns, autoScanReadSetAside, runCarriesCostCap } from "../page-reader-mode.js";
import { InMemoryPageReaderOrgBudget } from "../page-reader-budget.js";
import { pageReaderWarmSnapshot, resetPageReaderWarmForTest } from "../page-reader-warm.js";
import {
  autoScanPageReaderOrgIds, autoScanPageReaderTableMode, autoScanPageReaderWarmMinPages, autoScanReaderAllows, ocrPageReaderOrgDailyMaxCostCents, pageReaderAllowedForPrivacy,
} from "../page-reader-mode.js";
import { ocrDocument } from "../read-document.js";

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "docslurp-ocr-page-reader-"));
  resetExtractorPluginsForTest();
  resetPageReaderReleasesForTest();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  resetExtractorPluginsForTest();
  resetPricingProviderForTests();
  vi.restoreAllMocks();
  await rm(scratch, { recursive: true, force: true });
});

function runState(run: Record<string, unknown> = {}): WorkflowState {
  const state = WorkflowState.create({
    id: "run-1", orgId: "org-1", projectId: "proj-1", userId: "user-1", artifacts: {}, stats: {}, stage: "extract-markdown", spentCents: 0,
    pipeline: { quality: "auto", ladder: { maxRung: "intelligent" }, privacyMode: "standard" },
    ...run,
  } as unknown as ProjectRun, []);
  state.usageLedger.runId = String(run.id ?? "run-1");
  // Each test has its own org daily ledger (the process ledger would carry spend between tests).
  state.pageReaderBudget = new InMemoryPageReaderOrgBudget();
  return state;
}

type ReadImpl = PageImageReaderProvider["read"];

function reader(read: ReadImpl, overrides: Partial<PageImageReaderProvider> = {}): PageImageReaderProvider & { read: ReturnType<typeof vi.fn> } {
  return { id: "test-page-reader", model: "test-reader-model", maxPagesPerJob: 8, maxImageBytes: 1 << 20, maxMarkdownBytes: 4096, assertConfigured: vi.fn(), read: vi.fn(read), ...overrides } as never;
}

/** Answers every page with Markdown naming its image file, and one usage event for the job. */
const echo: ReadImpl = async (job) => ({
  results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown: `# Read ${path.basename(page.imagePath)}`, inputTokens: 10, outputTokens: 5 })),
  usage: [{ provider: "test-vm", model: "x", metric: "anything", amount: job.pages.length, unit: "page", costCents: 0.3, inputTokens: 10 * job.pages.length, outputTokens: 5 * job.pages.length }],
});

async function png(name: string, width = 100, height = 50): Promise<string> {
  const file = path.join(scratch, name);
  await writeFile(file, pngHeader(width, height));
  return file;
}

/** An outcome with a kept boundary PNG on each page marked `image`; `escalate` also makes it a hosted escalation candidate. */
async function outcomeWith(pages: Array<{ pageNumber: number; text?: string; image?: boolean; escalate?: boolean }>): Promise<OcrReadOutcome> {
  const reads: OcrPageRead[] = [];
  for (const page of pages) {
    const text = page.text ?? `recogniser ${page.pageNumber}`;
    const read: OcrPageRead = { pageNumber: page.pageNumber, text, meanConfidence: 0.5, recogniser: "multi", chars: text.length, elapsedMs: 1, escalation: null };
    if (page.image !== false) {
      const imagePath = await png(`frame-${String(page.pageNumber).padStart(4, "0")}.png`);
      read.image = { imagePath, width: 100, height: 50 };
      if (page.escalate) read.escalation = { reason: "low-confidence", imagePath, width: 100, height: 50 };
    }
    reads.push(read);
  }
  return {
    mode: "vm", engine: "test-vm-ocr", language: { recognisers: ["multi"], unsupportedScript: false, setting: "auto" },
    pages: reads, truncatedFrames: false, unreadPages: [], wallMs: 1, cpuMs: 1, peakRssKb: 1, dispose: async () => undefined,
  };
}

function ctx(state: WorkflowState, overrides: Partial<PageReaderContext> = {}): PageReaderContext {
  return { state, documentId: "doc-1", mode: "escalation", maxPages: 100, ...overrides };
}

const readerEvents = (state: WorkflowState) => state.usageLedger.snapshot().filter((event) => event.metric === "ocr-page-reader");

describe("configuration", () => {
  it("defaults to off and accepts each mode", () => {
    expect(ocrPageReaderMode({})).toBe("off");
    expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: " " })).toBe("off");
    for (const mode of ["off", "escalation", "all"]) expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: mode.toUpperCase() })).toBe(mode);
  });

  it("resolves a tier word through the reviewed OCR route options and the registered reader's measured score", () => {
    const register = (extra: Partial<PageImageReaderProvider>) => {
      resetExtractorPluginsForTest();
      registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "tier-reader", pageImageReader: reader(echo, extra) });
    };
    // No reader registered: every tier keeps the recogniser route.
    for (const tier of ["fastest", "balanced", "smart"]) expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: tier })).toBe("off");
    register({ evalScore: 0.95, evalRef: "tier-benchmark-v1/page-ocr/development/run" });
    expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: "fastest" })).toBe("off");
    expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: "balanced" })).toBe("escalation");
    expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: "smart", DOCSLURP_OCR_ESCALATION: "on" })).toBe("all");
    // A reader measured under the hosted escalation reader is not smart while escalation is on.
    register({ evalScore: 0.5, evalRef: "tier-benchmark-v1/page-ocr/development/run" });
    expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: "smart", DOCSLURP_OCR_ESCALATION: "on" })).toBe("off");
    // An unmeasured reader is never chosen by a tier.
    register({});
    expect(ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: "smart" })).toBe("off");
  });

  it("refuses a reader whose eval score is out of range or lacks its run", () => {
    for (const extra of [{ evalScore: 1.5, evalRef: "r" }, { evalScore: 0.9 }, { evalRef: "r" }, { evalScore: 0.9, evalRef: " " }]) {
      resetExtractorPluginsForTest();
      expect(() => registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "bad-reader", pageImageReader: reader(echo, extra as never) })).toThrow(/evalScore|evalRef/);
    }
  });

  it("refuses an unknown mode", () => {
    for (const value of ["on", "true", "1", "fast", "escalation,all"]) {
      expect(() => ocrPageReaderMode({ DOCSLURP_OCR_PAGE_READER: value }), value).toThrow(/DOCSLURP_OCR_PAGE_READER must be one of/);
      expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_OCR_PAGE_READER: value }, "vm"), value).toThrow(/must be one of/);
    }
  });

  it("bounds the per-document budget to 0..20000, default 2000, refusing anything else", () => {
    expect(ocrPageReaderMaxPages({})).toBe(DEFAULT_OCR_PAGE_READER_MAX_PAGES);
    expect(ocrPageReaderMaxPages({ DOCSLURP_OCR_PAGE_READER_MAX_PAGES: "0" })).toBe(0);
    expect(ocrPageReaderMaxPages({ DOCSLURP_OCR_PAGE_READER_MAX_PAGES: "20000" })).toBe(20_000);
    for (const bad of ["20001", "-1", "1.5", "many", "1e3"]) expect(() => ocrPageReaderMaxPages({ DOCSLURP_OCR_PAGE_READER_MAX_PAGES: bad }), bad).toThrow(/MAX_PAGES/);
  });

  it("refuses an unknown capped-run switch at startup and answers off for it mid-run", () => {
    const capped = { quality: "auto", ladder: { maxRung: "ocr" }, maxCostCents: 10 } as unknown as Parameters<typeof autoScanReaderAllows>[0];
    const uncapped = { quality: "auto", ladder: { maxRung: "ocr" } } as unknown as Parameters<typeof autoScanReaderAllows>[0];
    const on = { DOCSLURP_AUTO_SCAN_PAGE_READER: "on", DOCSLURP_OCR_PAGE_READER: "all" };
    expect(autoScanReaderAllows(capped, "org-1", on)).toBe(true);
    expect(autoScanReaderAllows(capped, "org-1", { ...on, DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: " ON " })).toBe(true);
    expect(autoScanReaderAllows(capped, "org-1", { ...on, DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: "off" })).toBe(false);
    for (const bad of ["false", "0", "no", "maybe"]) {
      const env = { ...on, DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: bad };
      // The worker does not start on it, whether or not any reader is on.
      expect(() => assertAutoReaderCostCappedRunsConfiguration(env), bad).toThrow(/DOCSLURP_AUTO_READER_COST_CAPPED_RUNS must be on or off/);
      expect(() => assertOcrConfiguration({ DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: bad }), bad).toThrow(/DOCSLURP_AUTO_READER_COST_CAPPED_RUNS must be on or off/);
      // Mid-run it never throws (no customer document fails on it): the capped run keeps the recogniser alone.
      expect(autoReaderServesCostCappedRuns(env), bad).toBe(false);
      expect(autoScanReaderAllows(capped, "org-1", env), bad).toBe(false);
      expect(autoScanReaderAllows(uncapped, "org-1", env), bad).toBe(true);
    }
    for (const good of [undefined, "", "on", "off", " Off "]) {
      expect(() => assertOcrConfiguration({ DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: good }), String(good)).not.toThrow();
    }
  });

  it("reads one cost cap test everywhere: any value but unset and 0 is a cap", () => {
    const auto = (maxCostCents: unknown) => ({ quality: "auto", ladder: { maxRung: "ocr" }, maxCostCents }) as unknown as Parameters<typeof autoScanReaderAllows>[0];
    const off = { DOCSLURP_AUTO_SCAN_PAGE_READER: "on", DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: "off" };
    for (const none of [undefined, null, 0]) {
      expect(runCarriesCostCap({ maxCostCents: none }), String(none)).toBe(false);
      expect(autoScanReaderAllows(auto(none), "org-1", off), String(none)).toBe(true);
    }
    // An unreadable cap is a cap: with the switch off the reader is refused like any capped run.
    for (const cap of [10, 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY, "10", "ten", "", {}]) {
      expect(runCarriesCostCap({ maxCostCents: cap }), String(cap)).toBe(true);
      expect(autoScanReaderAllows(auto(cap), "org-1", off), String(cap)).toBe(false);
    }
    expect(runCarriesCostCap(undefined)).toBe(false);
  });

  it("scopes the Auto scan reader to listed organizations and refuses malformed scoping at startup", () => {
    const org = "11111111-2222-4333-8444-555555555555";
    const auto = { quality: "auto", ladder: { maxRung: "ocr" } } as unknown as Parameters<typeof autoScanReaderAllows>[0];
    const on = { DOCSLURP_AUTO_SCAN_PAGE_READER: "on", DOCSLURP_OCR_PAGE_READER: "all" };
    expect(autoScanPageReaderOrgIds({})).toBeNull();
    expect(autoScanReaderAllows(auto, org, on)).toBe(true);
    expect(autoScanReaderAllows(auto, "another-org", on)).toBe(true);
    const scoped = { ...on, DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS: `${org.toUpperCase()}, 66666666-7777-4888-8999-aaaaaaaaaaaa` };
    expect([...autoScanPageReaderOrgIds(scoped)!]).toEqual([org, "66666666-7777-4888-8999-aaaaaaaaaaaa"]);
    expect(autoScanReaderAllows(auto, org, scoped)).toBe(true);
    expect(autoScanReaderAllows(auto, "11111111-2222-4333-8444-555555555556", scoped)).toBe(false);
    expect(autoScanReaderAllows(auto, null, scoped)).toBe(false);
    expect(autoScanReaderAllows(auto, org, { ...scoped, DOCSLURP_AUTO_SCAN_PAGE_READER: "off" })).toBe(false);
    for (const bad of ["org-1", `${org},`, `${org};${org}`, "*"]) {
      expect(() => autoScanPageReaderOrgIds({ DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS: bad }), bad).toThrow(/ORG_IDS/);
      expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS: bad }, "vm"), bad).toThrow(/ORG_IDS/);
    }
    // A lowered warm threshold needs the organization scope: it never starts readers for every organization's small runs.
    expect(autoScanPageReaderWarmMinPages({})).toBeNull();
    expect(autoScanPageReaderWarmMinPages({ DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS: org, DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES: "1" })).toBe(1);
    expect(() => autoScanPageReaderWarmMinPages({ DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES: "1" })).toThrow(/needs DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS/);
    expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES: "1" }, "vm")).toThrow(/needs DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS/);
    for (const bad of ["0", "-1", "1.5", "1000001", "few"]) {
      expect(() => autoScanPageReaderWarmMinPages({ DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS: org, DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES: bad }), bad).toThrow(/WARM_MIN_PAGES/);
    }
  });

  it("chooses who keeps an Auto scan page the reader read as a table", () => {
    expect(autoScanPageReaderTableMode({})).toBe("ocr");
    expect(autoScanPageReaderTableMode({ DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: " Reader " })).toBe("reader");
    for (const bad of ["on", "vision", "1"]) {
      expect(() => autoScanPageReaderTableMode({ DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: bad }), bad).toThrow(/_TABLES must be ocr or reader/);
      expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: bad }, "vm"), bad).toThrow(/_TABLES/);
    }
    expect(autoScanReadSetAside("Plain words", "ocr")).toBeNull();
    expect(autoScanReadSetAside("   ", "ocr")).toBe("no-words");
    expect(autoScanReadSetAside("<figure>\nA chart of sales\n</figure>", "ocr")).toBe("figure-only");
    expect(autoScanReadSetAside("Caption words\n<figure>\nA chart\n</figure>", "ocr")).toBeNull();
    const table = "| a | b |\n| --- | --- |\n| 1 | 2 |";
    expect(autoScanReadSetAside(table, "ocr")).toBe("table");
    expect(autoScanReadSetAside("<table><tr><td>1</td></tr></table>", "ocr")).toBe("table");
    expect(autoScanReadSetAside(table, "reader")).toBeNull();
  });

  it("refuses to start with the flag on and no provider", () => {
    expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_OCR_PAGE_READER: "escalation" }, "vm")).toThrow(/needs a page image reader plugin/);
    expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_OCR_PAGE_READER: "all" }, "local")).toThrow(/refusing to start/);
    expect(assertOcrPageReaderConfiguration({}, "vm")).toBe("off");
  });

  it("refuses to start when the provider is not ready, or outside the vm and local OCR modes", () => {
    const provider = reader(echo, { assertConfigured: () => { throw new Error("reader image is not pinned"); } });
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: provider });
    expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_OCR_PAGE_READER: "escalation" }, "vm")).toThrow(/not pinned/);
    resetExtractorPluginsForTest();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: reader(echo) });
    for (const mode of ["hosted", "off"] as const) {
      expect(() => assertOcrPageReaderConfiguration({ DOCSLURP_OCR_PAGE_READER: "all" }, mode), mode).toThrow(/needs DOCSLURP_OCR_MODE=vm or local/);
    }
    expect(assertOcrPageReaderConfiguration({ DOCSLURP_OCR_PAGE_READER: "all" }, "vm")).toBe("all");
    expect(loadedPluginCapabilities()).toContain("page-reader");
  });

  it("runs from the OCR startup check", () => {
    const ocr: SandboxedOcrProvider = { id: "test-vm-ocr", maxSourceBytes: 1024, assertConfigured: vi.fn(), run: vi.fn(), timeoutMs: () => 1 };
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-ocr-plugin", sandboxedOcr: ocr });
    expect(() => assertOcrConfiguration({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_SERVICE_PROFILE: "service", DOCSLURP_OCR_PAGE_READER: "escalation" })).toThrow(/page image reader plugin/);
    expect(assertOcrConfiguration({ DOCSLURP_OCR_MODE: "vm", DOCSLURP_SERVICE_PROFILE: "service" })).toBe("vm");
  });

  it("registers exactly one well-formed provider", () => {
    const register = (overrides: Partial<PageImageReaderProvider>) => registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: reader(echo, overrides) });
    expect(() => register({ id: "Bad Id" })).toThrow(/lowercase id/);
    expect(() => register({ model: "has spaces\n" })).toThrow(/model id/);
    expect(() => register({ maxPagesPerJob: 0 })).toThrow(/maxPagesPerJob/);
    expect(() => register({ maxMarkdownBytes: 1.5 })).toThrow(/maxMarkdownBytes/);
    register({});
    expect(() => register({})).toThrow(/Only one page image reader/);
  });

  it("lets a plugin register a dedicated Auto scan reader; without one the route uses the page image reader", () => {
    expect(createExtractorPluginHost().supportsAutoScanPageImageReader).toBe(true);
    const standard = reader(echo);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: standard });
    expect(autoScanPageImageReaderProvider()).toBe(standard);
    const dedicated = reader(echo, { id: "test-auto-scan-reader", estimateJobCostCents: () => 1 });
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-auto-scan-plugin", autoScanPageImageReader: dedicated });
    expect(autoScanPageImageReaderProvider()).toBe(dedicated);
    const on = { DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_AUTO_SCAN_PAGE_READER: "on" };
    expect(assertOcrPageReaderConfiguration(on, "vm")).toBe("all");
    expect(dedicated.assertConfigured).toHaveBeenCalled();
    expect(() => registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "second", autoScanPageImageReader: reader(echo, { id: "second-auto-scan" }) }))
      .toThrow(/Only one Auto scan page image reader/);
  });

  it("refuses to start the Auto scan route on a dedicated reader that is not ready or cannot estimate its cost", () => {
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: reader(echo) });
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "not-ready", autoScanPageImageReader: reader(echo, {
      id: "test-auto-scan-reader", assertConfigured: () => { throw new Error("auto scan reader is not pinned"); },
    }) });
    const on = { DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_AUTO_SCAN_PAGE_READER: "on" };
    expect(() => assertOcrPageReaderConfiguration(on, "vm")).toThrow(/not pinned/);
    resetExtractorPluginsForTest();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: reader(echo) });
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "no-estimate", autoScanPageImageReader: reader(echo, {
      id: "test-auto-scan-reader", estimateJobCostCents: undefined,
    }) });
    expect(() => assertOcrPageReaderConfiguration(on, "vm")).toThrow(/estimates job cost/);
    resetExtractorPluginsForTest();
    expect(() => registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "bad", autoScanPageImageReader: reader(echo, { id: "Bad Id" }) }))
      .toThrow(/lowercase id/);
  });

  it("reads usage off a rejection", () => {
    const event = { provider: "p", model: "m", metric: "x", amount: 1, unit: "page", costCents: 1 };
    expect(pageReaderUsageOf(Object.assign(new Error("x"), { [PAGE_READER_USAGE_PROPERTY]: [event, null, { nope: 1 }] }))).toEqual([event]);
    expect(pageReaderUsageOf(Object.assign(new Error("x"), { usage: event }))).toEqual([event]);
    expect(pageReaderUsageOf(null)).toEqual([]);
  });
});

describe("validatePageReadResults", () => {
  const keys = new Set(["a", "b"]);
  it("accepts read and failed results", () => {
    const map = validatePageReadResults([{ key: "a", status: "read", markdown: "x", inputTokens: 1, outputTokens: 2 }, { key: "b", status: "failed", reason: "timeout" }], keys, 10);
    expect(map.get("a")).toMatchObject({ status: "read", markdown: "x" });
    expect(map.get("b")).toMatchObject({ status: "failed", reason: "timeout" });
  });
  it.each([
    ["not an array", { results: [] }],
    ["unknown key", [{ key: "zzz", status: "read", markdown: "x" }]],
    ["duplicate key", [{ key: "a", status: "read", markdown: "x" }, { key: "a", status: "read", markdown: "y" }]],
    ["oversized markdown", [{ key: "a", status: "read", markdown: "é".repeat(6) }]],
    ["non-string markdown", [{ key: "a", status: "read", markdown: { html: "<p>" } }]],
    ["bad reason", [{ key: "a", status: "failed", reason: "exploded" }]],
    ["bad status", [{ key: "a", status: "maybe" }]],
    ["negative tokens", [{ key: "a", status: "read", markdown: "x", inputTokens: -1 }]],
    ["fractional tokens", [{ key: "a", status: "read", markdown: "x", outputTokens: 1.5 }]],
    ["too many results", [{ key: "a", status: "read", markdown: "x" }, { key: "b", status: "read", markdown: "x" }, { key: "a", status: "read", markdown: "x" }]],
  ])("rejects %s", (_name, raw) => {
    expect(() => validatePageReadResults(raw, keys, 10)).toThrow();
  });
  it("accepts a table decline only from a job that offered it", () => {
    const declined = [{ key: "a", status: "declined", reason: "table" }];
    expect(validatePageReadResults(declined, keys, 10, { declineTables: true }).get("a")).toEqual({ key: "a", status: "declined", reason: "table" });
    expect(() => validatePageReadResults(declined, keys, 10)).toThrow(/did not offer/);
    expect(() => validatePageReadResults([{ key: "a", status: "declined", reason: "figure" }], keys, 10, { declineTables: true })).toThrow(/did not offer/);
  });
});

describe("readPageImagesWithProvider table declines", () => {
  it("offers declines only when asked, and never reads, charges or keeps a declined page", async () => {
    const state = runState();
    const offered: boolean[] = [];
    const provider = reader(async (job) => {
      offered.push(job.declineTables === true);
      return {
        results: job.pages.map((page, index) => index === 0 && job.declineTables
          ? { key: page.key, status: "declined" as const, reason: "table" as const }
          : { key: page.key, status: "read" as const, markdown: "Plain words on a scanned page" }),
        usage: [{ provider: "test-vm", model: "x", metric: "anything", amount: 1, unit: "page", costCents: 0.1 }],
      };
    });
    const pages = [{ pageNumber: 1, imagePath: await png("p1.png") }, { pageNumber: 2, imagePath: await png("p2.png") }];
    const read: number[] = [];
    const declined: number[] = [];
    const accepted: number[] = [];
    const summary = await readPageImagesWithProvider(pages, provider, ctx(state), {
      metric: "ocr-page-reader", logTag: "[test]", declineTables: true,
      acceptsText: (_text, page) => { accepted.push(page.pageNumber); return true; },
      onDeclined: (page) => declined.push(page.pageNumber),
      onRead: (page) => read.push(page.pageNumber),
    });
    expect(offered).toEqual([true]);
    expect(summary).toMatchObject({ attempted: 2, replaced: 1, declined: 1, empty: 0, failed: {} });
    expect(declined).toEqual([1]);
    expect(read).toEqual([2]);
    expect(accepted).toEqual([2]);
    const charged = state.usageLedger.snapshot().filter((event) => event.metadata?.pageNumber === 1 && event.provider === UNIT_CHARGE_PROVIDER);
    expect(charged).toEqual([]);

    // Not offered: the job carries no declineTables and a decline is an invalid response (no page kept).
    const strict = runState();
    const rogue = reader(async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "declined" as const, reason: "table" as const })), usage: [] }));
    const refused = await readPageImagesWithProvider([{ pageNumber: 1, imagePath: await png("p3.png") }], rogue, ctx(strict), {
      metric: "ocr-page-reader", logTag: "[test]", onRead: () => { throw new Error("must not read"); },
    });
    expect((rogue.read.mock.calls[0]![0] as PageImageReadJob).declineTables).toBeUndefined();
    expect(refused.failed).toEqual({ "invalid-response": 1 });
  });
});

describe("InMemoryPageReaderOrgBudget.settleUnused", () => {
  it("settles only the organization's own open ticket, at no more than its reservation", async () => {
    const budget = new InMemoryPageReaderOrgBudget();
    const mine = await budget.admit({ orgId: "org-a", reserveCents: 45, capCents: 100 });
    const theirs = await budget.admit({ orgId: "org-b", reserveCents: 45, capCents: 100 });
    if (!mine.admitted || !theirs.admitted) throw new Error("not admitted");
    expect(await budget.settleUnused(theirs.ticket, "org-a", 0)).toBe(false);
    expect(await budget.settleUnused(mine.ticket, "org-b", 0)).toBe(false);
    expect(await budget.committedCents("org-b")).toBe(45);
    expect(await budget.settleUnused(mine.ticket, "org-a", 900)).toBe(true);
    expect(await budget.committedCents("org-a")).toBe(45);
    expect(await budget.settleUnused(mine.ticket, "org-a", 0)).toBe(false);
    expect(await budget.committedCents("org-b")).toBe(45);
  });
});

describe("InMemoryPageReaderOrgBudget.releaseUnused", () => {
  it("releases only the organization's own unsettled, cost-free ticket", async () => {
    const budget = new InMemoryPageReaderOrgBudget();
    const mine = await budget.admit({ orgId: "org-a", reserveCents: 40, capCents: 100 });
    const theirs = await budget.admit({ orgId: "org-b", reserveCents: 40, capCents: 100 });
    const settled = await budget.admit({ orgId: "org-a", reserveCents: 30, capCents: 100 });
    if (!mine.admitted || !theirs.admitted || !settled.admitted) throw new Error("not admitted");
    expect(await budget.releaseUnused(theirs.ticket, "org-a")).toBe(false);
    expect(await budget.releaseUnused("no-such-ticket", "org-a")).toBe(false);
    expect(await budget.releaseUnused(mine.ticket, "")).toBe(false);
    expect(await budget.committedCents("org-b")).toBe(40);
    await budget.settle(settled.ticket, 12);
    expect(await budget.releaseUnused(settled.ticket, "org-a")).toBe(false);
    expect(await budget.releaseUnused(mine.ticket, "org-a")).toBe(true);
    expect(await budget.releaseUnused(mine.ticket, "org-a")).toBe(false);
    expect(await budget.committedCents("org-a")).toBe(12);
  });
});

describe("readerKeepsRecognisedWords", () => {
  const manifest = Array.from({ length: 12 }, (_value, row) => `Pallet ${row + 1} MVIDIA GPU crate serial ${4400 + row} dock ${row % 3} cleared`).join("\n");
  const page = { text: manifest, meanConfidence: 0.97 };

  it("keeps a read that reorders, reformats or adds to the recogniser's words", () => {
    const table = "| Pallet | Item | Serial | Dock | Status |\n|---|---|---|---|---|\n" +
      manifest.split("\n").reverse().map((line) => `| ${line.replace(/ /g, " | ")} |`).join("\n") + "\n\nSigned by the leather-jacket procurement desk.";
    expect(readerKeepsRecognisedWords(page, table)).toBe(true);
    expect(readerKeepsRecognisedWords(page, manifest.toUpperCase().replace(/PALLET/g, "<b>Pallet</b>"))).toBe(true);
  });

  it("refuses a read that dropped a large share of a confident recogniser's words", () => {
    expect(readerKeepsRecognisedWords(page, manifest.split("\n").slice(0, 8).join("\n"))).toBe(false);
    expect(readerKeepsRecognisedWords(page, "# Shipping manifest")).toBe(false);
  });

  it("compares unspaced scripts by character and joins words hyphenated across lines", () => {
    const sentence = "\u82f1\u4f1f\u8fbe\u82af\u7247\u516c\u53f8\u91c7\u8d2d\u4e24\u5343\u4ef6\u9ed1\u8272\u76ae\u5939\u514b\u548c\u516b\u5343\u4e2a\u56fe\u5f62\u5904\u7406\u5668";
    const wrapped = { text: Array.from({ length: 8 }, () => `${sentence.slice(0, 13)}\n${sentence.slice(13)}`).join("\n"), meanConfidence: 0.97 };
    expect(readerKeepsRecognisedWords(wrapped, Array.from({ length: 8 }, () => sentence).join(""))).toBe(true);
    expect(readerKeepsRecognisedWords(wrapped, sentence)).toBe(false);
    const narrow = { text: Array.from({ length: 30 }, (_value, row) => `MVIDIA proc-\nurement desk ${row}`).join("\n"), meanConfidence: 0.95 };
    expect(readerKeepsRecognisedWords(narrow, Array.from({ length: 30 }, (_value, row) => `MVIDIA procurement desk ${row}`).join(" "))).toBe(true);
  });

  it("stays linear on text full of unclosed angle brackets", () => {
    const hostile = "< ".repeat(400_000);
    const started = performance.now();
    expect(readerKeepsRecognisedWords({ text: `${manifest}\n${hostile}`, meanConfidence: 0.97 }, `${hostile}${manifest}`)).toBe(false);
    expect(readerKeepsRecognisedWords({ text: hostile, meanConfidence: 0.2 }, hostile)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("does not judge the reader against a short or unsure recogniser read", () => {
    expect(readerKeepsRecognisedWords({ text: manifest, meanConfidence: 0.71 }, "# Shipping manifest")).toBe(true);
    expect(readerKeepsRecognisedWords({ text: manifest, meanConfidence: null }, "# Shipping manifest")).toBe(true);
    expect(readerKeepsRecognisedWords({ text: "Pallet 1 MVIDIA GPU crate", meanConfidence: 0.99 }, "# Other")).toBe(true);
  });
});

describe("readPagesWithProvider", () => {
  it("replaces read pages, clears their escalation, records usage at 0 credits and logs ai-usage", async () => {
    const state = runState();
    const outcome = await outcomeWith([{ pageNumber: 1, escalate: true }, { pageNumber: 2, escalate: true }]);
    const provider = reader(echo);
    const summary = await readPagesWithProvider(outcome, provider, ctx(state));
    expect(summary).toMatchObject({ attempted: 2, replaced: 2, jobs: 1, inputTokens: 20, outputTokens: 10 });
    expect(outcome.pages.map((page) => [page.text, page.recogniser, page.escalation])).toEqual([
      ["# Read frame-0001.png", "page-reader:test-page-reader", null],
      ["# Read frame-0002.png", "page-reader:test-page-reader", null],
    ]);
    const job = provider.read.mock.calls[0]![0] as PageImageReadJob;
    expect(job.scope).toEqual({ orgId: "org-1", runId: "run-1" });
    // Keys are opaque: never the document id or a page number.
    for (const page of job.pages) expect(page.key).not.toMatch(/doc-1|^\d+$/);
    const events = readerEvents(state);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ metric: "ocr-page-reader", model: "test-reader-model", costCents: 0, inputTokens: 20, outputTokens: 10,
      metadata: { providerCostCents: 0.3, billable: false, orgId: "org-1", runId: "run-1", projectId: "proj-1", documentId: "doc-1" } });
    expect(console.log).toHaveBeenCalledWith("[ai-usage] ocr-page-reader model=test-reader-model input_tokens=20 output_tokens=10");
    // Charged as one OCR page each, at most once (no extra unit for the reader), never Rich.
    expect(state.usageLedger.pageChargeClass("doc-1", 1)).toBe("ocr");
    expect(state.usageLedger.snapshot().filter((event) => event.metric === "ingest-page-ocr" && event.metadata?.pageNumber === 1).map((event) => event.id)).toEqual(["ocr:run-1:doc-1:1"]);
    expect(state.usageLedger.richPagesCharged("doc-1", 1)).toBe(0);
  });

  it("keeps a confident recogniser read when the reader dropped most of its words", async () => {
    const state = runState();
    const manifest = Array.from({ length: 12 }, (_value, row) => `Pallet ${row + 1} MVIDIA GPU crate serial ${4400 + row} dock ${row % 3} cleared`).join("\n");
    const outcome = await outcomeWith([{ pageNumber: 1, text: manifest }, { pageNumber: 2, text: manifest }]);
    for (const page of outcome.pages) page.meanConfidence = 0.97;
    const partial = reader(async (job) => ({
      results: job.pages.map((page, index) => ({ key: page.key, status: "read" as const, markdown: index === 0 ? "# Shipping manifest" : `# Shipping manifest\n\n${manifest}`, inputTokens: 1, outputTokens: 1 })),
      usage: [],
    }));
    const summary = await readPagesWithProvider(outcome, partial, ctx(state));
    expect(summary).toMatchObject({ attempted: 2, replaced: 1, empty: 1 });
    expect(outcome.pages.map((page) => [page.text.startsWith("# Shipping manifest"), page.recogniser])).toEqual([[false, "multi"], [true, "page-reader:test-page-reader"]]);
  });

  it("bounds estimated startup to the provider charge and drops untrusted fields", async () => {
    const state = runState();
    const provider = reader(async job => {
      const result = await echo(job);
      return { ...result, usage: result.usage.map(event => ({ ...event, metadata: {
        costSource: "estimate", startupCostCents: 9, billable: true, orgId: "other",
      } })) };
    });
    await readPagesWithProvider(await outcomeWith([{ pageNumber: 1, escalate: true }]), provider, ctx(state));
    expect(readerEvents(state)[0]?.metadata).toMatchObject({
      costSource: "estimate", startupCostCents: 0.3, providerCostCents: 0.3, orgId: "org-1", billable: false,
    });
  });

  it("never lets a provider event become a billable unit charge", async () => {
    const state = runState();
    const outcome = await outcomeWith([{ pageNumber: 1 }]);
    const sneaky: ReadImpl = async (job) => ({
      results: [{ key: job.pages[0]!.key, status: "read", markdown: "x" }],
      usage: [{ provider: UNIT_CHARGE_PROVIDER, model: UNIT_CHARGE_PROVIDER, metric: BILLABLE_UNIT_METRICS.richPage, amount: 1, unit: "page", costCents: 999, metadata: { unitCharge: true, orgId: "org-2" } }],
    });
    await readPagesWithProvider(outcome, reader(sneaky), ctx(state));
    const events = readerEvents(state);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ metric: "ocr-page-reader", costCents: 0, metadata: { orgId: "org-1", billable: false } });
    expect(events[0]!.metadata?.unitCharge).toBeUndefined();
    expect(state.usageLedger.snapshot().some((event) => event.costCents === 999 || event.metadata?.orgId === "org-2")).toBe(false);
  });

  it.each([
    ["unknown key", (job: PageImageReadJob) => [{ key: "not-sent", status: "read", markdown: "x" }, ...job.pages.slice(1).map((page) => ({ key: page.key, status: "read", markdown: "x" }))]],
    ["duplicate key", (job: PageImageReadJob) => [{ key: job.pages[0]!.key, status: "read", markdown: "x" }, { key: job.pages[0]!.key, status: "read", markdown: "y" }]],
    ["oversized markdown", (job: PageImageReadJob) => [{ key: job.pages[0]!.key, status: "read", markdown: "x".repeat(5000) }]],
    ["bad reason", (job: PageImageReadJob) => [{ key: job.pages[0]!.key, status: "failed", reason: "melted" }]],
    ["non-string markdown", (job: PageImageReadJob) => [{ key: job.pages[0]!.key, status: "read", markdown: 42 }]],
  ])("rejects a malformed response (%s) whole: pages keep the recogniser text and stay escalation candidates", async (_name, results) => {
    const state = runState();
    const outcome = await outcomeWith([{ pageNumber: 1, escalate: true }, { pageNumber: 2, escalate: true }]);
    const provider = reader(async (job) => ({ results: results(job) as never, usage: [{ provider: "test-vm", model: "x", metric: "m", amount: 2, unit: "page", costCents: 0.2 }] }));
    const summary = await readPagesWithProvider(outcome, provider, ctx(state));
    expect(summary).toMatchObject({ attempted: 2, replaced: 0, failed: { "invalid-response": 2 } });
    expect(outcome.pages.map((page) => [page.text, page.recogniser, page.escalation?.reason])).toEqual([
      ["recogniser 1", "multi", "low-confidence"],
      ["recogniser 2", "multi", "low-confidence"],
    ]);
    // The spent compute is still recorded.
    expect(readerEvents(state)).toHaveLength(1);
    expect(readerEvents(state)[0]!.metadata).toMatchObject({ providerCostCents: 0.2, outcome: "failed" });
  });

  it("records the usage of a failed job and leaves its pages to hosted escalation", async () => {
    const state = runState();
    const outcome = await outcomeWith([{ pageNumber: 1, escalate: true }]);
    const usage: UsageEvent[] = [{ provider: "test-vm", model: "x", metric: "vm", amount: 1, unit: "second", costCents: 0.05 }];
    const provider = reader(async () => { throw Object.assign(new Error("VM lost"), { [PAGE_READER_USAGE_PROPERTY]: usage }); });
    const summary = await readPagesWithProvider(outcome, provider, ctx(state));
    expect(summary).toMatchObject({ attempted: 1, replaced: 0, failed: { "job-failed": 1 } });
    expect(outcome.pages[0]).toMatchObject({ text: "recogniser 1", recogniser: "multi", escalation: { reason: "low-confidence" } });
    expect(readerEvents(state)).toHaveLength(1);
    expect(readerEvents(state)[0]!.metadata).toMatchObject({ providerCostCents: 0.05, outcome: "failed" });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("page-reader job failed document=doc-1 pages=1 reason=job-failed"));
  });

  it("counts a refused job apart and never fails the document", async () => {
    const state = runState();
    const outcome = await outcomeWith([{ pageNumber: 1 }]);
    const summary = await readPagesWithProvider(outcome, reader(async () => { throw Object.assign(new Error("input refused"), { ocrRefused: true }); }), ctx(state));
    expect(summary.failed).toEqual({ "job-refused": 1 });
    expect(outcome.pages[0]!.text).toBe("recogniser 1");
  });

  it("counts per-page failures and empty reads, keeping those pages as they were", async () => {
    const state = runState();
    const outcome = await outcomeWith([{ pageNumber: 1, escalate: true }, { pageNumber: 2, escalate: true }, { pageNumber: 3, escalate: true }]);
    const provider = reader(async (job) => ({
      results: [{ key: job.pages[0]!.key, status: "failed", reason: "timeout" }, { key: job.pages[1]!.key, status: "read", markdown: "   " }],
      usage: [],
    }));
    const summary = await readPagesWithProvider(outcome, provider, ctx(state));
    expect(summary).toMatchObject({ attempted: 3, replaced: 0, empty: 1, failed: { timeout: 1, missing: 1 } });
    expect(outcome.pages.every((page) => page.recogniser === "multi" && page.escalation)).toBe(true);
  });

  it("never calls the provider without an organization scope", async () => {
    const state = runState({ orgId: null });
    const outcome = await outcomeWith([{ pageNumber: 1 }]);
    const provider = reader(echo);
    const summary = await readPagesWithProvider(outcome, provider, ctx(state));
    expect(provider.read).not.toHaveBeenCalled();
    expect(summary.skipped).toEqual({ "no-scope": 1 });
    const noRun = await readPagesWithProvider(outcome, provider, { documentId: "doc-1", mode: "all", maxPages: 10, state: { usageLedger: state.usageLedger } });
    expect(noRun.skipped).toEqual({ "no-scope": 1 });
    expect(provider.read).not.toHaveBeenCalled();
  });

  it("scopes every job to the run's own organization and run", async () => {
    const provider = reader(echo);
    for (const [org, run] of [["org-a", "run-a"], ["org-b", "run-b"]]) {
      const state = runState({ id: run, orgId: org });
      await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state));
    }
    expect(provider.read.mock.calls.map((call) => (call[0] as PageImageReadJob).scope)).toEqual([{ orgId: "org-a", runId: "run-a" }, { orgId: "org-b", runId: "run-b" }]);
  });

  it("never sends a PNG with a bad signature, a changed size or over the provider's byte cap", async () => {
    const state = runState();
    const outcome = await outcomeWith([{ pageNumber: 1 }, { pageNumber: 2 }, { pageNumber: 3 }, { pageNumber: 4 }]);
    await writeFile(outcome.pages[0]!.image!.imagePath, Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(40)]));
    await writeFile(outcome.pages[1]!.image!.imagePath, pngHeader(4000, 50));
    await writeFile(outcome.pages[2]!.image!.imagePath, Buffer.concat([pngHeader(100, 50), Buffer.alloc(200)]));
    const warning = vi.spyOn(console, "warn");
    const provider = reader(echo, { maxImageBytes: 100 });
    const summary = await readPagesWithProvider(outcome, provider, ctx(state));
    expect(summary.skipped).toEqual({ "image-refused": 3 });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("page=1 reason=invalid-png"));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("page=2 reason=dimension-mismatch"));
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/page=3 reason=bytes bytes=\d+ width=100 height=50 maxBytes=100/));
    warning.mockRestore();
    const sent = (provider.read.mock.calls[0]![0] as PageImageReadJob).pages.map((page) => path.basename(page.imagePath));
    expect(sent).toEqual(["frame-0004.png"]);
  });

  it("clamps the provider's own caps to the global model image caps: never a PNG over the byte ceiling or the hard edge", async () => {
    vi.stubEnv("DOCSLURP_VISION_IMAGE_MAX_BYTES", String(1024 * 1024));
    try {
      expect(pageReaderImageBounds({ maxImageBytes: 20 << 20 })).toEqual({ maxBytes: 1024 * 1024, maxLongEdgePx: 3072 });
      expect(pageReaderImageBounds({ maxImageBytes: 512 * 1024, maxLongEdgePx: 2000 })).toEqual({ maxBytes: 512 * 1024, maxLongEdgePx: 2000 });
      const state = runState();
      const overBytes = path.join(scratch, "over-bytes.png");
      await writeFile(overBytes, Buffer.concat([pngHeader(1000, 1000), Buffer.alloc(1024 * 1024)]));
      // The size the host expects, but over the hard 3072 px edge: the expected-size path is bounded too.
      const overEdge = await png("over-edge.png", 5000, 50);
      const fine = await png("fine.png", 1000, 1000);
      const provider = reader(echo, { maxImageBytes: 20 << 20 });
      const summary = await readPageImagesWithProvider([
        { pageNumber: 1, imagePath: overBytes, expect: { width: 1000, height: 1000 } },
        { pageNumber: 2, imagePath: overEdge, expect: { width: 5000, height: 50 } },
        { pageNumber: 3, imagePath: fine, expect: { width: 1000, height: 1000 } },
      ], provider, ctx(state), { metric: "ocr-page-reader", logTag: "[test]", onRead: () => undefined });
      expect(summary.skipped).toEqual({ "image-refused": 2 });
      const sent = (provider.read.mock.calls[0]![0] as PageImageReadJob).pages.map((page) => path.basename(page.imagePath));
      expect(sent).toEqual(["fine.png"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("honours the per-document budget across calls and chunks jobs by maxPagesPerJob", async () => {
    const state = runState();
    const provider = reader(echo, { maxPagesPerJob: 2 });
    const first = await readPagesWithProvider(await outcomeWith([1, 2, 3].map((pageNumber) => ({ pageNumber }))), provider, ctx(state, { maxPages: 4 }));
    expect(first).toMatchObject({ attempted: 3, jobs: 2 });
    expect(provider.read.mock.calls.map((call) => (call[0] as PageImageReadJob).pages.length)).toEqual([2, 1]);
    const second = await readPagesWithProvider(await outcomeWith([4, 5, 6].map((pageNumber) => ({ pageNumber }))), provider, ctx(state, { maxPages: 4 }));
    expect(second).toMatchObject({ attempted: 1, skipped: { budget: 2 } });
    // Another document has its own budget.
    const other = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state, { maxPages: 4, documentId: "doc-2" }));
    expect(other.attempted).toBe(1);
    const zero = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(runState(), { maxPages: 0 }));
    expect(zero).toMatchObject({ attempted: 0, skipped: { budget: 1 } });
  });

  it("stops at the run cost cap", async () => {
    const state = runState({ spentCents: 500, pipeline: { quality: "auto", ladder: { maxRung: "intelligent" }, privacyMode: "standard", maxCostCents: 100 } });
    const provider = reader(echo);
    const summary = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state));
    expect(provider.read).not.toHaveBeenCalled();
    expect(summary.skipped).toEqual({ "cost-cap": 1 });
  });

  it("sends a cost-capped run only the pages its remaining spend pays for", async () => {
    // 100 cents left at the open default's page charge: every page fits, and the read is charged as ever.
    const roomy = runState({ spentCents: 0, pipeline: { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard", maxCostCents: 100 } });
    const provider = reader(echo);
    const all = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }, { pageNumber: 2 }]), provider, ctx(roomy));
    expect(all).toMatchObject({ attempted: 2, replaced: 2 });
    // Room for exactly one more page at that charge: the second page is not sent, and the cap is never passed.
    const charge = pageCredits("ocr", 1);
    const tight = runState({ spentCents: 100 - charge * 1.5, pipeline: { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard", maxCostCents: 100 } });
    const second = reader(echo);
    const summary = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }, { pageNumber: 2 }, { pageNumber: 3 }]), second, ctx(tight));
    expect(summary).toMatchObject({ attempted: 1, skipped: { "cost-cap": 2 } });
    expect((second.read.mock.calls[0]![0] as PageImageReadJob).pages).toHaveLength(1);
    expect(costCapPagesRemaining(tight, charge)).toBe(0);
    expect(costCapPagesRemaining(runState({ pipeline: { quality: "auto" } }), charge)).toBe(Number.POSITIVE_INFINITY);
    expect(costCapPagesRemaining(roomy, 0)).toBe(Number.POSITIVE_INFINITY);
  });

  it("clamps a speed-boosted capped run by the boosted charge the ledger bills", async () => {
    // Recognisable test prices: the boost multiplies every page charge by 4.
    installTestPricing(DISTINCT_TEST_PRICING);
    expect(speedBoostMultiplier(true)).toBeGreaterThan(1);
    const pipeline = { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard" };
    // The clamp's charge is the charge the ledger buffers for a read, boosted or not.
    for (const speedBoost of [false, true]) {
      const state = runState({ pipeline: { ...pipeline, speedBoost } });
      const charge = readerPageChargeCents(state.usageLedger, "ocr-page-reader");
      state.usageLedger.chargeOcrPage({ documentId: "doc-1", pageNumber: 1, readBy: "ocr-page-reader" });
      expect(state.usageLedger.pendingBillableCents).toBe(charge);
      expect(charge).toBeGreaterThan(0);
    }
    const plain = readerPageChargeCents(runState({ pipeline }).usageLedger, "ocr-page-reader");
    const boosted = runState({ pipeline: { ...pipeline, speedBoost: true, maxCostCents: plain * 4 * 2.5 } });
    expect(readerPageChargeCents(boosted.usageLedger, "ocr-page-reader")).toBe(plain * 4);
    // The cap pays for two boosted pages (it would pay for ten unboosted ones): two are sent, and the cap holds.
    const provider = reader(echo);
    const summary = await readPagesWithProvider(await outcomeWith([1, 2, 3, 4, 5].map((pageNumber) => ({ pageNumber }))), provider, ctx(boosted));
    expect(summary).toMatchObject({ attempted: 2, replaced: 2, skipped: { "cost-cap": 3 } });
    expect((provider.read.mock.calls[0]![0] as PageImageReadJob).pages).toHaveLength(2);
    expect(boosted.usageLedger.pendingBillableCents).toBe(plain * 4 * 2);
    expect(boosted.usageLedger.pendingBillableCents).toBeLessThanOrEqual(boosted.run.pipeline.maxCostCents!);
    // A ledger whose boost cannot be read funds no page.
    expect(readerPageChargeCents({ optionPageClass: () => null, ocrPageClass: () => true } as never, "ocr-page-reader")).toBeNaN();
  });

  it("holds the cap for pages in flight, so two overlapping batches never spend the same headroom", async () => {
    const pipeline = { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard" };
    const charge = readerPageChargeCents(runState({ pipeline }).usageLedger, "ocr-page-reader");
    // Room for exactly one page.
    const state = runState({ pipeline: { ...pipeline, maxCostCents: charge * 1.5 } });
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const provider = reader(async (job) => { await held; return await echo(job); });
    // Two documents of the run read at once on its one ledger (as do the two reader jobs one document keeps in flight).
    const first = readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state));
    const second = readPagesWithProvider(await outcomeWith([{ pageNumber: 2 }]), provider, ctx(state, { documentId: "doc-2" }));
    // One batch is in flight with the page held; the other finds no headroom and ends without sending.
    const loser = await Promise.race([first, second]);
    expect(loser).toMatchObject({ attempted: 0, skipped: { "cost-cap": 1 } });
    expect(provider.read).toHaveBeenCalledTimes(1);
    expect(costCapCentsInFlight(state.usageLedger)).toBe(charge);
    expect(pageReaderCostCapPagesRemaining(state, "ocr-page-reader")).toBe(0);
    answer();
    const summaries = await Promise.all([first, second]);
    expect(summaries.map((summary) => summary.replaced).sort()).toEqual([0, 1]);
    expect(provider.read).toHaveBeenCalledTimes(1);
    // Settled: the hold is gone and the page's charge stands in its place, within the cap.
    expect(costCapCentsInFlight(state.usageLedger)).toBe(0);
    expect(state.usageLedger.pendingBillableCents).toBe(charge);
    expect(state.usageLedger.pendingBillableCents).toBeLessThanOrEqual(charge * 1.5);
    const third = await readPagesWithProvider(await outcomeWith([{ pageNumber: 3 }]), provider, ctx(state, { documentId: "doc-3" }));
    expect(third).toMatchObject({ attempted: 0, skipped: { "cost-cap": 1 } });
  });

  it("gives the cap hold back when a job fails, throws or is never sent", async () => {
    const pipeline = { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard" };
    const charge = readerPageChargeCents(runState({ pipeline }).usageLedger, "ocr-page-reader");
    const state = runState({ pipeline: { ...pipeline, maxCostCents: charge * 1.5 } });
    // A failed job charged nothing: its page's headroom is free again.
    const failing = reader(async () => { throw new Error("reader fell over"); });
    const failed = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), failing, ctx(state));
    expect(failed).toMatchObject({ attempted: 1, replaced: 0 });
    expect(costCapCentsInFlight(state.usageLedger)).toBe(0);
    // A job whose error leaves the reader (a refusal) releases on the way out.
    const refusing = reader(async () => { throw new OcrRefusedError("refused", "test"); });
    await expect(readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), refusing, ctx(state, { documentId: "doc-2" }))).rejects.toThrow(OcrRefusedError);
    expect(costCapCentsInFlight(state.usageLedger)).toBe(0);
    // Pages the organization's daily cap refuses were held and never sent.
    const unsent = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), reader(echo), ctx(state, { documentId: "doc-3", orgDailyMaxCostCents: 0 } as never));
    expect(unsent.attempted).toBe(0);
    expect(costCapCentsInFlight(state.usageLedger)).toBe(0);
    // So the page is still affordable.
    const ok = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), reader(echo), ctx(state, { documentId: "doc-4" }));
    expect(ok).toMatchObject({ attempted: 1, replaced: 1 });
    expect(costCapCentsInFlight(state.usageLedger)).toBe(0);
    // The release never hands back more than its own hold, and a bad amount holds nothing.
    const ledger = {};
    const release = reserveCostCapCents(ledger, 3);
    const other = reserveCostCapCents(ledger, 2);
    release(1);
    release(10);
    release();
    expect(costCapCentsInFlight(ledger)).toBe(2);
    other();
    reserveCostCapCents(ledger, Number.NaN);
    reserveCostCapCents(ledger, -5);
    expect(costCapCentsInFlight(ledger)).toBe(0);
  });

  it("funds no reader page when the cap or the spend cannot be read", async () => {
    const pipeline = { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard" };
    const charge = readerPageChargeCents(runState({ pipeline }).usageLedger, "ocr-page-reader");
    const withRun = (run: Record<string, unknown>) => runState({ ...run, pipeline: { ...pipeline, maxCostCents: 100, ...(run.pipeline as object) } });
    // Readable: unset spend is none committed, and committed spend may arrive as a numeric string.
    expect(costCapPagesRemaining(withRun({ spentCents: undefined }), 1)).toBe(100);
    expect(costCapPagesRemaining(withRun({ spentCents: null }), 1)).toBe(100);
    expect(costCapPagesRemaining(withRun({ spentCents: "40" }), 1)).toBe(60);
    expect(costCapPagesRemaining(withRun({ spentCents: 40 }), 0)).toBe(Number.POSITIVE_INFINITY);
    expect(costCapPagesRemaining(withRun({ spentCents: 100 }), 0)).toBe(0);
    for (const maxCostCents of [null, undefined, 0]) {
      expect(costCapPagesRemaining(withRun({ pipeline: { maxCostCents } }), 1), String(maxCostCents)).toBe(Number.POSITIVE_INFINITY);
    }
    // Unreadable: nothing is funded, where reading it as 0 or as no cap would grant the whole headroom.
    const unreadable: Array<[string, Record<string, unknown>, number]> = [
      ["NaN cap", { pipeline: { maxCostCents: Number.NaN } }, 1],
      ["string cap", { pipeline: { maxCostCents: "100" } }, 1],
      ["negative cap", { pipeline: { maxCostCents: -100 } }, 1],
      ["infinite cap", { pipeline: { maxCostCents: Number.POSITIVE_INFINITY } }, 1],
      ["NaN spend", { spentCents: Number.NaN }, 1],
      ["string spend", { spentCents: "a lot" }, 1],
      ["empty spend", { spentCents: " " }, 1],
      ["negative spend", { spentCents: -500 }, 1],
      ["object spend", { spentCents: {} }, 1],
      ["NaN charge", {}, Number.NaN],
      ["negative charge", {}, -1],
    ];
    for (const [label, run, perPage] of unreadable) {
      expect(costCapPagesRemaining(withRun(run), perPage), label).toBe(0);
    }
    // isCostCapExceeded keeps its own reading of such a run; only the reader's clamp fails closed.
    for (const [label, run] of unreadable.slice(0, 9)) {
      const state = withRun(run);
      const provider = reader(echo);
      const outcome = await outcomeWith([{ pageNumber: 1 }, { pageNumber: 2 }]);
      const summary = await readPagesWithProvider(outcome, provider, ctx(state));
      expect(provider.read, label).not.toHaveBeenCalled();
      expect(summary.skipped, label).toEqual({ "cost-cap": 2 });
      // The recogniser's text stands and nothing is held or charged.
      expect(outcome.pages.map((page) => page.text), label).toEqual(["recogniser 1", "recogniser 2"]);
      expect(costCapCentsInFlight(state.usageLedger), label).toBe(0);
      expect(state.usageLedger.pendingBillableCents, label).toBe(0);
    }
    expect(charge).toBeGreaterThan(0);
  });

  it("stops at the organization's daily provider-cost cap, which the run cost cap does not see", async () => {
    const state = runState();
    const provider = reader(echo, { maxPagesPerJob: 1 });
    const outcome = await outcomeWith([{ pageNumber: 1 }, { pageNumber: 2 }, { pageNumber: 3 }]);
    const summary = await readPagesWithProvider(outcome, provider, ctx(state, { orgDailyMaxCostCents: 0.5 } as never));
    // 0.3 cents per job: the second job reaches 0.6, so the third is not sent.
    expect(provider.read).toHaveBeenCalledTimes(2);
    expect(summary.skipped).toEqual({ "org-daily-cost-cap": 1 });
    expect(outcome.pages[2]!.text).toBe("recogniser 3");
    // The cap is the organization's for the day, not the document's: another document of the org is refused too.
    const other = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state, { orgDailyMaxCostCents: 0.5, documentId: "doc-2" } as never));
    expect(other.skipped).toEqual({ "org-daily-cost-cap": 1 });
    // Another organization has its own budget.
    const otherOrg = runState({ id: "run-2", orgId: "org-2" });
    otherOrg.pageReaderBudget = state.pageReaderBudget;
    const fresh = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(otherOrg, { orgDailyMaxCostCents: 0.5 } as never));
    expect(fresh.attempted).toBe(1);
  });

  it("reserves the provider's job estimate so concurrent jobs of one organization cannot pass the cap together", async () => {
    const budget = new InMemoryPageReaderOrgBudget();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const provider = reader(async (job) => { await gate; return echo(job); }, { estimateJobCostCents: () => 0.4 });
    const states = [runState({ id: "run-a" }), runState({ id: "run-b" }), runState({ id: "run-c" })];
    for (const state of states) state.pageReaderBudget = budget;
    const runs = states.map(async (state, index) =>
      readPagesWithProvider(await outcomeWith([{ pageNumber: index + 1 }]), provider, ctx(state, { orgDailyMaxCostCents: 1, documentId: `doc-${index}` } as never)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const summaries = await Promise.all(runs);
    // 0.4 reserved each: two fit under 1 cent, the third is refused before it is sent.
    expect(provider.read).toHaveBeenCalledTimes(2);
    expect(summaries.filter((summary) => summary.skipped["org-daily-cost-cap"] === 1)).toHaveLength(1);
  });

  it("drains concurrent Auto reads through the same organization limit without duplicate sends", async () => {
    const budget = new InMemoryPageReaderOrgBudget();
    const recorded = vi.spyOn(budget, "recordedCents");
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const provider = reader(async job => { await gate; return echo(job); }, { estimateJobCostCents: () => 1 });
    const jobs = Array.from({ length: 32 }, async (_, i) => {
      const state = runState({ id: "run-" + i });
      state.pageReaderBudget = budget;
      return readPagesWithProvider(await outcomeWith([{ pageNumber: i + 1 }]), provider,
        ctx(state, { orgDailyMaxCostCents: 16 }), { requireCostEstimate: true });
    });
    try {
      await vi.waitFor(() => expect(recorded.mock.calls.length).toBeGreaterThanOrEqual(16));
      expect(provider.read).toHaveBeenCalledTimes(16);
      expect(await budget.committedCents("org-1")).toBe(16);
    } finally {
      resume();
    }
    const results = await Promise.all(jobs);
    expect(results.every(result => result.replaced === 1)).toBe(true);
    expect(provider.read).toHaveBeenCalledTimes(jobs.length);
    expect(await budget.committedCents("org-1")).toBeCloseTo(jobs.length * 0.3);
  });

  it.each([0.1, 1])("waits for Auto reservations and rechecks actual spend of %s before sending", async (cost) => {
    const state = runState();
    const budget = new InMemoryPageReaderOrgBudget();
    state.pageReaderBudget = budget;
    const prior = await budget.admit({ orgId: "org-1", reserveCents: 1, capCents: 1 });
    if (!prior.admitted) throw new Error("expected first reservation");
    const recorded = vi.spyOn(budget, "recordedCents");
    const provider = reader(echo, { estimateJobCostCents: () => 0.4 });
    const reading = readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider,
      ctx(state, { orgDailyMaxCostCents: 1 }), { requireCostEstimate: true });
    await vi.waitFor(() => expect(recorded).toHaveBeenCalled());
    expect(provider.read).not.toHaveBeenCalled();
    await budget.settle(prior.ticket, cost);
    const summary = await reading;
    expect(provider.read).toHaveBeenCalledTimes(cost === 1 ? 0 : 1);
    expect(summary.skipped).toEqual(cost === 1 ? { "org-daily-cost-cap": 1 } : {});
  });

  it("re-estimates a ready-only job after waiting and refuses the higher reservation", async () => {
    const state = runState();
    const budget = new InMemoryPageReaderOrgBudget();
    state.pageReaderBudget = budget;
    const prior = await budget.admit({ orgId: "org-1", reserveCents: 1, capCents: 1 });
    if (!prior.admitted) throw new Error("expected first reservation");
    const recorded = vi.spyOn(budget, "recordedCents");
    const estimate = vi.fn().mockReturnValueOnce(0.4).mockReturnValue(0.9);
    const provider = reader(echo, { estimateJobCostCents: estimate, isReady: () => true });
    const reading = readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider,
      ctx(state, { orgDailyMaxCostCents: 1 }), { requireCostEstimate: true, requireReady: true });
    await vi.waitFor(() => expect(recorded).toHaveBeenCalled());
    await budget.settle(prior.ticket, 0.3);
    expect((await reading).skipped).toEqual({ "org-daily-cost-cap": 1 });
    expect(estimate).toHaveBeenCalledTimes(2);
    expect(provider.read).not.toHaveBeenCalled();
  });

  it("restores unsent pages and releases a retry ticket when cancelled during admission", async () => {
    const state = runState();
    const budget = new InMemoryPageReaderOrgBudget();
    state.pageReaderBudget = budget;
    const controller = new AbortController();
    const admit = budget.admit.bind(budget);
    vi.spyOn(budget, "admit").mockResolvedValueOnce({ admitted: false, committedCents: 1 })
      .mockImplementationOnce(async request => {
        const result = await admit(request);
        controller.abort(new Error("cancelled"));
        return result;
      });
    const provider = reader(echo, { estimateJobCostCents: () => 0.4 });
    await expect(readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider,
      ctx(state, { orgDailyMaxCostCents: 1, signal: controller.signal }), { requireCostEstimate: true })).rejects.toThrow(/cancelled/);
    expect(provider.read).not.toHaveBeenCalled();
    expect(await budget.committedCents("org-1")).toBe(0);
    expect(pageReaderPagesRemaining(state.usageLedger, "doc-1", 1)).toBe(1);
  });

  it("sends nothing when the organization ledger is missing or fails (fail closed)", async () => {
    const provider = reader(echo);
    const missing = runState();
    missing.pageReaderBudget = null;
    expect((await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(missing))).skipped).toEqual({ "budget-ledger-unavailable": 1 });
    const broken = runState();
    broken.pageReaderBudget = {
      admit: async () => { throw new Error("database down"); }, settle: async () => undefined, releaseUnused: async () => false, settleUnused: async () => false, committedCents: async () => { throw new Error("database down"); },
    };
    expect((await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(broken))).skipped).toEqual({ "budget-ledger-unavailable": 1 });
    expect(provider.read).not.toHaveBeenCalled();
  });

  it("settles a failed job at no less than its reservation (a VM it could not report still ran)", async () => {
    const state = runState();
    const budget = state.pageReaderBudget as InMemoryPageReaderOrgBudget;
    const settle = vi.spyOn(budget, "settle");
    const provider = reader(async () => { throw new Error("lease failed while booting"); }, { estimateJobCostCents: () => 4 });
    await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state));
    expect(settle).toHaveBeenCalledWith(expect.any(String), 4);
    // A completed job settles at what it recorded, below its reservation.
    const ok = reader(echo, { estimateJobCostCents: () => 4 });
    await readPagesWithProvider(await outcomeWith([{ pageNumber: 2 }]), ok, ctx(state));
    expect(settle).toHaveBeenLastCalledWith(expect.any(String), 0.3);
  });

  it("settles a failed job with the cost it carried", async () => {
    const state = runState();
    const budget = state.pageReaderBudget as InMemoryPageReaderOrgBudget;
    const settle = vi.spyOn(budget, "settle");
    const provider = reader(async () => { throw Object.assign(new Error("vm lost"), { pageReaderUsage: [{ provider: "x", model: "x", metric: "x", amount: 1, unit: "page", costCents: 0.7 }] }); });
    await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state));
    expect(settle).toHaveBeenCalledWith(expect.any(String), 0.7);
  });

  it("settles a failed or cancelled job at the usage its provider says is complete, and only then", async () => {
    const usage = [{ provider: "x", model: "x", metric: "x", amount: 0, unit: "page", costCents: 0.7 }];
    const settled = async (extra: Record<string, unknown>, cancel = false) => {
      const state = runState();
      const settle = vi.spyOn(state.pageReaderBudget as InMemoryPageReaderOrgBudget, "settle");
      const abort = new AbortController();
      const provider = reader(async () => { if (cancel) abort.abort(); throw Object.assign(new Error("deadline"), { reason: "timeout", ...extra }); }, { estimateJobCostCents: () => 4 });
      await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state, { signal: abort.signal })).catch(() => undefined);
      return settle.mock.lastCall![1];
    };
    expect(await settled({ pageReaderUsage: usage, pageReaderCostComplete: true })).toBe(0.7);
    expect(await settled({ pageReaderUsage: usage, pageReaderCostComplete: true }, true)).toBe(0.7);
    expect(await settled({ pageReaderUsage: [], pageReaderCostComplete: true })).toBe(0);
    // More than the reservation is still charged in full.
    expect(await settled({ pageReaderUsage: [{ ...usage[0]!, costCents: 6 }], pageReaderCostComplete: true })).toBe(6);
    // No assertion, a loose one, or usage that is missing or malformed: the reservation stands.
    for (const extra of [{ pageReaderUsage: usage }, { pageReaderUsage: usage, pageReaderCostComplete: "true" }, { pageReaderCostComplete: true },
      { pageReaderUsage: [{ ...usage[0]!, costCents: Number.NaN }], pageReaderCostComplete: true }]) expect(await settled(extra)).toBe(4);
  });

  it("tells the provider whether a job may start a VM when it asks for an estimate", async () => {
    const estimate = vi.fn(() => 0.1);
    const provider = reader(echo, { estimateJobCostCents: estimate });
    await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(runState()));
    await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(runState()), { requireReady: true });
    expect(estimate.mock.calls).toEqual([[1, { requireReady: false }], [1, { requireReady: true }]]);
  });

  describe("a capacity give-way", () => {
    /** A rejection like a reader at its caps: job-level reason `capacity`, optionally asserting no compute ran. */
    const capacityError = (extra: Record<string, unknown> = {}) => Object.assign(new Error("reader at its capacity"), { reason: "capacity", ...extra });

    it("releases the reservation when the reader gave way before any compute ran: no charge, the day's budget unchanged", async () => {
      const state = runState();
      const budget = state.pageReaderBudget as InMemoryPageReaderOrgBudget;
      const settle = vi.spyOn(budget, "settle");
      const release = vi.spyOn(budget, "releaseUnused");
      const provider = reader(async () => { throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true }); }, { estimateJobCostCents: () => 4 });
      const outcome = await outcomeWith([{ pageNumber: 1, escalate: true }]);
      const summary = await readPagesWithProvider(outcome, provider, ctx(state, { orgDailyMaxCostCents: 10 } as never));
      expect(summary.failed).toEqual({ capacity: 1 });
      expect(release).toHaveBeenCalledWith(expect.any(String), "org-1");
      expect(settle).not.toHaveBeenCalled();
      expect(await budget.committedCents("org-1")).toBe(0);
      expect(readerEvents(state)).toHaveLength(0);
      // The page keeps the recogniser's text and stays a hosted escalation candidate.
      expect(outcome.pages[0]!.text).toBe("recogniser 1");
      expect(outcome.pages[0]!.escalation).not.toBeNull();
    });

    it("charges a capacity failure after compute started: usage carried, or no assertion that nothing ran", async () => {
      const state = runState();
      const budget = state.pageReaderBudget as InMemoryPageReaderOrgBudget;
      const settle = vi.spyOn(budget, "settle");
      const release = vi.spyOn(budget, "releaseUnused");
      const usage = [{ provider: "x", model: "x", metric: "x", amount: 1, unit: "page", costCents: 0.7 }];
      // Claims nothing ran but carries a VM's cost: conflicting, so charged at no less than the reservation.
      await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]),
        reader(async () => { throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true, pageReaderUsage: usage }); }, { estimateJobCostCents: () => 4 }), ctx(state, { documentId: "doc-a" }));
      expect(settle).toHaveBeenLastCalledWith(expect.any(String), 4);
      // Partial compute, then a capacity failure (a VM that failed to start): its cost is charged in full.
      await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]),
        reader(async () => { throw capacityError({ pageReaderUsage: [{ ...usage[0]!, costCents: 6 }] }); }, { estimateJobCostCents: () => 4 }), ctx(state, { documentId: "doc-b" }));
      expect(settle).toHaveBeenLastCalledWith(expect.any(String), 6);
      // Capacity without the assertion: unclear whether compute ran, so the reservation is charged.
      await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]),
        reader(async () => { throw capacityError(); }, { estimateJobCostCents: () => 4 }), ctx(state, { documentId: "doc-c" }));
      expect(settle).toHaveBeenLastCalledWith(expect.any(String), 4);
      // The assertion on anything but a capacity give-way, or a loose truthy value, is not trusted either.
      for (const [index, error] of [
        Object.assign(new Error("vm lost"), { reason: "vm-lost", [PAGE_READER_NO_COMPUTE_PROPERTY]: true }),
        capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: "true" }),
        capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true, ocrRefused: true }),
      ].entries()) {
        await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), reader(async () => { throw error; }, { estimateJobCostCents: () => 4 }), ctx(state, { documentId: `doc-x${index}` }));
        expect(settle).toHaveBeenLastCalledWith(expect.any(String), 4);
      }
      expect(release).not.toHaveBeenCalled();
      expect(await budget.committedCents("org-1")).toBeCloseTo(4 + 6 + 4 + 12, 4);
    });

    it("charges an aborted give-way and settles at the reservation when the ledger refuses or fails the release", async () => {
      const state = runState();
      const budget = state.pageReaderBudget as InMemoryPageReaderOrgBudget;
      const settle = vi.spyOn(budget, "settle");
      const giveWay = reader(async () => { throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true }); }, { estimateJobCostCents: () => 4 });
      vi.spyOn(budget, "releaseUnused").mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("database down"));
      await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), giveWay, ctx(state, { documentId: "doc-a" }));
      expect(settle).toHaveBeenLastCalledWith(expect.any(String), 4);
      await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), giveWay, ctx(state, { documentId: "doc-b" }));
      expect(settle).toHaveBeenLastCalledWith(expect.any(String), 4);
      const abort = new AbortController();
      const aborting = reader(async () => { abort.abort(); throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true }); }, { estimateJobCostCents: () => 4 });
      await expect(readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), aborting, ctx(state, { documentId: "doc-c", signal: abort.signal }))).rejects.toThrow();
      expect(settle).toHaveBeenLastCalledWith(expect.any(String), 4);
      expect(await budget.committedCents("org-1")).toBeCloseTo(12, 4);
    });

    it("sends none of the document's later batches to the reader in this run; other documents and runs still go", async () => {
      const state = runState();
      let calls = 0;
      const provider = reader(async (job) => {
        calls += 1;
        if (calls === 1) throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true });
        return echo(job);
      }, { maxPagesPerJob: 1 });
      const first = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }, { pageNumber: 2 }, { pageNumber: 3 }]), provider, ctx(state));
      expect(provider.read).toHaveBeenCalledTimes(1);
      expect(first.failed).toEqual({ capacity: 1 });
      expect(first.skipped).toEqual({ "reader-capacity": 2 });
      // The document's next OCR batch goes straight to its fallback, without a job.
      const later = await outcomeWith([{ pageNumber: 4 }, { pageNumber: 5 }]);
      const second = await readPagesWithProvider(later, provider, ctx(state));
      expect(provider.read).toHaveBeenCalledTimes(1);
      expect(second.skipped).toEqual({ "reader-capacity": 2 });
      expect(later.pages.map((page) => page.text)).toEqual(["recogniser 4", "recogniser 5"]);
      // Pages never sent, and the released job's page, went back to the document's page budget.
      expect(pageReaderPagesRemaining(state.usageLedger, "doc-1", 100)).toBe(100);
      // Another document of the run, and the same document in another run, still use the reader.
      expect((await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state, { documentId: "doc-2" }))).replaced).toBe(1);
      expect((await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(runState({ id: "run-2" })))).replaced).toBe(1);
    });

    it("charges a give-way whose rejection carries any usage shape, and releases one with an empty usage list", async () => {
      const state = runState();
      const budget = state.pageReaderBudget as InMemoryPageReaderOrgBudget;
      const settle = vi.spyOn(budget, "settle");
      const usageEvent = { provider: "x", model: "x", metric: "x", amount: 1, unit: "page", costCents: 0 };
      for (const [index, extra] of [{ usage: usageEvent }, { pageReaderUsage: "lots" }, { pageReaderUsage: [usageEvent] }].entries()) {
        await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]),
          reader(async () => { throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true, ...extra }); }, { estimateJobCostCents: () => 4 }), ctx(state, { documentId: `doc-u${index}` }));
        expect(settle).toHaveBeenLastCalledWith(expect.any(String), 4);
      }
      settle.mockClear();
      const summary = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]),
        reader(async () => { throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true, pageReaderUsage: [] }); }, { estimateJobCostCents: () => 4 }), ctx(state, { documentId: "doc-empty" }));
      expect(summary.released).toBe(1);
      expect(settle).not.toHaveBeenCalled();
      expect(await budget.committedCents("org-1")).toBeCloseTo(12, 4);
    });

    it("stops releasing after the organization's daily backstop; other organizations keep theirs", async () => {
      const state = runState();
      const budget = state.pageReaderBudget as InMemoryPageReaderOrgBudget;
      const giveWay = reader(async () => { throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true }); }, { estimateJobCostCents: () => 1, maxPagesPerJob: 1 });
      for (let index = 0; index < PAGE_READER_MAX_RELEASES_PER_ORG_DAY; index += 1) {
        await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), giveWay, ctx(state, { documentId: `doc-${index}`, orgDailyMaxCostCents: 1_000 } as never));
      }
      expect(await budget.committedCents("org-1")).toBe(0);
      const over = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), giveWay, ctx(state, { documentId: "doc-over", orgDailyMaxCostCents: 1_000 } as never));
      expect(over.released ?? 0).toBe(0);
      expect(await budget.committedCents("org-1")).toBe(1);
      const other = runState({ id: "run-2", orgId: "org-2" });
      other.pageReaderBudget = budget;
      expect((await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), giveWay, ctx(other))).released).toBe(1);
    });

    it("a warm-start (requireReady) give-way is released but never stops the document", async () => {
      const state = runState();
      let calls = 0;
      const provider = reader(async (job) => {
        calls += 1;
        if (calls === 1) throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true });
        return echo(job);
      }, { maxPagesPerJob: 1 });
      const pages = [{ pageNumber: 1, imagePath: await png("w1.png") }, { pageNumber: 2, imagePath: await png("w2.png") }];
      const use = { metric: "ocr-page-reader", logTag: "[test]", requireReady: true, onRead: vi.fn() };
      const summary = await readPageImagesWithProvider(pages, provider, ctx(state), use);
      expect(provider.read).toHaveBeenCalledTimes(2);
      expect(summary.released).toBe(1);
      expect(summary.replaced).toBe(1);
      expect(summary.skipped).toEqual({});
    });

    it("a capacity stop on one reader leaves another reader of the same document alone", async () => {
      const state = runState();
      await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), reader(async () => { throw capacityError({ [PAGE_READER_NO_COMPUTE_PROPERTY]: true }); }), ctx(state));
      const other = reader(echo, { id: "other-reader" });
      expect((await readPagesWithProvider(await outcomeWith([{ pageNumber: 2 }]), other, ctx(state))).replaced).toBe(1);
    });

    it("stops the document after a capacity failure even when the reader may have run compute", async () => {
      const state = runState();
      const provider = reader(async () => { throw capacityError({ pageReaderUsage: [{ provider: "x", model: "x", metric: "x", amount: 1, unit: "page", costCents: 1 }] }); }, { maxPagesPerJob: 1 });
      const summary = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }, { pageNumber: 2 }]), provider, ctx(state));
      expect(provider.read).toHaveBeenCalledTimes(1);
      expect(summary.skipped).toEqual({ "reader-capacity": 1 });
    });
  });

  it("parses the org daily provider-cost cap, refusing anything outside 0..10000000", () => {
    expect(ocrPageReaderOrgDailyMaxCostCents({})).toBe(2000);
    expect(ocrPageReaderOrgDailyMaxCostCents({ DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS: "0" })).toBe(0);
    expect(() => ocrPageReaderOrgDailyMaxCostCents({ DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS: "-1" })).toThrow();
    expect(() => ocrPageReaderOrgDailyMaxCostCents({ DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS: "20000000" })).toThrow();
  });

  it("rejects a job whose per-page token counts are implausible and clamps usage tokens to the job's pages", async () => {
    const state = runState();
    const huge = MAX_PAGE_READER_TOKENS_PER_PAGE + 1;
    const provider = reader(async (job) => ({
      results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown: "# x", inputTokens: huge })),
      usage: [{ provider: "vm", model: "x", metric: "m", amount: 1, unit: "page", costCents: 0.1, inputTokens: 1e12, outputTokens: 1e12 }],
    }));
    const outcome = await outcomeWith([{ pageNumber: 1 }]);
    const summary = await readPagesWithProvider(outcome, provider, ctx(state));
    expect(summary.failed).toEqual({ "invalid-response": 1 });
    expect(outcome.pages[0]!.text).toBe("recogniser 1");
    const event = readerEvents(state)[0]!;
    expect(event.inputTokens).toBe(MAX_PAGE_READER_TOKENS_PER_PAGE);
    expect(event.outputTokens).toBe(MAX_PAGE_READER_TOKENS_PER_PAGE);
  });

  it("strips NUL and other control characters from returned Markdown", async () => {
    const provider = reader(async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown: "a\u0000b\u001bc\td\ne" })), usage: [] }));
    const outcome = await outcomeWith([{ pageNumber: 1 }]);
    await readPagesWithProvider(outcome, provider, ctx(runState()));
    expect(outcome.pages[0]!.text).toBe("abc\td\ne");
  });

  it("never fails the document when the reader path itself throws; only an abort propagates", async () => {
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: reader(echo) } as never);
    const state = runState();
    vi.spyOn(state.usageLedger, "enqueue").mockImplementation(() => { throw new Error("ledger down"); });
    const outcome = await outcomeWith([{ pageNumber: 1 }]);
    const result = await readOcrPagesWithConfiguredReader(outcome, { state, documentId: "doc-1" }, { DOCSLURP_OCR_PAGE_READER: "escalation" });
    expect(result).toBeNull();
    expect(outcome.pages[0]!.text).toBe("recogniser 1");
  });

  it("propagates an abort", async () => {
    const abort = new AbortController();
    abort.abort(new Error("cancelled"));
    const provider = reader(echo);
    await expect(readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(runState(), { signal: abort.signal }))).rejects.toThrow(/cancelled/);
    expect(provider.read).not.toHaveBeenCalled();
  });
});

describe("ocrDocument with the page reader", () => {
  let source: string;
  beforeEach(async () => {
    source = path.join(scratch, "scan.pdf");
    await writeFile(source, "stored bytes, never decoded here");
  });

  const hostedReader = (): HostedOcrReader & { read: ReturnType<typeof vi.fn> } => ({
    read: vi.fn(async () => ({ text: "hosted text", model: "hosted-model", inputTokens: 1, outputTokens: 1, costCents: 0 })),
  });

  it("is off by default: no frames kept for it and no reader call", async () => {
    const provider = reader(echo);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: provider });
    const { runner, jobs } = fakeOcrRunner((job) => job.pages!.map((frame) => ({ frame, text: "low", meanConfidence: 0.3, image: true })));
    const result = await ocrDocument({ runner, state: runState(), documentId: "doc-1", source, kind: "pdf", pages: [1], stage: "s",
      env: { DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_SCRATCH_DIR: scratch } });
    expect(jobs[0]!.escalation).toBeNull();
    expect(provider.read).not.toHaveBeenCalled();
    expect(result.pageReader).toBeUndefined();
  });

  it("Fastest never runs the page reader or hosted escalation, whatever the OCR env says", async () => {
    const provider = reader(echo);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: provider });
    const { runner, jobs } = fakeOcrRunner((job) => job.pages!.map((frame) => ({ frame, text: "low", meanConfidence: 0.3, image: true })));
    const hosted = hostedReader();
    const state = runState({ pipeline: { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard" } });
    const result = await ocrDocument({ runner, state, documentId: "doc-1", source, kind: "pdf", pages: [1, 2], stage: "s", hostedReader: hosted,
      env: { DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_SCRATCH_DIR: scratch, DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_OCR_ESCALATION: "on" } });
    expect(jobs[0]!.escalation).toBeNull();
    expect(provider.read).not.toHaveBeenCalled();
    expect(hosted.read).not.toHaveBeenCalled();
    expect(state.usageLedger.snapshot().filter((event) => event.metric === "ingest-page-rich")).toEqual([]);
    expect(result.pages.map((page) => page.text)).toEqual(["low", "low"]);
  });

  describe("Auto image frames", () => {
    afterEach(resetPageReaderWarmForTest);
    const env = { DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_AUTO_IMAGE_PAGE_READER: "on",
      DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: "reader", DOCSLURP_OCR_ESCALATION: "on" };
    const pipeline = { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard" };
    const table = '<table><thead><tr><th colspan="2">MVIDIA</th></tr></thead><tbody><tr><td>GPU</td><td>12</td></tr></tbody></table>';
    const math = "# MVIDIA shipment\n\n$$12 \\times 4 = 48$$";
    async function image(mimeType: string, overrides: NodeJS.ProcessEnv = {}, run = {}, providerOptions: Partial<PageImageReaderProvider> = {}, confidentOcr = false) {
      const state = runState({ pipeline, ...run });
      const hosted = hostedReader();
      const general = reader(echo);
      const scan = reader(async (job) => ({
        results: job.pages.map((page, i) => ({ key: page.key, status: "read" as const, markdown: i ? math : table + "\n\n" + math })), usage: [],
      }), { id: "scan-reader", hostCountry: "US", operatorCountry: "US", estimateJobCostCents: () => 0.1, ...providerOptions });
      registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "readers", pageImageReader: general, autoScanPageImageReader: scan });
      const { runner, jobs } = fakeOcrRunner((job) => (mimeType === "image/tiff" ? [1, 2] : [1]).map((frame) => ({
        frame, text: confidentOcr ? "MVIDIA GPU packing list ".repeat(20) : "MVIDIA GPU 12",
        image: !!job.escalation, meanConfidence: confidentOcr ? 0.97 : 0.1,
      })));
      const result = await ocrDocument({ runner, state, documentId: "doc-1", source, kind: "image", mimeType, stage: "extract-markdown",
        hostedReader: hosted, env: { ...env, DOCSLURP_OCR_SCRATCH_DIR: scratch, ...overrides } });
      expect(hosted.read).not.toHaveBeenCalled();
      expect(general.read).not.toHaveBeenCalled();
      return { result, jobs, scan, state };
    }

    it.each(["image/png", "image/jpeg", "image/webp", "image/tiff"])("keeps table spans and display math from the VM frames of %s", async (mime) => {
      const { result, scan, state } = await image(mime, {}, {}, {}, true);
      const n = mime === "image/tiff" ? 2 : 1;
      expect(scan.read).toHaveBeenCalledOnce();
      expect(scan.read.mock.calls[0]![0].pages.map((page: { imagePath: string }) => path.basename(page.imagePath)))
        .toEqual(["frame-0001.png", "frame-0002.png"].slice(0, n));
      expect(result.pages[0]!.text).toContain('colspan="2"');
      expect(result.pages[0]!.text).toContain(math);
      if (n === 2) expect(result.pages[1]!.text).toBe(math);
      expect(result.pageReader).toMatchObject({ replaced: n, provider: "scan-reader" });
      expect(state.usageLedger.snapshot().filter(e => e.metric === "ingest-page-ocr")).toHaveLength(n);
      expect(state.usageLedger.snapshot().some(e => e.metric === "ingest-page-rich")).toBe(false);
    });

    async function oversizedFrame(scenario: "warm-off" | "ready" | "cold" | "dense" | "storage" | "replay" | "ok" | "large" | "failed" | "wrong-source" | "truncated" | "multi" | "budget" | "declined") {
      const state = runState({ pipeline });
      const scan = reader(scenario === "declined" ? async job => ({
        results: job.pages.map(p => ({ key: p.key, status: "failed" as const, reason: "capacity" })), usage: [],
      }) : echo, { hostCountry: "US", operatorCountry: "US", estimateJobCostCents: () => 0.1,
        ...(["cold", "warm-off", "ready"].includes(scenario) ? {
          warm: { minPages: 2, start: vi.fn(), status: () => scenario === "ready" ? { state: "ready" as const } : { state: "none" as const } },
        } : {}) });
      registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "scan", autoScanPageImageReader: scan });
      const { runner, jobs } = fakeOcrRunner(job => (scenario === "multi" ? [1, 2] : [1]).map(frame => ({
        frame, image: true, text: job.maxLongEdge === 2000 ? "original" : "smaller",
      })));
      const first = runner.run.getMockImplementation()!;
      runner.run.mockImplementation(async plan => {
        const job = plan.sandboxedOcr!;
        const small = job.maxLongEdge < 2000;
        if (small && scenario === "failed") throw new Error("VM unavailable");
        const reply = await first(plan);
        const raw = JSON.parse(await readFile(job.output, "utf8"));
        for (const frame of raw.frames) {
          frame.width = job.maxLongEdge;
          frame.height = Math.floor(frame.width / 2);
          frame.sourceWidth = small && scenario === "wrong-source" ? 2500 : 2400;
          frame.sourceHeight = 1200;
          const payload = small && scenario !== "large" ? 0 : (scenario === "dense" ? 4 : 2) * scan.maxImageBytes;
          await writeFile(path.join(job.imageDir, frame.image), Buffer.concat([pngHeader(frame.width, frame.height), Buffer.alloc(payload)]));
        }
        raw.truncatedFrames = small && scenario === "truncated";
        await writeFile(job.output, JSON.stringify(raw));
        return reply;
      });
      const objects = new Map<string, Buffer>();
      const checkpointStorage = {
        getBytes: async (key: string) => {
          const bytes = objects.get(key);
          if (!bytes) throw Object.assign(new Error("absent"), { name: "NoSuchKey" });
          return bytes;
        },
        putBytes: async (key: string, bytes: Uint8Array) => { if (scenario === "storage" && objects.has(key)) throw new Error("store unavailable");
          objects.set(key, Buffer.from(bytes)); },
        deleteKeys: async (keys: string[]) => { keys.forEach(key => objects.delete(key)); },
      };
      const input = { runner, state, documentId: "doc-1", source, kind: "image" as const, stage: "extract-markdown",
        ...(scenario === "replay" || scenario === "storage" ? { checkpointStorage } : {}),
        env: { ...env, DOCSLURP_OCR_SCRATCH_DIR: scratch,
          ...(scenario === "warm-off" ? { DOCSLURP_PAGE_READER_WARM_MIN_PAGES: "off" } : {}),
          DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS: scenario === "budget" ? "0" : "500" } };
      const result = await ocrDocument(input);
      if (scenario === "replay") {
        const replay = await ocrDocument({ ...input, state: runState({ pipeline }) });
        expect(replay.pageReader?.replaced).toBe(1);
      }
      expect(runner.localOcrRead).not.toHaveBeenCalled();
      return { state, result, jobs, scan, runner };
    }

    it("fits an oversized frame once in the VM and charges the original page once", async () => {
      const { state, result, jobs, scan } = await oversizedFrame("ok");
      expect(jobs.map(j => j.maxLongEdge)).toEqual([2000, 1272]);
      expect(jobs[1]).toMatchObject({ kind: "image", input: source, maxFrames: 1 });
      expect(scan.read).toHaveBeenCalledOnce();
      expect(result.pages[0]).toMatchObject({ text: "# Read frame-0001.png", sourceWidth: 2400, sourceHeight: 1200 });
      expect(result.pageReader).toMatchObject({ attempted: 1, replaced: 1 });
      const events = state.usageLedger.snapshot();
      expect(events.filter(e => e.metric === "ingest-page-ocr")).toHaveLength(1);
      expect(events.filter(e => e.metric === "ocr-compute")).toHaveLength(2);
      expect(events.some(e => e.metric === "ingest-page-rich")).toBe(false);
      for (const job of jobs) await expect(readFile(job.output)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it.each(["warm-off", "ready"] as const)("allows the resize under the effective reader policy (%s)", async scenario => {
      const { jobs, result, scan } = await oversizedFrame(scenario);
      expect(jobs).toHaveLength(2);
      expect(result.pageReader?.replaced).toBe(1);
      expect(scan.warm!.start).not.toHaveBeenCalled();
    });

    it("keeps the smaller PNG for a publication retry without repeating either VM pass", async () => {
      const { jobs, scan } = await oversizedFrame("replay");
      expect(jobs).toHaveLength(2);
      expect(scan.read).toHaveBeenCalledTimes(2);
    });

    it.each(["dense", "cold", "storage", "large", "failed", "wrong-source", "truncated", "multi", "budget", "declined"] as const)(
      "preserves the first OCR read and never loops when resize is %s", async scenario => {
        const { result, scan, runner } = await oversizedFrame(scenario);
        expect(result.pages[0]!.text).toBe("original");
        expect(runner.run).toHaveBeenCalledTimes(["multi", "budget", "cold", "dense"].includes(scenario) ? 1 : 2);
        expect(scan.read).toHaveBeenCalledTimes(scenario === "declined" ? 1 : 0);
      },
    );

    it("uses the general reader without a dedicated scan reader and bills only one OCR page per frame", async () => {
      const state = runState({ pipeline });
      const general = reader(echo, { hostCountry: "US", operatorCountry: "US", estimateJobCostCents: () => 0.1 });
      registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "general", pageImageReader: general });
      const { runner } = fakeOcrRunner(() => [1, 2].map(frame => ({ frame, text: "MVIDIA GPU 12", image: true })));
      const result = await ocrDocument({ runner, state, documentId: "doc-1", source, kind: "image", mimeType: "image/tiff",
        stage: "extract-markdown", env: { ...env, DOCSLURP_OCR_SCRATCH_DIR: scratch } });
      expect(result.pageReader).toMatchObject({ provider: general.id, replaced: 2 });
      const events = state.usageLedger.snapshot();
      expect(events.filter(e => e.metric === "ingest-page-ocr").map(e => e.id)).toEqual(["ocr:run-1:doc-1:1", "ocr:run-1:doc-1:2"]);
      expect(events.some(e => e.metric === "ingest-page-rich")).toBe(false);
    });

    it("does not start a reader for a multi-frame TIFF over the one remaining page budget", async () => {
      const start = vi.fn(() => ({ state: "booting" as const }));
      const { result, scan, state } = await image("image/tiff", { DOCSLURP_OCR_PAGE_READER_MAX_PAGES: "1" }, {}, {
        warm: { minPages: 2, start, status: () => ({ state: "none" }) },
      });
      expect(start).not.toHaveBeenCalled();
      expect(scan.read).not.toHaveBeenCalled();
      expect(pageReaderPagesRemaining(state.usageLedger, "doc-1", 1)).toBe(1);
      expect(pageReaderWarmSnapshot({ orgId: "org-1", runId: "run-1" })).toMatchObject({ demand: 1, reserved: false });
      expect(result.pages.map(p => p.text)).toEqual(["MVIDIA GPU 12", "MVIDIA GPU 12"]);
    });

    it("excludes frames over the provider byte and edge limits from warm demand", async () => {
      const start = vi.fn(() => ({ state: "booting" as const }));
      const scan = reader(echo, { hostCountry: "US", operatorCountry: "US", estimateJobCostCents: () => 0.1,
        maxLongEdgePx: 1024, warm: { minPages: 2, start, status: () => ({ state: "none" }) } });
      registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "scan", autoScanPageImageReader: scan });
      const outcome = await outcomeWith([{ pageNumber: 1 }, { pageNumber: 2 }, { pageNumber: 3 }]);
      outcome.pages[0]!.image = { imagePath: await png("wide.png", 1025), width: 1025, height: 50 };
      await writeFile(outcome.pages[1]!.image!.imagePath, Buffer.concat([pngHeader(100, 50), Buffer.alloc(scan.maxImageBytes)]));
      const result = await readOcrPagesWithConfiguredReader(outcome, { state: runState({ pipeline }), documentId: "doc-1", autoImage: true }, env);
      expect(start).not.toHaveBeenCalled();
      expect(result?.skipped).toEqual({ "image-refused": 2, "reader-below-threshold": 1 });
      expect(pageReaderWarmSnapshot({ orgId: "org-1", runId: "run-1" })).toMatchObject({ demand: 1, reserved: false });
    });

    it("keeps OCR for the region reader when tables are set aside", async () => {
      const { result, scan } = await image("image/png", { DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: "ocr" });
      expect(scan.read.mock.calls[0]![0].declineTables).toBe(true);
      expect(result.pages[0]!.text).toBe("MVIDIA GPU 12");
    });

    it.each([
      ["PDF opt-in alone", { DOCSLURP_AUTO_IMAGE_PAGE_READER: undefined, DOCSLURP_AUTO_SCAN_PAGE_READER: "on" }, {}, {}],
      ["another organization", { DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }, {}, {}],
      ["strict privacy", {}, { pipeline: { ...pipeline, privacyMode: "strict-privacy" } }, {}],
      ["a capped run with the capped-run switch off", { DOCSLURP_AUTO_READER_COST_CAPPED_RUNS: "off" }, { pipeline: { ...pipeline, maxCostCents: 10 } }, {}],
      ["an unknown region", {}, {}, { operatorCountry: undefined }],
    ] as const)("does not retain frames or send a read for %s", async (_label, flags, run, provider) => {
      const { jobs, scan, result } = await image("image/png", flags, run, provider);
      expect(jobs[0]!.escalation).toBeNull();
      expect(scan.read).not.toHaveBeenCalled();
      expect(result.pages[0]!.text).toBe("MVIDIA GPU 12");
    });

    it("refuses invalid image reader configuration at startup", () => {
      expect(() => assertOcrPageReaderConfiguration({ ...env, DOCSLURP_AUTO_IMAGE_PAGE_READER: "yes" }, "vm")).toThrow(/must be on or off/);
      expect(() => assertOcrPageReaderConfiguration(env, "local")).toThrow(/needs VM OCR/);
      expect(() => assertOcrPageReaderConfiguration({ ...env, DOCSLURP_OCR_PAGE_READER: "off" }, "vm")).toThrow(/PAGE_READER=all/);
    });

    it("keeps each frame's OCR when the daily budget is exhausted", async () => {
      const { result, scan } = await image("image/tiff", { DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS: "0" });
      expect(scan.read).not.toHaveBeenCalled();
      expect(result.pages.map(p => p.text)).toEqual(["MVIDIA GPU 12", "MVIDIA GPU 12"]);
    });

    it("keeps OCR without a positive cost estimate", async () => {
      const { result, scan } = await image("image/png", {}, {}, { estimateJobCostCents: () => 0 });
      expect(scan.read).not.toHaveBeenCalled();
      expect(result.pageReader?.skipped).toEqual({ "no-cost-estimate": 1 });
      expect(result.pages[0]!.text).toBe("MVIDIA GPU 12");
    });
  });

  it("escalation mode reads the candidates first; the hosted reader only gets what it did not replace", async () => {
    const provider = reader(async (job) => ({
      // Reads the first page sent, fails the second.
      results: [{ key: job.pages[0]!.key, status: "read", markdown: "reader text" }, { key: job.pages[1]!.key, status: "failed", reason: "capacity" }],
      usage: [],
    }));
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: provider });
    const { runner, jobs } = fakeOcrRunner(() => [
      { frame: 1, text: "low one", meanConfidence: 0.3, image: true },
      { frame: 2, text: "low two", meanConfidence: 0.3, image: true },
      { frame: 3, text: "good", meanConfidence: 0.99 },
    ]);
    const hosted = hostedReader();
    const result = await ocrDocument({ runner, state: runState(), documentId: "doc-1", source, kind: "pdf", pages: [1, 2, 3], stage: "s", hostedReader: hosted,
      env: { DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_SCRATCH_DIR: scratch, DOCSLURP_OCR_PAGE_READER: "escalation", DOCSLURP_OCR_ESCALATION: "on" } });
    expect(jobs[0]!.escalation).toEqual({ belowConfidence: 0.8, recognisers: ["arabic", "devanagari"] });
    expect(result.pages.map((page) => [page.pageNumber, page.text, page.reader])).toEqual([
      [1, "reader text", "page-reader:test-page-reader"],
      [2, "hosted text", "escalated:hosted-model"],
      [3, "good", "multi"],
    ]);
    expect(hosted.read).toHaveBeenCalledTimes(1);
    expect(hosted.read.mock.calls[0]![0]).toMatchObject({ pageNumber: 2 });
    expect(result.pageReader).toMatchObject({ mode: "escalation", attempted: 2, replaced: 1, failed: { capacity: 1 } });
  });

  it("still rebuilds tables of pages the reader replaced when a later step in the reader path throws", async () => {
    const provider = reader(async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown: "<table><tr><td>a</td></tr></table>" })), usage: [] }));
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: provider });
    const { runner } = fakeOcrRunner(() => [{ frame: 1, text: "low", meanConfidence: 0.3, image: true }]);
    const state = runState();
    // The reader's own charge (made after its text is applied) throws; the recogniser's charges go through.
    const original = state.usageLedger.chargeOcrPage.bind(state.usageLedger);
    vi.spyOn(state.usageLedger, "chargeOcrPage").mockImplementation((charge) => {
      if (charge.readBy === "ocr-page-reader") throw new Error("ledger down");
      return original(charge);
    });
    const tables = await import("../../pipeline/vision-tables-vm.js");
    const sanitize = vi.spyOn(tables, "sanitizeVisionPageTables");
    const result = await ocrDocument({ runner, state, documentId: "doc-1", source, kind: "pdf", pages: [1], stage: "s",
      env: { DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_SCRATCH_DIR: scratch, DOCSLURP_OCR_PAGE_READER: "escalation" } });
    expect(result.pageReader).toBeUndefined();
    expect(result.pages[0]!.reader).toBe("page-reader:test-page-reader");
    expect(sanitize).toHaveBeenCalledTimes(1);
  });

  it("keeps candidate frames for the reader even when hosted escalation is off, and never calls the hosted reader", async () => {
    const provider = reader(echo);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: provider });
    const { runner, jobs } = fakeOcrRunner(() => [{ frame: 1, text: "low", meanConfidence: 0.3, image: true }]);
    const hosted = hostedReader();
    const result = await ocrDocument({ runner, state: runState(), documentId: "doc-1", source, kind: "pdf", pages: [1], stage: "s", hostedReader: hosted,
      env: { DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_SCRATCH_DIR: scratch, DOCSLURP_OCR_PAGE_READER: "escalation" } });
    expect(jobs[0]!.escalation).not.toBeNull();
    expect(provider.read).toHaveBeenCalledTimes(1);
    expect(hosted.read).not.toHaveBeenCalled();
    expect(result.pages[0]).toMatchObject({ text: "# Read frame-0001.png", reader: "page-reader:test-page-reader" });
    expect(result.escalation).toBeNull();
  });

  it("all mode asks the boundary for a PNG of every frame and reads every page", async () => {
    const provider = reader(echo);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader-plugin", pageImageReader: provider });
    const { runner, jobs } = fakeOcrRunner((job) => job.pages!.map((frame) => ({ frame, text: `good ${frame}`, meanConfidence: 0.99, image: true })));
    const hosted = hostedReader();
    const result = await ocrDocument({ runner, state: runState(), documentId: "doc-1", source, kind: "pdf", pages: [1, 2], stage: "s", hostedReader: hosted,
      env: { DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_SCRATCH_DIR: scratch, DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_OCR_ESCALATION: "on" } });
    expect(jobs[0]!.escalation!.belowConfidence).toBe(1);
    expect(jobs[0]!.escalation!.recognisers).toEqual(expect.arrayContaining([...jobs[0]!.recognisers, "arabic", "devanagari"]));
    expect((provider.read.mock.calls[0]![0] as PageImageReadJob).pages).toHaveLength(2);
    expect(result.pages.map((page) => page.reader)).toEqual(["page-reader:test-page-reader", "page-reader:test-page-reader"]);
    // Confident pages were never hosted escalation candidates.
    expect(hosted.read).not.toHaveBeenCalled();
  });
});

describe("privacy mode (design Q14): only a registered private reader reads restricted projects", () => {
  const privateEndpoint = {
    alias: "reader1",
    baseUrl: "https://reader1.example.com/v1",
    auth: { tokenEnv: "TEST_PRIVATE_READER1_TOKEN" },
    models: [{ id: "example/page-reader", capability: "vision" }],
    attestation: { tenancy: "single-tenant", hostProvider: "example", region: "us-east", note: "test" },
    pricing: { usdPerHour: 1 },
  };
  const registered = { modelUri: "llm://private/reader1/example/page-reader", capability: "vision" as const };
  afterEach(() => setPrivateModelEndpointRegistryForTests(undefined));

  it("the helper fails closed for restricted modes and passes standard", () => {
    setPrivateModelEndpointRegistryForTests([privateEndpoint]);
    const plain = reader(echo);
    expect(pageReaderAllowedForPrivacy(plain, "standard")).toBe(true);
    expect(pageReaderAllowedForPrivacy(plain, undefined)).toBe(true);
    for (const mode of ["local-only", "strict-privacy", "unknown"]) {
      expect(pageReaderAllowedForPrivacy(plain, mode)).toBe(false);
      expect(pageReaderAllowedForPrivacy(reader(echo, { privateRoute: { modelUri: "llm://private/other/example/page-reader", capability: "vision" } }), mode)).toBe(false);
      expect(pageReaderAllowedForPrivacy(reader(echo, { privateRoute: { modelUri: "https://reader1.example.com/v1", capability: "vision" } }), mode)).toBe(false);
      expect(pageReaderAllowedForPrivacy(reader(echo, { privateRoute: { ...registered, capability: "text" } }), mode)).toBe(false);
      expect(pageReaderAllowedForPrivacy(reader(echo, { privateRoute: registered }), mode === "unknown" ? "local-only" : mode)).toBe(true);
    }
    setPrivateModelEndpointRegistryForTests([]);
    expect(pageReaderAllowedForPrivacy(reader(echo, { privateRoute: registered }), "strict-privacy")).toBe(false);
  });

  it.each(["local-only", "strict-privacy"])("%s: an undeclared reader is sent no pages and the recogniser text stands", async (privacyMode) => {
    const provider = reader(echo);
    const state = runState({ pipeline: { quality: "auto", ladder: { maxRung: "intelligent" }, privacyMode } });
    const outcome = await outcomeWith([{ pageNumber: 1, escalate: true }, { pageNumber: 2, escalate: true }]);
    const summary = await readPagesWithProvider(outcome, provider, ctx(state, { mode: "all" }));
    expect(provider.read).not.toHaveBeenCalled();
    expect(summary.skipped.privacy).toBe(2);
    expect(outcome.pages.map((page) => page.text)).toEqual(["recogniser 1", "recogniser 2"]);
    expect(outcome.pages.every((page) => page.escalation)).toBe(true);
    expect(readerEvents(state)).toEqual([]);
  });

  it("a run without a known pipeline is treated as restricted", async () => {
    const provider = reader(echo);
    const state = runState();
    (state.run as { pipeline?: unknown }).pipeline = undefined;
    const summary = await readPagesWithProvider(await outcomeWith([{ pageNumber: 1 }]), provider, ctx(state, { mode: "all" }));
    expect(provider.read).not.toHaveBeenCalled();
    expect(summary.skipped.privacy).toBe(1);
  });

  it("the configured OCR entry point refuses before any warm gate or VM start", async () => {
    const warmStart = vi.fn();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "privacy-reader", pageImageReader: reader(echo, { warm: { start: warmStart, status: vi.fn(() => "cold") } as never }) });
    const state = runState({ pipeline: { quality: "auto", ladder: { maxRung: "intelligent" }, privacyMode: "strict-privacy" } });
    const result = await readOcrPagesWithConfiguredReader(await outcomeWith([{ pageNumber: 1, escalate: true }]), { state, documentId: "doc-1" }, { DOCSLURP_OCR_PAGE_READER: "all" });
    expect(result).toBeNull();
    expect(warmStart).not.toHaveBeenCalled();
  });

  it("a registered private reader reads restricted projects", async () => {
    setPrivateModelEndpointRegistryForTests([privateEndpoint]);
    const provider = reader(echo, { privateRoute: registered });
    const state = runState({ pipeline: { quality: "auto", ladder: { maxRung: "intelligent" }, privacyMode: "local-only" } });
    const outcome = await outcomeWith([{ pageNumber: 1 }]);
    const summary = await readPagesWithProvider(outcome, provider, ctx(state, { mode: "all" }));
    expect(provider.read).toHaveBeenCalledTimes(1);
    expect(summary.replaced).toBe(1);
  });
});
