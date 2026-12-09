import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Document } from "../models.js";
import { PdfRasterCache, PdfSourceCache } from "../pipeline/pdf-asset-cache.js";
import { registerExtractorPlugin, resetExtractorPluginsForTest, type ImageDownscaleResult } from "../extractors/plugins.js";
import { runWithPerfContext } from "../lib/perf-context.js";

/**
 * Every image a model may read is bounded, whatever the caller (core: "no image sent to a model fails for its size"): a raster
 * upload over the byte budget, over the long edge, or with a header the host cannot size is fitted in the downscale provider's
 * VM; a small, in-bounds upload costs no VM job; a page render over the byte budget is re-encoded in the VM.
 */
const MiB = 1024 * 1024;
const usage = { provider: "modal", model: "vm", metric: "sandbox_compute", amount: 1, unit: "cent", costCents: 1 };
const fittedJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4092, 3)]);

/** A PNG whose IHDR claims width x height, padded to `bytes`. */
function png(width: number, height: number, bytes = 4096): Buffer {
  const out = Buffer.alloc(Math.max(bytes, 33));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out);
  out.writeUInt32BE(13, 8);
  out.write("IHDR", 12);
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  return out;
}

const roots: string[] = [];
const sources = new Map<string, Buffer>();
const artifacts = new Map<string, { bytes: Uint8Array; mimeType: string }>();
const downscale = vi.fn(async (_input: string, output: string, options: { maxLongEdgePx: number; maxBytes: number }) => {
  await writeFile(output, fittedJpeg);
  const result: ImageDownscaleResult = { mimeType: "image/jpeg", width: Math.min(options.maxLongEdgePx, 1500), height: Math.min(options.maxLongEdgePx, 2000),
    sourceWidth: 2481, sourceHeight: 8053, bytes: fittedJpeg.length };
  return { result, usage: usage as never };
});
const sourceStorage = {
  async downloadToTempFile(key: string, pattern: string) {
    const root = await mkdtemp(path.join(tmpdir(), "raster-bounds-"));
    roots.push(root);
    const filePath = path.join(root, pattern.replace("*", "fixture"));
    await writeFile(filePath, sources.get(key) ?? Buffer.from("pdf bytes"));
    return filePath;
  },
};
const storage = {
  async objectSize(key: string) { return artifacts.get(key)?.bytes.byteLength ?? null; },
  async putBytes(key: string, bytes: Uint8Array, mimeType: string) { artifacts.set(key, { bytes, mimeType }); },
  uri(key: string) { return `s3://test/${key}`; },
};
const noRender = { async pdfPageSizes() { throw new Error("no pdfinfo"); }, async renderPdfPageRange() { throw new Error("no render"); }, async run() { throw new Error("no command"); } };

function upload(id: string, bytes: Buffer, mimeType = "image/png"): Document {
  sources.set(`sources/${id}`, bytes);
  return {
    parseSourceDecision: "unscanned-allowed", id, userId: "user-1", runId: "run-1", filename: `${id}.png`, mimeType,
    sourceKey: `sources/${id}`, status: "processing", extractionMode: "auto", pageCount: 1, sourceBytes: bytes.length,
    createdAt: new Date(), updatedAt: new Date(),
  } as Document;
}

beforeEach(() => {
  resetExtractorPluginsForTest();
  registerExtractorPlugin({ apiVersion: 1, name: "fit", imageDownscale: { id: "fit", maxCostCents: 1, maxSourceBytes: 100 * MiB, downscale } } as never);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  resetExtractorPluginsForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  downscale.mockClear();
  artifacts.clear();
  sources.clear();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Every call here passes no `rasterFit`: the fit is not opt-in, and its spend reaches the stage's usage ledger. */
async function render(document: Document, args: { maxLongEdgePx?: number } = {}) {
  const sourceCache = new PdfSourceCache(sourceStorage as never);
  const cache = new PdfRasterCache(noRender as never, storage as never, sourceCache);
  const pushUsage = vi.fn();
  try {
    const [page] = await runWithPerfContext({ runId: "run-1", scope: "document", stageName: "render-images", pushPerformance: () => {}, pushUsage },
      () => cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [1], ...args }));
    return { page: page!, pushUsage };
  } finally {
    await sourceCache.clear();
  }
}

