import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Document } from "../models.js";
import { PdfRasterCache, PdfSourceCache } from "../pipeline/pdf-asset-cache.js";
import { registerExtractorPlugin, resetExtractorPluginsForTest, type ImageDownscaleResult } from "../extractors/plugins.js";
import { runWithPerfContext } from "../lib/perf-context.js";
import { jpegWithSize } from "../test/jpeg-header.js";

/**
 * A model caller's raster upload (rasterFit) over the byte budget, over the hard long edge, or with a header the host cannot
 * size is fitted in the downscale provider's VM; a small, in-bounds upload costs no VM job, whatever the caller's smaller
 * edge. Callers that only store or show an image (the viewer, published pages, render-images) get it as it is, and PDF
 * renders are never re-encoded: every reader keeps the PNG it expects, and the vision runtime bounds whatever it sends.
 */
const MiB = 1024 * 1024;
const usage = { provider: "modal", model: "vm", metric: "sandbox_compute", amount: 1, unit: "cent", costCents: 1 };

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
const FITTED_BYTES = 4096;
const downscale = vi.fn(async (_input: string, output: string, options: { maxLongEdgePx: number; maxBytes: number }) => {
  const width = Math.min(options.maxLongEdgePx, 1500), height = Math.min(options.maxLongEdgePx, 2000);
  const fittedJpeg = jpegWithSize(width, height, FITTED_BYTES);
  await writeFile(output, fittedJpeg);
  const result: ImageDownscaleResult = { mimeType: "image/jpeg", width, height, sourceWidth: 2481, sourceHeight: 8053, bytes: fittedJpeg.length };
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

function upload(id: string, bytes: Buffer, mimeType = "image/png", orgId = "org-1"): Document {
  sources.set(`sources/${id}`, bytes);
  return {
    parseSourceDecision: "unscanned-allowed", id, userId: "user-1", orgId, runId: "run-1", filename: `${id}.png`, mimeType,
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

/** `model: true` is a caller that sends the upload to a model (rasterFit, its spend in the stage's usage ledger). */
async function render(document: Document, args: { maxLongEdgePx?: number; model?: boolean } = {}) {
  const sourceCache = new PdfSourceCache(sourceStorage as never);
  const cache = new PdfRasterCache(noRender as never, storage as never, sourceCache);
  const pushUsage = vi.fn();
  const { model, ...rest } = args;
  try {
    const [page] = await runWithPerfContext({ runId: "run-1", scope: "document", stageName: "vision-extract", pushPerformance: () => {}, pushUsage },
      () => cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [1], ...rest, ...(model ? { rasterFit: {} } : {}) }));
    return { page: page!, pushUsage };
  } finally {
    await sourceCache.clear();
  }
}

describe("raster uploads for a model", () => {
  it("fits a large-bytes upload (over the 3 MiB budget) and records the VM's spend in the stage's ledger", async () => {
    const { page, pushUsage } = await render(upload("big", png(6000, 8000, 30 * MiB)), { model: true });
    expect(downscale).toHaveBeenCalledOnce();
    expect(downscale.mock.calls[0]![2]).toEqual({ maxLongEdgePx: 3072, maxBytes: 3 * MiB });
    expect(page).toMatchObject({ mimeType: "image/jpeg", customerOriginal: true, sizeBytes: FITTED_BYTES });
    expect(page.artifactKey).toMatch(/\/fit-jpeg-edge3072-max3145728\/page-1\.jpg$/);
    expect(pushUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      metric: "sandbox_compute", metadata: expect.objectContaining({ documentId: "big", operation: "image-downscale" }),
    }));
  });

  it("fits a small-bytes upload with huge dimensions (1.2 MB at 2481 x 8053)", async () => {
    const { page } = await render(upload("tall", png(2481, 8053, 1_200_000)), { model: true });
    expect(downscale).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ mimeType: "image/jpeg" });
  });

  it("fits an upload whose header the host cannot size (a WebP)", async () => {
    const webp = Buffer.concat([Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1"), Buffer.alloc(2048, 1)]);
    const { page } = await render(upload("webp", webp, "image/webp"), { model: true });
    expect(downscale).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ mimeType: "image/jpeg" });
  });

  it("fits to the caller's model edge and caches the JPEG once per document, edge and budget", async () => {
    const document = upload("edge", png(6000, 8000, 30 * MiB));
    const first = await render(document, { maxLongEdgePx: 1540, model: true });
    expect(downscale.mock.calls[0]![2]).toMatchObject({ maxLongEdgePx: 1540 });
    const again = await render(document, { maxLongEdgePx: 1540, model: true });
    expect(again.page).toMatchObject({ artifactKey: first.page.artifactKey, cacheHit: true, mimeType: "image/jpeg" });
    expect(downscale).toHaveBeenCalledOnce();
  });

  it("never serves a fit made for another byte budget", async () => {
    const document = upload("budget", png(6000, 8000, 30 * MiB));
    const first = await render(document, { model: true });
    vi.stubEnv("DOCSLURP_VISION_IMAGE_MAX_BYTES", String(2 * MiB));
    const smaller = await render(document, { model: true });
    expect(downscale).toHaveBeenCalledTimes(2);
    expect(downscale.mock.calls[1]![2]).toEqual({ maxLongEdgePx: 3072, maxBytes: 2 * MiB });
    expect(smaller.page.artifactKey).not.toBe(first.page.artifactKey);
  });

  it("sends a small, in-bounds upload as uploaded with no VM job, even when the caller's edge is smaller", async () => {
    const document = upload("small", png(1700, 2200, 600_000));
    for (const maxLongEdgePx of [undefined, 1540, 1400]) {
      const { page, pushUsage } = await render(document, { model: true, ...(maxLongEdgePx ? { maxLongEdgePx } : {}) });
      expect(pushUsage).not.toHaveBeenCalled();
      expect(page).toMatchObject({ mimeType: "image/png", customerOriginal: true });
      expect(page.artifactKey).not.toMatch(/fit-/);
    }
    expect(downscale).not.toHaveBeenCalled();
  });

  it("shares one VM job between concurrent misses for the same document", async () => {
    const document = upload("race", png(6000, 8000, 30 * MiB));
    const [a, b] = await Promise.all([render(document, { model: true }), render(document, { model: true })]);
    expect(downscale).toHaveBeenCalledOnce();
    expect(a.page.artifactKey).toBe(b.page.artifactKey);
  });

  it("reuses a fit published while a slower caller downloads the same source", async () => {
    const document = upload("late-download", png(6000, 8000, 4 * MiB));
    const download = sourceStorage.downloadToTempFile;
    vi.spyOn(sourceStorage, "downloadToTempFile").mockImplementationOnce(async (key, pattern) => {
      // The other request completes and leaves the in-flight map before this download returns.
      await render(document, { model: true });
      return download(key, pattern);
    });
    const late = await render(document, { model: true });
    expect(downscale).toHaveBeenCalledOnce();
    expect(late.page).toMatchObject({ cacheHit: true, sizeBytes: FITTED_BYTES });
    expect(late.pushUsage).not.toHaveBeenCalled();
  });

  it("keeps fits of identical bytes in two organizations under each document's own key", async () => {
    const bytes = png(6000, 8000, 30 * MiB);
    const a = await render(upload("doc-org-a", bytes, "image/png", "org-a"), { model: true });
    const b = await render(upload("doc-org-b", bytes, "image/png", "org-b"), { model: true });
    expect(downscale).toHaveBeenCalledTimes(2);
    expect(a.page.artifactKey).toContain("/doc-org-a/");
    expect(b.page.artifactKey).toContain("/doc-org-b/");
  });

  it("fails closed without a provider where only VMs parse, even for a small file with huge dimensions", async () => {
    resetExtractorPluginsForTest();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DOCSLURP_PROFILE", "service");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bytes = png(2481, 8053, 1_200_000);
    const document = { ...upload("tall-prod", bytes), parseSourceDecision: "original" as const, sourceSha256: createHash("sha256").update(bytes).digest("hex") };
    await expect(render(document, { model: true })).rejects.toThrow(/downscale provider/);
    expect([...artifacts.keys()]).toEqual([]);
  });
});

