import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPipelineFeatures } from "@docslurp/shared";
import { afterEach, describe, expect, it, vi } from "vitest";

const ocr = vi.hoisted(() => ({ calls: [] as Array<{ pages: number[]; kind: string; source: string }>, mode: "read" as "read" | "empty" | "refuse" | "infra" }));
vi.mock("../ocr/read-document.js", () => ({
  ocrDocument: async (args: { pages: number[]; kind: string; source: string; beforeCharging?: (frames: number) => Promise<void> }) => {
    ocr.calls.push({ pages: [...args.pages], kind: args.kind, source: args.source });
    if (ocr.mode === "refuse") {
      const { OcrDeterministicFailure } = await import("../ocr/mode.js");
      throw new OcrDeterministicFailure("vm ocr: input refused (too-many-pixels)", "input");
    }
    if (ocr.mode === "infra") {
      const { OcrInfrastructureError } = await import("../ocr/mode.js");
      throw new OcrInfrastructureError("VM creation failed");
    }
    await args.beforeCharging?.(1);
    return { pages: args.pages.map((pageNumber) => ({ pageNumber, text: ocr.mode === "empty" ? "" : `OCR text ${pageNumber}`, reader: "multi" })), unreadPages: [], chargedPages: args.pages };
  },
}));
vi.mock("../ocr/hosted-reader.js", () => ({ createHostedOcrReader: () => null }));

const { VisionExtractStage } = await import("../stages/vision-extract.js");
const { WorkflowState } = await import("../pipeline/pipeline.js");
const { bindMemoryPageBasis } = await import("../pipeline/page-basis-memory.js");
const { RasterFitRefusedError, RasterFitUnavailableError } = await import("../lib/raster-fit.js");
const { VisionOutputRejectedError } = await import("../tools/vision-stream.js");
const { buildVisionPageFacts } = await import("../pipeline/page-facts.js");

/**
 * An uploaded image on Smartest never completes silently empty: an empty, rejected or failed vision read (after the other
 * hosts and the fallback model) and a VM refusal to fit the upload degrade to the OCR engine, recorded as a failed read so
 * the ingest report warns. Infrastructure and a missing downscale provider stay errors, never a host decode.
 */
function harness(render: "ok" | "refused" | "unavailable" = "ok") {
  const renders: Array<Record<string, unknown>> = [];
  const document = { id: "photo-doc", filename: "photo.png", mimeType: "image/png", sourceKey: "photo.png", pageCount: 1 } as never;
  const state = WorkflowState.create({ id: "photo-run", orgId: "org-1", userId: "user-1", spentCents: 0, pipeline: { ...defaultPipelineFeatures } } as never, [document]);
  bindMemoryPageBasis(state);
  const rasters = {
    sourcePath: async () => "/cache/photo.png",
    renderSelectedPages: async (args: Record<string, unknown>) => {
      renders.push(args);
      if (render === "refused") throw new RasterFitRefusedError("too-many-pixels", "too-many-pixels");
      if (render === "unavailable") throw new RasterFitUnavailableError();
      return [{ pageNumber: 1, artifactKey: "p1", artifactUri: "s3://b/p1", mimeType: "image/jpeg", widthPx: 2304, heightPx: 3072, sizeBytes: 1000, customerOriginal: true }];
    },
  };
  const storage = { downloadToTempFile: async () => join(await mkdtemp(join(process.env.TMPDIR || tmpdir(), "vision-photo-")), "page.jpg") };
  const stage = new VisionExtractStage({} as never, storage as never, {} as never, rasters as never);
  const internals = stage as unknown as { callVisionOnImage: (...args: any[]) => Promise<any>; extractVisionPagesFromCache: (...args: any[]) => Promise<any[]> };
  const vision = vi.spyOn(internals, "callVisionOnImage");
  const skips = new Map();
  const read = () => internals.extractVisionPagesFromCache(state, document, state.run.pipeline.vision, [1], undefined, undefined, undefined, false, { skips });
  return { read, renders, vision, skips, state };
}

afterEach(() => { vi.unstubAllEnvs(); ocr.calls = []; ocr.mode = "read"; vi.restoreAllMocks(); });

