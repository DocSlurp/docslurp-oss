import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { CommandDeadlineError, CommandRunner } from "../tools/runner.js";
import { modelPageRenderArgs } from "../tools/vision-runtime.js";
import { headerOnlyImage, renderedPageImage, truncatedImage } from "../test/rendered-images.js";

/**
 * A model's page read renders each PDF page in the VM straight at the target long edge and format: Poppler writes the JPEG (or
 * PNG) the model reads, the host checks only its magic bytes, and an in-bounds render costs no image downscale job.
 */
/** A real JPEG page render of `bytes` bytes and `width` x `height` (test/rendered-images.ts). */
const jpeg = (bytes = 4096, width = 1583, height = 2048) => renderedPageImage("jpg", width, height, bytes);
/** A real PNG page render of `bytes` bytes and `width` x `height`. */
const pngBytes = (bytes = 4096, width = 1583, height = 2048) => renderedPageImage("png", width, height, bytes);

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
const pdf = (pageCount = 1): Document => ({
  parseSourceDecision: "unscanned-allowed", id: "pdf-1", userId: "user-1", runId: "run-1", filename: "a.pdf", mimeType: "application/pdf",
  sourceKey: "sources/a.pdf", status: "processing", extractionMode: "auto", pageCount, createdAt: new Date(), updatedAt: new Date(),
} as Document);

interface RunnerOutput {
  ext: "jpg" | "png";
  /** File size of page `page` rendered at long edge `edge`. */
  bytes: number | ((edge: number, page: number) => number);
  /** Replaces the image the fake VM writes (a malformed output). */
  raw?: (edge: number, page: number, retry: boolean) => Buffer | undefined | Promise<Buffer | undefined>;
  pageCount?: number;
  /** Page box in points (default Letter). */
  box?: [number, number];
  /** Called before a smaller re-render runs. */
  onRetry?: (plan: { args: string[]; usageMetadata?: Record<string, unknown>; deadlineAt?: number; timeoutMs?: number }, signal?: AbortSignal) => Promise<void> | void;
  /** Smaller re-renders plan as unavailable (no capacity for the tool). */
  retryUnavailable?: boolean;
}

/**
 * A fake VM that writes Poppler's file names: `<prefix>-<page>.<ext>`, the page number zero-padded to the width of the
 * document's page count (page 7 of 12 is `-07`), and a complete image whose header is the planned size.
 */
function pdfRunner(output: RunnerOutput) {
  const renders: unknown[][] = [];
  const pageCount = output.pageCount ?? 1;
  const [widthPt, heightPt] = output.box ?? [612, 792];
  const written: string[] = [];
  return {
    renders,
    written,
    async pdfPageSizes(_source: string, first: number, last: number) { return { binary: "pdfinfo", args: [String(first), String(last)], available: true }; },
    async renderPdfPageRange(...args: unknown[]) {
      const retry = String(args[1]).includes("docslurp-page-budget-");
      if (!(retry && output.retryUnavailable)) renders.push(args);
      return { binary: "pdftoppm", args: [args[1] as string, String(args[5]), String(args[2]), String(args[3])], available: !(retry && output.retryUnavailable) };
    },
    async run(plan: { binary?: string; args: string[]; usageMetadata?: Record<string, unknown>; deadlineAt?: number; timeoutMs?: number }, signal?: AbortSignal) {
      if (plan.binary === "pdfinfo") {
        const [first, last] = plan.args.map(Number) as [number, number];
        const lines = Array.from({ length: last - first + 1 }, (_, i) => `Page ${String(first + i).padStart(4)} size: ${widthPt} x ${heightPt} pts\nPage ${String(first + i).padStart(4)} rot:  0`);
        return { stdout: `Pages:           ${pageCount}\n${lines.join("\n")}\n`, stderr: "" };
      }
      const [prefix, edgeArg, firstArg, lastArg] = plan.args as [string, string, string, string];
      const edge = Number(edgeArg);
      const retry = plan.usageMetadata?.renderRetry !== undefined;
      if (retry) await output.onRetry?.(plan, signal);
      signal?.throwIfAborted();
      const long = Math.max(widthPt, heightPt);
      const width = widthPt >= heightPt ? edge : Math.ceil(widthPt * edge / long);
      const height = heightPt > widthPt ? edge : Math.ceil(heightPt * edge / long);
      for (let page = Number(firstArg); page <= Number(lastArg); page += 1) {
        const size = typeof output.bytes === "function" ? output.bytes(edge, page) : output.bytes;
        const image = (await output.raw?.(edge, page, retry)) ?? await (output.ext === "jpg" ? jpeg(size, width, height) : pngBytes(size, width, height));
        const file = `${prefix}-${String(page).padStart(String(pageCount).length, "0")}.${output.ext}`;
        written.push(file);
        await writeFile(file, image);
      }
      return { stdout: "", stderr: "" };
    },
  };
}

