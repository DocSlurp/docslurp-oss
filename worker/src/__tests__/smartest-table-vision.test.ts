import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLadderLimits, defaultPipelineFeatures, normalizePipelineFeatures, type AdaptivePageRoutingEntry } from "@docslurp/shared";

import type { Config } from "../config.js";
import type { Document } from "../models.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import {
  DEFAULT_SMARTEST_TABLE_VISION_MAX_PAGES, readSmartestTableVision, smartestTablePageReads, smartestTableVisionAllowed, smartestTableVisionMaxPages,
} from "../lib/table-page-reader.js";
import { VISION_ROUTING_VERSION_SLOT } from "../lib/vision-routing-v2.js";
import { buildAdaptiveRoutingDecisionSurface, classifyAdaptivePage, readsAsIndex, summarizeRoutingDecisions, TEXT_LAYER_INDEX_SIGNAL, TEXT_LAYER_TABLE_SIGNAL, TEXT_LAYER_TABLES_TRUSTED_SIGNAL, UNKNOWN_GRID_TABLE_SIGNAL } from "../stages/classify-route.js";
import { withTableTrust } from "../lib/page-evidence-doppler.js";
import { parsePageLayoutFacts, type PageLayoutFacts } from "../lib/page-layout-facts.js";
import { VisionExtractStage, type LegacyPageHints, type VisionPageOutput } from "../stages/vision-extract.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const SCAN = "ocr-authorized:no-native-text";

/** A triage entry: a born-digital table page, a grids-unknown table route, plain text, or a scan. */
function page(pageNumber: number, kind: "table" | "grids-unknown" | "text" | "scan" | "region"): AdaptivePageRoutingEntry {
  const base = { pageNumber, confidence: 0.8, textDensityScore: kind === "scan" ? 0 : 0.5, extractorHint: "cheap-text" as const, specializedContent: [] };
  const unread = { authorized: false, confidence: 0.9, signals: [] };
  if (kind === "scan") return { ...base, signals: [], route: "handwriting-or-degraded", ocrDecision: { authorized: true, confidence: 0.9, signals: [SCAN] } };
  if (kind === "text") return { ...base, signals: ["dense-prose"], route: "straightforward-text", ocrDecision: unread };
  if (kind === "grids-unknown") return { ...base, signals: ["grids-unknown"], route: "table-heavy", ocrDecision: unread };
  if (kind === "region") {
    return { ...base, signals: ["table-region"], route: "straightforward-text", ocrDecision: unread,
      mixedRasterRegion: { bbox: { x: 144, y: 134, width: 322, height: 112 }, widthPt: 612, heightPt: 792, kind: "table", source: "raster" } };
  }
  return { ...base, signals: ["table-markers"], route: "table-heavy", ocrDecision: unread };
}

function pdf(pageCount: number): Document {
  return { id: "doc-1", userId: "user-1", filename: "doc-1.pdf", mimeType: "application/pdf", pageCount, sourceKey: "doc-1.pdf" } as Document;
}

function runState(document: Document, pipeline: Record<string, unknown> = {}): WorkflowState {
  const state = WorkflowState.create({
    id: "run-1", orgId: "org-1", projectId: "proj-1", userId: "user-1", spentCents: 0, storagePrefix: "user-1/run-1",
    pipeline: applyLadderLimits({ ...defaultPipelineFeatures, ladder: { maxRung: "intelligent" }, privacyMode: "standard", ...pipeline } as typeof defaultPipelineFeatures),
  } as never, [document]);
  state.usageLedger.runId = "run-1";
  // Evidence routing (v3), as every run started since the cutover.
  state.artifactLedger.record(VISION_ROUTING_VERSION_SLOT, "v3");
  return state;
}

type Needs = { needed: boolean; selectedPages: number[]; reason: string; hints: LegacyPageHints; regions?: ReadonlyMap<number, unknown> };

