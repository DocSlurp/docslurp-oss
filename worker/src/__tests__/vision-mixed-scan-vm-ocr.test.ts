import { ProviderRetryableError } from "../lib/provider-retry.js";
import { VisionOutputRejectedError } from "../tools/vision-stream.js";
import { buildCanonicalDocumentFromMarkdown } from "../lib/canonical-document.js";
import { buildExtractionContract } from "../lib/extraction-contract.js";
import { buildAdaptiveRoutingDecisionSurface } from "../stages/classify-route.js";
import { VISION_ROUTING_VERSION_SLOT } from "../lib/vision-routing-v2.js";
import { readVisionTablesBatch } from "../pipeline/vision-tables-guest.js";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPipelineFeatures, MIXED_SCAN_IMAGE_SIGNAL } from "@docslurp/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

const ocr = vi.hoisted(() => ({ text: "", calls: [] as Array<{ pages: number[]; kind: string; source: string }>, shapes: [] as Array<[number[], string | undefined]>,
  mode: "read" as "read" | "refuse" | "infra" }));
vi.mock("../ocr/read-document.js", () => ({
  ocrDocument: async (args: { pages: number[]; kind: string; source: string; pdfShape?: string }) => {
    ocr.calls.push({ pages: [...args.pages], kind: args.kind, source: args.source });
    ocr.shapes.push([[...args.pages], args.pdfShape]);
    if (ocr.mode === "refuse") throw new Error("vm ocr: input refused (decode-failed)");
    if (ocr.mode === "infra") {
      const { OcrInfrastructureError } = await import("../ocr/mode.js");
      throw new OcrInfrastructureError("VM creation failed");
    }
    return { pages: args.pages.map((pageNumber) => ({ pageNumber, text: ocr.text || `OCR page ${pageNumber}` })), unreadPages: [] };
  },
}));
vi.mock("../ocr/hosted-reader.js", () => ({ createHostedOcrReader: () => null }));

const { VisionExtractStage, legacyPageHints } = await import("../stages/vision-extract.js");
const { FRAGMENTARY_OCR_LAYER_SIGNAL } = await import("../stages/classify-route.js");
const { WorkflowState } = await import("../pipeline/pipeline.js");
const { bindMemoryPageBasis } = await import("../pipeline/page-basis-memory.js");

/**
 * A scan beside native text (MIXED_SCAN_IMAGE_SIGNAL) is read by the OCR engine in its VM, as scanned pages are, never
 * rasterized on the host for a hosted vision model (owner direction after the real-Modal run, 2026-11-06).
 */
function scanClassification(id: string) {
  const classification = buildAdaptiveRoutingDecisionSurface({ documentId: id, filename: "mixed.pdf", text: "1",
    pageCount: 1, routingV2: true, evidence: { source: "canonical-document", artifactUri: "s3://b/canonical-document" } });
  classification.pages[0] = { ...classification.pages[0]!, textDensityScore: 0, route: "handwriting-or-degraded",
    ocrDecision: { authorized: true, confidence: 1, signals: ["ocr-authorized:no-native-text"] } };
  return classification;
}

