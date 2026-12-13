import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Document } from "../models.js";
import { configurePageAreaSink } from "../pipeline/page-area-sink.js";
import type { PageEquivalentRow } from "../db/page-equivalents.js";
import { PdfRasterCache, PdfSourceCache } from "../pipeline/pdf-asset-cache.js";
import {
  PdfPageSizeMemo,
  pageSizeBinding,
  pageSizesArtifactKey,
  serializePageSizes,
  type PdfPageSize,
} from "../pipeline/pdf-page-sizes.js";

const SOURCE_BYTES = "pdf bytes for page size reuse";
const SOURCE_SHA = createHash("sha256").update(SOURCE_BYTES).digest("hex");
/**
 * A giant page: rendered near the 16 MP raster bound, its read pixels at a raised 4,000 px read cap count two standard pages
 * of area, so the rendered area is recorded for billing (the observation these tests use to see which sizes were used).
 * At the default read cap no page records area.
 */
const OVERSIZE = { widthPt: 2_000, heightPt: 2_000, rotate: 0 as const };
beforeEach(() => { vi.stubEnv("DOCSLURP_OCR_MAX_LONG_EDGE", "4000"); });

const roots: string[] = [];
afterEach(async () => {
  configurePageAreaSink(null);
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function makeDocument(overrides: Partial<Document> = {}): Document {
  return {
    parseSourceDecision: "unscanned-allowed",
    id: "doc-1",
    userId: "user-1",
    runId: "run-1",
    filename: "sample.pdf",
    mimeType: "application/pdf",
    sourceKey: "sources/sample.pdf",
    status: "processing",
    extractionMode: "auto",
    pageCount: 30,
    artifactRoot: "org-1/run-1",
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

/** Object storage shared by "workers": a missing object throws as S3 does. */
function sharedStorage() {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    async objectSize(key: string) { return objects.get(key)?.byteLength ?? null; },
    async putBytes(key: string, bytes: Uint8Array) { objects.set(key, Buffer.from(bytes)); },
    async getBytes(key: string, options?: { maxBytes?: number }) {
      const value = objects.get(key);
      if (!value) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      if (options?.maxBytes !== undefined && value.byteLength > options.maxBytes) throw new Error("too large");
      return value;
    },
    uri(key: string) { return `s3://test/${key}`; },
  };
}

/** One worker process: its own source cache and memo, a fake sandbox runner counting pdfinfo calls. */
function worker(storage: ReturnType<typeof sharedStorage>, options: { reuse?: boolean; memo?: PdfPageSizeMemo; size?: PdfPageSize; bytes?: string; failWideProbe?: boolean } = {}) {
  const pdfinfo: Array<[number, number]> = [];
  const renders: Array<[number, number]> = [];
  const runner = {
    async pdfPageSizes(_source: string, first: number, last: number) { return { binary: "pdfinfo", args: [String(first), String(last)], available: true }; },
    async renderPdfPageRange(_source: string, prefix: string, first: number, last: number) {
      renders.push([first, last]);
      return { binary: "pdftoppm", args: [prefix, String(first), String(last)], available: true };
    },
    async run(plan: { binary?: string; args: string[] }) {
      if (plan.binary === "pdfinfo") {
        const [first, last] = plan.args.map(Number) as [number, number];
        pdfinfo.push([first, last]);
        if (options.failWideProbe && last - first > 1) throw new Error("wide probe reached its deadline");
        const size = options.size ?? OVERSIZE;
        const lines = Array.from({ length: last - first + 1 }, (_, i) => [`Page ${String(first + i).padStart(4)} size: ${size.widthPt} x ${size.heightPt} pts`, `Page ${String(first + i).padStart(4)} rot:  0`]).flat();
        return { stdout: [`Pages:           ${last}`, ...lines].join("\n"), stderr: "" };
      }
      const [prefix, first, last] = plan.args;
      const header = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
      header.write("IHDR", 12);
      header.writeUInt32BE(100, 16);
      header.writeUInt32BE(100, 20);
      for (let page = Number(first); page <= Number(last); page += 1) {
        await writeFile(`${prefix}-${page}.png`, header);
      }
      return { stdout: "", stderr: "" };
    },
  };
  const sources = new PdfSourceCache({
    async downloadToTempFile(_key: string, pattern: string) {
      const root = await mkdtemp(path.join(tmpdir(), "page-size-reuse-"));
      roots.push(root);
      const file = path.join(root, pattern.replace("*", "source"));
      await writeFile(file, options.bytes ?? SOURCE_BYTES);
      return file;
    },
  } as never);
  const cache = new PdfRasterCache(runner as never, storage as never, sources, {
    pageSizeMemo: options.memo ?? new PdfPageSizeMemo(),
    pageSizeReuse: options.reuse ?? true,
  });
  return { cache, sources, pdfinfo, renders };
}

/** render-images (two shards of the classified pages), then vision-extract (single pages at a vision long edge, at once). */
async function renderImagesThenVision(cache: PdfRasterCache, document: Document): Promise<void> {
  await cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  await cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20] });
  await Promise.all([3, 7, 15, 22, 29].map((pageNumber) => cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [pageNumber], maxLongEdgePx: 1_600 })));
}