function stageFor(triage: AdaptivePageRoutingEntry[]) {
  const stage = new VisionExtractStage({} as CommandRunner, {} as ArtifactStore, {} as Config, {} as never);
  const internals = stage as unknown as {
    checkNeedsVision: (document: Document, pageCount: number, state: WorkflowState) => Promise<Needs>;
    loadAdaptiveRouting: (...args: unknown[]) => Promise<unknown>;
    loadRoutedExecution: (...args: unknown[]) => Promise<unknown>;
    visionAllowed: (...args: unknown[]) => Promise<boolean>;
  };
  vi.spyOn(internals, "loadAdaptiveRouting").mockResolvedValue({
    status: "ready", documentComplexity: "mixed", visionPolicy: "aggressive", dominantRoutes: [], pages: triage,
  });
  vi.spyOn(internals, "loadRoutedExecution").mockResolvedValue(null);
  vi.spyOn(internals, "visionAllowed").mockResolvedValue(true);
  return { stage, internals };
}

/** 1 born-digital table page, 2 plain text, 3 a scan, 4 a table route only because its grids are unknown. */
const PAGES = [page(1, "table"), page(2, "text"), page(3, "scan"), page(4, "grids-unknown")];

describe("Smartest reads every table page whole", () => {
  it("selects a born-digital table page for a whole-page read with tablePage: true; other pages are unchanged", async () => {
    const document = pdf(4);
    const { stage, internals } = stageFor(PAGES);
    const state = runState(document);
    const result = await internals.checkNeedsVision(document, 4, state);
    expect(result).toMatchObject({ needed: true, selectedPages: [3, 1] });
    const tasks = await stage.planPageTasks(state);
    expect(tasks.map((task) => task.pageNumber)).toEqual([1, 3]);
    // The table page goes to the table page reader and keeps its text layer if the read gives nothing.
    expect(tasks.find((task) => task.pageNumber === 1)).toMatchObject({ tablePage: true, fallbackText: true });
    expect(tasks.find((task) => task.pageNumber === 3)?.tablePage).toBeUndefined();
    const perf = state.pendingPerformance.find((entry) => entry.metric === "vision-text-density-score");
    expect(perf?.metadata).toMatchObject({ tablePageReads: 1 });
  });

  it("a document whose only read is a table page is read for that reason", async () => {
    const document = pdf(2);
    const result = await stageFor([page(1, "text"), page(2, "table")]).internals.checkNeedsVision(document, 2, runState(document));
    expect(result).toMatchObject({ needed: true, selectedPages: [2], reason: "table-page" });
  });

  it("a document without table pages is unchanged", async () => {
    const document = pdf(2);
    const result = await stageFor([page(1, "text"), page(2, "grids-unknown")]).internals.checkNeedsVision(document, 2, runState(document));
    expect(result).toMatchObject({ needed: false, selectedPages: [] });
  });

  it.each([
    ["Fastest", { ladder: { maxRung: "ocr" } }],
    ["Fastest with Read scans off", { ladder: { maxRung: "fast" } }],
    ["Auto with a share cap", { ladder: { maxRung: "intelligent", maxEscalationShare: { aboveFast: 0.5 } } }],
  ])("%s adds no table page read", async (_label, pipeline) => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const document = pdf(4);
    const state = runState(document, pipeline);
    const result = await stageFor(PAGES).internals.checkNeedsVision(document, 4, state);
    expect(result.selectedPages).not.toContain(1);
    expect(smartestTableVisionAllowed(state.run.pipeline)).toBe(false);
  });

  it("Fast (quality fast) adds no table page read", () => {
    expect(smartestTableVisionAllowed(normalizePipelineFeatures({ quality: "fast", visionFallback: true }))).toBe(false);
  });

  it("DOCSLURP_SMARTEST_TABLE_VISION=off reads only the pages evidence authorized", async () => {
    vi.stubEnv("DOCSLURP_SMARTEST_TABLE_VISION", "off");
    const document = pdf(4);
    const result = await stageFor(PAGES).internals.checkNeedsVision(document, 4, runState(document));
    expect(result.selectedPages).toEqual([3]);
  });

  it("respects the per-document cap, in page order", async () => {
    vi.stubEnv("DOCSLURP_SMARTEST_TABLE_VISION_MAX_PAGES", "2");
    const document = pdf(5);
    const triage = [page(1, "table"), page(2, "table"), page(3, "scan"), page(4, "table"), page(5, "table")];
    const result = await stageFor(triage).internals.checkNeedsVision(document, 5, runState(document));
    expect(result.selectedPages).toEqual([3, 1, 2]);
    vi.stubEnv("DOCSLURP_SMARTEST_TABLE_VISION_MAX_PAGES", "0");
    expect((await stageFor(triage).internals.checkNeedsVision(document, 5, runState(document))).selectedPages).toEqual([3]);
  });

  it("a table region page is read whole once, never also as a region", async () => {
    const document = pdf(2);
    const result = await stageFor([page(1, "region"), page(2, "text")]).internals.checkNeedsVision(document, 2, runState(document));
    expect(result.selectedPages).toEqual([1]);
    expect(result.regions?.has(1) ?? false).toBe(false);
    expect(result.hints.tablePages?.has(1)).toBe(true);
    // With the switch off the page keeps its region read.
    vi.stubEnv("DOCSLURP_SMARTEST_TABLE_VISION", "off");
    const off = await stageFor([page(1, "region"), page(2, "text")]).internals.checkNeedsVision(document, 2, runState(document));
    expect(off.regions?.has(1)).toBe(true);
  });
});

