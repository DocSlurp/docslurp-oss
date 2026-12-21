import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EXTRACTOR_PLUGIN_API_VERSION, registerExtractorPlugin, resetExtractorPluginsForTest, type PageImageReadJob, type PageImageReadResult, type PageImageReaderProvider } from "../../extractors/plugins.js";
import type { Document, ProjectRun } from "../../models.js";
import { WorkflowState } from "../../pipeline/pipeline.js";
import { pngHeader } from "../../test/fake-ocr.js";
import { readAutoPdfScanBatch } from "../auto-pdf-scan.js";
import { InMemoryPageReaderOrgBudget } from "../page-reader-budget.js";
import { resetPageReaderReleasesForTest } from "../page-reader.js";

const ORG_A = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ORG_B = "11111111-2222-4333-8444-555555555555";

let scratch: string;
const objects = new Map<string, Buffer>();
const storage = {
  async downloadToTempFile(key: string): Promise<string> {
    // Like the store's own download: a private directory per file, which the route removes with the file.
    const target = path.join(await mkdtemp(path.join(scratch, "dl-")), "page.png");
    await writeFile(target, objects.get(key)!);
    return target;
  },
  async getBytes(key: string): Promise<Buffer> {
    const bytes = objects.get(key);
    if (!bytes) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
    return bytes;
  },
  async putBytes(key: string, data: Uint8Array): Promise<void> { objects.set(key, Buffer.from(data)); },
  async listKeys(options: { prefix?: string }): Promise<{ keys: string[]; truncated: boolean }> {
    return { keys: [...objects.keys()].filter((key) => key.startsWith(options.prefix ?? "")), truncated: false };
  },
};

/** Page n renders as a PNG header followed by bytes of value n, cached under the run's own raster key. */
function rasters(runRoot: string) {
  return {
    requestedEngine: "pdftoppm" as const,
    async renderSelectedPages(args: { pageNumbers: number[]; cachedOnly?: boolean }) {
      const key = (pageNumber: number) => `${runRoot}/images/doc-1/v2-150dpi/page-${pageNumber}.png`;
      // cachedOnly renders nothing: only pages an earlier call of this run cached.
      return args.pageNumbers.filter((pageNumber) => !args.cachedOnly || objects.has(key(pageNumber))).map((pageNumber) => {
        const cacheHit = objects.has(key(pageNumber));
        const bytes = Buffer.concat([pngHeader(1000, 1400), Buffer.alloc(40_000, pageNumber)]);
        objects.set(key(pageNumber), bytes);
        return { pageNumber, artifactKey: key(pageNumber), artifactUri: key(pageNumber), widthPx: 1000, heightPx: 1400, sizeBytes: bytes.length, cacheHit, mimeType: "image/png" };
      });
    },
  };
}

function runState(orgId: string, runId: string): WorkflowState {
  const state = WorkflowState.create({
    id: runId, orgId, projectId: "proj-1", userId: `user-${runId}`, artifacts: {}, stats: {}, stage: "extract-markdown", spentCents: 0,
    pipeline: { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard" },
  } as unknown as ProjectRun, []);
  state.usageLedger.runId = runId;
  state.pageReaderBudget = new InMemoryPageReaderOrgBudget();
  return state;
}

const documentOf = (runId: string) => ({ id: "doc-1", userId: `user-${runId}`, runId, pageCount: 3 }) as unknown as Document;

/**
 * Page 1 reads as prose (kept), page 2 holds a table its pre-read check finds (declined when the job offers it), page 3
 * reads as a table (set aside after the read). Pages are told apart by their bytes: the host sends opaque keys.
 */
function reader(): PageImageReaderProvider & { pagesRead: number[][]; jobs: PageImageReadJob[] } {
  const pagesRead: number[][] = [];
  const jobs: PageImageReadJob[] = [];
  return {
    id: "test-auto-scan", model: "test-model", maxPagesPerJob: 8, maxImageBytes: 1 << 20, maxMarkdownBytes: 4096,
    hostCountry: "US", operatorCountry: "US", assertConfigured: () => undefined, estimateJobCostCents: () => 1, pagesRead, jobs,
    async read(job) {
      jobs.push(job);
      const results: PageImageReadResult[] = [];
      const read: number[] = [];
      for (const page of job.pages) {
        const pageNumber = (await readFile(page.imagePath)).at(-1)!;
        if (pageNumber === 2 && job.declineTables) {
          results.push({ key: page.key, status: "declined", reason: "table" });
          continue;
        }
        read.push(pageNumber);
        results.push({ key: page.key, status: "read", markdown: pageNumber === 1 ? "Prose on page one" : "| a | b |\n|---|---|\n| 1 | 2 |" });
      }
      pagesRead.push(read);
      return { results, usage: [{ provider: "test", model: "test-model", metric: "x", amount: read.length, unit: "page", costCents: 0.2 }] };
    },
  };
}

async function pass(provider: PageImageReaderProvider, orgId: string, runId: string, cache = rasters(`user-${runId}/${runId}`)) {
  const state = runState(orgId, runId);
  const out = await readAutoPdfScanBatch({
    state, document: documentOf(runId), pages: [1, 2, 3], rasters: cache as never, storage: storage as never,
    runner: { run: async () => { throw new Error("no VM call expected"); } } as never,
  });
  return { state, pages: out.pages.map((page) => ({ pageNumber: page.pageNumber, text: page.text, reader: page.reader })) };
}

beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "docslurp-auto-scan-reuse-"));
  objects.clear();
  resetExtractorPluginsForTest();
  resetPageReaderReleasesForTest();
  vi.stubEnv("DOCSLURP_PROFILE", "service");
  vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER", "on");
  vi.stubEnv("DOCSLURP_OCR_PAGE_READER", "all");
  vi.stubEnv("DOCSLURP_OCR_ESCALATION", "off");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  resetExtractorPluginsForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(scratch, { recursive: true, force: true });
});