function harness(pageCount = 3, withHints: (hints: ReturnType<typeof legacyPageHints>) => ReturnType<typeof legacyPageHints> = (hints) => hints) {
  const stored = new Map<string, unknown>();
  const rendered: number[] = [];
  const document = { id: "mixed-doc", filename: "mixed.pdf", mimeType: "application/pdf", sourceKey: "mixed.pdf", parseSourceDecision: "original", userId: "user-1", pageCount } as never;
  const state = WorkflowState.create({ id: "mixed-run", orgId: "org-1", userId: "user-1", spentCents: 0, pipeline: { ...defaultPipelineFeatures } } as never, [document]);
  // A funded run: the OCR batch is checked against the balance through the page basis.
  bindMemoryPageBasis(state);
  if (pageCount === 1) {
    stored.set("classification", scanClassification("mixed-doc"));
    state.artifactLedger.recordDocument("mixed-doc", "classification", "s3://b/classification");
  }
  const rasters = {
    sourcePath: async () => "/cache/mixed.pdf",
    renderSelectedPages: async ({ pageNumbers }: { pageNumbers: number[] }) => {
      rendered.push(...pageNumbers);
      return pageNumbers.map((pageNumber) => ({ pageNumber, artifactKey: `p${pageNumber}`, artifactUri: `s3://b/p${pageNumber}`, mimeType: "image/png" }));
    },
  };
  const storage = { bucket: "b", uri: (key: string) => `s3://b/${key}`,
    getJson: async (key: string) => stored.get(key), putJson: async (key: string, value: unknown) => stored.set(key, value),
    putBytes: async (key: string, value: Buffer) => stored.set(key, value.toString("utf8")), downloadToTempFile: async () => join(await mkdtemp(join(process.env.TMPDIR || tmpdir(), "vision-mixed-")), "page.png") };
  const runner = { run: async (plan: { args: string[] }) => {
    const strict = plan.args.at(-1) === "--strict-region";
    if (!plan.args.at(strict ? -4 : -3)?.endsWith("vision-tables.mjs")) throw new Error("Unexpected guest command");
    const pages = JSON.parse(await readFile(plan.args.at(strict ? -3 : -2)!, "utf8"));
    await writeFile(plan.args.at(strict ? -2 : -1)!, JSON.stringify(readVisionTablesBatch(pages, strict)));
    return { stdout: "", stderr: "" };
  } };
  const stage = new VisionExtractStage(runner as never, storage as never, {} as never, rasters as never);
  const internals = stage as unknown as { callVisionOnImage: (...args: any[]) => Promise<any>; extractVisionPagesFromCache: (...args: any[]) => Promise<any[]> };
  const vision = vi.spyOn(internals, "callVisionOnImage").mockImplementation(async (_state, _doc, _vision, image) =>
    ({ pageNumber: image.pageNumber, inputTokens: 100, outputTokens: 50, latencyMs: 1, text: `vision page ${image.pageNumber}` }));
  const hints = withHints(legacyPageHints([
    { pageNumber: 1, textDensityScore: 0, signals: [], ocrDecision: { signals: ["ocr-authorized:garbled-text-layer"] } },
    { pageNumber: 2, textDensityScore: 0.3, signals: [], ocrDecision: { signals: [MIXED_SCAN_IMAGE_SIGNAL] } },
    { pageNumber: 3, textDensityScore: 0, signals: [FRAGMENTARY_OCR_LAYER_SIGNAL], ocrDecision: { signals: ["ocr-authorized:garbled-text-layer"] } },
  ]));
  const skips = new Map();
  const read = (pages: number[]) => internals.extractVisionPagesFromCache(state, document, state.run.pipeline.vision, pages, undefined, undefined, undefined, false, { hints, skips });
  return { read, rendered, vision, skips, hints, stage, state, stored };
}

afterEach(() => { vi.unstubAllEnvs(); ocr.calls = []; ocr.shapes = []; ocr.text = ""; ocr.mode = "read"; vi.restoreAllMocks(); });

describe("mixed-scan pages are read by the VM OCR engine", () => {
  it("marks the scan-beside-text pages, and only those", () => {
    expect([...harness().hints.vmOcrPages!]).toEqual([2]);
  });

  it("in vm OCR mode, reads the mixed-scan page in the VM and the rest with vision; nothing of page 2 is rendered on the host", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const h = harness();
    const outputs = await h.read([1, 2]);
    expect(ocr.calls).toEqual([{ pages: [2], kind: "pdf", source: "/cache/mixed.pdf" }]);
    expect(h.rendered).toEqual([1]);
    expect(h.vision).toHaveBeenCalledTimes(1);
    expect(outputs.map((page) => [page.pageNumber, page.text])).toEqual([[1, "vision page 1"], [2, "OCR page 2"]]);
    expect(outputs[1].runtime).toBe("ocr-vm");
    expect(outputs[1]).toMatchObject({ costCents: 0, inputTokens: 0, usageSource: "ocr-ledger" });
  });

  it("marks a scan whose OCR layer reads as fragments for a scanned-page read", () => {
    expect([...harness().hints.scannedOcrPages!]).toEqual([3]);
  });

  it("reads a fragmentary-layer scan in its own job as a scanned page (orientation on), the mixed scan as before", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    // The ladder lowers the fragmentary page to the OCR rung, which adds it to the VM OCR pages.
    const h = harness(3, (hints) => ({ ...hints, vmOcrPages: new Set([2, 3]) }));
    const outputs = await h.read([2, 3]);
    expect(ocr.shapes).toEqual([[[2], "mixed"], [[3], "scanned"]]);
    expect(h.vision).not.toHaveBeenCalled();
    expect(outputs.map((page) => [page.pageNumber, page.runtime])).toEqual([[2, "ocr-vm"], [3, "ocr-vm"]]);
  });

  it("a fragmentary-layer page the ladder did not send to the OCR engine is not read by it", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const h = harness();
    await h.read([2]);
    expect(ocr.shapes).toEqual([[[2], "mixed"]]);
  });

  it("a refused VM read skips the page; it is never handed to a hosted model instead", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    ocr.mode = "refuse";
    const h = harness();
    const outputs = await h.read([2]);
    expect(outputs).toEqual([]);
    expect(h.vision).not.toHaveBeenCalled();
    expect(h.rendered).toEqual([]);
    expect(h.skips.get(2)).toMatchObject({ pageNumber: 2, outcome: "failed" });
  });

  it("a boundary that cannot run is retried (the error keeps its identity)", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    ocr.mode = "infra";
    const h = harness();
    await expect(h.read([2])).rejects.toMatchObject({ name: "OcrInfrastructureError" });
    expect(h.vision).not.toHaveBeenCalled();
  });

  it("on the stage's last attempt a boundary that still cannot run skips the page as failed; no hosted model reads it instead", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    ocr.mode = "infra";
    const h = harness();
    const { runWithOcrFinalAttempt } = await import("../ocr/infrastructure-error.js");
    const outputs = await runWithOcrFinalAttempt(true, () => h.read([2]));
    expect(JSON.stringify(outputs ?? null)).not.toContain("OCR page 2");
    expect(h.skips.get(2)).toMatchObject({ pageNumber: 2, outcome: "failed" });
    expect(h.vision).not.toHaveBeenCalled();
  });

  it("outside vm OCR mode the page keeps its existing reader", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "off");
    const h = harness();
    await h.read([1, 2]);
    expect(ocr.calls).toEqual([]);
    expect(h.vision).toHaveBeenCalledTimes(2);
  });
});