describe("the settings and the pure selection", () => {
  it("reads the switch and the cap", () => {
    expect(readSmartestTableVision({})).toBe(true);
    expect(readSmartestTableVision({ DOCSLURP_SMARTEST_TABLE_VISION: "OFF" })).toBe(false);
    expect(readSmartestTableVision({ DOCSLURP_SMARTEST_TABLE_VISION: "bogus" })).toBe(true);
    expect(smartestTableVisionMaxPages({})).toBe(DEFAULT_SMARTEST_TABLE_VISION_MAX_PAGES);
    expect(smartestTableVisionMaxPages({ DOCSLURP_SMARTEST_TABLE_VISION_MAX_PAGES: "7" })).toBe(7);
    expect(smartestTableVisionMaxPages({ DOCSLURP_SMARTEST_TABLE_VISION_MAX_PAGES: "-1" })).toBe(DEFAULT_SMARTEST_TABLE_VISION_MAX_PAGES);
    expect(smartestTableVisionMaxPages({ DOCSLURP_SMARTEST_TABLE_VISION_MAX_PAGES: "99999999" })).toBe(20_000);
  });

  it("skips authorized, excluded, grids-unknown and out-of-range pages", () => {
    const pages = [page(1, "table"), page(2, "scan"), page(3, "grids-unknown"), page(4, "table"), page(9, "table")];
    expect(smartestTablePageReads(pages, { exclude: new Set([4]), pageCount: 8 })).toEqual([1]);
  });

  it("reads an unknown-grid page whose own evidence holds a table, unless DOCSLURP_UNKNOWN_GRID_TABLE_PAGES is off", () => {
    const withTables = { ...page(3, "grids-unknown"), signals: ["grids-unknown", UNKNOWN_GRID_TABLE_SIGNAL] };
    const pages = [page(1, "table"), page(2, "grids-unknown"), withTables];
    expect(smartestTablePageReads(pages, { env: {} })).toEqual([1, 3]);
    expect(smartestTablePageReads(pages, { env: { DOCSLURP_UNKNOWN_GRID_TABLE_PAGES: "off" } })).toEqual([1]);
  });

  it("reads a page whose extracted text holds a table that routing did not mark, unless DOCSLURP_SMARTEST_TEXT_TABLE_PAGES is off", () => {
    const textTable = { ...page(2, "text"), signals: ["dense-prose", TEXT_LAYER_TABLE_SIGNAL] };
    const pages = [page(1, "table"), textTable, page(3, "text")];
    expect(smartestTablePageReads(pages, { env: {} })).toEqual([1, 2]);
    expect(smartestTablePageReads(pages, { env: { DOCSLURP_SMARTEST_TEXT_TABLE_PAGES: "off" } })).toEqual([1]);
    expect(smartestTablePageReads(pages, { env: { DOCSLURP_SMARTEST_TEXT_TABLE_PAGES: "bogus" } })).toEqual([1, 2]);
  });

  it("routing marks a prose-led page carrying a pipe or HTML table with the text-layer-table signal, and plain prose without it", () => {
    const prose = "Management discussed results for the quarter in detail. ".repeat(30);
    const pipe = `${prose}\n\n| Item | 2025 | 2024 |\n| --- | --- | --- |\n| Revenue | 591 | 540 |\n| Cost | 178 | 160 |\n`;
    const html = `${prose}\n\n<table>\n<tr><td>Revenue</td><td>591</td></tr>\n<tr><td>Cost</td><td>178</td></tr>\n</table>\n`;
    const surface = buildAdaptiveRoutingDecisionSurface({
      documentId: "d", filename: "d.pdf", text: [prose, pipe, html].join("\f"), pageCount: 3,
      evidence: { source: "canonical-document", artifactUri: "s3://b/c.json" },
      pageImageEvidence: new Map([1, 2, 3].map((n) => [n, { pageNumber: n, wordCount: 120, imageCount: 0, imageCoverage: 0, largestImageCoverage: 0 }])), routingV2: true,
    });
    if (surface.status !== "ready") throw new Error("not ready");
    expect(surface.pages.map((p) => p.signals.includes(TEXT_LAYER_TABLE_SIGNAL))).toEqual([false, true, true]);
  });

  it("keeps the text layer of a table Doppler states it is confident in, and reads an index page", () => {
    const trusted = { ...page(2, "text"), signals: [TEXT_LAYER_TABLE_SIGNAL, TEXT_LAYER_TABLES_TRUSTED_SIGNAL] };
    const index = { ...page(3, "text"), signals: [TEXT_LAYER_INDEX_SIGNAL] };
    const pages = [page(1, "table"), trusted, index, page(4, "text")];
    expect(smartestTablePageReads(pages, { env: {} })).toEqual([1, 3]);
    expect(smartestTablePageReads(pages, { env: { DOCSLURP_SMARTEST_TEXT_TABLE_PAGES: "off" } })).toEqual([1]);
    // A table page by routing is read whatever Doppler says of its text-layer tables.
    expect(smartestTablePageReads([{ ...page(1, "table"), signals: [...page(1, "table").signals, TEXT_LAYER_TABLES_TRUSTED_SIGNAL] }], { env: {} })).toEqual([1]);
  });

  it("routing marks a text-layer table trusted only when the page facts state no untrusted table", () => {
    const text = "Results for the quarter.\n\n| Item | 2025 | 2024 |\n| --- | --- | --- |\n| Revenue | 591 | 540 |\n| Cost | 178 | 160 |\n";
    const layout = (untrustedTables?: number): PageLayoutFacts => ({ images: null, tables: null, words: null, grids: null, tableCoverage: null,
      ...(untrustedTables !== undefined ? { untrustedTables } : {}) });
    const signals = (l: PageLayoutFacts | null) => classifyAdaptivePage(1, text, { routingV2: true, layout: l }).signals;
    expect(signals(layout(0))).toEqual(expect.arrayContaining([TEXT_LAYER_TABLE_SIGNAL, TEXT_LAYER_TABLES_TRUSTED_SIGNAL]));
    for (const l of [layout(2), layout(undefined), null]) {
      expect(signals(l)).toContain(TEXT_LAYER_TABLE_SIGNAL);
      expect(signals(l)).not.toContain(TEXT_LAYER_TABLES_TRUSTED_SIGNAL);
    }
    // Without a text-layer table, a count of 0 says nothing.
    expect(classifyAdaptivePage(1, "Plain prose only.", { routingV2: true, layout: layout(0) }).signals).not.toContain(TEXT_LAYER_TABLES_TRUSTED_SIGNAL);
  });

  it("routing marks a table of contents as an index, and prose with years and counts without it", () => {
    const toc = ["INDEX TO FINANCIAL STATEMENTS", "Report of the Independent Auditors F-2", "Consolidated Balance Sheets F-3",
      "Consolidated Statements of Operations F-4", "Notes to Consolidated Financial Statements F-8", "Schedule II 41"].join("\n");
    expect(readsAsIndex(toc.split("\n"))).toBe(true);
    expect(classifyAdaptivePage(1, toc, { routingV2: true }).signals).toContain(TEXT_LAYER_INDEX_SIGNAL);
    const prose = ["Revenue grew in fiscal 2025 compared with 2024", "Headcount was flat across the year at about 1200",
      "The board met in March 2025", "Results improved over 2023", "We opened new offices in 2022"].join("\n");
    expect(readsAsIndex(prose.split("\n"))).toBe(false);
    expect(readsAsIndex(["See section 3", "a b 4", "c d 5"])).toBe(false);
  });

  it("carries Doppler's untrusted table count into the layout facts and back from storage", () => {
    const base = new Map<number, PageLayoutFacts>([[1, { images: null, tables: null, words: null, grids: null, tableCoverage: null }],
      [2, { images: null, tables: null, words: null, grids: null, tableCoverage: null, untrustedTables: 5 }]]);
    const facts = { pages: new Map([[1, { tableLayout: { untrustedTables: 0 } }], [2, { tableLayout: {} }]]) } as unknown as Parameters<typeof withTableTrust>[1];
    const out = withTableTrust(base, facts);
    expect(out.get(1)?.untrustedTables).toBe(0);
    expect(out.get(2)).not.toHaveProperty("untrustedTables");
    const stored = { version: "pdf-layout-facts@1", pages: [...out].map(([pageNumber, p]) => ({ pageNumber, known: true, ...p })) };
    expect(parsePageLayoutFacts(JSON.parse(JSON.stringify(stored))).get(1)?.untrustedTables).toBe(0);
    const bad = { version: "pdf-layout-facts@1", pages: [{ pageNumber: 1, known: true, images: null, tables: null, grids: null, untrustedTables: -1 }] };
    expect(parsePageLayoutFacts(bad).get(1)).not.toHaveProperty("untrustedTables");
  });

  it("routing stats count table-page reads only when there are some", () => {
    const without = summarizeRoutingDecisions([], { intakePageCount: 3, measuredPages: 0 });
    expect(without.pagesReadByReason).not.toHaveProperty("table-page");
    const withReads = summarizeRoutingDecisions([], { intakePageCount: 3, measuredPages: 0, tablePageReads: 2 });
    expect(withReads).toMatchObject({ pagesRead: 2, pagesReadByReason: { "table-page": 2 } });
  });
});

