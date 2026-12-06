import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultPipelineFeatures } from "@docslurp/shared";

// The raster ruling probe decodes page images in the parser VM; here its answer is scripted per case.
const ruling = vi.hoisted(() => ({ answer: null as null | { grids: number } | Error, calls: [] as string[] }));
vi.mock("../pipeline/raster-ruling-vm.js", () => ({
  readRasterRuling: vi.fn(async (imagePath: string) => {
    ruling.calls.push(imagePath);
    if (ruling.answer instanceof Error || ruling.answer === null) throw ruling.answer ?? new Error("parser VM unavailable");
    return { ruling: { width: 1200, height: 1600, horizontal: 7, vertical: 6, grids: ruling.answer.grids, score: ruling.answer.grids ? 1000 : 0, boxes: [] }, vmMs: 3 };
  }),
}));

import {
  cascadePages, escalationTrigger, readTableEscalation, tableEscalationSends, recordShapeCheckOutcome, resetShapeCheckPauseForTests, SHAPE_CHECK_PAUSE_AFTER_FAILURES,
  SHAPE_CHECK_PAUSE_MS, shapeCheckPaused, TABLE_ESCALATION_MIN_PAGES, TABLE_ESCALATION_ORG_SHARE, tableEscalationPageCap,
} from "../lib/table-escalation.js";
import { resetTablePageReaderPauseForTests, TABLE_READ_PAUSE_AFTER_FAILURES, tablePageReaderPaused } from "../lib/table-page-reader.js";
import { decideVisionAdmission, MemoryVisionAttemptBackend, resolveVisionGuardConfig, VisionGuardStopError, type VisionGuardStop } from "../lib/vision-attempt-guard.js";
import { visionTableShape, visionTableShapesBatch } from "../pipeline/vision-tables-guest.js";
import { readVisionTableShape } from "../pipeline/vision-tables-vm.js";
import { PipelineUsageEventLedger } from "../pipeline/usage-ledger.js";
import { WorkflowState } from "../pipeline/pipeline.js";
import { GUEST_NODE_FLAGS } from "../sandbox/guest-node-flags.js";
import { cascadeReasonFor, legacyPageHints, pageTaskHints, VisionExtractStage, withImageScanCandidates } from "../stages/vision-extract.js";

const NO_TABLE_HINTS = { inkCheckPages: new Set<number>(), fallbackTextPages: new Set<number>() };

const GLM = "llm://openrouter/z-ai/glm-5.3-flash";
const LUNA = "llm://openrouter/openai/gpt-6-luna";

const SPANNED = [
  "<table><thead>",
  '<tr><th rowspan="2">Station</th><th colspan="2">Readings</th></tr>',
  "<tr><th>Morning</th><th>Evening</th></tr>",
  "</thead><tbody>",
  "<tr><td>North</td><td>7.2</td><td>6.1</td></tr>",
  "</tbody></table>",
].join("");
const SIMPLE = "<table><tr><th>Item</th><th>Total</th></tr><tr><td>Fees</td><td>12</td></tr><tr><td>Rent</td><td>40</td></tr></table>";
const RAGGED = "<table><tr><th>Item</th><th>Q1</th><th>Q2</th></tr><tr><td>Fees</td><td>12</td></tr></table>";
const TWO_HEADER_ROWS = "<table><tr><th>Region</th><th>2025</th></tr><tr><th>Unit</th><th>USD</th></tr><tr><td>East</td><td>4</td></tr></table>";

beforeEach(() => {
  resetTablePageReaderPauseForTests();
  resetShapeCheckPauseForTests();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the table shape the parser VM reports", () => {
  it("counts merged cells, header bands and ragged rows; nothing for a plain grid or a page without tables", () => {
    expect(visionTableShape(SPANNED)).toEqual({ tables: 1, raw: 0, spanCells: 2, multiHeader: 1, ragged: 0 });
    expect(visionTableShape(SIMPLE)).toEqual({ tables: 1, raw: 0, spanCells: 0, multiHeader: 0, ragged: 0 });
    expect(visionTableShape(RAGGED)).toMatchObject({ tables: 1, spanCells: 0, ragged: 1 });
    expect(visionTableShape(TWO_HEADER_ROWS)).toMatchObject({ tables: 1, multiHeader: 1 });
    expect(visionTableShape("# Heading\n\n| a | b |\n| - | - |\n| 1 | 2 |")).toBeNull();
    expect(visionTableShape("Plain prose.")).toBeNull();
    // A table of header cells only has no header band.
    expect(visionTableShape("<table><tr><th>a</th><th>b</th></tr><tr><th>c</th><th>d</th></tr></table>")).toMatchObject({ multiHeader: 0 });
  });

  it("returns counts only, page by page, and refuses a malformed batch", () => {
    expect(visionTableShapesBatch([SPANNED, "prose"])).toEqual([{ tables: 1, raw: 0, spanCells: 2, multiHeader: 1, ragged: 0 }, null]);
    expect(() => visionTableShapesBatch([1])).toThrow();
    expect(JSON.stringify(visionTableShapesBatch([SPANNED]))).not.toContain("Station");
  });
});