async function renderPdf(runner: ReturnType<typeof pdfRunner>, args: {
  target?: PageRenderTarget; maxLongEdgePx?: number; dpi?: number; byteBudget?: { maxBytes: number; minLongEdgePx: number };
  pageNumbers?: number[]; pageCount?: number; signal?: AbortSignal;
} = {}) {
  const sourceCache = new PdfSourceCache(sourceStorage as never);
  const cache = new PdfRasterCache(runner as never, storage as never, sourceCache);
  const { pageNumbers = [1], pageCount = 1, ...rest } = args;
  try {
    return await runWithPerfContext({ runId: "run-1", scope: "document", stageName: "vision-extract", pushPerformance: () => {}, pushUsage: () => {} },
      () => cache.renderSelectedPages({ document: pdf(pageCount), runId: "run-1", pageNumbers, ...rest }));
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
  it("asks Poppler for the JPEG directly, then checks the output in the same command, with source and prefix as checked file arguments", async () => {
    const runner = new CommandRunner();
    const jpegPlan = await runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 1, 186, 2048, { format: "jpeg", quality: 85 });
    // One VM command: pdftoppm, then the render check (scripts/render_check.py, as text) on what it wrote.
    expect(jpegPlan.binary).toBe("bash");
    const script = jpegPlan.args[jpegPlan.args.indexOf("-c") + 1]!;
    expect(script).toMatch(/err=\$\(pdftoppm "\$@" 2>&1 >\/dev\/null\)/);
    expect(script).toMatch(/\[\[ \$mode == full \]\] \|\| exit 0\nexec prlimit .* python3 -I -c "\$check"/);
    expect(jpegPlan.args).toContain(await readFile(path.join(__dirname, "../../scripts/render_check.py"), "utf8"));
    const poppler = (plan: { args: string[] }) => plan.args.slice(plan.args.findIndex((arg) => arg === "-jpeg" || arg === "-png"));
    // No planned pixel counts: nothing to screen against, so the command decodes in full.
    const operands = (plan: { args: string[] }) => plan.args.slice(plan.args.indexOf("render-pdf-pages") + 1, plan.args.indexOf("render-pdf-pages") + 7);
    expect(operands(jpegPlan)).toEqual(["jpg", "2048", "full", "", "20000", "1500000"]);
    const screened = await runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 2, 186, 2048, { format: "jpeg", quality: 85 }, { pixels: [100, 200] });
    expect(operands(screened)).toEqual(["jpg", "2048", "screen", "100,200", "20000", "1500000"]);
    const forced = await runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 2, 186, 2048, { format: "png" }, { full: true, pixels: [100, 200] });
    expect(operands(forced)).toEqual(["png", "2048", "full", "", "6000", "3200000"]);
    const short = await runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 2, 186, 2048, { format: "png" }, { pixels: [100] });
    expect(operands(short)[2]).toBe("full");
    expect(poppler(jpegPlan).slice(0, 4)).toEqual(["-jpeg", "-jpegopt", "quality=85", "-cropbox"]);
    expect(poppler(jpegPlan)).toContain("2048");
    const pngPlan = await runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 1, 186, 2048);
    expect(poppler(pngPlan)[0]).toBe("-png");
    // The two file operands follow the same flags either way, after `--`.
    expect(jpegPlan.args.slice(-3)).toEqual(["--", "/in/a.pdf", "/out/p"]);
    expect(jpegPlan.args.slice(-3)).toEqual(pngPlan.args.slice(-3));
    await expect(runner.renderPdfPageRange("/in/a.pdf", "/out/p", 1, 1, 186, 2048, { format: "jpeg", quality: 0 })).rejects.toThrow(/quality/);
  });
});