describe("router path page tasks carry tablePage", () => {
  it("a fanned-out routed page that triage marks as a table page is a table page task", async () => {
    const document = pdf(2);
    const state = runState(document);
    const stage = new VisionExtractStage({} as CommandRunner, {} as ArtifactStore, {} as Config, {} as never);
    const internals = stage as unknown as {
      loadAdaptiveRouting: (...args: unknown[]) => Promise<unknown>;
      loadRoutedExecution: (...args: unknown[]) => Promise<unknown>;
      visionAllowed: (...args: unknown[]) => Promise<boolean>;
    };
    vi.spyOn(internals, "visionAllowed").mockResolvedValue(true);
    vi.spyOn(internals, "loadAdaptiveRouting").mockResolvedValue({
      status: "ready", documentComplexity: "mixed", visionPolicy: "aggressive", dominantRoutes: [], pages: [page(1, "table"), page(2, "scan")],
    });
    vi.spyOn(internals, "loadRoutedExecution").mockResolvedValue({
      plan: { assignments: [] },
      execution: { groups: [{ modelUri: state.run.pipeline.vision.modelUri, pages: [1, 2] }], fallbackPages: [], requests: [] },
    });
    const tasks = await stage.planPageTasks(state);
    expect(tasks.map((task) => [task.pageNumber, task.tablePage ?? false])).toEqual([[1, true], [2, false]]);
  });
});

