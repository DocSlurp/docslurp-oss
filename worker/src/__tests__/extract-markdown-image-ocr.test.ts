import * as ocr from "../ocr/read-document.js";
import { runWithOcrFinalAttempt } from "../ocr/infrastructure-error.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultPipelineFeatures, pageCredits, pricing, PUBLIC_ERROR_MESSAGES, publicDocumentError, TEST_PAGE_CREDITS } from "@docslurp/shared";

import { SpendCheckUnavailableError, setSpendCheckConfig } from "../db/spend-check.js";
import { pinRunRoutingVersion } from "../lib/vision-routing-v2.js";
import { pushUsageEvent } from "../lib/perf-context.js";

import { documentExtractorRegistry } from "../extractors/registry.js";
import { EXTRACTOR_PLUGIN_API_VERSION, registerExtractorPlugin, resetExtractorPluginsForTest, type PageImageReaderProvider, type SandboxedOcrJob } from "../extractors/plugins.js";
import { resetPageReaderWarmForTest } from "../ocr/page-reader-warm.js";
import type { Document, ProjectRun, UsageEvent } from "../models.js";
import { PostgresPageBasisLedger } from "../db/page-basis-ledger.js";
import { bindMemoryPageBasis, MemoryPageBasisLedger } from "../pipeline/page-basis-memory.js";
import { MemoryOcrEscalationLog } from "../pipeline/checkpoint-store-memory.js";
import { WorkflowState, type CheckpointStore } from "../pipeline/pipeline.js";
import { ExtractMarkdownStage, OCR_MAX_CONSECUTIVE_FAILED_BATCHES, OCR_PDF_BATCH_PAGES } from "../stages/extract-markdown.js";
import { fakeOcrRunner, ocrResultFor, pngHeader, type FakeFrame } from "../test/fake-ocr.js";
import type { CommandRunner } from "../tools/runner.js";

/*
 * Images are read only by the OCR engine (the `ocr` extractor, in the configured boundary), and scanned PDF pages are
 * filled by it. A refused or failed OCR read fails the document: hosted vision is never a stand-in, and Fast never OCRs.
 */

function createRun(pipeline: Record<string, unknown> = {}, pagesTotal = 1): ProjectRun {
  return {
    id: "run-1", orgId: "org-1", userId: "user-1", kind: "bulk-upload", status: "processing", stage: "extract-markdown",
    totalDocuments: 1, processedDocuments: 0, pagesTotal, pagesProcessed: 0, spentCents: 0,
    pipeline: {
      ...defaultPipelineFeatures,
      // This OCR suite opts into Auto. Native-only cases override the quality.
      ladder: { ...defaultPipelineFeatures.ladder, maxRung: "ocr" },
      markdownExtraction: true,
      ...pipeline,
    },
    error: null, stats: {}, artifacts: {}, claimId: null, createdAt: new Date(), updatedAt: new Date(),
  } as ProjectRun;
}

function createDocument(filename: string, mimeType: string, pageCount: number): Document {
  return {
    id: "doc-1", userId: "user-1", runId: "run-1", filename, mimeType,
    sourceKey: `raw/${filename}`, status: "processing", extractionMode: "hybrid", pageCount,
    createdAt: new Date(), updatedAt: new Date(),
  } as Document;
}

/** What a provider throws when the CLI refused the job or its input: deterministic, the page fails without a retry. */
const refused = (message = "vm ocr: input refused (decode-failed)") => Object.assign(new Error(message), { ocrRefused: true });

/** Labels whose real executor runs (the in-process stand-in, and the OCR extractor against the fake boundary). */
const REAL_EXECUTORS = new Set(["image-textless", "ocr"]);

/** The stage's real control flow, with storage in memory, a fake OCR boundary, and other extractors replaced by `extract`. */
async function harness(args: {
  format: "image" | "pdf";
  /** Overrides the document MIME type (default image/png or application/pdf by format). */
  mimeType?: string;
  filename?: string;
  pageCount?: number;
  pipeline?: Record<string, unknown>;
  extract?: (label: string) => Promise<{ text: string; ocrPages?: number[] }>;
  /** What the fake OCR boundary reads for a job. */
  frames?: (job: SandboxedOcrJob) => FakeFrame[];
  /** The whole result the fake boundary writes, when a case needs more than its frames. */
  result?: (job: SandboxedOcrJob) => unknown;
  /** Doppler's converter is installed (its separator-style output wins); default: not installed. */
  doppler?: boolean;
  /** Storage writes fail with this error while it returns one for the key (a transient reset on a write). */
  putFails?: (key: string) => Error | null;
  scanRasters?: boolean;
  cachedScanRasters?: boolean;
  corruptScanRasters?: boolean;
}) {
  const scratch = await mkdtemp(path.join(tmpdir(), "docslurp-image-ocr-test-"));
  const attempted: string[] = [];
  const configs: Record<string, string | undefined> = {};
  const objects = new Map<string, Buffer>();
  const manifests = new Map<string, any>();
  const storage = {
    getBytes: async (key: string) => {
      const value = objects.get(key);
      if (!value) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return value;
    },
    downloadToTempFile: async (key: string) => {
      const directory = await mkdtemp(path.join(scratch, "raster-"));
      const file = path.join(directory, key);
      const header = pngHeader(100, 100);
      if (args.corruptScanRasters) header.writeUInt32BE(0xffffffff, 16);
      await writeFile(file, header);
      return file;
    },
    deleteKeys: async (keys: string[]) => { keys.forEach(key => objects.delete(key)); },
    uri: (key: string) => `s3://test/${key}`,
    putBytes: async (key: string, data: Uint8Array) => {
      const failure = args.putFails?.(key);
      if (failure) throw failure;
      objects.set(key, Buffer.from(data));
    },
    putJson: async (key: string, value: unknown) => { manifests.set(key, value); },
    streamText: async (key: string, text: string) => { objects.set(key, Buffer.from(text)); },
    createMultipartUploadStream: (key: string) => {
      const chunks: Buffer[] = [];
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => { resolveDone = resolve; });
      return {
        writable: new Writable({
          write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
          final(callback) { objects.set(key, Buffer.concat(chunks)); resolveDone(); callback(); },
        }),
        done,
      };
    },
  };
  const ocr = fakeOcrRunner(args.frames ?? ((job) => (job.pages ?? [1]).map((frame) => ({ frame, text: `OCR page ${frame}` }))), args.result ? { result: args.result } : {});
  const runner = {
    ...ocr.runner,
    sandboxedPdfMarkdown: async () => ({ binary: "test-vm", args: [], available: true }),
    dolphinMarkdown: async (_source: string, _output: string, configJson?: string) => {
      configs.dolphin = configJson;
      return { binary: "python", args: [], available: true };
    },
    dopplerMarkdown: async () => ({ binary: "pdftomarkdown", args: [], available: args.doppler === true }),
    extractText: async () => ({ binary: "pdftotext", args: [], available: true }),
  } as unknown as CommandRunner & typeof ocr.runner;
  const stage = new ExtractMarkdownStage(runner, storage as any, {} as any);
  const internals = stage as any;
  const renderScans = vi.fn(async ({ pageNumbers }: { pageNumbers: number[] }) => pageNumbers.map((pageNumber) => ({
    pageNumber, artifactKey: `scan-${pageNumber}.png`, mimeType: "image/png", sizeBytes: 2500, widthPx: 100, heightPx: 100,
    ...(args.cachedScanRasters ? { cacheHit: true, widthPx: null, heightPx: null } : {}),
  })));
  if (args.scanRasters) internals.rasters = { requestedEngine: "pdftoppm", renderSelectedPages: renderScans };
  const filename = args.filename ?? (args.format === "image" ? "scanned-memo.png" : "scan.pdf");
  const sourcePath = path.join(scratch, filename);
  await writeFile(sourcePath, "bytes");
  internals.sources = { acquire: async () => ({ path: sourcePath, release: async () => {}, sha256: "sha-doc-1" }) };
  internals.recordSourcePageFacts = async () => undefined;
  internals.buildParserArtifacts = async () => [];
  internals.recordPageImageEvidence = async () => null;
  internals.enrichOfficeStructure = async ({ document }: { document: unknown }) => document;
  const realExtractCandidate = internals.extractCandidate.bind(stage);
  internals.extractCandidate = async (extractor: { label: string }, textKey: string, ...rest: unknown[]) => {
    attempted.push(extractor.label);
    if (REAL_EXECUTORS.has(extractor.label)) return await realExtractCandidate(extractor, textKey, ...rest);
    const { text, ocrPages } = await (args.extract ?? (async () => { throw new Error("no text-layer extractor expected"); }))(extractor.label);
    const tempTextPath = path.join(scratch, `${extractor.label}.md`);
    await writeFile(tempTextPath, text);
    return { label: extractor.label, plan: (extractor as any).plan, textKey, textUri: `s3://test/${textKey}`, tempTextPath, ocrPages };
  };
  const pageCount = args.pageCount ?? 1;
  const mimeType = args.mimeType ?? (args.format === "image" ? "image/png" : "application/pdf");
  const document = createDocument(filename, mimeType, pageCount);
  const state = WorkflowState.create(createRun(args.pipeline, pageCount), [document]);
  // A funded run by default: an in-memory page basis with no balance limit (spendStore below sets one).
  const ledger = bindMemoryPageBasis(state);
  state.usageLedger.runId = "run-1";
  state.artifactLedger.recordDocument("doc-1", "normalizedFormat", args.format);
  const richEvents = () => state.usageLedger.snapshot().filter((event) => event.metric === "ingest-page-ocr");
  return {
    stage, state, ledger, attempted, configs, objects, manifests, runner, jobs: ocr.jobs, richEvents, renderScans,
    richIds: () => richEvents().map((event) => event.id),
    checkpoint: () => state.documentStage("doc-1", "extract-markdown"),
    text: () => [...objects.entries()].filter(([key]) => key.endsWith(".md")).map(([, bytes]) => bytes.toString("utf8")),
    cleanup: () => rm(scratch, { recursive: true, force: true }),
  };
}