function captureBilledAreas(): PageEquivalentRow[] {
  const rows: PageEquivalentRow[] = [];
  configurePageAreaSink({ async record(_runId, _document, measured) { rows.push(...measured); } });
  return rows;
}

describe("raster page size reuse (render-images then vision-extract)", () => {
  it("checks a crop against source-bound page sizes even when the page raster is cached", async () => {
    const storage = sharedStorage();
    const first = worker(storage);
    const second = worker(storage);
    const document = makeDocument();
    try {
      await first.cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [5] });
      const [raster] = await second.cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [5] });
      expect(raster?.cacheHit).toBe(true);
      await expect(second.cache.pageSizeForCrop(document, "run-1", 5)).resolves.toEqual(OVERSIZE);
      await expect(second.cache.pageSizeForCrop(document, "run-1", 31)).resolves.toBeNull();
      expect(second.pdfinfo).toEqual([]);
      expect(second.renders).toEqual([]);
    } finally {
      await first.sources.clear();
      await second.sources.clear();
    }
  });

  it("runs one pdfinfo where it ran one per render call, and bills the same areas", async () => {
    const beforeRows = captureBilledAreas();
    const before = worker(sharedStorage(), { reuse: false });
    await renderImagesThenVision(before.cache, makeDocument());
    const afterRows = captureBilledAreas();
    const after = worker(sharedStorage());
    await renderImagesThenVision(after.cache, makeDocument());

    // Before: one pdfinfo per contiguous range of each call (2 render-images shards + 5 vision pages). After: one block.
    expect(before.pdfinfo).toHaveLength(7);
    expect(after.pdfinfo).toEqual([[1, 30]]);
    const byPage = (rows: PageEquivalentRow[]) => [...rows].sort((a, b) => a.pageNumber - b.pageNumber);
    expect(byPage(afterRows)).toEqual(byPage(beforeRows));
    expect(afterRows.every((row) => row.area === 2)).toBe(true);
    await before.sources.clear();
    await after.sources.clear();
  });

  it("lets another worker reuse the run's stored sizes without a pdfinfo", async () => {
    vi.stubEnv("DOCSLURP_PDF_RASTER_BATCHING", "on");
    const storage = sharedStorage();
    const first = worker(storage);
    await first.cache.renderSelectedPages({ document: makeDocument(), runId: "run-1", pageNumbers: [1, 2] });
    const second = worker(storage);
    const rows = captureBilledAreas();
    await second.cache.renderSelectedPages({ document: makeDocument(), runId: "run-1", pageNumbers: [17, 18], maxLongEdgePx: 1_288 });
    expect(first.pdfinfo).toEqual([[1, 30]]);
    expect(second.pdfinfo).toEqual([]);
    // Giant full-size pages render one per command (the batching size limit); the capped 1,288 px renders batch.
    expect([...first.renders].sort((a, b) => a[0] - b[0])).toEqual([[1, 1], [2, 2]]);
    expect(second.renders).toEqual([[17, 18]]);
    // Area is the read measure of the page (300 dpi under the read cap), whatever size this render was: the same as any
    // other option's render of the page.
    expect(rows.map((row) => row.area)).toEqual([2, 2]);
    await first.sources.clear();
    await second.sources.clear();
  });

  it("does not reuse sizes for another run, another document or other source bytes", async () => {
    const storage = sharedStorage();
    const memo = new PdfPageSizeMemo();
    const first = worker(storage, { memo });
    await first.cache.renderSelectedPages({ document: makeDocument(), runId: "run-1", pageNumbers: [1] });
    const otherRun = worker(storage, { memo });
    await otherRun.cache.renderSelectedPages({ document: makeDocument({ runId: "run-2", artifactRoot: "org-1/run-2" }), runId: "run-2", pageNumbers: [1] });
    const otherDocument = worker(storage, { memo });
    await otherDocument.cache.renderSelectedPages({ document: makeDocument({ id: "doc-2" }), runId: "run-1", pageNumbers: [1] });
    const otherOrg = worker(storage, { memo });
    await otherOrg.cache.renderSelectedPages({ document: makeDocument({ artifactRoot: "org-9/run-1" }), runId: "run-1", pageNumbers: [1] });
    const otherBytes = worker(storage, { memo, bytes: "a different upload under the same key" });
    await otherBytes.cache.renderSelectedPages({ document: makeDocument(), runId: "run-1", pageNumbers: [2] });
    for (const measured of [first, otherRun, otherDocument, otherOrg, otherBytes]) {
      expect(measured.pdfinfo).toEqual([[1, 30]]);
      await measured.sources.clear();
    }
  });

  it("does not publish page sizes when area authorization fails", async () => {
    const storage = sharedStorage();
    const w = worker(storage);
    configurePageAreaSink({ async record() { throw new Error("page area not authorized"); } });
    await expect(w.cache.renderSelectedPages({
      document: makeDocument(), runId: "run-1", pageNumbers: [2, 3],
    })).rejects.toThrow("page area not authorized");
    expect(w.renders).toEqual([]);
    expect(storage.objects.size).toBe(0);
    await w.sources.clear();
  });

  it("falls back to the selected range when a wider measurement fails", async () => {
    const storage = sharedStorage();
    const w = worker(storage, { failWideProbe: true });
    const rows = captureBilledAreas();
    await w.cache.renderSelectedPages({ document: makeDocument(), runId: "run-1", pageNumbers: [2, 3] });
    expect(w.pdfinfo).toEqual([[1, 30], [2, 3]]);
    expect(rows.map((row) => row.area)).toEqual([2, 2]);
    await w.sources.clear();
  });

  it("keeps per-range pdfinfo calls and stores nothing with reuse off", async () => {
    const storage = sharedStorage();
    const off = worker(storage, { reuse: false });
    await off.cache.renderSelectedPages({ document: makeDocument(), runId: "run-1", pageNumbers: [2, 3, 9] });
    expect(off.pdfinfo.sort((a, b) => a[0] - b[0])).toEqual([[2, 3], [9, 9]]);
    expect([...storage.objects.keys()].some((key) => key.includes("/page-sizes/"))).toBe(false);
    await off.sources.clear();
  });
});

