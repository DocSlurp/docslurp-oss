import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Document } from "../models.js";
import { PdfRasterCache, PdfSourceCache } from "../pipeline/pdf-asset-cache.js";
import { registerExtractorPlugin, resetExtractorPluginsForTest } from "../extractors/plugins.js";
import { runWithPerfContext } from "../lib/perf-context.js";
import { budgetedLongEdge, modelImageTarget, visionPageRenderTarget, type PageRenderTarget } from "../lib/raster-fit.js";
import { pageReaderImageBounds } from "../ocr/page-reader.js";
import { targetEdgeDpi } from "../lib/raster-bounds.js";
import { CommandRunner } from "../tools/runner.js";

/**
 * A model's page read renders each PDF page in the VM straight at the target long edge and format: Poppler writes the JPEG (or
 * PNG) the model reads, the host checks only its magic bytes, and an in-bounds render costs no image downscale job.
 */
const jpeg = (bytes = 4096) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(bytes - 4, 7)]);
const pngBytes = (bytes = 4096) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(bytes - 8, 7)]);

const roots: string[] = [];
const artifacts = new Map<string, { bytes: Uint8Array; mimeType: string }>();
const downscale = vi.fn();
const sourceStorage = {
  async downloadToTempFile(_key: string, pattern: string) {
    const root = await mkdtemp(path.join(tmpdir(), "page-target-"));
    roots.push(root);
    const filePath = path.join(root, pattern.replace("*", "fixture"));
    await writeFile(filePath, Buffer.from("%PDF-1.7 test"));
    return filePath;
  },
};
const storage = {
  async objectSize(key: string) { return artifacts.get(key)?.bytes.byteLength ?? null; },
  async putBytes(key: string, bytes: Uint8Array, mimeType: string) { artifacts.set(key, { bytes, mimeType }); },
  uri(key: string) { return `s3://test/${key}`; },
};
const pdf = (): Document => ({
  parseSourceDecision: "unscanned-allowed", id: "pdf-1", userId: "user-1", runId: "run-1", filename: "a.pdf", mimeType: "application/pdf",
  sourceKey: "sources/a.pdf", status: "processing", extractionMode: "auto", pageCount: 1, createdAt: new Date(), updatedAt: new Date(),
} as Document);

function pdfRunner(output: { ext: "jpg" | "png"; bytes: Buffer | ((edge: number) => Buffer) }) {
  const renders: unknown[][] = [];
  return {
    renders,
    async pdfPageSizes(_source: string, first: number, last: number) { return { binary: "pdfinfo", args: [String(first), String(last)], available: true }; },
    async renderPdfPageRange(...args: unknown[]) {
      renders.push(args);
      return { binary: "pdftoppm", args: [args[1] as string, String(args[5])], available: true };
    },
    async run(plan: { binary?: string; args: string[] }) {
      if (plan.binary === "pdfinfo") return { stdout: "Pages:           1\nPage    1 size: 612 x 792 pts (letter)\nPage    1 rot:  0\n", stderr: "" };
      await writeFile(`${plan.args[0]}-1.${output.ext}`, typeof output.bytes === "function" ? output.bytes(Number(plan.args[1])) : output.bytes);
      return { stdout: "", stderr: "" };
    },
  };
}

async function renderPdf(runner: ReturnType<typeof pdfRunner>, args: { target?: PageRenderTarget; maxLongEdgePx?: number; dpi?: number; byteBudget?: { maxBytes: number; minLongEdgePx: number } } = {}) {
  const sourceCache = new PdfSourceCache(sourceStorage as never);
  const cache = new PdfRasterCache(runner as never, storage as never, sourceCache);
  try {
    return await runWithPerfContext({ runId: "run-1", scope: "document", stageName: "vision-extract", pushPerformance: () => {}, pushUsage: () => {} },
      () => cache.renderSelectedPages({ document: pdf(), runId: "run-1", pageNumbers: [1], ...args }));
  } finally {
    await sourceCache.clear();
  }
}

