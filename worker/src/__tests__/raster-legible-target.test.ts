import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PageEquivalentRow } from "../db/page-equivalents.js";
import { legibleLongEdge } from "../lib/legible-render.js";
import type { Document } from "../models.js";
import { configurePageAreaSink } from "../pipeline/page-area-sink.js";
import { PdfRasterCache, PdfSourceCache } from "../pipeline/pdf-asset-cache.js";
import { PdfPageSizeMemo } from "../pipeline/pdf-page-sizes.js";

/** A pocket-sized page of the MVIDIA export handbook's fine print: 355 x 580 pt, 1,209 px long at 150 dpi. */
const POCKET = { widthPt: 355, heightPt: 580 };

const roots: string[] = [];
afterEach(async () => {
  configurePageAreaSink(null);
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function makeDocument(): Document {
  return {
    parseSourceDecision: "unscanned-allowed", id: "doc-1", userId: "user-1", runId: "run-1", filename: "mvidia-export-handbook.pdf",
    mimeType: "application/pdf", sourceKey: "sources/mvidia-export-handbook.pdf", status: "processing", extractionMode: "auto",
    pageCount: 4, artifactRoot: "org-1/run-1", createdAt: new Date(), updatedAt: new Date(),
  } as Document;
}

function harness(size = POCKET) {
  const objects = new Map<string, Buffer>();
  const storage = {
    async objectSize(key: string) { return objects.get(key)?.byteLength ?? null; },
    async putBytes(key: string, bytes: Uint8Array) { objects.set(key, Buffer.from(bytes)); },
    async getBytes(key: string) {
      const value = objects.get(key);
      if (!value) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return value;
    },
    uri(key: string) { return `s3://test/${key}`; },
  };
  const renders: Array<{ first: number; last: number; dpi: number; edge: number }> = [];
  const runner = {
    async pdfPageSizes(_source: string, first: number, last: number) { return { binary: "pdfinfo", args: [String(first), String(last)], available: true }; },
    async renderPdfPageRange(_source: string, prefix: string, first: number, last: number, dpi: number, edge: number) {
      renders.push({ first, last, dpi, edge });
      return { binary: "pdftoppm", args: [prefix, String(first), String(last)], available: true };
    },
    async run(plan: { binary?: string; args: string[] }) {
      if (plan.binary === "pdfinfo") {
        const [first, last] = plan.args.map(Number) as [number, number];
        const lines = Array.from({ length: last - first + 1 }, (_, i) => [
          `Page ${String(first + i).padStart(4)} size: ${size.widthPt} x ${size.heightPt} pts`, `Page ${String(first + i).padStart(4)} rot:  0`,
        ]).flat();
        return { stdout: [`Pages:           ${last}`, ...lines].join("\n"), stderr: "" };
      }
      const [prefix, first, last] = plan.args;
      const header = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
      header.write("IHDR", 12);
      header.writeUInt32BE(100, 16);
      header.writeUInt32BE(100, 20);
      for (let page = Number(first); page <= Number(last); page += 1) await writeFile(`${prefix}-${page}.png`, header);
      return { stdout: "", stderr: "" };
    },
  };
  const sources = new PdfSourceCache({
    async downloadToTempFile(_key: string, pattern: string) {
      const root = await mkdtemp(path.join(tmpdir(), "legible-target-"));
      roots.push(root);
      const file = path.join(root, pattern.replace("*", "source"));
      await writeFile(file, "pdf bytes");
      return file;
    },
  } as never);
  const cache = new PdfRasterCache(runner as never, storage as never, sources, { pageSizeMemo: new PdfPageSizeMemo(), pageSizeReuse: false });
  return { cache, renders, objects };
}

describe("a legibility target on a page render", () => {
  it("renders only the targeted page larger, under its own key, and reports no DPI for it", async () => {
    const { cache, renders } = harness();
    const target = legibleLongEdge({ ...POCKET, textChars: 4_000 })!;
    expect(target).toBeGreaterThan(1_330);
    const pages = await cache.renderSelectedPages({
      document: makeDocument(), runId: "run-1", pageNumbers: [1, 2], targetLongEdgeByPage: new Map([[2, target]]),
    });
    const [plain, targeted] = pages;
    expect(renders.find((render) => render.first === 1)).toMatchObject({ dpi: 150, edge: 1_209 });
    expect(renders.find((render) => render.first === 2)?.edge).toBe(target);
    expect(plain!.artifactKey).toContain("/v2-150dpi/page-1.png");
    expect(targeted!.artifactKey).toContain(`/v2-150dpi-min${target}/page-2.png`);
    // The default render keeps its 150 dpi for crop coordinates; the larger render has none to mis-scale.
    expect(plain!.dpi).toBe(150);
    expect(targeted!.dpi).toBeUndefined();
  });

  it("never exceeds the reader's edge or the renderer's pixel bounds, and ignores a malformed target", async () => {
    const capped = harness();
    await capped.cache.renderSelectedPages({
      document: makeDocument(), runId: "run-1", pageNumbers: [1], maxLongEdgePx: 1_540, targetLongEdgeByPage: new Map([[1, 2_048]]),
    });
    expect(capped.renders[0]!.edge).toBe(1_540);

    for (const bad of [100_000, 12.5, Number.NaN, -1]) {
      const { cache, renders } = harness();
      const [page] = await cache.renderSelectedPages({
        document: makeDocument(), runId: "run-1", pageNumbers: [1], targetLongEdgeByPage: new Map([[1, bad]]),
      });
      expect(renders[0]).toMatchObject({ dpi: 150, edge: 1_209 });
      expect(page!.artifactKey).toContain("/v2-150dpi/page-1.png");
    }

    // A poster-sized page with a target still renders inside 4,000 px and 16 MP.
    const poster = harness({ widthPt: 7_200, heightPt: 7_200 });
    await poster.cache.renderSelectedPages({
      document: makeDocument(), runId: "run-1", pageNumbers: [1], targetLongEdgeByPage: new Map([[1, 4_000]]),
    });
    expect(poster.renders[0]!.edge).toBeLessThanOrEqual(4_000);
    expect(poster.renders[0]!.edge ** 2).toBeLessThanOrEqual(16_000_000);
  });

  it("bills the same page area with and without a target", async () => {
    // At a raised read cap a 2,000 pt page records its read area, so the comparison is not empty.
    vi.stubEnv("DOCSLURP_OCR_MAX_LONG_EDGE", "4000");
    const measure = async (targets?: Map<number, number>) => {
      const rows: PageEquivalentRow[] = [];
      configurePageAreaSink({ async record(_runId, _document, measured) { rows.push(...measured); } });
      // A page large enough that its read area is recorded at all.
      const { cache } = harness({ widthPt: 2_000, heightPt: 2_000 });
      await cache.renderSelectedPages({ document: makeDocument(), runId: "run-1", pageNumbers: [1], ...(targets ? { targetLongEdgeByPage: targets } : {}) });
      return rows;
    };
    const plain = await measure();
    expect(plain.length).toBeGreaterThan(0);
    expect(await measure(new Map([[1, 3_000]]))).toEqual(plain);
  });
});