describe("PDF page renders at a model target", () => {
  const target: PageRenderTarget = { longEdgePx: 2048, format: "jpeg", jpegQuality: 85 };

  it("renders the JPEG at the target edge and DPI from the page size, stored with no VM fit job", async () => {
    const runner = pdfRunner({ ext: "jpg", bytes: 600_000 });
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
    const runner = pdfRunner({ ext: "jpg", bytes: 4096 });
    await renderPdf(runner, { target, maxLongEdgePx: 1540 });
    const [, , , , dpi, edge] = runner.renders[0]!;
    expect(edge).toBe(1540);
    expect(dpi).toBeCloseTo(1540 * 72 / 792);
  });

  it("refuses VM output that is not the planned JPEG", async () => {
    const runner = pdfRunner({ ext: "jpg", bytes: 4096, raw: () => pngBytes() });
    await expect(renderPdf(runner, { target })).rejects.toThrow(/not a JPEG/);
    expect(artifacts.size).toBe(0);
  });

  it("keeps a PNG target, and the legacy render, under their own keys", async () => {
    const png = pdfRunner({ ext: "png", bytes: 4096 });
    const [pngPage] = await renderPdf(png, { target: { ...target, format: "png" } });
    expect(png.renders[0]![6]).toEqual({ format: "png" });
    // A first render gets the cheap screen with each page's planned pixel count; the full decode only when it is suspect.
    expect(png.renders[0]![7]).toEqual({ full: false, pixels: [expect.any(Number)] });
    expect(pngPage).toMatchObject({ mimeType: "image/png" });
    expect(pngPage!.artifactKey).toMatch(/\/v3-target2048-png\/page-1\.png$/);

    const legacy = pdfRunner({ ext: "png", bytes: 4096 });
    const [legacyPage] = await renderPdf(legacy);
    expect(legacy.renders[0]![4]).toBe(150);
    expect(legacyPage).toMatchObject({ mimeType: "image/png", dpi: 150 });
    expect(legacyPage!.artifactKey).toMatch(/\/v2-150dpi\/page-1\.png$/);
  });

  it("never refits a render here: one over the byte budget is stored as rendered for the vision guard to bound", async () => {
    const runner = pdfRunner({ ext: "jpg", bytes: 5 * 1024 * 1024 });
    const [page] = await renderPdf(runner, { target });
    expect(downscale).not.toHaveBeenCalled();
    expect(page!.artifactKey).toMatch(/\/v3-target2048-jpeg85\/page-1\.jpg$/);
    expect(page).toMatchObject({ mimeType: "image/jpeg", sizeBytes: 5 * 1024 * 1024 });
  });
});