beforeEach(() => {
  resetExtractorPluginsForTest();
  registerExtractorPlugin({ apiVersion: 1, name: "fit", imageDownscale: { id: "fit", maxCostCents: 1, maxSourceBytes: 1 << 30, downscale } } as never);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  resetExtractorPluginsForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  downscale.mockReset();
  artifacts.clear();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("visionPageRenderTarget", () => {
  it("defaults to a 2048 px JPEG at quality 85", () => {
    expect(visionPageRenderTarget(undefined, {})).toEqual({ longEdgePx: 2048, format: "jpeg", jpegQuality: 85 });
  });

  it("is lowered by the model profile's edge and the global raster edge, never raised", () => {
    expect(visionPageRenderTarget(1540, {})?.longEdgePx).toBe(1540);
    expect(visionPageRenderTarget(undefined, { DOCSLURP_VISION_PAGE_LONG_EDGE: "3072", DOCSLURP_VISION_RASTER_MAX_LONG_EDGE: "2500" })?.longEdgePx).toBe(2500);
    expect(visionPageRenderTarget(4000, { DOCSLURP_VISION_PAGE_LONG_EDGE: "1440" })?.longEdgePx).toBe(1440);
  });

  it("reads format and quality, and switches off with legacy", () => {
    expect(visionPageRenderTarget(undefined, { DOCSLURP_VISION_PAGE_FORMAT: "png" })?.format).toBe("png");
    expect(visionPageRenderTarget(undefined, { DOCSLURP_VISION_PAGE_JPEG_QUALITY: "92" })?.jpegQuality).toBe(92);
    expect(visionPageRenderTarget(undefined, { DOCSLURP_VISION_PAGE_RENDER: "legacy" })).toBeUndefined();
  });

  it("throws on an invalid value instead of rendering something else", () => {
    expect(() => visionPageRenderTarget(undefined, { DOCSLURP_VISION_PAGE_FORMAT: "webp" })).toThrow(/jpeg or png/);
    expect(() => visionPageRenderTarget(undefined, { DOCSLURP_VISION_PAGE_JPEG_QUALITY: "100" })).toThrow(/50 to 95/);
    expect(() => visionPageRenderTarget(undefined, { DOCSLURP_VISION_PAGE_LONG_EDGE: "8000" })).toThrow(/256 to 4000/);
    expect(() => visionPageRenderTarget(undefined, { DOCSLURP_VISION_PAGE_RENDER: "on" })).toThrow(/target or legacy/);
  });
});

describe("targetEdgeDpi", () => {
  it("renders the long edge at the target, at most 300 dpi", () => {
    expect(targetEdgeDpi(612, 792, 2048)).toBeCloseTo(2048 * 72 / 792);
    expect(targetEdgeDpi(612, 792, 3072)).toBeCloseTo(279.27, 1);
    expect(targetEdgeDpi(200, 300, 3072)).toBe(300);
  });
});

describe("pdftoppm JPEG plan", () => {
  it("asks Poppler for the JPEG directly and keeps the source and prefix as checked file arguments", async () => {
    const runner = new CommandRunner();
    const jpegPlan = await runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 1, 186, 2048, { format: "jpeg", quality: 85 });
    expect(jpegPlan.args.slice(0, 4)).toEqual(["-jpeg", "-jpegopt", "quality=85", "-cropbox"]);
    expect(jpegPlan.args).toContain("2048");
    const pngPlan = await runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 1, 186, 2048);
    expect(pngPlan.args[0]).toBe("-png");
    // The two file operands follow the same flags either way.
    expect(jpegPlan.args.slice(-2)).toEqual(pngPlan.args.slice(-2));
    await expect(runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 1, 186, 2048, { format: "jpeg", quality: 0 })).rejects.toThrow(/quality/);
  });
});

describe("PDF page renders at a model target", () => {
  const target: PageRenderTarget = { longEdgePx: 2048, format: "jpeg", jpegQuality: 85 };

  it("renders the JPEG at the target edge and DPI from the page size, stored with no VM fit job", async () => {
    const runner = pdfRunner({ ext: "jpg", bytes: jpeg(600_000) });
    const [page] = await renderPdf(runner, { target });
    expect(runner.renders).toHaveLength(1);
    const [, , first, last, dpi, edge, encoding] = runner.renders[0]!;
    expect([first, last, edge]).toEqual([1, 1, 2048]);
    expect(dpi).toBeCloseTo(2048 * 72 / 792);
    expect(encoding).toEqual({ format: "jpeg", quality: 85 });
    expect(downscale).not.toHaveBeenCalled();
    expect(page).toMatchObject({ mimeType: "image/jpeg", widthPx: 1583, heightPx: 2048, dpi: undefined, cacheHit: false });
    expect(page!.artifactKey).toMatch(/\/v3-target2048-jpeg85\/page-1\.jpg$/);
    expect(artifacts.get(page!.artifactKey)?.mimeType).toBe("image/jpeg");

    const [again] = await renderPdf(runner, { target });
    expect(again).toMatchObject({ artifactKey: page!.artifactKey, cacheHit: true, mimeType: "image/jpeg" });
    expect(runner.renders).toHaveLength(1);
  });

  it("never renders above the model profile's edge", async () => {
    const runner = pdfRunner({ ext: "jpg", bytes: jpeg() });
    await renderPdf(runner, { target, maxLongEdgePx: 1540 });
    const [, , , , dpi, edge] = runner.renders[0]!;
    expect(edge).toBe(1540);
    expect(dpi).toBeCloseTo(1540 * 72 / 792);
  });

  it("refuses VM output that is not the planned JPEG", async () => {
    const runner = pdfRunner({ ext: "jpg", bytes: pngBytes() });
    await expect(renderPdf(runner, { target })).rejects.toThrow(/not a JPEG/);
    expect(artifacts.size).toBe(0);
  });

  it("keeps a PNG target, and the legacy render, under their own keys", async () => {
    const png = pdfRunner({ ext: "png", bytes: pngBytes() });
    const [pngPage] = await renderPdf(png, { target: { ...target, format: "png" } });
    expect(png.renders[0]![6]).toBeUndefined();
    expect(pngPage).toMatchObject({ mimeType: "image/png" });
    expect(pngPage!.artifactKey).toMatch(/\/v3-target2048-png\/page-1\.png$/);

    const legacy = pdfRunner({ ext: "png", bytes: pngBytes() });
    const [legacyPage] = await renderPdf(legacy);
    expect(legacy.renders[0]![4]).toBe(150);
    expect(legacyPage).toMatchObject({ mimeType: "image/png", dpi: 150 });
    expect(legacyPage!.artifactKey).toMatch(/\/v2-150dpi\/page-1\.png$/);
  });

  it("never refits a render here: one over the byte budget is stored as rendered for the vision guard to bound", async () => {
    const runner = pdfRunner({ ext: "jpg", bytes: jpeg(5 * 1024 * 1024) });
    const [page] = await renderPdf(runner, { target });
    expect(downscale).not.toHaveBeenCalled();
    expect(page!.artifactKey).toMatch(/\/v3-target2048-jpeg85\/page-1\.jpg$/);
    expect(page).toMatchObject({ mimeType: "image/jpeg", sizeBytes: 5 * 1024 * 1024 });
  });
});