beforeEach(() => {
  // Escalation is a separate concern (ocr/__tests__); these cases read with the recogniser alone.
  vi.stubEnv("DOCSLURP_OCR_ESCALATION", "off");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * Binds the harness's state to a store whose page basis is an in-memory ledger over the run's documents (page counts, the
 * run's counted TIFFs) that pauses the run past `balance` credits, and records the run events it appends.
 */
function spendStore(h: Awaited<ReturnType<typeof harness>>, balance: number, ocrEscalation?: MemoryOcrEscalationLog) {
  const ledger = new MemoryPageBasisLedger({ balance }).seed(h.state.documents);
  const events: Array<Record<string, unknown>> = [];
  const known: Record<string, unknown> = {
    getCompletedPages: async () => new Set<number>(),
    appendEvent: async (event: Record<string, unknown>) => { events.push(event); },
    pageBasisLedger: ledger,
    ...(ocrEscalation ? { ocrEscalation } : {}),
  };
  const store = new Proxy(known, { get: (target, key: string) => target[key] ?? (async () => undefined) }) as unknown as CheckpointStore;
  h.state.bindStore(store);
  const calls = { get pageCounts() { return ledger.pageCountWrites.map((write) => write.pages); }, checks: ledger.checks, events };
  return { ledger, calls };
}

describe("image documents are read by the OCR extractor", () => {
  it("routes an image to the ocr extractor and bills page-ocr once for the frame with words", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({ format: "image", frames: () => [{ frame: 1, text: "Invoice total 4200" }] });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.attempted).toEqual(["ocr"]);
      expect(h.jobs).toHaveLength(1);
      expect(h.jobs[0]).toMatchObject({ kind: "image", recognisers: expect.any(Array) });
      expect(h.jobs[0]!.pages).toBeUndefined();
      expect(h.text()).toContain("Invoice total 4200");
      expect(h.richIds()).toEqual(["ocr:run-1:doc-1:1"]);
      expect(h.richEvents()[0]?.metadata).toMatchObject({ readBy: "page-ocr" });
    } finally { await h.cleanup(); }
  });

  it.each(["reader", "ocr"])("uses the accepted image reader's table policy (%s) on ruled text", async (mode) => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.stubEnv("DOCSLURP_TABLE_REGION_READS", "on");
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES", mode);
    const h = await harness({ format: "image", pipeline: { visionFallback: true },
      frames: () => [{ frame: 1, text: "MVIDIA jacket index\nExport rules 7", rulings: { horizontal: 12, vertical: 0 } }] });
    const read = ocr.ocrDocument;
    const spy = vi.spyOn(ocr, "ocrDocument").mockImplementation(async input => {
      const result = await read(input);
      return { ...result, pages: result.pages.map(page => ({ ...page, reader: "page-reader:test" })) };
    });
    try {
      pinRunRoutingVersion(h.state);
      await h.stage.run(h.state);
      expect(h.text()).toContain("MVIDIA jacket index\nExport rules 7");
      expect([...h.manifests.values()].some(m => m.source === "image-ocr")).toBe(mode === "ocr");
    } finally { spy.mockRestore(); await h.cleanup(); }
  });

  it("routes a ruled image even when the recogniser read no numeric rows", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.stubEnv("DOCSLURP_TABLE_REGION_READS", "on");
    const h = await harness({ format: "image", pipeline: { visionFallback: true },
      frames: () => [{ frame: 1, text: "MVIDIA GPU manifest\nPort Status\nOakland Held", rulings: { horizontal: 3, vertical: 2 } }] });
    try {
      pinRunRoutingVersion(h.state);
      await h.stage.run(h.state);
      expect([...h.manifests.values()]).toContainEqual(expect.objectContaining({
        source: "image-ocr", pages: [expect.objectContaining({ pageNumber: 1, mixedRasterRegion: expect.objectContaining({ kind: "table", source: "scan" }) })],
      }));
      expect(h.richIds()).toEqual(["ocr:run-1:doc-1:1"]);
    } finally { await h.cleanup(); }
  });

  it("yields one page per frame of a multi-frame TIFF, makes the frames its page count and charges every frame", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    // Intake counts every image as one page; the engine reads three frames.
    const h = await harness({
      format: "image", filename: "fax.tiff", mimeType: "image/tiff", pageCount: 1,
      frames: () => [{ frame: 1, text: "Cover sheet" }, { frame: 2, text: "   " }, { frame: 3, text: "Signed by Ada" }],
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.jobs).toHaveLength(1);
      expect(h.text()).toContain("Cover sheet\f   \fSigned by Ada");
      // The page basis is the frames read, so the Markdown's three pages, page rows and the bill agree.
      expect(h.state.documents[0]!.pageCount).toBe(3);
      // An uploaded image bills Rich per frame read, words or not (0.75 credits; 0.5 under the earlier words rule).
      expect(h.richIds()).toEqual(["ocr:run-1:doc-1:1", "ocr:run-1:doc-1:2", "ocr:run-1:doc-1:3"]);
    } finally { await h.cleanup(); }
  });


  it("checks the balance for a TIFF's counted frames before charging any: a low balance pauses the run and refuses it", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const frames = Array.from({ length: 40 }, (_, index) => ({ frame: index + 1, text: `Page ${index + 1}` }));
    const h = await harness({ format: "image", filename: "deposition.tiff", mimeType: "image/tiff", pageCount: 1, frames: () => frames });
    const { ledger, calls } = spendStore(h, 1);
    // The read was sized while the balance still covered every frame; by the frame check it holds 1 credit.
    ledger.largestFundedCharge = async (_run, max) => max;
    try {
      await h.stage.run(h.state);
      const checkpoint = h.checkpoint();
      expect(checkpoint?.status).toBe("failed");
      expect(publicDocumentError(checkpoint?.error)).toBe(PUBLIC_ERROR_MESSAGES.imageFramesUnfunded);
      // 39 frames beyond intake's one page, OCR: checked against a 1-credit balance they exceed, and nothing charged.
      expect(calls.pageCounts).toEqual([40]);
      // Two checks: the pre-read one for the first OCR page (fits), then the counted frames.
      expect(calls.checks).toHaveLength(2);
      expect(calls.checks[0]).toBeCloseTo(TEST_PAGE_CREDITS.ocr);
      expect(calls.checks[1]).toBeGreaterThanOrEqual(39 * TEST_PAGE_CREDITS.ocr);
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("bounds the VM read to the frames the balance covers before it starts, then refuses the TIFF with nothing charged", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const all = Array.from({ length: 40 }, (_, index) => ({ frame: index + 1, text: `Page ${index + 1}` }));
    const h = await harness({ format: "image", filename: "deposition.tiff", mimeType: "image/tiff", pageCount: 1,
      frames: (job) => all.slice(0, job.maxFrames),
      result: (job) => ocrResultFor(job, all.slice(0, job.maxFrames), { truncatedFrames: all.length > job.maxFrames }) });
    // Enough for the first OCR page, not for the five frames past it.
    const { ledger, calls } = spendStore(h, TEST_PAGE_CREDITS.ocr * 2.5);
    const sized: number[] = [];
    // The balance covers 5 frames (the read-only sizing query); the run is not paused by asking.
    ledger.largestFundedCharge = async (_run, max) => { sized.push(max); return 5; };
    try {
      await h.stage.run(h.state);
      expect(sized).toEqual([64]);
      expect(h.jobs).toHaveLength(1);
      expect(h.jobs[0]!.maxFrames).toBe(5); // the VM read no more than the run could pay for
      expect(publicDocumentError(h.checkpoint()?.error)).toBe(PUBLIC_ERROR_MESSAGES.imageFramesUnfunded);
      expect(calls.pageCounts).toEqual([6]); // one past the budget: the frame check pauses the run
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("a retry after a failed frame check re-authorizes the recorded frames from the durable intake, and charges nothing", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const frames = Array.from({ length: 40 }, (_, index) => ({ frame: index + 1, text: `Page ${index + 1}` }));
    const h = await harness({ format: "image", filename: "deposition.tiff", mimeType: "image/tiff", pageCount: 1, frames: () => frames });
    const { ledger, calls } = spendStore(h, 1);
    const sized: number[] = [];
    ledger.largestFundedCharge = async (_run, max, creditsFor) => { sized.push(creditsFor(max)); return max; };
    // Attempt 1: the frame check's balance read fails after the frames were recorded as the page count.
    const real = ledger.checkCharge.bind(ledger);
    let checks = 0;
    ledger.checkCharge = async (run, credits) => {
      checks += 1;
      if (checks === 2) throw new SpendCheckUnavailableError("connection terminated");
      return await real(run, credits);
    };
    try {
      await expect(h.stage.run(h.state)).rejects.toMatchObject({ name: "SpendCheckUnavailableError" });
      expect(h.checkpoint()?.status).not.toBe("failed");
      expect(calls.pageCounts).toEqual([40]);
      // Attempt 2, as a retried activity loads it: the persisted page count is the 40 recorded frames, intake stays 1.
      const document = h.state.documents[0]!;
      expect(document.pageCount).toBe(40);
      document.intakePageCount = 1;
      ledger.checkCharge = real;
      await h.stage.run(h.state);
      // The read was sized against intake (39 unpriced Rich frames), not against the recorded 40...
      expect(sized).toHaveLength(2);
      expect(sized[1]).toBeGreaterThan(0);
      expect(sized[1]).toBeCloseTo(sized[0]!);
      // ...and the frame check ran again and refused the image: run paused, nothing charged.
      expect(calls.checks.at(-1)).toBeGreaterThanOrEqual(39 * TEST_PAGE_CREDITS.ocr);
      expect(h.checkpoint()?.status).toBe("failed");
      expect(publicDocumentError(h.checkpoint()?.error)).toBe(PUBLIC_ERROR_MESSAGES.imageFramesUnfunded);
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  describe("the balance changes between sizing the read and the frame check", () => {
    // Sizing funds 5 frames of a 40-frame TIFF; by the frame check the balance covers it (a top-up in between).
    async function changedBalance(pause: (run: unknown, reason: string) => Promise<{ paused: boolean; blocked: boolean }>) {
      vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const all = Array.from({ length: 40 }, (_, index) => ({ frame: index + 1, text: `Page ${index + 1}` }));
      const h = await harness({ format: "image", filename: "deposition.tiff", mimeType: "image/tiff", pageCount: 1,
        frames: (job) => all.slice(0, job.maxFrames),
        result: (job) => ocrResultFor(job, all.slice(0, job.maxFrames), { truncatedFrames: all.length > job.maxFrames }) });
      const { ledger, calls } = spendStore(h, 1_000_000);
      ledger.largestFundedCharge = async () => 5;
      const pauses: string[] = [];
      ledger.pauseForFunds = async (run, reason) => { pauses.push(reason); return await pause(run, reason); };
      const outcomes = () => warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("image-frames-unfunded"));
      return { h, calls, pauses, outcomes };
    }

    it("pauses the run anyway and refuses the image as spend-paused: the reported outcome matches the run", async () => {
      const { h, calls, pauses, outcomes } = await changedBalance(async () => ({ paused: true, blocked: true }));
      try {
        await h.stage.run(h.state);
        expect(h.jobs[0]!.maxFrames).toBe(5);
        // The frame check passed (the balance now covers one past the budget), so the refusal paused the run itself.
        expect(calls.checks.at(-1)).toBeGreaterThan(0);
        expect(pauses).toEqual(["credit_exhausted"]);
        expect(h.checkpoint()?.status).toBe("failed");
        expect(publicDocumentError(h.checkpoint()?.error)).toBe(PUBLIC_ERROR_MESSAGES.imageFramesUnfunded);
        expect(outcomes()).toHaveLength(1);
        expect(outcomes()[0]).toContain("outcome=spend-paused");
        expect(h.richIds()).toEqual([]);
      } finally { await h.cleanup(); }
    });

    it("reports spend-blocked, never spend-paused, when the run was already paused or stopped by something else", async () => {
      const { h, pauses, outcomes } = await changedBalance(async () => ({ paused: false, blocked: true }));
      try {
        await h.stage.run(h.state);
        expect(pauses).toEqual(["credit_exhausted"]);
        expect(h.checkpoint()?.status).toBe("failed");
        expect(outcomes()[0]).toContain("outcome=spend-blocked");
        expect(outcomes().some((line) => line.includes("spend-paused"))).toBe(false);
        expect(h.richIds()).toEqual([]);
      } finally { await h.cleanup(); }
    });

    it("fails closed (retryable, document not failed) when the run cannot be paused", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      // The pause write failed (PostgresPageBasisLedger.pauseForFunds throws SpendCheckUnavailableError on pauseFailed).
      const { h, outcomes } = await changedBalance(async () => { throw new SpendCheckUnavailableError("could not pause run"); });
      try {
        await expect(h.stage.run(h.state)).rejects.toMatchObject({ name: "SpendCheckUnavailableError" });
        expect(h.checkpoint()?.status).not.toBe("failed");
        expect(outcomes()).toEqual([]);
        expect(h.richIds()).toEqual([]);
      } finally { await h.cleanup(); }
    });
  });

  it("charges and reports every counted frame when the balance covers them", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const frames = Array.from({ length: 40 }, (_, index) => ({ frame: index + 1, text: `Page ${index + 1}` }));
    const h = await harness({ format: "image", filename: "deposition.tiff", mimeType: "image/tiff", pageCount: 1, frames: () => frames });
    const { calls } = spendStore(h, 1_000);
    try {
      await h.stage.run(h.state);
      const checkpoint = h.checkpoint();
      expect(checkpoint?.status).toBe("completed");
      expect(h.richIds()).toHaveLength(40);
      // Progress and stage stats count the 40 frames, not intake's one page.
      expect(checkpoint?.stats).toMatchObject({ processedPages: 40, pageCount: 40 });
      const progress = [...h.state.pageProgress.values()].filter((entry) => entry.documentId === "doc-1");
      expect(progress.filter((entry) => entry.status === "completed").map((entry) => entry.pageNumber)).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));
      expect(progress.every((entry) => entry.pageCount === 40)).toBe(true);
      expect(h.state.run.pagesTotal).toBe(40);
      expect(JSON.stringify(calls.events)).toContain('"pageCount":40');
    } finally { await h.cleanup(); }
  });

  /** The OCR VM's own provider-cost event, as the VM provider reports it through the runner (2 cores, at the sandbox rate). */
  const VM_SECONDS = 33.7;
  const vmCostCents = pricing().internalCost.sandboxCostCents({ provider: "modal", cores: 2, memoryGib: 2, seconds: VM_SECONDS });
  function withVmUsage(h: Awaited<ReturnType<typeof harness>>) {
    const served = h.runner.run.getMockImplementation()!;
    h.runner.run.mockImplementation(async (...args: Parameters<typeof served>) => {
      const result = await served(...args);
      pushUsageEvent({ provider: "modal", model: "ocr-vm", metric: "sandbox_compute", amount: vmCostCents, unit: "cent", costCents: vmCostCents,
        metadata: { costRole: "provider", costSource: "estimate", billable: false, physicalCores: 2, memoryGiB: 2, wallSeconds: VM_SECONDS } });
      return result;
    });
  }
  const vmEvents = (h: Awaited<ReturnType<typeof harness>>) => h.state.usageLedger.snapshot().filter((event) => event.metric === "sandbox_compute");
  const noCustomerCharge = (h: Awaited<ReturnType<typeof harness>>) => {
    expect(h.richIds()).toEqual([]);
    expect(h.state.usageLedger.pendingBillableCents).toBe(0);
    expect(h.state.usageLedger.snapshot().filter((event) => ["page-ocr", "ocr-escalation", "ocr-compute"].includes(event.metric))).toEqual([]);
  };
  /** Low-confidence frames with boundary PNGs, so escalation would run if anything reached it. */
  const escalatableFrames = (count: number) => Array.from({ length: count }, (_, index) => ({ frame: index + 1, text: `Page ${index + 1}`, meanConfidence: 0.2, image: true }));

  it("records the VM's provider cost at the sandbox rate and charges the customer nothing for a TIFF refused over 64 frames", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const frames = Array.from({ length: 64 }, (_, index) => ({ frame: index + 1, text: `Page ${index + 1}` }));
    const h = await harness({ format: "image", filename: "archive.tiff", mimeType: "image/tiff", pageCount: 1, frames: () => frames,
      result: (job) => ocrResultFor(job, frames, { truncatedFrames: true }) });
    withVmUsage(h);
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("failed");
      noCustomerCharge(h);
      expect(vmEvents(h)).toHaveLength(1);
      expect(vmEvents(h)[0]!.costCents).toBeCloseTo(vmCostCents, 12);
    } finally { await h.cleanup(); }
  });

  it("records the VM's provider cost and charges nothing for an unfunded TIFF, and never escalates it", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.stubEnv("DOCSLURP_OCR_ESCALATION", "on");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in tests"));
    const h = await harness({ format: "image", filename: "deposition.tiff", mimeType: "image/tiff", pageCount: 1, frames: () => escalatableFrames(40) });
    withVmUsage(h);
    // Sized while the balance covered every frame; by the frame check it holds 1 credit.
    spendStore(h, 1).ledger.largestFundedCharge = async (_run, max) => max;
    try {
      await h.stage.run(h.state);
      expect(publicDocumentError(h.checkpoint()?.error)).toBe(PUBLIC_ERROR_MESSAGES.imageFramesUnfunded);
      noCustomerCharge(h);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(vmEvents(h).map((event) => event.costCents)).toEqual([vmCostCents]);
    } finally { await h.cleanup(); }
  });

  it("fails closed when the spend check's database errors after the frame count: retryable, nothing charged, no escalation", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.stubEnv("DOCSLURP_OCR_ESCALATION", "on");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in tests"));
    setSpendCheckConfig({ enabled: true, pages: 25, credits: 10 });
    const h = await harness({ format: "image", filename: "deposition.tiff", mimeType: "image/tiff", pageCount: 1, frames: () => escalatableFrames(40) });
    withVmUsage(h);
    const { ledger } = spendStore(h, 1_000);
    // The Postgres adapter's charge check over a client whose queries fail, but only after the pre-read check has passed.
    let reads = 0;
    const failing = (async () => { throw Object.assign(new Error("connection terminated unexpectedly"), { name: "PostgresError", code: "08006" }); }) as any;
    const healthy = (async () => [{ funded: true, available: 1_000, project_budget_paused: false, org_budget_paused: false, project_in_org: true }]) as any;
    ledger.checkCharge = async (run, credits) => {
      reads += 1;
      return await new PostgresPageBasisLedger(reads === 1 ? healthy : failing).checkCharge(run, credits);
    };
    try {
      await expect(h.stage.run(h.state)).rejects.toMatchObject({ name: "SpendCheckUnavailableError" });
      // Not a verdict on the document: its checkpoint is not failed, so the retried activity reads it again.
      expect(h.checkpoint()?.status).not.toBe("failed");
      noCustomerCharge(h);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(vmEvents(h).map((event) => event.costCents)).toEqual([vmCostCents]);
    } finally {
      setSpendCheckConfig(null);
      await h.cleanup();
    }
  });

  it("authorizes the first VM read before any VM cost: a reached cost cap or an unfunded run starts no VM", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // Cost cap already reached.
    const capped = await harness({ format: "image", pipeline: { maxCostCents: 1 } });
    capped.state.run.spentCents = 5;
    withVmUsage(capped);
    try {
      await expect(capped.stage.run(capped.state)).rejects.toMatchObject({ name: "RunPolicyError" });
      expect(capped.runner.run).not.toHaveBeenCalled();
      expect(capped.jobs).toEqual([]);
      expect(vmEvents(capped)).toEqual([]);
      noCustomerCharge(capped);
    } finally { await capped.cleanup(); }
    // A balance that cannot cover the image's OCR page: the run pauses before the VM.
    const unfunded = await harness({ format: "image", filename: "fax.tiff", mimeType: "image/tiff" });
    withVmUsage(unfunded);
    const { calls } = spendStore(unfunded, TEST_PAGE_CREDITS.ocr / 4);
    try {
      await expect(unfunded.stage.run(unfunded.state)).rejects.toMatchObject({ name: "RunPolicyError" });
      expect(calls.checks).toEqual([TEST_PAGE_CREDITS.ocr]);
      expect(unfunded.runner.run).not.toHaveBeenCalled();
      expect(vmEvents(unfunded)).toEqual([]);
      expect(unfunded.checkpoint()?.status).not.toBe("failed");
    } finally { await unfunded.cleanup(); }
    // A pre-read check whose database errors: retryable, no VM.
    setSpendCheckConfig({ enabled: true, pages: 25, credits: 10 });
    const broken = await harness({ format: "image" });
    spendStore(broken, 1_000).ledger.checkCharge = async (run, credits) =>
      await new PostgresPageBasisLedger((async () => { throw new Error("connection reset"); }) as any).checkCharge(run, credits);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(broken.stage.run(broken.state)).rejects.toMatchObject({ name: "SpendCheckUnavailableError" });
      expect(broken.runner.run).not.toHaveBeenCalled();
    } finally {
      setSpendCheckConfig(null);
      await broken.cleanup();
    }
  });

  it("refuses a TIFF with more frames than one file may hold, publishing nothing and charging nothing", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const frames = Array.from({ length: 64 }, (_, index) => ({ frame: index + 1, text: `Page ${index + 1}` }));
    const h = await harness({
      format: "image", filename: "archive.tiff", mimeType: "image/tiff", pageCount: 1,
      frames: () => frames,
      result: (job) => ocrResultFor(job, frames, { truncatedFrames: true }),
    });
    try {
      await h.stage.run(h.state);
      const checkpoint = h.checkpoint();
      expect(checkpoint?.status).toBe("failed");
      expect(publicDocumentError(checkpoint?.error)).toBe(PUBLIC_ERROR_MESSAGES.imageTooManyFrames);
      // No charge of any kind: no Rich page, no billable credits, no OCR read recorded as billed.
      expect(h.richIds()).toEqual([]);
      expect(h.state.usageLedger.pendingBillableCents).toBe(0);
      expect(h.state.usageLedger.snapshot().filter((event) => event.metric === "page-ocr" || event.metric === "ocr-escalation")).toEqual([]);
      expect(h.state.documents[0]!.pageCount).toBe(1);
    } finally { await h.cleanup(); }
  });

  it("fails an image when OCR is off instead of routing it to vision", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "off");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = await harness({ format: "image" });
    try {
      await h.stage.run(h.state);
      const checkpoint = h.checkpoint();
      expect(checkpoint?.status).toBe("failed");
      expect(checkpoint?.error).toMatch(/no untried extractor remains for image/);
      expect(h.attempted).not.toContain("image-textless");
      expect(h.runner.run).not.toHaveBeenCalled();
      expect(h.runner.sandboxedOcrRead).not.toHaveBeenCalled();
      expect([...h.manifests.values()].some((value) => value?.needsVision === true)).toBe(false);
      expect(error.mock.calls.flat().join(" ")).toMatch(/\[ocr\] image-unread document=doc-1 mode=off/);
      // The stored diagnostic never reaches users.
      expect(publicDocumentError(checkpoint?.error)).toBe(PUBLIC_ERROR_MESSAGES.processing);
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("fails an image when the VM read fails, with no vision stand-in and nothing billed", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({ format: "image" });
    h.runner.run.mockRejectedValue(refused());
    try {
      await h.stage.run(h.state);
      const checkpoint = h.checkpoint();
      expect(checkpoint?.status).toBe("failed");
      expect(checkpoint?.error).toMatch(/no extractor produced output|no untried extractor remains/);
      expect(h.attempted.every((label) => label === "ocr")).toBe(true);
      expect(h.attempted).not.toContain("image-textless");
      expect([...h.manifests.values()].some((value) => value?.needsVision === true)).toBe(false);
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("fails the activity retryably when the image's OCR boundary cannot run, instead of failing the document", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = await harness({ format: "image" });
    h.runner.run.mockRejectedValue(new Error("vm create failed: capacity"));
    try {
      await expect(h.stage.run(h.state)).rejects.toMatchObject({ name: "OcrInfrastructureError" });
      expect(h.checkpoint()?.status).not.toBe("failed");
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); error.mockRestore(); }
  });

  it("on the stage's last attempt an image whose OCR boundary still cannot run fails alone; no other reader stands in", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = await harness({ format: "image" });
    h.runner.run.mockRejectedValue(new Error("vm create failed: capacity"));
    try {
      await runWithOcrFinalAttempt(true, () => h.stage.run(h.state));
      expect(h.checkpoint()?.status).toBe("failed");
      expect(h.attempted).not.toContain("image-textless");
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); error.mockRestore(); }
  });

  it("fails an image whose OCR result is malformed", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({ format: "image" });
    h.runner.run.mockImplementation(async (plan: any) => {
      await writeFile(plan.sandboxedOcr.output, "{not json");
      return { stdout: "", stderr: "" };
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("failed");
      expect(h.attempted).not.toContain("image-textless");
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("reads an image order that still names a retired parser with the ocr extractor", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(documentExtractorRegistry.resolve("image", ["kreuzberg"])).toEqual(["ocr"]);
    expect(documentExtractorRegistry.resolve("image", ["liteparse", "ocr"])).toEqual(["ocr"]);
    await expect(documentExtractorRegistry.prepare("kreuzberg", {} as CommandRunner, "/scratch/scan.png")).rejects.toThrow(/unknown extractor/);
  });

  it("makes the ocr extractor unavailable when OCR is off", async () => {
    const off = await documentExtractorRegistry.prepare("ocr", {} as CommandRunner, "/scratch/scan.png", undefined, { format: "image", env: { DOCSLURP_OCR_MODE: "off" } } as any);
    expect(off.plan.available).toBe(false);
    const vm = await documentExtractorRegistry.prepare("ocr", {} as CommandRunner, "/scratch/scan.png", undefined, { format: "image", env: { DOCSLURP_OCR_MODE: "vm" } } as any);
    expect(vm.plan.available).toBe(true);
  });
});