describe("model-bound renders over the byte budget", () => {
  const MiB = 1024 * 1024;
  // A dense scan: PNG bytes grow with the pixel area, 5 MiB at 3072 px on the long edge.
  const denseScan = (edge: number) => Math.round(5 * MiB * (edge / 3072) ** 2);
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
    expect(runner.renders[1]![6]).toEqual({ format: "png" });
    // A smaller render retried for the byte budget is always decoded in full in its command.
    expect(runner.renders.map((r) => (r[7] as { full?: boolean }).full)).toEqual([false, true]);
    expect(page).toMatchObject({ mimeType: "image/png", heightPx: runner.renders[1]![5] });
    expect(page!.sizeBytes).toBeLessThanOrEqual(3 * MiB);
    expect(downscale).not.toHaveBeenCalled();
    expect(page!.artifactKey).toMatch(/-max3145728-min1024\/page-1\.png$/);
  });

  it("stores a page that cannot fit even at the minimum edge over the budget, for the reader to refuse", async () => {
    // 40 MiB at 3072 px is still 4.4 MiB at the 1024 px floor.
    const runner = pdfRunner({ ext: "png", bytes: (edge) => Math.round(40 * MiB * (edge / 3072) ** 2) });
    const [page] = await renderPdf(runner, scan);
    expect(runner.renders.map((r) => r[5])).toEqual([3072, 1024]);
    expect(page!.sizeBytes).toBeGreaterThan(3 * MiB);
  });

  it("starts no second render for a page within the budget", async () => {
    const runner = pdfRunner({ ext: "png", bytes: 900_000 });
    await renderPdf(runner, scan);
    expect(runner.renders).toHaveLength(1);
  });
});