describe("raster uploads", () => {
  it("fits a large-bytes upload (over the 3 MiB budget) for a caller without rasterFit and records the VM's spend", async () => {
    const { page, pushUsage } = await render(upload("big", png(6000, 8000, 30 * MiB)));
    expect(downscale).toHaveBeenCalledOnce();
    expect(downscale.mock.calls[0]![2]).toEqual({ maxLongEdgePx: 3072, maxBytes: 3 * MiB });
    expect(page).toMatchObject({ mimeType: "image/jpeg", customerOriginal: true, sizeBytes: fittedJpeg.length });
    expect(page.artifactKey).toMatch(/\/fit-edge3072-max3145728\/page-1\.jpg$/);
    expect(pushUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      metric: "sandbox_compute", metadata: expect.objectContaining({ documentId: "big", operation: "image-downscale" }),
    }));
  });

  it("fits a small-bytes upload with huge dimensions (1.2 MB at 2481 x 8053)", async () => {
    const { page } = await render(upload("tall", png(2481, 8053, 1_200_000)));
    expect(downscale).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ mimeType: "image/jpeg" });
  });

  it("fits an upload whose header the host cannot size (a WebP)", async () => {
    const webp = Buffer.concat([Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1"), Buffer.alloc(2048, 1)]);
    const { page } = await render(upload("webp", webp, "image/webp"));
    expect(downscale).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ mimeType: "image/jpeg" });
  });

  it("fits to the caller's model edge and caches the JPEG once per document and edge", async () => {
    const document = upload("edge", png(6000, 8000, 30 * MiB));
    const first = await render(document, { maxLongEdgePx: 1540 });
    expect(downscale.mock.calls[0]![2]).toMatchObject({ maxLongEdgePx: 1540 });
    const again = await render(document, { maxLongEdgePx: 1540 });
    expect(again.page).toMatchObject({ artifactKey: first.page.artifactKey, cacheHit: true, mimeType: "image/jpeg" });
    expect(downscale).toHaveBeenCalledOnce();
  });

  it("sends a small, in-bounds upload as uploaded with no VM job", async () => {
    const { page, pushUsage } = await render(upload("small", png(1700, 2200, 600_000)));
    expect(downscale).not.toHaveBeenCalled();
    expect(pushUsage).not.toHaveBeenCalled();
    expect(page).toMatchObject({ mimeType: "image/png", customerOriginal: true, cacheHit: false });
    expect(page.artifactKey).not.toMatch(/fit-edge/);
  });

  it("fails closed without a provider where only VMs parse, even for a small file with huge dimensions", async () => {
    resetExtractorPluginsForTest();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DOCSLURP_PROFILE", "service");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bytes = png(2481, 8053, 1_200_000);
    const document = { ...upload("tall-prod", bytes), parseSourceDecision: "original" as const, sourceSha256: createHash("sha256").update(bytes).digest("hex") };
    await expect(render(document)).rejects.toThrow(/downscale provider/);
    expect([...artifacts.keys()]).toEqual([]);
  });
});

describe("PDF page renders", () => {
  function pdfRunner(pageBytes: Buffer) {
    return {
      async pdfPageSizes(_source: string, first: number, last: number) { return { binary: "pdfinfo", args: [String(first), String(last)], available: true }; },
      async renderPdfPageRange(_source: string, prefix: string, first: number, last: number) {
        return { binary: "pdftoppm", args: [prefix, String(first), String(last)], available: true };
      },
      async run(plan: { binary?: string; args: string[] }) {
        if (plan.binary === "pdfinfo") return { stdout: "Pages:           1\nPage    1 size: 612 x 792 pts (letter)\nPage    1 rot:  0\n", stderr: "" };
        await writeFile(`${plan.args[0]}-1.png`, pageBytes);
        return { stdout: "", stderr: "" };
      },
    };
  }
  const pdf = (): Document => ({
    parseSourceDecision: "unscanned-allowed", id: "pdf-1", userId: "user-1", runId: "run-1", filename: "a.pdf", mimeType: "application/pdf",
    sourceKey: "sources/a.pdf", status: "processing", extractionMode: "auto", pageCount: 1, createdAt: new Date(), updatedAt: new Date(),
  } as Document);

  async function renderPdf(pageBytes: Buffer) {
    const sourceCache = new PdfSourceCache(sourceStorage as never);
    const cache = new PdfRasterCache(pdfRunner(pageBytes) as never, storage as never, sourceCache);
    try {
      return await runWithPerfContext({ runId: "run-1", scope: "document", stageName: "vision-extract", pushPerformance: () => {}, pushUsage: () => {} },
        () => cache.renderSelectedPages({ document: pdf(), runId: "run-1", pageNumbers: [1] }));
    } finally {
      await sourceCache.clear();
    }
  }

  it("re-encodes a render over the byte budget in the VM and serves the JPEG on later reads", async () => {
    const [page] = await renderPdf(png(1275, 1650, 5 * MiB));
    expect(downscale).toHaveBeenCalledOnce();
    // Re-encoded at the render's own edge: the VM lowers it only if quality alone cannot meet the budget.
    expect(downscale.mock.calls[0]![2]).toEqual({ maxLongEdgePx: 1650, maxBytes: 3 * MiB });
    expect(page).toMatchObject({ mimeType: "image/jpeg", sizeBytes: fittedJpeg.length, dpi: undefined });
    expect(page!.artifactKey).toMatch(/page-1\.jpg$/);
    expect([...artifacts.keys()].some((key) => key.endsWith(".png"))).toBe(false);

    const [again] = await renderPdf(png(1275, 1650, 5 * MiB));
    expect(again).toMatchObject({ artifactKey: page!.artifactKey, cacheHit: true, mimeType: "image/jpeg" });
    expect(downscale).toHaveBeenCalledOnce();
  });

  it("stores a render within the budget as its PNG with no VM job", async () => {
    const [page] = await renderPdf(png(1275, 1650, 900_000));
    expect(downscale).not.toHaveBeenCalled();
    expect(page).toMatchObject({ mimeType: "image/png", dpi: 150 });
  });
});