describe("scanned PDF pages are filled by the OCR engine", () => {
  it("reads exactly the empty pages in one pdf job and bills each once", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({
      format: "pdf", pageCount: 4,
      extract: async () => ({ text: "Native text layer page\f\fThird page native\f\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: `Scanned words ${frame}` })),
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.jobs).toHaveLength(1);
      expect(h.jobs[0]).toMatchObject({ kind: "pdf", pages: [2, 4] });
      expect(h.text().some((text) => text === "Native text layer page\fScanned words 2\fThird page native\fScanned words 4")).toBe(true);
      expect(h.richIds()).toEqual(["ocr:run-1:doc-1:2", "ocr:run-1:doc-1:4"]);
      expect(new Set(h.richEvents().map((event) => event.metadata?.readBy))).toEqual(new Set(["page-ocr"]));
    } finally { await h.cleanup(); }
  });

  it("a separating extractor's blank last page is OCR'd and billed: a 30-page image-only scan bills 30 (F1)", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    // Doppler / vm-pdf output: 30 page slots, 29 separators, no terminator; text on page 1 only, pages 2-30 scans.
    const h = await harness({
      format: "pdf", pageCount: 30, doppler: true,
      extract: async (label) => {
        if (label !== "doppler-md") throw new Error(`only Doppler's converter is expected, not ${label}`);
        return { text: `Cover page native text${"\f".repeat(29)}` };
      },
      frames: (job) => job.pages!.map((frame) => ({ frame, text: `Scan ${frame}` })),
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.jobs.flatMap((job) => job.pages)).toEqual(Array.from({ length: 29 }, (_, i) => i + 2));
      expect(h.richIds()).toHaveLength(29);
      expect(h.richIds()).toContain("ocr:run-1:doc-1:30");
      const text = h.text().find((value) => value.startsWith("Cover page native text"))!;
      expect(text.split("\f")).toHaveLength(30);
      expect(text.split("\f")[29]).toBe("Scan 30");
    } finally { await h.cleanup(); }
  });

  it("a storage reset on the OCR'd Markdown write is retried, never a failed document, and the retry bills each page once (F7)", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let failures = 1;
    const h = await harness({
      format: "pdf", pageCount: 3,
      extract: async () => ({ text: "Native page\f\f\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: `Scan ${frame}` })),
      putFails: (key) => (key.endsWith(".ocr.md") && failures-- > 0 ? Object.assign(new Error("write ECONNRESET"), { code: "ECONNRESET" }) : null),
    });
    try {
      const error = await h.stage.run(h.state).then(() => null, (caught: unknown) => caught as Error & { code?: string });
      expect(error).toMatchObject({ code: "ECONNRESET" });
      expect(error?.name).not.toBe("DocumentStageError");
      expect(h.checkpoint()?.status).not.toBe("failed");
      expect([...h.objects.keys()].some(key => key.includes("/ocr-retry/"))).toBe(true);
      const firstIds = h.richIds();
      expect(firstIds).toEqual(["ocr:run-1:doc-1:2", "ocr:run-1:doc-1:3"]);
      // The activity's retry: the same document again, the same pages read, the same charge ids (the ledger keeps one each).
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(new Set(h.richIds())).toEqual(new Set(firstIds));
      expect([...h.objects.keys()].some(key => key.includes("/ocr-retry/"))).toBe(false);
      expect(h.jobs).toHaveLength(1);
      expect(h.text().some((text) => text === "Native page\fScan 2\fScan 3")).toBe(true);
    } finally { await h.cleanup(); }
  });

  it(`reads a long scan in batches of ${OCR_PDF_BATCH_PAGES} pages`, async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const pageCount = 41;
    // Page 1 has a text layer; pages 2..41 (40 pages) are scans.
    const h = await harness({
      format: "pdf", pageCount,
      extract: async () => ({ text: ["Native page", ...Array.from({ length: pageCount - 1 }, () => "")].join("\f") + "\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: `Scan ${frame}` })),
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.jobs.map((job) => job.pages)).toEqual([
        Array.from({ length: 32 }, (_, i) => i + 2),
        Array.from({ length: 8 }, (_, i) => i + 34),
      ]);
      expect(h.jobs.every((job) => job.kind === "pdf")).toBe(true);
      const ids = h.richIds();
      expect(ids).toHaveLength(40);
      expect(new Set(ids).size).toBe(40);
      expect(ids).not.toContain("ocr:run-1:doc-1:1");
    } finally { await h.cleanup(); }
  });

  it("authorizes each batch's Rich pages before its VM starts: a 2,000-page scan stops after the funded batch (council E #3)", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const pageCount = 2_000;
    const scan = async () => ({ text: Array.from({ length: pageCount }, () => "").join("\f") + "\f" });

    const batchCredits = pageCredits("ocr", OCR_PDF_BATCH_PAGES);
    // A 1-credit balance covers no batch: the run pauses before any VM starts, nothing is read or charged.
    const poor = await harness({ format: "pdf", pageCount, extract: scan });
    const unfunded = spendStore(poor, 1).ledger;
    try {
      await expect(poor.stage.run(poor.state)).rejects.toMatchObject({ name: "RunPolicyError" });
      expect(poor.jobs).toEqual([]);
      expect(poor.richEvents()).toEqual([]);
      expect(unfunded.checks).toEqual([batchCredits]);
    } finally { await poor.cleanup(); }
    // A balance that funds exactly one batch: that batch is read (and stays ledgered), the second is refused before its VM.
    const one = await harness({ format: "pdf", pageCount, extract: scan });
    const funded = spendStore(one, batchCredits + 0.01).ledger;
    try {
      await expect(one.stage.run(one.state)).rejects.toMatchObject({ name: "RunPolicyError" });
      expect(one.jobs).toHaveLength(1);
      expect(one.jobs[0]!.pages).toHaveLength(OCR_PDF_BATCH_PAGES);
      expect(one.richEvents()).toHaveLength(OCR_PDF_BATCH_PAGES);
      expect(funded.checks).toHaveLength(2);
      expect(funded.checks[1]!).toBeGreaterThan(batchCredits + 0.01);
    } finally { await one.cleanup(); }
  });

  it("fails only the scanned pages, loudly, when the VM read fails during scan fill; the text pages stand", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = await harness({ format: "pdf", pageCount: 2, extract: async () => ({ text: "Native\f\f" }) });
    h.runner.run.mockRejectedValue(refused());
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(error.mock.calls.flat().join(" ")).toMatch(/\[ocr\] scanned-pages-failed document=doc-1 pages=2/);
      // Recorded so vision never reads the failed page in OCR's place.
      expect(h.state.artifactLedger.readDocument("doc-1", "ocr-failed-pages")).toBe("[2]");
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); error.mockRestore(); }
  });

  it("fails a refused batch without an in-process retry", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = await harness({ format: "pdf", pageCount: 2, extract: async () => ({ text: "Native\f\f" }) });
    h.runner.run.mockRejectedValue(refused());
    try {
      await h.stage.run(h.state);
      expect(h.runner.run).toHaveBeenCalledTimes(1);
      expect(h.state.artifactLedger.readDocument("doc-1", "ocr-failed-pages")).toBe("[2]");
    } finally { await h.cleanup(); error.mockRestore(); }
  });

  it("fails a batch whose result fails validation without an in-process retry", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = await harness({ format: "pdf", pageCount: 2, extract: async () => ({ text: "Native\f\f" }) });
    h.runner.run.mockImplementation(async (plan: any) => {
      await writeFile(plan.sandboxedOcr.output, "{not json");
      return { stdout: "", stderr: "" };
    });
    try {
      await h.stage.run(h.state);
      expect(h.runner.run).toHaveBeenCalledTimes(1);
      expect(h.state.artifactLedger.readDocument("doc-1", "ocr-failed-pages")).toBe("[2]");
    } finally { await h.cleanup(); error.mockRestore(); }
  });

  for (const [name, failure] of [
    ["VM creation", new Error("vm create failed: capacity")],
    ["a deadline", Object.assign(new Error("Document VM deadline exceeded"), { name: "SandboxRunError" })],
  ] as const) {
    it(`fails the activity retryably on an infrastructure failure (${name}) instead of failing the pages`, async () => {
      vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const h = await harness({ format: "pdf", pageCount: 2, extract: async () => ({ text: "Native\f\f" }) });
      h.runner.run.mockRejectedValue(failure);
      try {
        await expect(h.stage.run(h.state)).rejects.toMatchObject({ name: "OcrInfrastructureError" });
        expect(h.runner.run).toHaveBeenCalledTimes(1);
        expect(h.state.artifactLedger.readDocument("doc-1", "ocr-failed-pages")).toBeFalsy();
        expect(h.checkpoint()?.status).not.toBe("completed");
      } finally { await h.cleanup(); error.mockRestore(); }
    });
  }

  it(`stops after ${OCR_MAX_CONSECUTIVE_FAILED_BATCHES} consecutive refused batches and fails the remaining pages unread`, async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pageCount = OCR_PDF_BATCH_PAGES * 5 + 1;
    const h = await harness({
      format: "pdf", pageCount,
      extract: async () => ({ text: ["Native page", ...Array.from({ length: pageCount - 1 }, () => "")].join("\f") + "\f" }),
    });
    h.runner.run.mockRejectedValue(refused());
    try {
      await h.stage.run(h.state);
      expect(h.runner.run).toHaveBeenCalledTimes(OCR_MAX_CONSECUTIVE_FAILED_BATCHES);
      const failed = JSON.parse(h.state.artifactLedger.readDocument("doc-1", "ocr-failed-pages") ?? "[]");
      expect(failed).toEqual(Array.from({ length: pageCount - 1 }, (_, i) => i + 2));
      expect(error.mock.calls.flat().join(" ")).toMatch(/scanned-pages-stopped document=doc-1/);
      expect(h.checkpoint()?.stats).toMatchObject({ ocrFailedPages: pageCount - 1, scanFilledPages: 0 });
    } finally { await h.cleanup(); error.mockRestore(); }
  });

  describe("a long scan's batches in parallel (DOCSLURP_OCR_DOC_PARALLEL)", () => {
    const scanText = (pageCount: number) => async () => ({ text: Array.from({ length: pageCount }, () => "").join("\f") + "\f" });
    /** Wraps the fake boundary so each job takes `delayMs` and the peak number of jobs at once is recorded. */
    function track(h: Awaited<ReturnType<typeof harness>>, delayMs = 20, fail?: (job: SandboxedOcrJob) => Error | null) {
      const serve = h.runner.run.getMockImplementation()!;
      const stats = { active: 0, peak: 0, order: [] as number[] };
      h.runner.run.mockImplementation(async (plan: any) => {
        stats.active += 1;
        stats.peak = Math.max(stats.peak, stats.active);
        stats.order.push(plan.sandboxedOcr.pages[0]);
        try {
          await new Promise((resolve) => setTimeout(resolve, delayMs * (1 + (plan.sandboxedOcr.pages[0] % 3))));
          const failure = fail?.(plan.sandboxedOcr);
          if (failure) throw failure;
          return await serve(plan);
        } finally { stats.active -= 1; }
      });
      return stats;
    }

    it("keeps up to the width in flight, sends batches in document order and bills every page once", async () => {
      vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
      vi.stubEnv("DOCSLURP_OCR_DOC_PARALLEL", "3");
      vi.stubEnv("DOCSLURP_OCR_MAX_CONCURRENT", "12");
      const pageCount = OCR_PDF_BATCH_PAGES * 7 + 5;
      const h = await harness({ format: "pdf", pageCount, extract: scanText(pageCount), frames: (job) => job.pages!.map((frame) => ({ frame, text: `Scan ${frame}` })) });
      const stats = track(h);
      try {
        await h.stage.run(h.state);
        expect(h.checkpoint()?.status).toBe("completed");
        expect(stats.peak).toBe(3);
        expect([...stats.order].sort((a, b) => a - b)).toEqual(Array.from({ length: 8 }, (_, i) => i * OCR_PDF_BATCH_PAGES + 1));
        const ids = h.richIds();
        expect(ids).toHaveLength(pageCount);
        expect(new Set(ids).size).toBe(pageCount);
        // Pages land in their own slots whatever order the batches finished in.
        expect(h.text().find((text) => text.startsWith("Scan 1\f"))!.split("\f")).toEqual(Array.from({ length: pageCount }, (_, i) => `Scan ${i + 1}`));
      } finally { await h.cleanup(); }
    });

    it("never passes the process's OCR cap, and unset keeps one batch at a time", async () => {
      vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
      const pageCount = OCR_PDF_BATCH_PAGES * 4;
      vi.stubEnv("DOCSLURP_OCR_DOC_PARALLEL", "6");
      vi.stubEnv("DOCSLURP_OCR_MAX_CONCURRENT", "2");
      const capped = await harness({ format: "pdf", pageCount, extract: scanText(pageCount) });
      const cappedStats = track(capped);
      try {
        await capped.stage.run(capped.state);
        expect(cappedStats.peak).toBe(2);
        expect(capped.richIds()).toHaveLength(pageCount);
      } finally { await capped.cleanup(); }
      vi.stubEnv("DOCSLURP_OCR_DOC_PARALLEL", "");
      vi.stubEnv("DOCSLURP_OCR_MAX_CONCURRENT", "12");
      const serial = await harness({ format: "pdf", pageCount, extract: scanText(pageCount) });
      const serialStats = track(serial);
      try {
        await serial.stage.run(serial.state);
        expect(serialStats.peak).toBe(1);
        expect(serial.richIds()).toHaveLength(pageCount);
      } finally { await serial.cleanup(); }
    });

    it("authorizes each batch with the pages still in flight: a balance for two batches starts two, bills them once and pauses", async () => {
      vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
      vi.stubEnv("DOCSLURP_OCR_DOC_PARALLEL", "4");
      vi.stubEnv("DOCSLURP_OCR_MAX_CONCURRENT", "12");
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const pageCount = OCR_PDF_BATCH_PAGES * 6;
      const batchCredits = pageCredits("ocr", OCR_PDF_BATCH_PAGES);
      const h = await harness({ format: "pdf", pageCount, extract: scanText(pageCount) });
      const funded = spendStore(h, batchCredits * 2 + 0.01).ledger;
      track(h);
      try {
        await expect(h.stage.run(h.state)).rejects.toMatchObject({ name: "RunPolicyError" });
        expect(h.jobs).toHaveLength(2);
        expect(h.richEvents()).toHaveLength(OCR_PDF_BATCH_PAGES * 2);
        expect(new Set(h.richIds()).size).toBe(OCR_PDF_BATCH_PAGES * 2);
        // The third batch was checked with both batches still in flight, before either was buffered, and refused.
        expect(funded.checks).toEqual([batchCredits, pageCredits("ocr", OCR_PDF_BATCH_PAGES * 2), pageCredits("ocr", OCR_PDF_BATCH_PAGES * 3)]);
      } finally { await h.cleanup(); }
    });

    it("on the stage's last attempt a batch whose VM still cannot run fails only its pages; the document keeps the rest", async () => {
      vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
      vi.stubEnv("DOCSLURP_OCR_DOC_PARALLEL", "3");
      vi.stubEnv("DOCSLURP_OCR_MAX_CONCURRENT", "12");
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const pageCount = OCR_PDF_BATCH_PAGES * 6;
      const h = await harness({ format: "pdf", pageCount, extract: scanText(pageCount) });
      const stats = track(h, 20, (job) => job.pages![0] === 1 ? new Error("vm create failed: capacity") : null);
      try {
        await runWithOcrFinalAttempt(true, () => h.stage.run(h.state));
        expect(stats.order).toHaveLength(6);
        expect(h.checkpoint()?.status).not.toBe("failed");
        expect(h.richEvents()).toHaveLength(OCR_PDF_BATCH_PAGES * 5); // the failed batch is never charged
        expect(error.mock.calls.some(([line]) => /scanned-pages-failed .*infrastructureExhausted=true/.test(String(line)))).toBe(true);
      } finally { await h.cleanup(); error.mockRestore(); }
    });

    it("lets batches in flight finish (charged once, kept for the retry) before an infrastructure failure fails the activity", async () => {
      vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
      vi.stubEnv("DOCSLURP_OCR_DOC_PARALLEL", "3");
      vi.stubEnv("DOCSLURP_OCR_MAX_CONCURRENT", "12");
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const pageCount = OCR_PDF_BATCH_PAGES * 6;
      const h = await harness({ format: "pdf", pageCount, extract: scanText(pageCount) });
      const stats = track(h, 20, (job) => job.pages![0] === 1 ? new Error("vm create failed: capacity") : null);
      try {
        await expect(h.stage.run(h.state)).rejects.toMatchObject({ name: "OcrInfrastructureError" });
        // Batch 2 (shortest) may finish and batch 4 start before batch 1 fails; after the failure nothing else starts, and
        // every batch in flight finished (read, charged once, kept for the retry) before the activity failed.
        const sent = [...stats.order].sort((a, b) => a - b);
        expect(sent.slice(0, 3)).toEqual([1, 33, 65]);
        expect(sent.length).toBeLessThanOrEqual(4);
        expect(stats.active).toBe(0);
        expect(h.richEvents()).toHaveLength(OCR_PDF_BATCH_PAGES * (sent.length - 1));
        expect([...h.objects.keys()].filter((key) => key.includes("/ocr-retry/"))).toHaveLength(sent.length - 1);
        expect(h.state.artifactLedger.readDocument("doc-1", "ocr-failed-pages")).toBeFalsy();
      } finally { await h.cleanup(); error.mockRestore(); }
    });

    it(`stops after ${OCR_MAX_CONSECUTIVE_FAILED_BATCHES} refusals in completion order and fails the unsent pages unread`, async () => {
      vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
      vi.stubEnv("DOCSLURP_OCR_DOC_PARALLEL", "2");
      vi.stubEnv("DOCSLURP_OCR_MAX_CONCURRENT", "12");
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const pageCount = OCR_PDF_BATCH_PAGES * 8;
      const h = await harness({ format: "pdf", pageCount, extract: scanText(pageCount) });
      const stats = track(h, 10, () => refused());
      try {
        await h.stage.run(h.state);
        expect(stats.order.length).toBeLessThanOrEqual(OCR_MAX_CONSECUTIVE_FAILED_BATCHES + 1);
        expect(stats.active).toBe(0);
        const failed = JSON.parse(h.state.artifactLedger.readDocument("doc-1", "ocr-failed-pages") ?? "[]");
        expect(failed).toEqual(Array.from({ length: pageCount }, (_, i) => i + 1));
        expect(error.mock.calls.flat().join(" ")).toMatch(/scanned-pages-stopped document=doc-1/);
        expect(h.richIds()).toEqual([]);
      } finally { await h.cleanup(); error.mockRestore(); }
    });
  });

  it("reports scan-filled pages in ocrReadPages, ocrReadSource and scanFilledPages", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({
      format: "pdf", pageCount: 3,
      extract: async () => ({ text: "Native\f\f\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: frame === 3 ? "" : `Scan ${frame}`, ...(frame === 3 ? { recogniser: null, meanConfidence: null } : {}) })),
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      // Page 3 is blank: read (no failure), no words, no Rich charge.
      expect(h.checkpoint()?.stats).toMatchObject({ ocrReadPages: 1, ocrReadSource: "scan-fill", scanFilledPages: 1, ocrFailedPages: 0 });
      expect(h.richIds()).toEqual(["ocr:run-1:doc-1:2"]);
    } finally { await h.cleanup(); }
  });

  it("fails the document when every page is a scan and the VM read fails", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({ format: "pdf", pageCount: 2, extract: async () => ({ text: "" }) });
    h.runner.run.mockRejectedValue(refused());
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("failed");
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  for (const mode of ["off", "hosted"] as const) {
    it(`leaves scanned pages unread with an error log and no OCR call when DOCSLURP_OCR_MODE=${mode}`, async () => {
      vi.stubEnv("DOCSLURP_OCR_MODE", mode);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const h = await harness({ format: "pdf", pageCount: 3, extract: async () => ({ text: "Native\f\f\f" }) });
      try {
        await h.stage.run(h.state);
        expect(h.checkpoint()?.status).toBe("completed");
        expect(h.attempted).toEqual(["poppler-text"]);
        expect(h.runner.run).not.toHaveBeenCalled();
        expect(h.runner.sandboxedOcrRead).not.toHaveBeenCalled();
        expect(h.runner.localOcrRead).not.toHaveBeenCalled();
        expect(error.mock.calls.flat().join(" ")).toMatch(new RegExp(`\\[ocr\\] scanned-pages-unread document=doc-1 pages=2 mode=${mode}`));
        expect(h.richIds()).toEqual([]);
      } finally { await h.cleanup(); }
    });
  }

  it("keeps an empty VM PDF scan healthy and skips implicit native enrichment", async () => {
    vi.stubEnv("DOCSLURP_PDF_EXTRACTOR", "vm-pdf");
    vi.stubEnv("DOCSLURP_PDF_ENGINE", "shadow");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const h = await harness({ format: "pdf", extract: async () => ({ text: "" }) });
    const internals = h.stage as any;
    const payload = vi.fn(async () => { throw new Error("must not parse on host"); });
    internals.buildParserArtifacts = payload;
    try {
      await h.stage.run(h.state);
      expect(h.attempted).toEqual(["vm-pdf"]);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.state.documents[0]?.status).not.toBe("failed");
      expect(payload).not.toHaveBeenCalled();
      const manifest = [...h.manifests.values()].find(v => v?.needsVision !== undefined);
      expect(manifest).toBeDefined();
    } finally { await h.cleanup(); }
  });

  it("still reports other extractor failures for formats that have a text layer", async () => {
    const h = await harness({ format: "pdf", extract: async () => { throw new Error("pdftotext: unreadable cross-reference table"); } });
    try {
      await h.stage.run(h.state);
      const checkpoint = h.checkpoint();
      expect(checkpoint?.status).toBe("failed");
      expect(checkpoint?.error).toMatch(/no extractor produced output|no untried extractor remains/);
      expect(h.runner.run).not.toHaveBeenCalled();
    } finally { await h.cleanup(); }
  });
});