it("on the OCR tier, a fragmentary-layer scan triage selected is read through the ladder as a scanned page, upright", async () => {
  vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const { stage, state, stored, vision } = harness(1);
  Object.assign(state.run.pipeline, { quality: "auto", ladder: { maxRung: "ocr" } });
  state.artifactLedger.record(VISION_ROUTING_VERSION_SLOT, "v3");
  const id = "mixed-doc";
  const layer = "aql ol lity CE000 3:0:-0m We 18 Fedl nar";
  const canonical = buildCanonicalDocumentFromMarkdown({ documentId: id, text: layer, pageCount: 1, extractor: "fixture" });
  const classification = scanClassification(id);
  // As classify-route writes the page: a garbled-layer read, marked as a scan whose OCR layer reads as fragments.
  classification.pages[0] = { ...classification.pages[0]!, textDensityScore: 0.4,
    signals: [...classification.pages[0]!.signals, FRAGMENTARY_OCR_LAYER_SIGNAL, "garbled-text"],
    ocrDecision: { authorized: true, confidence: 0.88, signals: ["ocr-authorized:garbled-text-layer"] } };
  for (const [slot, value] of Object.entries({ "canonical-document": canonical, classification, "extraction-contract":
    buildExtractionContract({ documentId: id, markdown: layer, extractor: "fixture", strategy: "test", extractionTimeMs: 1, pageCount: 1, canonicalDocument: canonical }) })) {
    stored.set(slot, value);
    state.artifactLedger.recordDocument(id, slot, "s3://b/" + slot);
  }
  await stage.run(state);
  expect(state.documentStage(id, "vision-extract")?.status).toBe("completed");
  expect(ocr.shapes).toEqual([[[1], "scanned"]]);
  expect(vision).not.toHaveBeenCalled();
});

describe("Smartest automatic Auto recovery", () => {
  it.each(["length", "degenerate", "refusal"] as const)("dispatches one recovery only for an exhausted usable read: %s", async (outcome) => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = harness(1);
    Object.assign(h.state.run.pipeline, { quality: "auto", ladder: { maxRung: "intelligent" } });
    const summary = { attempt: 1, provider: null, model: null, streamed: true, outcome,
      finishReason: outcome, inputTokens: 10, outputTokens: 10, usageSource: "provider" as const };
    h.vision.mockRejectedValue(new VisionOutputRejectedError("exhausted", [summary], 10, 10, 0));
    const result = await h.stage.runPageTask(h.state, { runId: "mixed-run", documentId: "mixed-doc",
      pageNumber: 1, pageCount: 1, vision: h.state.run.pipeline.vision });
    expect(h.vision).toHaveBeenCalledTimes(1);
    if (outcome === "refusal") {
      expect(ocr.calls).toHaveLength(0);
      expect(result).toMatchObject({ outcome: "rejected" });
    } else {
      expect(ocr.calls).toHaveLength(1);
      expect(result).toMatchObject({ pageNumber: 1, text: "OCR page 1", fallbackUsed: true, fallbackReason: "smartest-rejected-auto-ocr" });
    }
  });
});