describe("readVisionTableShape on the host", () => {
  function vmRunner(transform?: (result: unknown[]) => unknown) {
    return {
      run: vi.fn(async (plan: { binary: string; args: string[] }) => {
        expect(plan.args.at(-1)).toBe("--shape");
        const pages = JSON.parse(await readFile(plan.args[GUEST_NODE_FLAGS.length + 1]!, "utf8"));
        const result = visionTableShapesBatch(pages);
        await writeFile(plan.args[GUEST_NODE_FLAGS.length + 2]!, JSON.stringify(transform ? transform(result) : result));
        return { stdout: "", stderr: "" };
      }),
    };
  }

  it("sends only pages with table markup to the VM and validates its integers", async () => {
    const runner = vmRunner();
    expect(await readVisionTableShape("no tables here", runner, { vmOnly: true })).toEqual({ shape: null, vmMs: 0 });
    expect(runner.run).not.toHaveBeenCalled();
    const { shape } = await readVisionTableShape(SPANNED, runner, { vmOnly: true });
    expect(shape).toEqual({ tables: 1, raw: 0, spanCells: 2, multiHeader: 1, ragged: 0 });
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it("fails closed: no VM, an invalid result, or a guest that missed the markup throws (the caller keeps its read)", async () => {
    await expect(readVisionTableShape(SPANNED, null, { vmOnly: true })).rejects.toThrow(/parser VM unavailable/);
    await expect(readVisionTableShape(SPANNED, vmRunner(() => [{ tables: "1" }]), { vmOnly: true })).rejects.toThrow();
    await expect(readVisionTableShape(SPANNED, vmRunner(() => [{ tables: -1, raw: 0, spanCells: 0, multiHeader: 0, ragged: 0 }]), { vmOnly: true })).rejects.toThrow();
    await expect(readVisionTableShape(SPANNED, vmRunner(() => [null]), { vmOnly: true })).rejects.toThrow();
    await expect(readVisionTableShape(SPANNED, vmRunner(() => [false]), { vmOnly: true })).rejects.toThrow();
    // Extra fields from the guest are never kept.
    const { shape } = await readVisionTableShape(SPANNED, vmRunner(() => [{ tables: 1, raw: 0, spanCells: 0, multiHeader: 0, ragged: 0, text: "<b>" }]), { vmOnly: true });
    expect(shape).toEqual({ tables: 1, raw: 0, spanCells: 0, multiHeader: 0, ragged: 0 });
  });
});

describe("lanes, triggers, the cap and the setting", () => {
  it("is shadow by default; on, off and unknown values", () => {
    expect(readTableEscalation({})).toBe("shadow");
    expect(readTableEscalation({ DOCSLURP_TABLE_ESCALATION: "on" })).toBe("on");
    expect(readTableEscalation({ DOCSLURP_TABLE_ESCALATION: "OFF" })).toBe("off");
    expect(readTableEscalation({ DOCSLURP_TABLE_ESCALATION: "Ruled" })).toBe("ruled");
    // `ruled` sends escalated reads too, so it needs the same ledger migration at startup as `on`.
    expect((["off", "shadow", "ruled", "on"] as const).map((setting) => tableEscalationSends(setting))).toEqual([false, false, true, true]);
    expect(readTableEscalation({ DOCSLURP_TABLE_ESCALATION: "bogus" })).toBe("shadow");
  });

  it("makes scans candidates, and a table page's numeric neighbours one step out only", () => {
    const pages = [
      { pageNumber: 1, signals: ["table-markers"], route: "table-heavy" },
      { pageNumber: 2, signals: ["numeric-heavy"] },
      { pageNumber: 3, signals: ["numeric-heavy"] },
      { pageNumber: 4, signals: ["dense-prose"], ocrDecision: { signals: ["ocr-authorized:no-native-text"] } },
      { pageNumber: 5, signals: ["dense-prose"] },
      { pageNumber: 6, signals: ["dense-prose"], ocrDecision: { signals: ["ocr-authorized:full-page-image"] } },
    ];
    const lanes = cascadePages(pages, new Set([1]));
    expect([...lanes]).toEqual([[2, "neighbour"], [4, "scan"], [6, "scan"]]);
    // Page 3 is numeric but two steps from the table page: never a candidate (no chaining).
    expect(lanes.has(3)).toBe(false);
    // A table page goes to the table page reader directly; it is never a candidate.
    expect(cascadePages([{ pageNumber: 1, ocrDecision: { signals: ["ocr-authorized:no-native-text"] } }], new Set([1])).size).toBe(0);
  });

  it("carries the lane through triage hints and page tasks; image uploads are scans", () => {
    const hints = legacyPageHints([
      { pageNumber: 1, textDensityScore: 0, signals: [], ocrDecision: { signals: ["ocr-authorized:no-native-text"] } },
      { pageNumber: 2, textDensityScore: 0.5, signals: ["dense-prose"], route: "straightforward-text" },
    ]);
    expect([...hints.cascadePages!]).toEqual([[1, "scan"]]);
    expect([...pageTaskHints({ pageNumber: 4, tableCascade: "scan", pageCount: 40 }).cascadePages!]).toEqual([[4, "scan"]]);
    expect(pageTaskHints({ pageNumber: 4, tableCascade: "scan", pageCount: 40 }).visionPages).toBe(40);
    expect(pageTaskHints({ pageNumber: 4, tableCascade: "bogus" as never }).cascadePages!.size).toBe(0);
    expect(pageTaskHints({ pageNumber: 4, tableCascade: "scan", tablePage: true }).cascadePages!.size).toBe(0);
    expect(pageTaskHints({ pageNumber: 4, tableCascade: "scan", pageCount: 40, visionPages: 400 }).visionPages).toBe(400);
    const image = withImageScanCandidates({ ...NO_TABLE_HINTS, tablePages: new Set([2]) }, { mimeType: "image/tiff" }, 3);
    expect([...image.cascadePages!]).toEqual([[1, "scan"], [3, "scan"]]);
    expect(cascadeReasonFor(image, 1)).toBe("scan");
    expect(cascadeReasonFor(image, 2)).toBeNull();
    expect(withImageScanCandidates(NO_TABLE_HINTS, { mimeType: "application/pdf" }, 3).cascadePages).toBeUndefined();
    expect(cascadeReasonFor({}, 1)).toBeNull();
  });

  it("escalates on merged cells, header bands or ragged rows only", () => {
    expect(escalationTrigger(null)).toBeNull();
    expect(escalationTrigger(visionTableShape(SIMPLE))).toBeNull();
    expect(escalationTrigger(visionTableShape(SPANNED))).toBe("spans");
    expect(escalationTrigger(visionTableShape(TWO_HEADER_ROWS))).toBe("multi-header");
    expect(escalationTrigger(visionTableShape(RAGGED))).toBe("ragged");
  });

  it("caps a document at max(25, 25% of its vision pages), durably per purpose", () => {
    expect(tableEscalationPageCap(10)).toBe(TABLE_ESCALATION_MIN_PAGES);
    expect(tableEscalationPageCap(400)).toBe(100);
    expect(tableEscalationPageCap(Number.NaN)).toBe(TABLE_ESCALATION_MIN_PAGES);
    const config = resolveVisionGuardConfig({});
    const snapshot = { scoped: true, pageAttempts: 0, ownPageAttempts: 0, runAttempts: 0, runFailures: 0, orgCents: 0, orgSettledCents: 0, routeOverruns: 0, routeCorrection: 1, documentPages: 25 } as never;
    expect(decideVisionAdmission(snapshot, { documentId: "d", pageNumber: 9, purpose: "table-escalation", documentPageLimit: 25 }, config, 0.1)?.reason).toBe("document-page-limit");
  });

  it("stops escalating at its share of the org's uncharged budget; the org's own reads keep the rest", () => {
    const config = { ...resolveVisionGuardConfig({}), orgLimitCents: 100 };
    const snapshot = (orgCents: number) => ({ scoped: true, pageAttempts: 0, ownPageAttempts: 0, runAttempts: 0, runFailures: 0, orgCents, orgSettledCents: orgCents, routeOverruns: 0, routeCorrection: 1, documentPages: 0 }) as never;
    const escalation = { documentId: "d", pageNumber: 9, purpose: "table-escalation", documentPageLimit: 25, orgShare: TABLE_ESCALATION_ORG_SHARE } as const;
    expect(decideVisionAdmission(snapshot(15), escalation, config, 5)).toBeNull();
    const stop = decideVisionAdmission(snapshot(23), escalation, config, 5);
    expect(stop).toMatchObject({ reason: "org-share-limit", sticky: false });
    // A page's own read is still admitted with the escalations' half used, and up to the full budget.
    expect(decideVisionAdmission(snapshot(23), { documentId: "d", pageNumber: 9, purpose: "page" }, config, 5)).toBeNull();
    // A share that is not a number refuses rather than falling back to the whole budget.
    expect(decideVisionAdmission(snapshot(0), { ...escalation, orgShare: Number.NaN }, config, 5)?.reason).toBe("org-share-limit");
    expect(decideVisionAdmission(snapshot(96), { documentId: "d", pageNumber: 9, purpose: "page" }, config, 5)?.reason).toBe("org-attempt-limit");
  });

  it("keeps failed escalations out of the run's rejection breaker", async () => {
    const backend = new MemoryVisionAttemptBackend();
    const config = resolveVisionGuardConfig({});
    const request = (purpose: "table-escalation" | "page", pageNumber: number) => ({ runId: "run-b", orgId: "org-b", weightCents: 0.01, config,
      target: { documentId: "d", pageNumber, purpose } });
    for (let page = 1; page <= config.breakerMinFailures + 5; page += 1) {
      const admitted = await backend.admit(request("table-escalation", page));
      expect(admitted.admitted).toBe(true);
      await backend.settle({ runId: "run-b", target: request("table-escalation", page).target, tickets: [(admitted as { ticketId: string }).ticketId], failed: [(admitted as { ticketId: string }).ticketId] } as never);
    }
    expect((await backend.admit(request("page", 1))).admitted).toBe(true);
  });

  it("pauses the shape check after repeated failures", () => {
    resetShapeCheckPauseForTests();
    for (let i = 0; i < SHAPE_CHECK_PAUSE_AFTER_FAILURES - 1; i += 1) recordShapeCheckOutcome(false, 0);
    recordShapeCheckOutcome(true, 0);
    for (let i = 0; i < SHAPE_CHECK_PAUSE_AFTER_FAILURES - 1; i += 1) recordShapeCheckOutcome(false, 0);
    expect(shapeCheckPaused(1)).toBe(false);
    recordShapeCheckOutcome(false, 0);
    expect(shapeCheckPaused(1)).toBe(true);
    expect(shapeCheckPaused(SHAPE_CHECK_PAUSE_MS + 1)).toBe(false);
    resetShapeCheckPauseForTests();
  });
});

describe("billing: an escalated page bills once, as its first read", () => {
  it("a discarded (cost-only) second read adds no Rich unit, however long its output", () => {
    const ledger = new PipelineUsageEventLedger();
    ledger.runId = "run-1";
    const page = { documentId: "doc", pageNumber: 1 };
    ledger.record({ provider: "openrouter", model: "z-ai/glm-5.3-flash", metric: "page-analysis", inputTokens: 1_000, outputTokens: 800, costCents: 0.03, metadata: { ...page, outcome: "completed" } });
    const first = ledger.richPagesCharged("doc", 1);
    const charges = () => ledger.snapshot().filter((event) => event.metric === "ingest-page-rich").map((event) => event.id);
    const before = charges();
    ledger.record({ provider: "openrouter", model: "openai/gpt-6-luna", metric: "page-analysis", inputTokens: 1_000, outputTokens: 4_000, costCents: 0.07, metadata: { ...page, outcome: "discarded" } });
    expect(ledger.richPagesCharged("doc", 1)).toBe(first);
    expect(charges()).toEqual(before);
    // Its provider cost is still recorded.
    expect(ledger.snapshot().filter((event) => event.model === "openai/gpt-6-luna" && event.metric === "page-analysis")
      .map((event) => event.metadata?.outcome)).toEqual(["discarded"]);
  });
});

describe("vision-extract escalates cascade pages whose read holds a complex table", () => {
  // Escalation is shadow by default; these cases turn it on (the shadow case below sets its own settings).
  beforeEach(() => vi.stubEnv("DOCSLURP_TABLE_ESCALATION", "on"));
  afterEach(() => vi.unstubAllEnvs());
  type Mode = "serve" | "fail" | "cap" | "org" | "empty" | "flip";
  function harness(options: { firstText?: string; luna?: Mode; mimeType?: string } = {}) {
    const document = { id: "doc-1", filename: "s.pdf", mimeType: options.mimeType ?? "application/pdf", sourceKey: "s.pdf", pageCount: 2 } as never;
    const state = WorkflowState.create({ id: "run-1", orgId: "org-1", userId: "user-1", spentCents: 0, pipeline: { ...defaultPipelineFeatures } } as never, [document]);
    const rasters = {
      renderSelectedPages: async ({ pageNumbers }: { pageNumbers: number[] }) =>
        pageNumbers.map((pageNumber) => ({ pageNumber, artifactKey: `p${pageNumber}`, artifactUri: `s3://b/p${pageNumber}`, mimeType: "image/png" })),
    };
    const storage = { downloadToTempFile: async () => join(await mkdtemp(join(process.env.TMPDIR || tmpdir(), "table-escalation-")), "page.png") };
    // Outside the service profile the shape check runs the guest code in-process (no VM in unit tests).
    const stage = new VisionExtractStage({} as never, storage as never, {} as never, rasters as never);
    const internals = stage as unknown as { callVisionOnImage: (...args: any[]) => Promise<any>; extractVisionPagesFromCache: (...args: any[]) => Promise<any[]> };
    const calls: Array<{ page: number; model: string; purpose: string; limits: any; accept: unknown; reader: any }> = [];
    const firstText = options.firstText ?? `Station report\n\n${SPANNED}`;
    vi.spyOn(internals, "callVisionOnImage").mockImplementation(async (_state, _doc, vision, image, _signal, _sink, purpose, limits, accept, reader) => {
      calls.push({ page: image.pageNumber, model: vision.modelUri, purpose, limits, accept, reader });
      const base = { pageNumber: image.pageNumber, inputTokens: 10, outputTokens: 20, latencyMs: 5, costCents: 0.01, model: vision.modelUri };
      if (!reader?.tablePage) return { ...base, text: firstText };
      const mode = options.luna ?? "serve";
      if (mode === "fail") throw new Error("upstream 503");
      if (mode === "cap") throw new VisionGuardStopError({ reason: "document-page-limit" } as VisionGuardStop);
      if (mode === "org") throw new VisionGuardStopError({ reason: "org-share-limit" } as VisionGuardStop);
      const text = mode === "empty" ? " " : mode === "flip" ? "I cannot help with reading this image of quarterly revenue." : `Station report\n\n${SPANNED.replace("7.2", "7.3")}`;
      // The stage records this read as discarded: the accept hook keeps nothing for billing.
      const kept = accept ? await (accept as (t: string) => Promise<string | null>)(text) : text;
      return { ...base, text: kept ?? "" };
    });
    const hints = withImageScanCandidates(legacyPageHints([
      { pageNumber: 1, textDensityScore: 0, signals: [], ocrDecision: { signals: ["ocr-authorized:no-native-text"] } },
      { pageNumber: 2, textDensityScore: 0.5, signals: ["dense-prose"], route: "straightforward-text" },
    ]), document, 2);
    const read = () => internals.extractVisionPagesFromCache(state, document, state.run.pipeline.vision, [1, 2], undefined, undefined, undefined, false, { hints, skips: new Map() });
    return { read, calls };
  }

  it("reads the scan with the run's own read, then again with Luna low + grid recorded as cost-only; the plain page once", async () => {
    const h = harness();
    const outputs = await h.read();
    const page1 = h.calls.filter((call) => call.page === 1);
    expect(page1.map((call) => [call.model, call.purpose])).toEqual([[GLM, "page"], [LUNA, "table-escalation"]]);
    expect(page1[1]!.limits).toEqual({ documentPageLimit: TABLE_ESCALATION_MIN_PAGES, orgShare: TABLE_ESCALATION_ORG_SHARE });
    expect(page1[1]!.reader).toMatchObject({ escalation: "spans" });
    // The second read keeps nothing for billing (outcome discarded): the hook returns null.
    expect(await (page1[1]!.accept as (t: string) => Promise<string | null>)("x")).toBeNull();
    expect(h.calls.filter((call) => call.page === 2).map((call) => call.model)).toEqual([GLM]);
    const out1 = outputs.find((page) => page.pageNumber === 1);
    expect(out1).toMatchObject({ tablePageReader: "escalated:spans", outputTokens: 40, costCents: 0.02 });
    expect(out1.text).toContain("7.3");
  });

  it("keeps the first read when the escalated read fails, is capped, comes back empty or answers in another mode", async () => {
    for (const [mode, label] of [["fail", /^kept:fallback:/], ["cap", /^kept:capped$/], ["org", /^kept:org-budget$/], ["empty", /^kept:fallback:empty$/], ["flip", /^kept:fallback:mode$/]] as const) {
      resetTablePageReaderPauseForTests();
      const outputs = await harness({ luna: mode }).read();
      const out1 = outputs.find((page) => page.pageNumber === 1);
      expect(out1.text).toContain("7.2");
      expect(out1.tablePageReader).toMatch(label);
    }
  });

  it("never escalates a read without a complex table, and an image upload is a scan", async () => {
    const h = harness({ firstText: SIMPLE });
    await h.read();
    expect(h.calls.map((call) => call.model)).toEqual([GLM, GLM]);
    const image = harness({ mimeType: "image/png" });
    await image.read();
    expect(image.calls.filter((call) => call.model === LUNA)).toHaveLength(2);
  });

  it("shadow checks and logs only; off and DOCSLURP_TABLE_PAGE_READER=off skip the check", async () => {
    for (const env of [{ DOCSLURP_TABLE_ESCALATION: "shadow" }, { DOCSLURP_TABLE_ESCALATION: "off" }, { DOCSLURP_TABLE_PAGE_READER: "off" }]) {
      vi.unstubAllEnvs();
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const h = harness();
      const outputs = await h.read();
      expect(h.calls.map((call) => call.model)).toEqual([GLM, GLM]);
      const label = outputs.find((page) => page.pageNumber === 1)?.tablePageReader;
      expect(label).toBe(env.DOCSLURP_TABLE_ESCALATION === "shadow" ? "kept:shadow" : undefined);
    }
  });

  it("failed escalations pause the table page reader; while paused the first read is kept", async () => {
    for (let i = 0; i < TABLE_READ_PAUSE_AFTER_FAILURES; i += 1) await harness({ luna: "fail" }).read();
    expect(tablePageReaderPaused()).toBe(true);
    const h = harness();
    const outputs = await h.read();
    expect(h.calls.map((call) => call.model)).toEqual([GLM, GLM]);
    expect(outputs.find((page) => page.pageNumber === 1)?.tablePageReader).toBe("kept:paused");
  });

  it("empty and mode-flipped answers (page content) never pause the shared table page reader", async () => {
    for (let i = 0; i < TABLE_READ_PAUSE_AFTER_FAILURES * 2; i += 1) await harness({ luna: i % 2 ? "empty" : "flip" }).read();
    expect(tablePageReaderPaused()).toBe(false);
  });

  it("ruled escalates only a page whose image shows a ruled grid; unruled or unanswered probes keep the first read", async () => {
    vi.stubEnv("DOCSLURP_TABLE_ESCALATION", "ruled");
    const cases: Array<[null | { grids: number } | Error, string, number]> = [
      [{ grids: 1 }, "escalated:spans", 1],
      [{ grids: 0 }, "kept:unruled", 0],
      [new Error("guest refused"), "kept:ruling-unavailable", 0],
    ];
    for (const [answer, label, lunaReads] of cases) {
      resetShapeCheckPauseForTests();
      ruling.answer = answer;
      ruling.calls = [];
      const h = harness();
      const outputs = await h.read();
      expect(outputs.find((page) => page.pageNumber === 1)?.tablePageReader).toBe(label);
      expect(h.calls.filter((call) => call.model === LUNA)).toHaveLength(lunaReads);
      // Probed once, only for the candidate whose read triggered, with the page image the read used.
      expect(ruling.calls).toHaveLength(1);
      expect(ruling.calls[0]).toMatch(/page\.png$/);
    }
    // A read without a complex table is never probed.
    ruling.calls = [];
    await harness({ firstText: SIMPLE }).read();
    expect(ruling.calls).toHaveLength(0);
  });

  it("the probe is never run in shadow or on", async () => {
    for (const setting of ["shadow", "on"]) {
      vi.stubEnv("DOCSLURP_TABLE_ESCALATION", setting);
      ruling.answer = { grids: 1 };
      ruling.calls = [];
      await harness().read();
      expect(ruling.calls).toHaveLength(0);
    }
  });
});