describe("an uploaded image's vision read degrades to OCR", () => {
  it("asks the raster cache to fit the upload to the default edge, and sends the fitted size on", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = harness();
    h.vision.mockImplementation(async (_s, _d, _v, image) => ({ pageNumber: image.pageNumber, inputTokens: 1, outputTokens: 1, latencyMs: 1, text: "vision text" }));
    const outputs = await h.read();
    expect(h.renders[0]).toMatchObject({ maxLongEdgePx: 3072, rasterFit: { recordUsage: expect.any(Function) } });
    expect(h.vision.mock.calls[0]![3]).toMatchObject({ mimeType: "image/jpeg", widthPx: 2304, heightPx: 3072 });
    expect(outputs.map((page) => page.text)).toEqual(["vision text"]);
    expect(ocr.calls).toEqual([]);
  });

  it.each([
    ["an empty answer", async () => ({ pageNumber: 1, inputTokens: 1, outputTokens: 0, latencyMs: 1, text: "  " })],
    ["a rejected read", async () => { throw new VisionOutputRejectedError("empty output", [], 1, 0, undefined); }],
  ])("reads the image with OCR after %s and records it as a failed vision read", async (_label, answer) => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = harness();
    h.vision.mockImplementation(answer as never);
    const outputs = await h.read();
    expect(ocr.calls).toEqual([{ pages: [1], kind: "image", source: "/cache/photo.png" }]);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ pageNumber: 1, text: "OCR text 1", runtime: "ocr-vm", fallbackUsed: true, fallbackReason: "ocr-fallback", usageSource: "ocr-ledger", costCents: 0 });
    expect(outputs[0].degradedFrom).toMatch(/^(rejected|failed)$/);
    expect(h.skips.has(1)).toBe(false);
    const [fact] = buildVisionPageFacts({ documentId: "photo-doc", runId: "photo-run", pageCount: 1, selected: [1], processed: outputs, outcomes: h.skips });
    expect(fact!.visionStatus).not.toBe("extracted");
  });

  it("reads with OCR when the VM refuses to fit the upload (a decompression bomb), without a vision call", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = harness("refused");
    const outputs = await h.read();
    expect(h.vision).not.toHaveBeenCalled();
    expect(outputs[0]).toMatchObject({ text: "OCR text 1", degradedFrom: "failed" });
  });

  it("leaves the page a failed read (never an empty success) when OCR finds nothing or refuses", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const mode of ["empty", "refuse"] as const) {
      ocr.mode = mode;
      const h = harness();
      h.vision.mockImplementation(async () => ({ pageNumber: 1, inputTokens: 1, outputTokens: 0, latencyMs: 1, text: "" }));
      expect(await h.read()).toEqual([]);
      expect(h.skips.get(1)).toMatchObject({ pageNumber: 1, outcome: "rejected" });
    }
  });

  it("keeps OCR infrastructure as an error (retried), never a host fallback", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    ocr.mode = "infra";
    const h = harness();
    h.vision.mockImplementation(async () => ({ pageNumber: 1, inputTokens: 1, outputTokens: 0, latencyMs: 1, text: "" }));
    await expect(h.read()).rejects.toMatchObject({ name: "OcrInfrastructureError" });
  });

  it("degrades to OCR with a logged alert when no downscale provider is registered: no vision call, no host decode", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const missing = harness("unavailable");
    const outputs = await missing.read();
    expect(missing.vision).not.toHaveBeenCalled();
    expect(outputs[0]).toMatchObject({ text: "OCR text 1", degradedFrom: "failed" });
    expect(ocr.calls).toEqual([{ pages: [1], kind: "image", source: "/cache/photo.png" }]);
    expect(errors.mock.calls.some((call) => String(call[0]).includes("ALERT") && String(call[0]).includes("reason=no-provider"))).toBe(true);
  });

  it("buys no eager fit for a run whose vision requests are already refused (cached sticky stop)", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = harness();
    const { visionGuardFor } = await import("../lib/vision-attempt-guard.js");
    (visionGuardFor(h.state) as unknown as { stopped: unknown }).stopped = { reason: "rejection-breaker", sticky: true };
    h.vision.mockImplementation(async (_s, _d, _v, image) => ({ pageNumber: image.pageNumber, inputTokens: 1, outputTokens: 1, latencyMs: 1, text: "vision text" }));
    await h.read();
    expect(h.renders.filter((render) => "rasterFit" in render)).toEqual([]);
  });

  it("with OCR off, an empty image read is a failed read, not an empty page", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "off");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = harness();
    h.vision.mockImplementation(async () => ({ pageNumber: 1, inputTokens: 1, outputTokens: 0, latencyMs: 1, text: "" }));
    expect(await h.read()).toEqual([]);
    expect(h.skips.get(1)).toMatchObject({ outcome: "rejected" });
    expect(ocr.calls).toEqual([]);
  });
});