describe("smaller re-renders across documents, batches and failures", () => {
  const MiB = 1024 * 1024;
  const budget = { maxBytes: 3 * MiB, minLongEdgePx: 1024 };
  const target: PageRenderTarget = { longEdgePx: 2048, format: "jpeg", jpegQuality: 85 };
  // Page 7 is dense (8 MiB at 2048 px, by pixel area); every other page is small.
  const denseSeven = (edge: number, page: number) => page === 7 ? Math.round(8 * MiB * (edge / 2048) ** 2) : 200_000;

  it("finds the retry's zero-padded output in a 12-page document and stores every page", async () => {
    const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12 });
    const pages = await renderPdf(runner, { target, byteBudget: budget, pageNumbers: [6, 7, 8], pageCount: 12 });
    expect(runner.written.some((file) => file.endsWith("page-7-7-07.jpg"))).toBe(true);
    expect(pages.map((page) => page.pageNumber)).toEqual([6, 7, 8]);
    const seven = pages.find((page) => page.pageNumber === 7)!;
    expect(seven.sizeBytes).toBeLessThanOrEqual(3 * MiB);
    expect(seven.mimeType).toBe("image/jpeg");
    expect(seven.artifactKey).toMatch(/\/v3-target2048-jpeg85-max3145728-min1024\/page-7\.jpg$/);
    // One first render per page plus one smaller render of page 7, in the same JPEG encoding.
    expect(runner.renders).toHaveLength(4);
    expect(runner.renders[3]![6]).toEqual({ format: "jpeg", quality: 85 });
  });

  it("re-renders one dense page of a paired batch on its own", async () => {
    vi.stubEnv("DOCSLURP_PDF_RASTER_BATCHING", "on");
    const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12 });
    const pages = await renderPdf(runner, { target, byteBudget: budget, pageNumbers: [6, 7], pageCount: 12 });
    expect(runner.renders.map((r) => [r[2], r[3]])).toEqual([[6, 7], [7, 7]]);
    expect(pages.find((page) => page.pageNumber === 7)!.sizeBytes).toBeLessThanOrEqual(3 * MiB);
    expect(pages.find((page) => page.pageNumber === 6)!.sizeBytes).toBe(200_000);
  });

  it("tags each retry's VM usage with its attempt and edge", async () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12, onRetry: (plan) => { seen.push(plan.usageMetadata); } });
    await renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12 });
    expect(seen).toEqual([{ renderRetry: 1, renderEdge: runner.renders[1]![5] }]);
  });

  it("stops after three smaller renders, deleting each one's files, and stores the page over budget for the reader to refuse", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // Bytes that barely shrink with the edge: three attempts stay over budget and above the floor.
    const runner = pdfRunner({
      ext: "jpg", bytes: (edge) => Math.round(10 * MiB * (edge / 2048) ** 0.1), pageCount: 1,
      onRetry: async () => {
        // The previous attempt's output is gone before the next one renders.
        for (const file of runner.written) await expect(access(file)).rejects.toThrow();
      },
    });
    const [page] = await renderPdf(runner, { target, byteBudget: { maxBytes: 3 * MiB, minLongEdgePx: 256 } });
    expect(runner.renders).toHaveLength(4);
    expect(page!.sizeBytes).toBeGreaterThan(3 * MiB);
    const edges = runner.renders.map((r) => r[5] as number);
    expect(edges.at(-1)).toBeGreaterThan(256);
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(new RegExp(`at edge=${edges.at(-1)} after 3 smaller render`));
    // The attempt cap is a settled outcome, not a transient miss: cached under the budgeted key.
    expect(page!.artifactKey).toMatch(/-max3145728-min256\/page-1\.jpg$/);
  });

  it("carries one absolute 120 s deadline into every retry's command", async () => {
    const plans: Array<{ deadlineAt?: number; timeoutMs?: number }> = [];
    const started = Date.now();
    const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12, onRetry: (plan) => { plans.push(plan); } });
    await renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12 });
    expect(plans).toHaveLength(1);
    expect(plans[0]!.deadlineAt).toBeGreaterThanOrEqual(started + 120_000);
    expect(plans[0]!.deadlineAt).toBeLessThanOrEqual(Date.now() + 120_000);
    expect(plans[0]!.timeoutMs).toBeLessThanOrEqual(120_000);
  });

  describe("a retry cut short is never cached as the budgeted render", () => {
    const budgeted = /\/v3-target2048-jpeg85-max3145728-min1024\/page-7\.jpg$/;
    const overBudget = /\/v3-target2048-jpeg85-max3145728-min1024\/over-budget\/page-7\.jpg$/;

    async function expectRetriedNextTime() {
      vi.restoreAllMocks();
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12 });
      const [page] = await renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12 });
      // No budgeted object existed, so the page rendered again and its smaller render is the budgeted one now.
      expect(runner.renders).toHaveLength(2);
      expect(page!.artifactKey).toMatch(budgeted);
      expect(page!.sizeBytes).toBeLessThanOrEqual(3 * MiB);
    }

    it("rejects output that arrives after the deadline (the command exited in time)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      // The render runs and writes its smaller image, but the transfer lands 1 s past the deadline.
      const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12, onRetry: () => { clock.mockReturnValue(now + 121_000); } });
      const [page] = await renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12 });
      expect(runner.renders).toHaveLength(2);
      expect(page!.sizeBytes).toBeGreaterThan(3 * MiB);
      expect(page!.artifactKey).toMatch(overBudget);
      expect([...artifacts.keys()].some((key) => budgeted.test(key))).toBe(false);
      expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toMatch(/arrived after the 120000 ms retry deadline/);
      await expectRetriedNextTime();
    });

    it("keeps the last render when the retry is still queued at the deadline", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12, onRetry: () => { throw new CommandDeadlineError("pdftoppm", "start"); } });
      const [page] = await renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12 });
      expect(page!.artifactKey).toMatch(overBudget);
      expect([...artifacts.keys()].some((key) => budgeted.test(key))).toBe(false);
      await expectRetriedNextTime();
    });

    it("keeps the last render when no smaller render can be planned", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12, retryUnavailable: true });
      const [page] = await renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12 });
      expect(runner.renders).toHaveLength(1);
      expect(page!.artifactKey).toMatch(overBudget);
      await expectRetriedNextTime();
    });

    it("still fails the render on a caller's abort or another error", async () => {
      const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12, onRetry: () => { throw new Error("VM refused"); } });
      await expect(renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12 })).rejects.toThrow(/VM refused/);
      expect(artifacts.size).toBe(0);
    });
  });

  it("an abort during a retry fails the render and stores nothing for that page", async () => {
    const controller = new AbortController();
    const runner = pdfRunner({ ext: "jpg", bytes: denseSeven, pageCount: 12, onRetry: () => controller.abort(new Error("cancelled")) });
    await expect(renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12, signal: controller.signal })).rejects.toThrow();
    expect([...artifacts.keys()].some((key) => key.endsWith("/page-7.jpg"))).toBe(false);
  });

  it.each([
    ["a truncated JPEG with no end marker", async (b: Buffer) => b.subarray(0, b.length - 2), /incomplete JPEG/],
    ["a header-only JPEG (no scan data)", async (b: Buffer) => headerOnlyImage("jpg", b), /incomplete JPEG/],
    ["a JPEG with data after its end marker", async (b: Buffer) => Buffer.concat([b, Buffer.from("trailing"), Buffer.from([0xff, 0xd9])]), /incomplete JPEG/],
    ["a JPEG whose frame header is past the edge", () => jpeg(4096, 5000, 6000), /size out of range/],
    ["a JPEG with no frame header", async () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0]), Buffer.alloc(4096, 7), Buffer.from([0xff, 0xd9])]), /incomplete JPEG/],
  ])("refuses %s on the first render and on a retry", async (_name, corrupt, message) => {
    for (const onRetry of [false, true]) {
      artifacts.clear();
      const runner = pdfRunner({
        ext: "jpg", bytes: denseSeven, pageCount: 12,
        raw: async (edge, page, retry) => retry === onRetry ? corrupt(await jpeg(onRetry ? 1_000_000 : 8 * MiB, Math.ceil(612 * edge / 792), edge)) : undefined,
      });
      await expect(renderPdf(runner, { target, byteBudget: budget, pageNumbers: [7], pageCount: 12 })).rejects.toThrow(message);
      expect(artifacts.size).toBe(0);
    }
  });

  it.each([
    ["with no IEND", async () => (await pngBytes(4096)).subarray(0, 4000)],
    ["with no IDAT (header only)", async () => headerOnlyImage("png", await pngBytes())],
    ["with data after IEND", async () => { const b = await pngBytes(); return Buffer.concat([b, b.subarray(b.length - 12)]); }],
  ])("refuses a PNG %s", async (_name, raw) => {
    const runner = pdfRunner({ ext: "png", bytes: 4096, raw });
    await expect(renderPdf(runner)).rejects.toThrow(/incomplete PNG/);
  });

  it("never plans a target render a pixel past the target edge", async () => {
    // A4 at a 3072 target: the DPI's rounding up would plan 3073.
    const runner = pdfRunner({ ext: "jpg", bytes: 4096, box: [595, 842] });
    await renderPdf(runner, { target: { ...target, longEdgePx: 3072 } });
    expect(runner.renders[0]![5]).toBeLessThanOrEqual(3072);
  });
});

describe("modelPageRenderArgs", () => {
  const vision = { provider: "openrouter", model: "test/model" } as never;

  it("gives every whole-page model read the same target and byte budget; legacy keeps the old key", () => {
    const args = modelPageRenderArgs(vision, {});
    expect(args.target).toEqual({ longEdgePx: 2048, format: "jpeg", jpegQuality: 85 });
    expect(args.byteBudget).toEqual({ maxBytes: 3 * 1024 * 1024, minLongEdgePx: 1024 });
    expect(modelPageRenderArgs(vision, { DOCSLURP_VISION_PAGE_RENDER: "legacy" })).not.toHaveProperty("target");
    expect(modelPageRenderArgs(vision, { DOCSLURP_VISION_PAGE_RENDER: "legacy" })).not.toHaveProperty("byteBudget");
  });
});