describe("a Smartest table page through final page assembly", () => {
  const native = "Quarterly holdings by region, as reported.";
  const markdown = `${native}\n\n| Region | Units | Value |\n| --- | --- | --- |\n| North | 12 | 4.1 |\n| South | 9 | 3.2 |`;
  const read = "<table><thead><tr><th>Region</th><th>Units</th><th>Value</th></tr></thead><tbody><tr><td>North</td><td>12</td><td>4.1</td></tr></tbody></table>";

  // A slide whose values sit under drawn black boxes: its text layer holds them, the image (so the read) shows empty cells.
  const coveredLayer = `${native}\n\nPallets received 4,210\n\nRemarks Two crates were damaged in transit.`;
  const coveredRead = "<table><tbody><tr><td>Pallets received</td><td></td></tr><tr><td>Remarks</td><td></td></tr></tbody></table>";

  it.each(["read", "failed", "covered"])("the page's %s read is merged like any vision read (a failed one keeps the text layer)", async (outcome) => {
    const { buildCanonicalDocumentFromMarkdown } = await import("../lib/canonical-document.js");
    const { buildExtractionContract } = await import("../lib/extraction-contract.js");
    vi.stubEnv("DOCSLURP_CHART_EXPORT", "off");
    const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "smartest-table-vision-"));
    try {
      const document = { ...pdf(1), sourceSha256: "a".repeat(64), parseSourceDecision: "original" } as Document;
      const pipeline = normalizePipelineFeatures({ visionFallback: true, ladder: { maxRung: "intelligent" } });
      const state = WorkflowState.create({ id: "run", orgId: "org", userId: "user", storagePrefix: "user/run", pipeline } as never, [document]);
      state.artifactLedger.record(VISION_ROUTING_VERSION_SLOT, "v3");
      const layer = outcome === "covered" ? coveredLayer : markdown;
      const canonical = buildCanonicalDocumentFromMarkdown({ documentId: document.id, text: layer, pageCount: 1, extractor: "test" });
      const classification = buildAdaptiveRoutingDecisionSurface({
        documentId: document.id, filename: document.filename, pageCount: 1, text: layer, routingV2: true,
        evidence: { source: "canonical-document", artifactUri: "s3://b/canonical" },
      });
      // Routed as a table page from its grids (what page facts give a born-digital table; their detection is tested elsewhere).
      classification.pages[0] = { ...classification.pages[0]!, route: "table-heavy", signals: ["table-markers"] };
      expect(classification.pages[0].ocrDecision?.authorized ?? false).toBe(false);
      const stored = new Map<string, unknown>([
        ["canonical", canonical], ["classification", classification],
        ["contract", buildExtractionContract({ documentId: document.id, markdown: layer, extractor: "test", strategy: "test",
          extractionTimeMs: 0, pageCount: 1, canonicalDocument: canonical })],
      ]);
      const storage = {
        bucket: "b", uri: (key: string) => `s3://b/${key}`, getJson: async (key: string) => stored.get(key),
        putJson: async (key: string, value: unknown) => stored.set(key, value),
        putBytes: async (key: string, value: Buffer) => stored.set(key, value.toString("utf8")),
        downloadToTempFile: async () => join(dir, "page.png"),
      };
      state.artifactLedger.recordDocument(document.id, "canonical-document", storage.uri("canonical"));
      state.artifactLedger.recordDocument(document.id, "extraction-contract", storage.uri("contract"));
      state.artifactLedger.recordDocument(document.id, "classification", storage.uri("classification"));
      const stage = new VisionExtractStage({} as CommandRunner, storage as unknown as ArtifactStore, {} as Config, {} as never);
      const crop = vi.fn();
      stage["callVisionOnImage"] = crop as never;
      const seen: Array<{ pages: number[]; tablePages: number[] }> = [];
      stage["extractVisionPagesFromCache"] = async (_state, _document, _vision, pages, _signal, _key, _onUsage, _bypass, options) => {
        seen.push({ pages: [...pages], tablePages: [...(options?.hints?.tablePages ?? [])] });
        if (outcome === "failed") {
          options?.skips?.set(1, { pageNumber: 1, outcome: "failed", fallbackText: true });
          return [];
        }
        return [{
          pageNumber: 1, text: outcome === "covered" ? `${native}\n\n${coveredRead}` : read, runtime: "openai-compatible", model: "fixture", prompt: "page-table-grid", baseUrl: null,
          latencyMs: 5, inputTokens: 20, outputTokens: 10, usageSource: "provider", fallbackUsed: false, fallbackReason: null, costCents: 0.01,
          tablePageReader: "luna-low",
        } satisfies VisionPageOutput];
      };
      await stage.run(state);
      // One whole-page read with the table hint; no region crop.
      expect(seen).toEqual([{ pages: [1], tablePages: [1] }]);
      expect(crop).not.toHaveBeenCalled();
      const uri = state.artifactLedger.readDocument(document.id, "markdown");
      const text = uri ? stored.get(uri.replace("s3://b/", "")) as string : markdown;
      if (outcome === "covered") {
        // Content under a cosmetic cover is shown: each empty cell takes the value the text layer holds for its row.
        expect(text).toContain("<td>Pallets received</td><td>4,210</td>");
        expect(text).toContain("<td>Remarks</td><td>Two crates were damaged in transit.</td>");
      } else if (outcome === "read") {
        expect(text).toContain("<td>North</td>");
        expect(text).not.toContain("| North | 12 | 4.1 |");
      } else {
        expect(text).toContain("| North | 12 | 4.1 |");
        expect(text).not.toContain("<table");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