describe("raster page size reuse: stored sizes that fail closed to pdfinfo", () => {
  const document = makeDocument();
  const binding = pageSizeBinding(document, "run-1", SOURCE_SHA)!;
  const key = pageSizesArtifactKey(binding);
  /** A different measurement makes a mistaken reuse visible in billing. */
  const small = new Map(Array.from({ length: 30 }, (_, i) => [i + 1, { widthPt: 300, heightPt: 400, rotate: 0 as const }] as const));

  it.each([
    ["another document's sizes copied over", () => serializePageSizes({ ...binding, documentId: "doc-2" }, small)],
    ["another organization's sizes for the same bytes", () => serializePageSizes({ ...binding, artifactRoot: "org-9/run-1" }, small)],
    ["another run's sizes", () => serializePageSizes({ ...binding, runId: "run-2" }, small)],
    ["sizes of other source bytes", () => serializePageSizes({ ...binding, sourceSha256: "c".repeat(64) }, small)],
    ["an oversized artifact", () => Buffer.alloc(64 * 1024, 32)],
    ["a malformed artifact", () => Buffer.from("{")],
    ["a page outside the document", () => Buffer.from(serializePageSizes(binding, new Map([[1, OVERSIZE]])).toString("utf8").replace("[[1,", "[[31,"))],
  ])("ignores %s and measures with pdfinfo", async (_label, body) => {
    const storage = sharedStorage();
    storage.objects.set(key, body());
    const rows = captureBilledAreas();
    const w = worker(storage);
    await w.cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [1, 2] });
    expect(w.pdfinfo).toEqual([[1, 30]]);
    expect(rows.map((row) => row.area)).toEqual([2, 2]);
    // The refused artifact is replaced by this run's own measurement.
    const stored = JSON.parse(storage.objects.get(key)!.toString("utf8")) as { pages: number[][] };
    expect(stored.pages[0]).toEqual([1, OVERSIZE.widthPt, OVERSIZE.heightPt, 0]);
    await w.sources.clear();
  });

  it("treats a stored size without its rotation (written before rotations were kept) as missing, so pdfinfo runs again", async () => {
    const storage = sharedStorage();
    storage.objects.set(key, serializePageSizes(binding, new Map([[1, { widthPt: OVERSIZE.widthPt, heightPt: OVERSIZE.heightPt }]])));
    const w = worker(storage);
    const [page] = await w.cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [1] });
    expect(w.pdfinfo).toEqual([[1, 30]]);
    expect(page!.widthPx).not.toBeNull();
    await w.sources.clear();
  });

  it("measures only the pages a partial artifact does not list", async () => {
    const storage = sharedStorage();
    storage.objects.set(key, serializePageSizes(binding, new Map([[1, OVERSIZE], [2, OVERSIZE]])));
    const w = worker(storage);
    await w.cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [1, 2] });
    expect(w.pdfinfo).toEqual([]);
    await w.cache.renderSelectedPages({ document, runId: "run-1", pageNumbers: [3] });
    expect(w.pdfinfo).toEqual([[1, 30]]);
    await w.sources.clear();
  });
});
