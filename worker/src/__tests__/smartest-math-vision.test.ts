import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyLadderLimits, defaultPipelineFeatures, type AdaptivePageRoutingEntry } from "@docslurp/shared";

import type { Config } from "../config.js";
import type { Document } from "../models.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { MATH_PAGE_READ_REASON, TEXT_MATH_CHARS_SIGNAL } from "../lib/math-page-vision.js";
import { OCR_LAYER_SCAN_SIGNAL } from "../lib/ocr-layer-page-reader.js";
import { VISION_ROUTING_VERSION_SLOT } from "../lib/vision-routing-v2.js";
import { summarizeRoutingDecisions } from "../stages/classify-route.js";
import { pageReadChoice, pageReadRuntimeOptions, VisionExtractStage } from "../stages/vision-extract.js";
import type { CommandRunner } from "../tools/runner.js";
import type { ArtifactStore } from "../tools/storage.js";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubEnv("DOCSLURP_SMARTEST_MATH_VISION", "on");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Kind = "math" | "formula" | "text" | "table" | "scan" | "ocr-layer";

function page(pageNumber: number, kind: Kind): AdaptivePageRoutingEntry {
  const base = { pageNumber, confidence: 0.8, textDensityScore: 0.5, extractorHint: "cheap-text" as const, specializedContent: [] };
  const unread = { authorized: false, confidence: 0.9, signals: [] };
  if (kind === "scan") return { ...base, signals: [], route: "handwriting-or-degraded", ocrDecision: { authorized: true, confidence: 0.9, signals: ["ocr-authorized:no-native-text"] } };
  if (kind === "math") return { ...base, signals: ["encoding-math:text", TEXT_MATH_CHARS_SIGNAL], route: "straightforward-text", ocrDecision: unread };
  if (kind === "formula") return { ...base, signals: [], route: "formula-heavy", ocrDecision: unread };
  if (kind === "table") return { ...base, signals: ["table-markers", "encoding-math:text"], route: "table-heavy", ocrDecision: unread };
  if (kind === "ocr-layer") return { ...base, signals: [OCR_LAYER_SCAN_SIGNAL, TEXT_MATH_CHARS_SIGNAL], route: "straightforward-text", ocrDecision: unread };
  return { ...base, signals: ["dense-prose"], route: "straightforward-text", ocrDecision: unread };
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
  state.artifactLedger.record(VISION_ROUTING_VERSION_SLOT, "v3");
  return state;
}

type Needs = { needed: boolean; selectedPages: number[]; reason: string; hints: { mathPages?: ReadonlySet<number> } };

function needs(triage: AdaptivePageRoutingEntry[], state: WorkflowState, document: Document): Promise<Needs> {
  return stubbed(triage).checkNeedsVision(document, document.pageCount ?? triage.length, state);
}

function stubbed(triage: AdaptivePageRoutingEntry[]) {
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
  return Object.assign(internals, { stage });
}

/** The MVIDIA jacket thermal handbook: 1 key equations, 2 prose, 3 a scan, 4 a rack-load formula, 5 a table, 6 an OCR-layer scan. */
const PAGES = [page(1, "math"), page(2, "text"), page(3, "scan"), page(4, "formula"), page(5, "table"), page(6, "ocr-layer")];

describe("Smartest reads math pages whole", () => {
  it("adds the math pages after the pages evidence authorized, leaving table and OCR-layer pages to their readers", async () => {
    vi.stubEnv("DOCSLURP_SMARTEST_TABLE_VISION", "off");
    vi.stubEnv("DOCSLURP_SMARTEST_OCR_LAYER_VISION", "off");
    const document = pdf(6);
    const state = runState(document);
    const result = await needs(PAGES, state, document);
    expect(result).toMatchObject({ needed: true, selectedPages: [3, 1, 4] });
    // Only the pages added as math reads get the figure-text prompt; the scan keeps the run's own.
    expect([...(result.hints.mathPages ?? [])]).toEqual([1, 4]);
    const perf = state.pendingPerformance.find((entry) => entry.metric === "vision-text-density-score");
    expect(perf?.metadata).toMatchObject({ mathPageReads: 2 });
  });

  it("puts the math page flag on exactly the math pages' durable page tasks", async () => {
    vi.stubEnv("DOCSLURP_SMARTEST_TABLE_VISION", "off");
    vi.stubEnv("DOCSLURP_SMARTEST_OCR_LAYER_VISION", "off");
    const document = pdf(6);
    const state = runState(document);
    const tasks = await stubbed(PAGES).stage.planPageTasks(state);
    expect(tasks.map((task) => [task.pageNumber, task.mathPage === true])).toEqual([[1, true], [3, false], [4, true]]);
  });

  it("sends the math prompt flag on a math page's own read only, never on a table page reader's read", () => {
    const hints = { mathPages: new Set([4]) };
    expect(pageReadRuntimeOptions(pageReadChoice(hints, 4, { automaticScan: false, tableRead: false }))).toEqual({ mathPage: true });
    expect(pageReadRuntimeOptions(pageReadChoice(hints, 4, { automaticScan: false, tableRead: true }))).toEqual({});
    expect(pageReadRuntimeOptions(pageReadChoice(hints, 2, { automaticScan: true, tableRead: false }))).toEqual({ automaticScanPage: true });
    expect(pageReadRuntimeOptions(pageReadChoice({}, 4, { automaticScan: false, tableRead: false }))).toEqual({});
  });

  it("a document whose only reads are math pages is read for that reason", async () => {
    const document = pdf(2);
    const result = await needs([page(1, "text"), page(2, "math")], runState(document), document);
    expect(result).toMatchObject({ needed: true, selectedPages: [2], reason: MATH_PAGE_READ_REASON });
  });

  it("is off unless switched on", async () => {
    vi.stubEnv("DOCSLURP_SMARTEST_MATH_VISION", "");
    const document = pdf(2);
    const result = await needs([page(1, "text"), page(2, "math")], runState(document), document);
    expect(result).toMatchObject({ needed: false, selectedPages: [] });
  });

  it.each([
    ["Fastest", { ladder: { maxRung: "ocr" } }, [3]],
    ["Fastest with Read scans off", { ladder: { maxRung: "fast" } }, []],
    ["Auto with a share cap", { ladder: { maxRung: "intelligent", maxEscalationShare: { aboveFast: 0.5 } } }, [3]],
  ])("%s adds no math page read", async (_label, pipeline, expected) => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const document = pdf(4);
    const result = await needs([page(1, "math"), page(2, "text"), page(3, "scan"), page(4, "formula")], runState(document, pipeline), document);
    // Where the option reads scans the scan is still selected, so the harness reached selection; math pages never are.
    expect(result.selectedPages).toEqual(expected);
  });
});

describe("routing stats", () => {
  it("count math page reads only when a run adds them", () => {
    expect(summarizeRoutingDecisions([], { intakePageCount: 3, measuredPages: 0 }).pagesReadByReason).not.toHaveProperty(MATH_PAGE_READ_REASON);
    expect(summarizeRoutingDecisions([], { intakePageCount: 3, measuredPages: 0, mathPageReads: 2 }))
      .toMatchObject({ pagesRead: 2, pagesReadByReason: { [MATH_PAGE_READ_REASON]: 2 } });
  });
});