describe("raster uploads for callers that only store or show them", () => {
  it("stores a large upload as uploaded with no VM job (the viewer, published pages, render-images)", async () => {
    const { page, pushUsage } = await render(upload("viewer", png(6000, 8000, 30 * MiB)));
    expect(downscale).not.toHaveBeenCalled();
    expect(pushUsage).not.toHaveBeenCalled();
    expect(page).toMatchObject({ mimeType: "image/png", customerOriginal: true });
  });

  it("stores a small WebP as uploaded with no VM job", async () => {
    const webp = Buffer.concat([Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1"), Buffer.alloc(2048, 1)]);
    const { page } = await render(upload("fast-webp", webp, "image/webp"));
    expect(downscale).not.toHaveBeenCalled();
    expect(page).toMatchObject({ mimeType: "image/webp" });
  });

  it("does not fail without a provider where only VMs parse: the send guard refuses any later model read", async () => {
    resetExtractorPluginsForTest();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DOCSLURP_PROFILE", "service");
    const bytes = png(2481, 8053, 1_200_000);
    const document = { ...upload("store-prod", bytes), parseSourceDecision: "original" as const, sourceSha256: createHash("sha256").update(bytes).digest("hex") };
    const { page } = await render(document);
    expect(page).toMatchObject({ mimeType: "image/png", customerOriginal: true });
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

  async function renderPdf(pageBytes: Buffer, args: { dpi?: number } = {}) {
    const sourceCache = new PdfSourceCache(sourceStorage as never);
    const cache = new PdfRasterCache(pdfRunner(pageBytes) as never, storage as never, sourceCache);
    try {
      return await runWithPerfContext({ runId: "run-1", scope: "document", stageName: "page-embed", pushPerformance: () => {}, pushUsage: () => {} },
        () => cache.renderSelectedPages({ document: pdf(), runId: "run-1", pageNumbers: [1], ...args }));
    } finally {
      await sourceCache.clear();
    }
  }

  it("keeps a render over the byte budget as the PNG every reader expects, with no VM job and no JPEG to decode", async () => {
    // The page-embed path (96 dpi) and the PNG-only readers get the PNG the parser VM wrote, never a VM-made JPEG; the
    // vision runtime fits an oversize render at its own send (lib/vision-image-guard.ts).
    const [page] = await renderPdf(png(1275, 1650, 5 * MiB), { dpi: 96 });
    expect(downscale).not.toHaveBeenCalled();
    expect(page).toMatchObject({ mimeType: "image/png", dpi: 96 });
    expect(page!.customerOriginal).toBeUndefined();
    expect([...artifacts.keys()].some((key) => key.endsWith(".jpg"))).toBe(false);
  });

  it("stores a render within the budget as its PNG with no VM job", async () => {
    const [page] = await renderPdf(png(1275, 1650, 900_000));
    expect(downscale).not.toHaveBeenCalled();
    expect(page).toMatchObject({ mimeType: "image/png", dpi: 150 });
  });
});