describe("quality fast extraction is text-layer only", () => {
  it("keeps an image unread and never calls OCR", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = await harness({ format: "image", pipeline: { quality: "fast" } });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.attempted).toEqual(["image-textless"]);
      expect(h.runner.sandboxedOcrRead).not.toHaveBeenCalled();
      expect(h.runner.run).not.toHaveBeenCalled();
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("never fills scanned PDF pages with OCR", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = await harness({ format: "pdf", pageCount: 2, pipeline: { quality: "fast" }, extract: async () => ({ text: "Native\f\f" }) });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.runner.run).not.toHaveBeenCalled();
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("drops request OCR options, model extractors and retired extractors", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = await harness({
      format: "pdf",
      pipeline: {
        quality: "fast",
        documentExtraction: {
          ...defaultPipelineFeatures.documentExtraction,
          order: { pdf: ["dolphin", "graph-local", "kreuzberg"] },
          options: { kreuzberg: { forceOcr: true, ocr: { backend: "paddleocr" } }, dolphin: { mode: "layout" } },
        },
      },
      extract: async () => ({ text: "Born-digital text." }),
    });
    try {
      await h.stage.run(h.state);
      expect(h.attempted).toEqual(["poppler-text"]);
      expect(h.configs.dolphin).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  // An image/* MIME the format map does not know falls back to the filename: "scan.pdf" uploaded as image/gif
  // detects as pdf. Billing and render-images treat it as an image, so extraction must keep it unread too.
  it("keeps an image/* MIME the format map does not know unread instead of OCRing it", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = await harness({ format: "pdf", mimeType: "image/gif", pipeline: { quality: "fast" }, extract: async () => ({ text: "OCR TEXT" }) });
    try {
      await h.stage.run(h.state);
      expect(h.attempted).toEqual(["image-textless"]);
      expect(h.runner.run).not.toHaveBeenCalled();
      expect(h.checkpoint()?.status).toBe("completed");
    } finally {
      await h.cleanup();
    }
  });

  it("still extracts that MIME under auto", async () => {
    const h = await harness({ format: "pdf", mimeType: "image/gif", extract: async () => ({ text: "OCR TEXT" }) });
    try {
      await h.stage.run(h.state);
      expect(h.attempted.length).toBeGreaterThan(0);
    } finally {
      await h.cleanup();
    }
  });
});

describe("Smartest has no OCR step: scans and images are left for the vision model", () => {
  const SMARTEST = { ladder: { maxRung: "intelligent" }, visionFallback: true };

  it("leaves a scanned PDF's empty pages for vision: no OCR job, nothing billed as an OCR page", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({
      format: "pdf", pageCount: 4, pipeline: SMARTEST,
      extract: async () => ({ text: "Native text layer page\f\fThird page native\f\f" }),
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.jobs).toEqual([]);
      expect(h.richEvents()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("sends an image to vision instead of the OCR extractor", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({ format: "image", pipeline: SMARTEST });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.attempted).not.toContain("ocr");
      expect(h.jobs).toEqual([]);
      expect(h.richEvents()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("still OCRs scans when vision cannot read the run (vision off), so no scan is left unread", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({
      format: "pdf", pageCount: 2, pipeline: { ...SMARTEST, visionFallback: false },
      extract: async () => ({ text: "Native text layer page\f\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: `Scanned words ${frame}` })),
    });
    try {
      await h.stage.run(h.state);
      expect(h.jobs).toHaveLength(1);
      expect(h.jobs[0]).toMatchObject({ kind: "pdf", pages: [2] });
    } finally { await h.cleanup(); }
  });

  it("still OCRs a document vision will not read (its playbook disallows vision), so its scans are not left unread", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({
      format: "pdf", pageCount: 2, pipeline: SMARTEST,
      extract: async () => ({ text: "Native text layer page\f\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: `Scanned words ${frame}` })),
    });
    try {
      h.state.artifactLedger.recordDocument("doc-1", "parser-playbook", "fast");
      await h.stage.run(h.state);
      expect(h.jobs).toHaveLength(1);
      expect(h.jobs[0]).toMatchObject({ kind: "pdf", pages: [2] });
    } finally { await h.cleanup(); }
  });

  it("Fastest (the default) reads the same scan with OCR", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    const h = await harness({
      format: "pdf", pageCount: 2,
      extract: async () => ({ text: "Native text layer page\f\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: `Scanned words ${frame}` })),
    });
    try {
      await h.stage.run(h.state);
      expect(h.jobs[0]).toMatchObject({ kind: "pdf", pages: [2] });
    } finally { await h.cleanup(); }
  });
});

describe("Smartest additive captions preserve a separate transcript", () => {
  const CAPTIONS = {
    ladder: { maxRung: "intelligent" },
    visionFallback: true,
    vision: { ...defaultPipelineFeatures.vision, prompt: "image-label", captionVariant: "additive" },
  };

  beforeEach(() => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
  });

  it("reads uploaded image frames once through the configured OCR boundary", async () => {
    const h = await harness({ format: "image", pipeline: CAPTIONS });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.attempted).toEqual(["ocr"]);
      expect(h.jobs).toHaveLength(1);
      expect(h.jobs[0]).toMatchObject({ kind: "image" });
      expect(h.text()).toContainEqual(expect.stringContaining("OCR page 1"));
      expect(h.richIds()).toEqual(["ocr:run-1:doc-1:1"]);
    } finally { await h.cleanup(); }
  });

  it("preserves PDF native text and only sends unread scan pages to OCR", async () => {
    const h = await harness({
      format: "pdf", pageCount: 4, pipeline: CAPTIONS,
      extract: async () => ({ text: "Native manifest text\f\fAlready transcribed\f\f", ocrPages: [3, 4] }),
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.jobs).toHaveLength(1);
      expect(h.jobs[0]).toMatchObject({ kind: "pdf", pages: [2] });
      expect(h.text()).toContainEqual(expect.stringContaining("Native manifest text\fOCR page 2\fAlready transcribed"));
      expect(h.state.artifactLedger.readDocument("doc-1", "caption-source-scan-pages")).toBe("[2,3,4]");
    } finally { await h.cleanup(); }
  });

  it("does not read images when OCR is off, leaving the caption eligible", async () => {
    vi.stubEnv("DOCSLURP_OCR_MODE", "off");
    const h = await harness({ format: "image", pipeline: CAPTIONS });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.checkpoint()?.stats).toMatchObject({ needsVision: true });
      expect(h.attempted).toEqual(["image-textless"]);
      expect(h.jobs).toEqual([]);
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("keeps legacy captions on the previous vision-only path", async () => {
    const h = await harness({
      format: "image", pipeline: { ...CAPTIONS, vision: { ...CAPTIONS.vision, captionVariant: "legacy" } },
    });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.attempted).toEqual(["image-textless"]);
      expect(h.jobs).toEqual([]);
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("respects the no-scan ladder even with the caption prompt", async () => {
    const h = await harness({ format: "image", pipeline: { ...CAPTIONS, ladder: { maxRung: "fast" } } });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      expect(h.attempted).toEqual(["image-textless"]);
      expect(h.jobs).toEqual([]);
      expect(h.richIds()).toEqual([]);
    } finally { await h.cleanup(); }
  });

  it("reuses a committed first-pass OCR read when the caption run extracts the PDF again", async () => {
    const h = await harness({
      format: "pdf", pageCount: 2, pipeline: { ...CAPTIONS, visionFallback: false },
      extract: async () => ({ text: "Native manifest text\f\f" }),
    });
    try {
      h.state.firstPassShard = true;
      h.state.firstPassExtractionDiffers = true;
      await h.stage.run(h.state);
      expect(h.jobs).toHaveLength(1);
      expect(h.checkpoint()?.status).toBe("completed");

      h.state.firstPassShard = false;
      h.state.run.pipeline.visionFallback = true;
      await h.stage.run(h.state);

      expect(h.jobs).toHaveLength(1);
      expect(h.text()).toContainEqual(expect.stringContaining("Native manifest text\fOCR page 2"));
      expect(h.state.artifactLedger.readDocument("doc-1", "caption-source-scan-pages")).toBe("[2]");
      expect(h.richIds()).toEqual(["ocr:run-1:doc-1:2"]);
    } finally { await h.cleanup(); }
  });
});

// A full page of words: a shorter read is checked against the OCR engine (ocr/short-reads.ts).
const READER_WORDS = Array.from({ length: 45 }, (_, i) => `jacket${i}`).join(" ");

describe("Auto PDF scan page reader", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DOCSLURP_OCR_MODE", "vm");
    vi.stubEnv("DOCSLURP_OCR_PAGE_READER", "all");
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER", "on");
    resetPageReaderWarmForTest();
  });
  afterEach(() => {
    resetExtractorPluginsForTest();
    resetPageReaderWarmForTest();
  });

  /** A reader with warm start (production's GPU reader shape): `start` makes it ready at once. */
  function warmReader(minPages: number) {
    const read = vi.fn<PageImageReaderProvider["read"]>(async (job) => ({
      results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown: READER_WORDS })), usage: [],
    }));
    const ready = new Set<string>();
    const start = vi.fn((scope: { orgId: string; runId: string }) => {
      ready.add(`${scope.orgId}/${scope.runId}`);
      return { state: "ready" as const };
    });
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader", pageImageReader: {
      id: "test-reader", model: "test-reader", hostCountry: "US", operatorCountry: "US", maxPagesPerJob: 8,
      maxImageBytes: 1 << 20, maxMarkdownBytes: 4096, assertConfigured() {}, estimateJobCostCents: () => 0.5, read,
      warm: { minPages, start, status: (scope) => ({ state: ready.has(`${scope.orgId}/${scope.runId}`) ? "ready" : "none" }) },
    } });
    return { read, start };
  }

  const EVAL_ORG = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  it("keeps VM OCR below the reader's warm threshold and logs the Auto scan route's coverage", async () => {
    const log = vi.spyOn(console, "log");
    const h = await harness({ format: "pdf", pageCount: 3, scanRasters: true, extract: async () => ({ text: "Native layer\f\f\f" }) });
    Object.assign(h.state.documents[0]!, { parseSourceDecision: "original", sourceSha256: createHash("sha256").update("bytes").digest("hex") });
    const { read, start } = warmReader(118);
    try {
      await h.stage.run(h.state);
      expect(start).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(h.jobs[0]?.pages).toEqual([2, 3]);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(
        /^\[ocr\] auto-pdf-scan warm-summary run=run-1 route=auto-scan document=doc-1 .*minPages=118 .*readerPages=0 .*hostedBelowThreshold=2 /));
    } finally {
      await h.cleanup();
    }
  });

  it.each([
    { orgId: EVAL_ORG, served: true },
    { orgId: "66666666-7777-4888-8999-aaaaaaaaaaaa", served: false },
  ])("an evaluation scope's warm threshold applies to its organization only (served=$served)", async ({ orgId, served }) => {
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_ORG_IDS", ` ${EVAL_ORG.toUpperCase()} `);
    vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_WARM_MIN_PAGES", "1");
    const log = vi.spyOn(console, "log");
    const h = await harness({ format: "pdf", pageCount: 3, scanRasters: true, extract: async () => ({ text: "Native layer\f\f\f" }) });
    h.state.run.orgId = orgId;
    Object.assign(h.state.documents[0]!, { parseSourceDecision: "original", sourceSha256: createHash("sha256").update("bytes").digest("hex") });
    const { read, start } = warmReader(118);
    try {
      await h.stage.run(h.state);
      if (served) {
        expect(start).toHaveBeenCalledWith({ orgId, runId: "run-1" });
        expect(read).toHaveBeenCalledTimes(1);
        expect(h.jobs).toHaveLength(0);
        expect(h.text()).toContain(`Native layer\f${READER_WORDS}\f${READER_WORDS}`);
        expect(log).toHaveBeenCalledWith(expect.stringMatching(/route=auto-scan document=doc-1 state=ready .*minPages=1 .*readerPages=2 /));
      } else {
        // Another organization never reaches the reader, whatever the threshold: VM OCR reads its scans.
        expect(start).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect(h.jobs[0]?.pages).toEqual([2, 3]);
      }
    } finally {
      await h.cleanup();
    }
  });

  it.each(["0", "2"])("replays a completed hosted read from a cached scan (reader cap=%s)", async (cap) => {
    vi.stubEnv("DOCSLURP_OCR_ESCALATION", "on");
    vi.stubEnv("DOCSLURP_OCR_PAGE_READER_MAX_PAGES", cap);
    const h = await harness({ format: "pdf", pageCount: 2, scanRasters: true, cachedScanRasters: true,
      extract: async () => ({ text: "Native layer\f\f" }) });
    const document = h.state.documents[0]!;
    Object.assign(document, { parseSourceDecision: "original", sourceSha256: createHash("sha256").update("bytes").digest("hex") });
    const durable = new MemoryOcrEscalationLog();
    const receipt: UsageEvent = { id: "prior-hosted-read", provider: "deepinfra", model: "test-model", metric: "ocr-escalation",
      amount: 1, unit: "page", costCents: 0, inputTokens: 10, outputTokens: 10,
      metadata: { documentId: document.id, pageNumber: 2, outcome: "completed" } };
    await durable.recordOcrEscalationRead({ runId: h.state.run.id, documentId: document.id, pageNumber: 2,
      status: "completed", text: "Durable scan transcription", model: "test-model", usageEvents: [receipt] });
    spendStore(h, Infinity, durable);
    const read = vi.fn(async () => ({ results: [], usage: [] }));
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader", pageImageReader: {
      id: "test-reader", model: "test-reader", hostCountry: "US", operatorCountry: "US", maxPagesPerJob: 8,
      maxImageBytes: 1 << 20, maxMarkdownBytes: 4096, assertConfigured() {}, estimateJobCostCents: () => 0.5, read,
    } });
    try {
      await h.stage.run(h.state);
      expect(read).not.toHaveBeenCalled();
      expect(h.jobs).toHaveLength(0);
      expect(h.text()).toContain("Native layer\fDurable scan transcription");
      const charges = h.state.usageLedger.snapshot().filter((event) => event.metric === "ingest-page-rich");
      expect(charges).toHaveLength(1);
      expect(charges[0]).toMatchObject({ id: "rich:run-1:doc-1:2", costCents: pageCredits("rich", 1) });
    } finally {
      await h.cleanup();
    }
  });

  it.each([
    { tables: undefined, ocrPages: [2, 3] },
    // The reader's table stands, and at under 40 words it is checked against the OCR engine first.
    { tables: "reader", ocrPages: [2, 3] },
  ])("sets aside figure-only reads and, unless tables=reader, table reads for VM OCR (tables=$tables)", async ({ tables, ocrPages }) => {
    if (tables) vi.stubEnv("DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES", tables);
    const log = vi.spyOn(console, "log");
    const h = await harness({ format: "pdf", pageCount: 4, scanRasters: true, extract: async () => ({ text: "Native layer\f\f\f\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: `OCR words ${frame}` })) });
    Object.assign(h.state.documents[0]!, { parseSourceDecision: "original", sourceSha256: createHash("sha256").update("bytes").digest("hex") });
    spendStore(h, Infinity, new MemoryOcrEscalationLog());
    const markdown = ["| Item | Cost |\n| --- | --- |\n| Jacket | 12 |", "<figure>\nA receipt reading TOTAL 12\n</figure>", READER_WORDS];
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader", pageImageReader: {
      id: "test-reader", model: "test-reader", hostCountry: "US", operatorCountry: "US", maxPagesPerJob: 8,
      maxImageBytes: 1 << 20, maxMarkdownBytes: 4096, assertConfigured() {}, estimateJobCostCents: () => 0.5,
      read: async (job) => ({ results: job.pages.map((page, i) => ({ key: page.key, status: "read" as const, markdown: markdown[i]! })), usage: [] }),
    } });
    try {
      await h.stage.run(h.state);
      expect(h.jobs[0]?.pages).toEqual(ocrPages);
      const text = h.text().join("\n");
      expect(text).toContain(READER_WORDS);
      if (tables) expect(text).toContain("| Jacket | 12 |");
      else expect(text).not.toContain("| Jacket | 12 |");
      expect(log).toHaveBeenCalledWith(expect.stringMatching(
        new RegExp(`auto-pdf-scan set-aside document=doc-1 table=${tables ? 0 : 1} declined=0 figureOnly=1 tables=${tables ?? "ocr"}$`)));
    } finally {
      await h.cleanup();
    }
  });

  it("leaves failed and unsent reader pages to VM OCR at the OCR-only rung", async () => {
    vi.stubEnv("DOCSLURP_OCR_ESCALATION", "on");
    vi.stubEnv("DOCSLURP_OCR_PAGE_READER_MAX_PAGES", "2");
    const h = await harness({ format: "pdf", pageCount: 4, scanRasters: true,
      extract: async () => ({ text: "Native layer\f\f\f\f" }) });
    const document = h.state.documents[0]!;
    Object.assign(document, { parseSourceDecision: "original", sourceSha256: createHash("sha256").update("bytes").digest("hex") });
    const durable = new MemoryOcrEscalationLog();
    spendStore(h, Infinity, durable);
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader", pageImageReader: {
      id: "test-reader", model: "test-reader", hostCountry: "US", operatorCountry: "US", maxPagesPerJob: 8,
      maxImageBytes: 1 << 20, maxMarkdownBytes: 4096, assertConfigured() {}, estimateJobCostCents: () => 0.5,
      async read(job) {
        expect(job.pages).toHaveLength(2);
        return { results: [
          { key: job.pages[0]!.key, status: "read", markdown: READER_WORDS },
          { key: job.pages[1]!.key, status: "failed", reason: "timeout" },
        ], usage: [] };
      },
    } });
    try {
      await h.stage.run(h.state);
      expect(h.renderScans).toHaveBeenCalledWith(expect.objectContaining({ pageNumbers: [2, 3] }));
      expect(h.jobs[0]?.pages).toEqual([3, 4]);
      expect(durable.reads.size).toBe(0);
    } finally {
      await h.cleanup();
    }
  });

  it.each([
    { privacyMode: "standard", cached: false, corrupt: false },
    { privacyMode: "standard", cached: true, corrupt: false },
    { privacyMode: "standard", cached: true, corrupt: true },
    { privacyMode: "local-only", cached: false, corrupt: false },
  ] as const)("routes scans with $privacyMode privacy (cached=$cached, corrupt=$corrupt)", async ({ privacyMode, cached, corrupt }) => {
    const h = await harness({ format: "pdf", pageCount: 3, scanRasters: true, cachedScanRasters: cached, corruptScanRasters: corrupt, pipeline: { privacyMode },
      extract: async () => ({ text: "Native layer\f\f\f" }),
      frames: (job) => job.pages!.map((frame) => ({ frame, text: frame === 3 ? "" : `OCR words ${frame}` })),
    });
    Object.assign(h.state.documents[0]!, { parseSourceDecision: "original", sourceSha256: createHash("sha256").update("bytes").digest("hex") });
    const read = vi.fn();
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "test-reader", pageImageReader: {
      id: "test-reader", model: "test-reader", hostCountry: "US", operatorCountry: "US", maxPagesPerJob: 8,
      maxImageBytes: 1 << 20, maxMarkdownBytes: 4096, assertConfigured() {}, estimateJobCostCents: () => 0.5,
      async read(job) {
        read(job);
        expect(h.jobs).toHaveLength(0);
        return { results: job.pages.map((page, i) => ({ key: page.key, status: "read", markdown: i === 0 ? READER_WORDS : "..." })), usage: [] };
      },
    } });
    try {
      await h.stage.run(h.state);
      expect(h.checkpoint()?.status).toBe("completed");
      if (privacyMode === "standard" && !corrupt) {
        expect(h.renderScans).toHaveBeenCalledWith(expect.objectContaining({ pageNumbers: [2, 3] }));
        expect(read).toHaveBeenCalledWith(expect.objectContaining({ scope: { orgId: "org-1", runId: "run-1" } }));
        expect(h.jobs[0]?.pages).toEqual([3]);
        expect(h.text()).toContain(`Native layer\f${READER_WORDS}\f`);
        expect(h.checkpoint()?.stats).toMatchObject({ ocrFailedPages: 1 });
      } else {
        expect(read).not.toHaveBeenCalled();
        // Renders only: the reuse lookup's cached-only call renders nothing.
        expect(h.renderScans.mock.calls.filter(([request]) => !(request as { cachedOnly?: boolean }).cachedOnly)).toHaveLength(corrupt ? 1 : 0);
        expect(h.jobs[0]?.pages).toEqual([2, 3]);
      }
      expect(h.richIds()).toEqual(["ocr:run-1:doc-1:2"]);
    } finally {
      await h.cleanup();
    }
  });
});