it.each(["text", "table", "ocr-figure", "unrelated"] as const)("publishes recovery after an exhausted provider outage and resumes from the completed checkpoint (table=%s)", async (scenario) => {
  const table = scenario !== "text";
  vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
  const { stage, state, stored, vision } = harness(1);
  Object.assign(state.run.pipeline, { quality: "auto", visionFallback: true, ladder: { maxRung: "intelligent" } });
  state.artifactLedger.record(VISION_ROUTING_VERSION_SLOT, "v3");
  const id = "mixed-doc";
  const canonical = buildCanonicalDocumentFromMarkdown({ documentId: id, text: "", pageCount: 1, extractor: "fixture" });
  const classification = scanClassification(id);
  for (const [slot, value] of Object.entries({ "canonical-document": canonical, classification, "extraction-contract":
    buildExtractionContract({ documentId: id, markdown: "", extractor: "fixture", strategy: "test", extractionTimeMs: 1, pageCount: 1, canonicalDocument: canonical }) })) {
    stored.set(slot, value);
    state.artifactLedger.recordDocument(id, slot, "s3://b/" + slot);
  }
  const failure = new ProviderRetryableError("provider unavailable", "vision", 503, null, 3);
  vision.mockRejectedValue(failure);
  const expectedReason = table && scenario !== "unrelated" ? "smartest-provider-exhausted-auto-table" : "smartest-provider-exhausted-auto-ocr";
  if (table) {
    vi.stubEnv("DOCSLURP_TABLE_REGION_READS", "on");
    ocr.text = "MVIDIA shipments\nNorth 10 20\nSouth 30 40\nWest 50 60";
    if (scenario === "ocr-figure") ocr.text += "\nNorth 99999 20\n" + "The unrelated annual report continues here. ".repeat(20);
    const markup = scenario === "unrelated" ? "<table><tr><td>Dogs</td><td>Cats</td></tr><tr><td>Birds</td><td>Fish</td></tr></table>" : "<table><tr><td>North</td><td>10</td><td>20</td></tr><tr><td>South</td><td>30</td><td>40</td></tr><tr><td>West</td><td>50</td><td>60</td></tr></table>";
    vision.mockRejectedValueOnce(failure).mockImplementationOnce(async (...args) => {
      expect(args[7]).toEqual({ documentAttemptLimit: 1 });
      const accept = args[8];
      return { text: (await accept(markup)) ?? "", costCents: 0.01, latencyMs: 5, inputTokens: 10, outputTokens: 10,
        model: "fixture", runtime: "fixture", usageSource: "provider", prompt: "table-region", baseUrl: null };
    });
  }
  await stage.run(state);
  expect(state.documentStage(id, "vision-extract")?.status).toBe("completed");
  const markdown = state.artifactLedger.readDocument(id, "markdown");
  const text = stored.get(markdown!.replace("s3://b/", ""));
  if (scenario === "unrelated") expect(text).not.toContain("<table>");
  else expect(text).toContain(table ? "<td>North</td>" : "OCR page 1");
  if (scenario === "ocr-figure") expect(text).toContain("99999");
  if (table) expect(text).toContain("MVIDIA shipments");
  expect([...stored.values()]).toContainEqual(expect.objectContaining({ pagesDetail: [
    expect.objectContaining({ fallbackUsed: true, fallbackReason: expectedReason })] }));
  await stage.run(state);
  expect(ocr.calls).toHaveLength(1);
  expect(vision).toHaveBeenCalledTimes(table ? 2 : 1);
});

it("leaves a transient provider failure retryable until the page task reaches its last attempt", async () => {
  vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
  const { stage, state, vision } = harness(1);
  Object.assign(state.run.pipeline, { quality: "auto", ladder: { maxRung: "intelligent" } });
  vision.mockRejectedValue(new ProviderRetryableError("provider unavailable", "vision", 503, null, 3));
  const task = { runId: state.run.id, documentId: "mixed-doc", pageNumber: 1, pageCount: 1, vision: state.run.pipeline.vision };
  await expect(stage.runPageTask(state, task)).rejects.toThrow("provider unavailable");
  expect(ocr.calls).toHaveLength(0);
  expect(await stage.runPageTask(state, { ...task, finalProviderAttempt: true })).toMatchObject({
    text: "OCR page 1", fallbackReason: "smartest-provider-exhausted-auto-ocr" });
  expect(ocr.calls).toHaveLength(1);
});


it("preserves the primary failure when the classifier has no scan evidence", async () => {
  vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
  const { stage, state, stored, vision } = harness(1);
  Object.assign(state.run.pipeline, { quality: "auto", ladder: { maxRung: "intelligent" } });
  const native = scanClassification("mixed-doc");
  native.pages[0]!.ocrDecision = { authorized: false, confidence: 1, signals: [] };
  stored.set("classification", native);
  vision.mockRejectedValue(new ProviderRetryableError("provider unavailable", "vision", 503, null, 3));
  await expect(stage.runPageTask(state, { runId: state.run.id, documentId: "mixed-doc", pageNumber: 1,
    pageCount: 1, vision: state.run.pipeline.vision, finalProviderAttempt: true })).rejects.toThrow("provider unavailable");
  expect(ocr.calls).toHaveLength(0);
});
