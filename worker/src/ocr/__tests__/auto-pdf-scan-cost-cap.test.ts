import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EXTRACTOR_PLUGIN_API_VERSION, registerExtractorPlugin, resetExtractorPluginsForTest, type PageImageReadJob, type PageImageReaderProvider } from "../../extractors/plugins.js";
import type { Document, ProjectRun } from "../../models.js";
import { costCapCentsInFlight } from "../../pipeline/checkpoints.js";
import { WorkflowState } from "../../pipeline/pipeline.js";
import { pngHeader } from "../../test/fake-ocr.js";
import { readAutoPdfScanBatch } from "../auto-pdf-scan.js";
import { InMemoryPageReaderOrgBudget } from "../page-reader-budget.js";
import { readerPageChargeCents, resetPageReaderReleasesForTest } from "../page-reader.js";
import { pageReaderWarmSnapshot, resetPageReaderWarmForTest } from "../page-reader-warm.js";

const ORG = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

let scratch: string;
const objects = new Map<string, Buffer>();
const storage = {
  async downloadToTempFile(key: string): Promise<string> {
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

/** Page n renders as a PNG header followed by bytes of value n; every render request is recorded. */
function rasters() {
  const rendered: number[][] = [];
  return {
    rendered,
    requestedEngine: "pdftoppm" as const,
    async renderSelectedPages(args: { pageNumbers: number[]; cachedOnly?: boolean }) {
      const key = (pageNumber: number) => `run/images/doc-1/v2-150dpi/page-${pageNumber}.png`;
      if (!args.cachedOnly) rendered.push([...args.pageNumbers]);
      return args.pageNumbers.filter((pageNumber) => !args.cachedOnly || objects.has(key(pageNumber))).map((pageNumber) => {
        const cacheHit = objects.has(key(pageNumber));
        const bytes = Buffer.concat([pngHeader(1000, 1400), Buffer.alloc(40_000, pageNumber)]);
        objects.set(key(pageNumber), bytes);
        return { pageNumber, artifactKey: key(pageNumber), artifactUri: key(pageNumber), widthPx: 1000, heightPx: 1400, sizeBytes: bytes.length, cacheHit, mimeType: "image/png" };
      });
    },
  };
}

function runState(run: Record<string, unknown>, maxCostCents: unknown): WorkflowState {
  const state = WorkflowState.create({
    id: "run-1", orgId: ORG, projectId: "proj-1", userId: "user-1", artifacts: {}, stats: {}, stage: "extract-markdown", spentCents: 0,
    pipeline: { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard", maxCostCents },
    ...run,
  } as unknown as ProjectRun, []);
  state.usageLedger.runId = "run-1";
  state.pageReaderBudget = new InMemoryPageReaderOrgBudget();
  return state;
}

/** Reads every page as prose naming it; pages are told apart by their bytes. */
function reader(overrides: Partial<PageImageReaderProvider> = {}): PageImageReaderProvider & { pagesRead: number[][] } {
  const pagesRead: number[][] = [];
  return {
    id: "test-auto-scan", model: "test-model", maxPagesPerJob: 8, maxImageBytes: 1 << 20, maxMarkdownBytes: 4096,
    hostCountry: "US", operatorCountry: "US", assertConfigured: () => undefined, estimateJobCostCents: () => 1, pagesRead, ...overrides,
    async read(job: PageImageReadJob) {
      const read: number[] = [];
      for (const page of job.pages) read.push((await readFile(page.imagePath)).at(-1)!);
      pagesRead.push(read);
      return {
        results: job.pages.map((page, i) => ({ key: page.key, status: "read" as const, markdown: `MVIDIA shipping manifest, sheet ${read[i]}` })),
        usage: [{ provider: "test", model: "test-model", metric: "x", amount: read.length, unit: "page", costCents: 0.2 }],
      };
    },
  } as never;
}

const document = { id: "doc-1", userId: "user-1", runId: "run-1", pageCount: 4 } as unknown as Document;

async function pass(state: WorkflowState, cache = rasters()) {
  const out = await readAutoPdfScanBatch({
    state, document, pages: [1, 2, 3, 4], rasters: cache as never, storage: storage as never,
    // The table check of the pages read runs through the fake VM runner: no tables, text unchanged.
    runner: { run: async () => ({ stdout: "", stderr: "", exitCode: 0 }) } as never,
  });
  return { out, cache };
}

beforeEach(async () => {
  scratch = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), "docslurp-auto-scan-cost-cap-"));
  objects.clear();
  resetExtractorPluginsForTest();
  resetPageReaderReleasesForTest();
  resetPageReaderWarmForTest();
  vi.stubEnv("DOCSLURP_PROFILE", "service");
  vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER", "on");
  vi.stubEnv("DOCSLURP_OCR_PAGE_READER", "all");
  vi.stubEnv("DOCSLURP_OCR_ESCALATION", "off");
  vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES", "reader");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  resetExtractorPluginsForTest();
  resetPageReaderWarmForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(scratch, { recursive: true, force: true });
});