describe("model-bound renders over the byte budget", () => {
  const MiB = 1024 * 1024;
  // A dense scan: PNG bytes grow with the pixel area, 5 MiB at 3072 px on the long edge.
  const denseScan = (edge: number) => pngBytes(Math.round(5 * MiB * (edge / 3072) ** 2));
  const budget = { maxBytes: 3 * MiB, minLongEdgePx: 1024 };
  // A scan whose page box renders past 3072 px (Letter at 300 dpi), capped at the reader's 3072.
  const scan = { maxLongEdgePx: 3072, dpi: 300, byteBudget: budget };

  it("one place decides the budget and the floor", () => {
    expect(modelImageTarget(undefined, {})).toMatchObject({ targetLongEdgePx: 3072, maxBytes: 3 * MiB, minLongEdgePx: 1024 });
    expect(pageReaderImageBounds({ maxImageBytes: 8 * MiB, maxLongEdgePx: 3072 }, {})).toEqual({ maxBytes: 3 * MiB, maxLongEdgePx: 3072, minLongEdgePx: 1024 });
  });

  it("scales the edge by the square root of the byte overshoot, with a margin, down to the floor", () => {
    const next = budgetedLongEdge(3072, 5 * MiB, 3 * MiB)!;
    expect(next).toBe(Math.floor(3072 * Math.sqrt(3 / 5) * 0.9));
    expect(budgetedLongEdge(1200, 40 * MiB, 3 * MiB)).toBe(1024);
    expect(budgetedLongEdge(1024, 40 * MiB, 3 * MiB)).toBeNull();
    expect(budgetedLongEdge(3072, 2 * MiB, 3 * MiB)).toBeNull();
  });

  it("renders a dense scan over the budget at 3072 again, smaller, as a PNG the reader accepts", async () => {
    const runner = pdfRunner({ ext: "png", bytes: denseScan });
    const [page] = await renderPdf(runner, scan);
    expect(runner.renders.map((r) => r[5])).toEqual([3072, Math.floor(3072 * Math.sqrt(3 / 5) * 0.9)]);
    expect(runner.renders[1]![6]).toBeUndefined();
    expect(page).toMatchObject({ mimeType: "image/png", heightPx: runner.renders[1]![5] });
    expect(page!.sizeBytes).toBeLessThanOrEqual(3 * MiB);
    expect(downscale).not.toHaveBeenCalled();
    expect(page!.artifactKey).toMatch(/-max3145728-min1024\/page-1\.png$/);
  });

  it("stores a page that cannot fit even at the minimum edge over the budget, for the reader to refuse", async () => {
    // 40 MiB at 3072 px is still 4.4 MiB at the 1024 px floor.
    const runner = pdfRunner({ ext: "png", bytes: (edge) => pngBytes(Math.round(40 * MiB * (edge / 3072) ** 2)) });
    const [page] = await renderPdf(runner, scan);
    expect(runner.renders.map((r) => r[5])).toEqual([3072, 1024]);
    expect(page!.sizeBytes).toBeGreaterThan(3 * MiB);
  });

  it("starts no second render for a page within the budget", async () => {
    const runner = pdfRunner({ ext: "png", bytes: pngBytes(900_000) });
    await renderPdf(runner, scan);
    expect(runner.renders).toHaveLength(1);
  });
});