describe("readAutoPdfScanBatch", () => {
  it.each([false, true])("re-renders only over-budget pages once and reuses fitted bytes (still too big: %s)", async (tooBig) => {
    const provider = reader();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });
    const normal = rasters("full");
    const small = rasters("small");
    const renderSelectedPages = vi.fn(async (args: { pageNumbers: number[]; cachedOnly?: boolean; maxLongEdgePx?: number }) => {
      const retry = (args.maxLongEdgePx ?? 0) < 1024;
      const pages = await (retry ? small : normal).renderSelectedPages(args);
      return pages.map(page => page.pageNumber === 1 && (!retry || tooBig) ? { ...page, sizeBytes: provider.maxImageBytes + 1 } : page);
    });
    const cache = { ...normal, renderSelectedPages };
    const first = await pass(provider, ORG_A, "run-a", cache);
    expect(renderSelectedPages).toHaveBeenCalledTimes(2);
    expect(renderSelectedPages.mock.calls[1]![0].pageNumbers).toEqual([1]);
    expect(first.pages.map(p => p.pageNumber)).toEqual(tooBig ? [] : [1]);
    expect(provider.pagesRead).toEqual([tooBig ? [3] : [1, 3]]);
    if (!tooBig) {
      const second = await pass(provider, ORG_A, "run-a", cache);
      expect(second.pages).toEqual(first.pages);
      expect(renderSelectedPages.mock.calls.slice(2).every(([args]) => args.cachedOnly)).toBe(true);
      expect(provider.jobs).toHaveLength(1);
    }
  });

  it("offers table declines under the tables rule and reuses every outcome in a later pass of the same run", async () => {
    const provider = reader();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });

    const first = await pass(provider, ORG_A, "run-a");
    expect(provider.jobs[0]!.declineTables).toBe(true);
    expect(provider.pagesRead).toEqual([[1, 3]]);
    expect(first.pages).toEqual([{ pageNumber: 1, text: "Prose on page one", reader: "page-reader:test-auto-scan" }]);

    // The escalating pass of the same run: nothing is sent; page 1 keeps the reader's text, pages 2 and 3 their OCR route.
    const second = await pass(provider, ORG_A, "run-a");
    expect(provider.jobs).toHaveLength(1);
    expect(second.pages).toEqual(first.pages);
    // The same page charge as the fresh read (same id, so it is charged once per run), and no provider cost: nothing ran.
    const charge = (state: WorkflowState) => state.usageLedger.snapshot().filter((event) => event.id === "ocr:run-a:doc-1:1");
    expect(charge(second.state)).toEqual(charge(first.state));
    expect(charge(second.state)).toHaveLength(1);
    expect(second.state.usageLedger.snapshot().filter((event) => event.metric === "ocr-page-reader")).toEqual([]);
  });

  it("never reuses one organization's or run's reads in another, even for the same document id and bytes", async () => {
    const provider = reader();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });
    await pass(provider, ORG_A, "run-a");
    await pass(provider, ORG_B, "run-b");
    await pass(provider, ORG_A, "run-a2");
    expect(provider.pagesRead).toEqual([[1, 3], [1, 3], [1, 3]]);
  });

  it("reuses a later pass's pages even when the reader could not take new pages (spend cap reached)", async () => {
    const provider = reader();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });
    const first = await pass(provider, ORG_A, "run-a");
    vi.stubEnv("DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS", "0");
    const second = await pass(provider, ORG_A, "run-a");
    expect(provider.jobs).toHaveLength(1);
    expect(second.pages).toEqual(first.pages);
  });

  it("reads again when the tables rule changed between passes, and never reuses a decline as a kept read", async () => {
    const provider = reader();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });
    await pass(provider, ORG_A, "run-a");
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES", "reader");
    const second = await pass(provider, ORG_A, "run-a");
    expect(provider.pagesRead).toEqual([[1, 3], [1, 2, 3]]);
    expect(second.pages.map((page) => page.pageNumber).sort()).toEqual([1, 2, 3]);
  });

  it("reads again with reuse off, and keeps table reads with the tables rule off", async () => {
    const provider = reader();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_REUSE", "off");
    await pass(provider, ORG_A, "run-a");
    await pass(provider, ORG_A, "run-a");
    expect(provider.pagesRead).toEqual([[1, 3], [1, 3]]);
    expect([...objects.keys()].some((key) => key.includes("/page-reads/"))).toBe(false);

    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_REUSE", "on");
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES", "reader");
    const kept = await pass(provider, ORG_A, "run-c");
    expect(provider.jobs.at(-1)!.declineTables).toBeUndefined();
    expect(kept.pages.map((page) => page.pageNumber).sort()).toEqual([1, 2, 3]);
  });
});