describe("readAutoPdfScanBatch on a cost-capped run", () => {
  it("renders and sends only the pages the cap's remaining spend pays for", async () => {
    const provider = reader();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });
    const charge = readerPageChargeCents(runState({}, null).usageLedger, "ocr-page-reader");
    const state = runState({}, charge * 2.5);
    const { out, cache } = await pass(state);
    // Two pages funded: two rendered, two read; pages 3 and 4 stay with the caller's recogniser.
    expect(cache.rendered).toEqual([[1, 2]]);
    expect(provider.pagesRead).toEqual([[1, 2]]);
    expect(out.pages.map((page) => page.pageNumber)).toEqual([1, 2]);
    expect(state.usageLedger.pendingBillableCents).toBeLessThanOrEqual(charge * 2.5);
    expect(costCapCentsInFlight(state.usageLedger)).toBe(0);
  });

  it.each([
    ["the cap is spent", { spentCents: 10 }, 10],
    ["the cap cannot be read", {}, Number.NaN],
    ["the cap is negative", {}, -10],
    ["the spend cannot be read", { spentCents: "unknown" }, 10],
    ["the spend is negative", { spentCents: -10 }, 10],
  ] as const)("does no reader work when %s", async (_label, run, cap) => {
    // A cold reader with a warm policy the four pages would meet: asking its gate starts (and reserves) a paid boot.
    const start = vi.fn(() => ({ state: "booting" as const }));
    const provider = reader({ warm: { minPages: 2, start, status: () => ({ state: "none" as const }) } } as never);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });
    const state = runState(run, cap);
    const budget = state.pageReaderBudget as InMemoryPageReaderOrgBudget;
    const headroom = [vi.spyOn(budget, "committedCents"), vi.spyOn(budget, "recordedCents")];
    const { out, cache } = await pass(state);
    // Before the clamp this checked the organization's headroom, asked the warm gate (which can reserve a paid start)
    // and rendered every page, for pages the reader would then refuse.
    expect(cache.rendered).toEqual([]);
    for (const check of headroom) expect(check).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(pageReaderWarmSnapshot({ orgId: ORG, runId: "run-1" })?.demand ?? 0).toBe(0);
    expect(provider.pagesRead).toEqual([]);
    expect(out.pages).toEqual([]);
    expect(state.usageLedger.pendingBillableCents).toBe(0);
  });

  it("leaves an uncapped run as it was", async () => {
    const provider = reader();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "auto-scan-test", autoScanPageImageReader: provider });
    const { out, cache } = await pass(runState({}, null));
    expect(cache.rendered).toEqual([[1, 2, 3, 4]]);
    expect(out.pages.map((page) => page.pageNumber)).toEqual([1, 2, 3, 4]);
  });
});
