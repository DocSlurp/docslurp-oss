import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  autoScanPageImageReaderProvider, EXTRACTOR_PLUGIN_API_VERSION, registerExtractorPlugin, resetExtractorPluginsForTest,
  type PageImageReaderProvider, type SandboxedOcrJob,
} from "../../extractors/plugins.js";
import type { ProjectRun } from "../../models.js";
import { WorkflowState } from "../../pipeline/pipeline.js";
import { CommandTeardownError } from "../../sandbox/teardown.js";
import { RunPolicyError } from "../../lib/document-failure.js";
import { UnfundedPagesError } from "../../pipeline/page-basis.js";
import { fakeOcrRunner, pngHeader } from "../../test/fake-ocr.js";
import { OcrDeterministicFailure, OcrInfrastructureError, OcrRefusedError } from "../mode.js";
import { assertOcrPageReaderConfiguration } from "../page-reader-mode.js";
import { InMemoryPageReaderOrgBudget } from "../page-reader-budget.js";
import { resetPageReaderWarmForTest } from "../page-reader-warm.js";
import { ocrDocument, type OcrDocumentInput } from "../read-document.js";

const RECOGNISED = "MVIDIA GPU 12";
const READ = `# MVIDIA shipment\n\n$$12 \\times 4 = 48$$\n\n${Array.from({ length: 45 }, (_, i) => `crate${i}`).join(" ")}`;
type Read = PageImageReaderProvider["read"];
const answers: Read = async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown: READ })), usage: [] });

let scratch: string;
let source: string;
beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "docslurp-reader-first-"));
  source = path.join(scratch, "upload.png");
  await writeFile(source, "upload bytes");
  resetExtractorPluginsForTest();
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  resetExtractorPluginsForTest();
  resetPageReaderWarmForTest();
  vi.restoreAllMocks();
  await rm(scratch, { recursive: true, force: true });
});

interface Setup {
  env?: NodeJS.ProcessEnv;
  frames?: number;
  /** The boundary keeps no PNG (a blank frame). */
  blank?: boolean;
  /** PNG bytes of a frame rendered at `edge`, over the reader's 1 MiB cap when large. */
  pngBytes?: (edge: number) => number;
  renderText?: string;
  /** What the recogniser reads, and its mean confidence. */
  recognised?: { text: string; meanConfidence: number | null };
  read?: Read;
  provider?: Partial<PageImageReaderProvider>;
  supportsRenderOnly?: boolean;
  fit?: boolean | "ignored";
  /** Fails a job by throwing; counts jobs from 1. */
  fail?: (job: SandboxedOcrJob, call: number) => unknown;
  input?: Partial<OcrDocumentInput>;
}

function setup(options: Setup = {}) {
  registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "vm", sandboxedOcr: {
    id: "vm-ocr", readerPng: !!options.fit, supportsRenderOnly: options.supportsRenderOnly ?? true, maxSourceBytes: 1 << 20, assertConfigured: vi.fn(), run: vi.fn(), timeoutMs: () => 1,
  } });
  const read = vi.fn(options.read ?? answers);
  registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "reader", autoScanPageImageReader: {
    id: "scan-reader", model: "test-reader-model", maxPagesPerJob: 8, maxImageBytes: 1 << 20, maxMarkdownBytes: 4096, assertConfigured: vi.fn(),
    hostCountry: "US", operatorCountry: "US", estimateJobCostCents: () => 0.1, ...options.provider, read,
  } });
  const state = WorkflowState.create({
    id: "run-1", orgId: "org-1", projectId: "proj-1", userId: "user-1", artifacts: {}, stats: {}, stage: "extract-markdown", spentCents: 0,
    pipeline: { quality: "auto", ladder: { maxRung: "ocr" }, privacyMode: "standard" },
  } as unknown as ProjectRun, []);
  state.usageLedger.runId = "run-1";
  state.pageReaderBudget = new InMemoryPageReaderOrgBudget();
  const total = options.frames ?? 1;
  const { runner, jobs } = fakeOcrRunner((job) => Array.from({ length: Math.min(total, job.maxFrames) }, (_, index) => ({
    frame: index + 1, ...((job.renderOnly && !options.renderText) || options.blank ? { recogniser: null } : {}), text: job.renderOnly ? options.renderText ?? "" : options.blank ? "" : options.recognised?.text ?? RECOGNISED, image: !options.blank && !!job.escalation,
    meanConfidence: options.recognised ? options.recognised.meanConfidence : 0.1,
  })));
  const respond = runner.run.getMockImplementation()!;
  let calls = 0;
  runner.run.mockImplementation(async (plan) => {
    const job = plan.sandboxedOcr!;
    calls += 1;
    const failure = options.fail?.(job, calls);
    if (failure) throw failure;
    const reply = await respond(plan);
    const raw = JSON.parse(await readFile(job.output, "utf8"));
    raw.truncatedFrames = total > job.maxFrames;
    for (const frame of raw.frames) {
      Object.assign(frame, { width: job.maxLongEdge, height: job.maxLongEdge / 2 | 0, sourceWidth: 2400, sourceHeight: 1200 });
      if (options.fit === true && job.readerPng && frame.image) frame.imageSize = { width: 1200, height: 600 };
      const size = frame.imageSize ?? frame;
      if (frame.image) await writeFile(path.join(job.imageDir, frame.image), Buffer.concat([pngHeader(size.width, size.height), Buffer.alloc(options.pngBytes?.(size.width) ?? 0)]));
    }
    await writeFile(job.output, JSON.stringify(raw));
    return reply;
  });
  const objects = new Map<string, Buffer>();
  const beforeCharging = vi.fn(async (_frames: number) => undefined);
  const input: OcrDocumentInput = {
    runner, state, documentId: "doc-1", source, kind: "image", mimeType: "image/png", stage: "extract-markdown", beforeCharging,
    checkpointStorage: {
      async getBytes(key: string) {
        const bytes = objects.get(key);
        if (!bytes) throw Object.assign(new Error("absent"), { name: "NoSuchKey" });
        return bytes;
      },
      async putBytes(key: string, bytes: Uint8Array) { objects.set(key, Buffer.from(bytes)); },
      async deleteKeys(keys: string[]) { keys.forEach((key) => objects.delete(key)); },
    } as never,
    env: { DOCSLURP_OCR_MODE: "vm", DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_AUTO_IMAGE_PAGE_READER: "on", DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: "reader",
      DOCSLURP_AUTO_IMAGE_RENDER_FIRST: "on", DOCSLURP_OCR_SCRATCH_DIR: scratch, ...options.env },
    ...options.input,
  };
  return {
    input, state, read, objects, beforeCharging, jobs,
    passes: () => jobs.map((job) => (job.renderOnly ? "render" : "recognise")),
    charges: () => state.usageLedger.snapshot().filter((event) => event.metric === "ingest-page-ocr"),
    compute: () => state.usageLedger.snapshot().filter((event) => event.metric === "ocr-compute").map((event) => event.model),
    leftovers: async () => (await readdir(scratch)).filter((name) => name.startsWith("docslurp-ocr-")),
  };
}

describe("Auto images, reader first", () => {
  it("publishes the reader's text from one render, with no recognition, one charge and no checkpoint", async () => {
    const run = setup();
    const result = await ocrDocument(run.input);
    expect(result.pages).toEqual([expect.objectContaining({ pageNumber: 1, text: READ, reader: "page-reader:scan-reader", sourceWidth: 2400, sourceHeight: 1200 })]);
    expect(result.pages[0]).not.toHaveProperty("confidence");
    expect(result.chargedPages).toEqual([1]);
    expect(run.passes()).toEqual(["render"]);
    expect(run.jobs[0]).toMatchObject({ kind: "image", input: source, maxFrames: 1, renderOnly: true });
    expect(run.compute()).toEqual(["image-render"]);
    expect(run.charges()).toHaveLength(1);
    expect(run.beforeCharging.mock.calls).toEqual([[1]]);
    expect(run.objects.size).toBe(0);
    expect(await run.leftovers()).toEqual([]);
  });

  it.each([
    ["the flag is off", { env: { DOCSLURP_AUTO_IMAGE_RENDER_FIRST: undefined } }],
    ["the provider cannot render only", { supportsRenderOnly: false }],
    ["no reader is serving", { provider: { isReady: () => false } }],
    ["the readiness probe throws", { provider: { isReady: () => { throw new Error("probe"); } } }],
  ] satisfies [string, Setup][])("keeps the recogniser-first path when %s", async (_label, options) => {
    const run = setup(options);
    const result = await ocrDocument(run.input);
    expect(run.passes()).toEqual(["recognise"]);
    expect(run.read).toHaveBeenCalledOnce();
    expect(result.pages[0]!.text).toBe(READ);
    expect(run.charges()).toHaveLength(1);
  });

  it("does not pay for a render when the organization's reader budget is spent", async () => {
    const run = setup({ env: { DOCSLURP_OCR_PAGE_READER_ORG_DAILY_MAX_COST_CENTS: "0" } });
    expect((await ocrDocument(run.input)).pages[0]!.text).toBe(RECOGNISED);
    expect(run.passes()).toEqual(["recognise"]);
    expect(run.read).not.toHaveBeenCalled();
  });

  const failures: [string, Setup, number][] = [
    ["fails the page", { read: async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "failed" as const, reason: "capacity" as const })), usage: [] }) }, 2],
    ["declines a table", { env: { DOCSLURP_AUTO_SCAN_PAGE_READER_TABLES: "ocr" }, read: async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "declined" as const, reason: "table" as const })), usage: [] }) }, 1],
    ["returns nothing", { read: async () => ({ results: [], usage: [] }) }, 2],
    ["returns blank text", { read: async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown: " \n" })), usage: [] }) }, 1],
    ["returns a malformed reply", { read: async () => ({ results: [{ key: "other", status: "read", markdown: "x" }], usage: [] }) as never }, 2],
    ["times out", { read: async () => { throw new Error("deadline"); } }, 2],
    ["refuses the job locally", { read: async () => { throw Object.assign(new Error("refused"), { ocrRefused: true }); } }, 1],
    ["returns a per-page refusal", { read: async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "failed" as const, reason: "refused" as const })), usage: [] }) }, 1],
    ["returns oversized", { read: async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "failed" as const, reason: "oversized" as const })), usage: [] }) }, 1],
    ["returns invalid", { read: async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "failed" as const, reason: "invalid" as const })), usage: [] }) }, 1],
    ["throws job-level refused", { read: async () => { throw Object.assign(new Error("refused"), { reason: "refused" }); } }, 1],
    ["throws job-level oversized", { read: async () => { throw Object.assign(new Error("oversized"), { reason: "oversized" }); } }, 1],
    ["throws job-level invalid", { read: async () => { throw Object.assign(new Error("invalid"), { reason: "invalid" }); } }, 1],
    ["throws standalone AbortError", { read: async () => { const err = new Error("aborted"); err.name = "AbortError"; throw err; } }, 1],
  ];
  it.each(failures)("reads the image with the recogniser once when the reader %s", async (_label, options, expectedCalls) => {
    const run = setup(options);
    const result = await ocrDocument(run.input);
    expect(run.passes()).toEqual(["render", "recognise"]);
    expect(run.read).toHaveBeenCalledTimes(expectedCalls);
    expect(result.pages).toEqual([expect.objectContaining({ text: RECOGNISED, reader: "multi", confidence: 0.1 })]);
    expect(result.chargedPages).toEqual([1]);
    expect(run.charges()).toHaveLength(1);
    // The checkpoint holds the recogniser's read, never the render: a retry replays its text without another pass.
    expect(run.objects.size).toBe(1);
    expect((await ocrDocument(run.input)).pages[0]!.text).toBe(RECOGNISED);
    expect(run.passes()).toEqual(["render", "recognise"]);
    expect(run.charges()).toHaveLength(1);
    expect(await run.leftovers()).toEqual([]);
  });

  it("retries once on a transient reader failure and avoids recogniser fallback when the retry succeeds", async () => {
    let attempts = 0;
    const run = setup({
      read: async (job) => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient timeout");
        return answers(job);
      },
    });
    const result = await ocrDocument(run.input);
    expect(run.passes()).toEqual(["render"]);
    expect(run.read).toHaveBeenCalledTimes(2);
    expect(result.pages).toEqual([expect.objectContaining({ pageNumber: 1, text: READ, reader: "page-reader:scan-reader" })]);
    expect(run.charges()).toHaveLength(1);
  });

  it("propagates policy, funding, OCR refusal, and teardown errors from the reader without retry or recogniser fallback", async () => {
    for (const terminal of [
      new RunPolicyError("cost cap reached"),
      new UnfundedPagesError("unfunded", true, 0, 1),
      new OcrRefusedError("refused", "policy"),
      new CommandTeardownError("stuck", {} as never),
    ]) {
      resetExtractorPluginsForTest();
      const run = setup({ read: async () => { throw terminal; } });
      await expect(ocrDocument(run.input)).rejects.toBe(terminal);
      expect(run.read).toHaveBeenCalledOnce();
      expect(run.passes()).toEqual(["render"]);
      expect(run.charges()).toEqual([]);
    }
  });

  it("charges once when the reader's own charge fails after its text was applied", async () => {
    const run = setup();
    const charge = run.state.usageLedger.chargeOcrPage.bind(run.state.usageLedger);
    vi.spyOn(run.state.usageLedger, "chargeOcrPage").mockImplementation((page) => {
      if (page.readBy === "ocr-page-reader") throw new Error("ledger down");
      return charge(page);
    });
    expect((await ocrDocument(run.input)).pages[0]!.text).toBe(RECOGNISED);
    expect(run.charges()).toHaveLength(1);
  });

  it("goes on to the recogniser and the reader when the render fails", async () => {
    for (const error of [new Error("VM gone"), Object.assign(new Error("usage"), { ocrRefused: true })]) {
      resetExtractorPluginsForTest();
      const run = setup({ fail: (job) => (job.renderOnly ? error : null) });
      const result = await ocrDocument(run.input);
      expect(run.passes()).toEqual(["recognise"]);
      expect(result.pages[0]!.text).toBe(READ);
      expect(run.charges()).toHaveLength(1);
    }
  });

  it("rejects a render-only result that carries text, and reads the image normally", async () => {
    const run = setup({ renderText: "not asked for" });
    expect((await ocrDocument(run.input)).pages[0]!.text).toBe(READ);
    expect(run.passes()).toEqual(["render", "recognise"]);
  });

  it("reports an unavailable VM as the outage it is, uncharged, so the stage retries or fails only this image", async () => {
    const down = setup({ fail: () => new Error("VM gone") });
    await expect(ocrDocument(down.input)).rejects.toBeInstanceOf(OcrInfrastructureError);
    resetExtractorPluginsForTest();
    // The same when the VM goes away between the render and the recogniser's read.
    const late = setup({ read: async () => { throw new Error("deadline"); }, fail: (_job, call) => (call > 1 ? new Error("VM gone") : null) });
    await expect(ocrDocument(late.input)).rejects.toBeInstanceOf(OcrInfrastructureError);
    resetExtractorPluginsForTest();
    const refused = setup({ fail: () => Object.assign(new Error("input-refused"), { ocrRefused: true }) });
    await expect(ocrDocument(refused.input)).rejects.toBeInstanceOf(OcrDeterministicFailure);
    for (const run of [down, late, refused]) {
      expect(run.charges()).toEqual([]);
      expect(run.objects.size).toBe(0);
      expect(await run.leftovers()).toEqual([]);
    }
  });

  it("never hides a command teardown failure behind a second VM pass", async () => {
    const teardown = new CommandTeardownError("stuck", {} as never);
    const run = setup({ fail: () => teardown });
    await expect(ocrDocument(run.input)).rejects.toBe(teardown);
    expect(run.input.runner.run).toHaveBeenCalledOnce();
  });

  it("stops on cancellation during the render or the read, with no recogniser pass, charge or checkpoint", async () => {
    for (const during of ["render", "read"] as const) {
      resetExtractorPluginsForTest();
      const controller = new AbortController();
      const stop = () => { controller.abort(new Error("cancelled")); return controller.signal.reason as Error; };
      const run = setup({ input: { signal: controller.signal }, ...(during === "render" ? { fail: stop } : { read: async () => { throw stop(); } }) });
      await expect(ocrDocument(run.input)).rejects.toThrow("cancelled");
      expect(run.passes()).not.toContain("recognise");
      expect(run.charges()).toEqual([]);
      expect(run.objects.size).toBe(0);
      expect(await run.leftovers()).toEqual([]);
    }
  });

  it("cancelled just after the reader answered, neither recognises the image nor charges it twice on a retry", async () => {
    const controller = new AbortController();
    const run = setup({ input: { signal: controller.signal }, read: async (job) => { const reply = await answers(job); controller.abort(new Error("cancelled")); return reply; } });
    const outcome = await ocrDocument(run.input).then((result) => result.pages[0]!.text, (error: Error) => error.message);
    expect([READ, "cancelled"]).toContain(outcome);
    expect(run.passes()).toEqual(["render"]);
    const first = run.charges().map((event) => event.id);
    expect(first.length).toBeLessThanOrEqual(1);
    resetExtractorPluginsForTest();
    const retry = setup();
    await ocrDocument(retry.input);
    expect(new Set([...first, ...retry.charges().map((event) => event.id)]).size).toBe(1);
    expect(await run.leftovers()).toEqual([]);
  });

  it("read again by a fresh worker with an empty ledger, a page the reader read first is the same single charge", async () => {
    const first = setup();
    await ocrDocument(first.input);
    resetExtractorPluginsForTest();
    // Another process: nothing in memory, and a reader-first success leaves no checkpoint. The retry may even fall back.
    const retry = setup({ read: async () => { throw new Error("deadline"); } });
    await ocrDocument(retry.input);
    expect(retry.passes()).toEqual(["render", "recognise"]);
    const ids = [...first.charges(), ...retry.charges()].map((event) => event.id);
    // Usage rows are keyed by this id, so the second insert adds nothing.
    expect(ids).toEqual(["ocr:run-1:doc-1:1", "ocr:run-1:doc-1:1"]);
  });

  it("refuses a malformed flag at startup, and starts with the image reader rolled back", () => {
    setup();
    const env = { DOCSLURP_OCR_PAGE_READER: "all", DOCSLURP_AUTO_IMAGE_PAGE_READER: "on", DOCSLURP_AUTO_IMAGE_RENDER_FIRST: "on" };
    registerExtractorPlugin({ apiVersion: EXTRACTOR_PLUGIN_API_VERSION, name: "general", pageImageReader: autoScanPageImageReaderProvider()! });
    expect(assertOcrPageReaderConfiguration(env, "vm")).toBe("all");
    expect(() => assertOcrPageReaderConfiguration({ ...env, DOCSLURP_AUTO_IMAGE_RENDER_FIRST: "yes" }, "vm")).toThrow(/must be on or off/);
    expect(assertOcrPageReaderConfiguration({ ...env, DOCSLURP_AUTO_IMAGE_PAGE_READER: "off" }, "vm")).toBe("all");
  });

  it("funds the frame before the reader can charge it", async () => {
    const unfunded = new Error("unfunded");
    const run = setup({ input: { beforeCharging: async () => { throw unfunded; } } });
    await expect(ocrDocument(run.input)).rejects.toBe(unfunded);
    expect(run.read).not.toHaveBeenCalled();
    expect(run.charges()).toEqual([]);
  });

  it("renders one frame of a multi-frame file, then counts, funds, reads and charges every frame as before", async () => {
    const run = setup({ frames: 3 });
    const result = await ocrDocument(run.input);
    expect(run.jobs.map((job) => [job.renderOnly, job.maxFrames])).toEqual([[true, 1], [undefined, 64]]);
    expect(run.beforeCharging.mock.calls).toEqual([[3]]);
    expect(result.pages.map((page) => page.text)).toEqual([READ, READ, READ]);
    expect(result.chargedPages).toEqual([1, 2, 3]);
    expect(run.charges()).toHaveLength(3);
  });

  it("refuses a multi-frame file the run cannot fund, charging nothing", async () => {
    const refusal = new Error("paused for funds");
    const run = setup({ frames: 3, input: { frameBudget: async () => 2, refuseUnfundedFrames: async () => { throw refusal; } } });
    await expect(ocrDocument(run.input)).rejects.toBe(refusal);
    expect(run.charges()).toEqual([]);
    expect(run.read).not.toHaveBeenCalled();
  });

  it("publishes and charges a blank image as the recogniser's path does", async () => {
    const run = setup({ blank: true });
    const result = await ocrDocument(run.input);
    expect(run.passes()).toEqual(["render", "recognise"]);
    expect(run.read).not.toHaveBeenCalled();
    expect(result.pages[0]!.text).toBe("");
    expect(run.charges()).toHaveLength(1);
  });

  describe("an image over the reader's byte cap", () => {
    const oversized = { pngBytes: (edge: number) => (edge === 2000 ? 2 << 20 : 0) };

    it.each([true, false])("fits at the small-print floor in the first VM, within cap: %s", async (fits) => {
      const run = setup({ fit: true, pngBytes: (edge) => edge === 1200 && fits ? 128 : 2 << 20 });
      const result = await ocrDocument(run.input);
      expect(run.jobs[0]).toMatchObject({ renderOnly: true, readerPng: { maxBytes: 1 << 20 } });
      expect(run.passes()).toEqual(fits ? ["render"] : ["render", "recognise"]);
      expect(run.read).toHaveBeenCalledTimes(fits ? 1 : 0);
      expect(result.pages[0]).toMatchObject({ text: fits ? READ : RECOGNISED, sourceWidth: 2400, sourceHeight: 1200 });
      expect(run.charges()).toHaveLength(1);
    });

    it.each(["off", "on"])("retries an unfitted recognition from a host that ignored the hint, render-first %s", async (flag) => {
      const run = setup({
        ...oversized, fit: "ignored", env: { DOCSLURP_AUTO_IMAGE_RENDER_FIRST: flag },
        provider: { isReady: () => false },
      });
      expect((await ocrDocument(run.input)).pages[0]!.text).toBe(READ);
      expect(run.jobs.find((job) => !job.renderOnly)?.readerPng).toBeDefined();
      expect(run.passes()).toEqual(flag === "on" ? ["recognise", "render"] : ["recognise", "recognise"]);
      expect(run.jobs.at(-1)!.maxLongEdge).toBe(1272);
      expect(run.read).toHaveBeenCalledOnce();
      expect(run.charges()).toHaveLength(1);
    });

    it("renders again at a size that fits and keeps the full-size facts", async () => {
      const run = setup(oversized);
      const result = await ocrDocument(run.input);
      expect(run.passes()).toEqual(["render", "render"]);
      expect(run.jobs.map((job) => job.maxLongEdge)).toEqual([2000, 1272]);
      expect(result.pages[0]).toMatchObject({ text: READ, sourceWidth: 2400, sourceHeight: 1200 });
      expect(run.charges()).toHaveLength(1);
      expect(run.objects.size).toBe(0);
      expect(await run.leftovers()).toEqual([]);
    });

    it.each([
      ["the smaller render fails", { fail: (job: SandboxedOcrJob) => (job.maxLongEdge < 2000 ? new Error("VM gone") : null) }, 0],
      ["it is still too large", { pngBytes: () => 2 << 20 }, 0],
      ["it would be unreadably small", { pngBytes: () => 8 << 20 }, 0],
      ["the reader misses it", { read: async () => { throw new Error("deadline"); } }, 2],
    ] satisfies [string, Setup, number][])("reads it once with the recogniser when %s", async (_label, options, reads) => {
      const run = setup({ ...oversized, ...options });
      const result = await ocrDocument(run.input);
      expect(result.pages[0]!.text).toBe(RECOGNISED);
      expect(run.passes().filter((pass) => pass === "recognise")).toHaveLength(1);
      expect(run.jobs.at(-1)!.maxLongEdge).toBe(2000);
      expect(run.read).toHaveBeenCalledTimes(reads);
      expect(run.charges()).toHaveLength(1);
    });

    it("renders the resize without recognition after a recogniser-first read too", async () => {
      const run = setup({ ...oversized, provider: { isReady: () => false } });
      expect((await ocrDocument(run.input)).pages[0]!.text).toBe(READ);
      expect(run.passes()).toEqual(["recognise", "render"]);
      expect(run.compute()).toEqual(["ppocr-v6-small", "image-render"]);
    });
  });

  describe("a near-empty first read", () => {
    const EMPTY = "<table>\n<tbody>\n<tr><td></td></tr>\n</tbody>\n</table>";
    const PAGE = Array.from({ length: 120 }, (_, i) => `jacket${i} order`).join(" ");
    const reads = (markdown: string): Read => async (job) => ({ results: job.pages.map((page) => ({ key: page.key, status: "read" as const, markdown })), usage: [] });

    it("keeps the recogniser's confident read of a page the reader dropped, charged once", async () => {
      const run = setup({ read: reads(EMPTY), recognised: { text: PAGE, meanConfidence: 0.97 } });
      const result = await ocrDocument(run.input);
      expect(result.pages).toEqual([expect.objectContaining({ text: PAGE, reader: "multi", confidence: 0.97, sourceWidth: 2400, sourceHeight: 1200 })]);
      expect(run.passes()).toEqual(["render", "recognise"]);
      expect(run.read).toHaveBeenCalledOnce();
      expect(run.charges()).toHaveLength(1);
      expect(result.chargedPages).toEqual([1]);
      expect(run.beforeCharging.mock.calls).toEqual([[1]]);
      expect(run.compute()).toEqual(["image-render", "ppocr-v6-small"]);
      expect(await run.leftovers()).toEqual([]);
    });

    it.each([
      ["the page really is short", { text: "MVIDIA Export Handbook", meanConfidence: 0.99 }],
      ["the recogniser is unsure", { text: PAGE, meanConfidence: 0.6 }],
      ["the recogniser reports no confidence", { text: PAGE, meanConfidence: null }],
    ])("keeps the reader's text when %s", async (_label, recognised) => {
      const run = setup({ read: reads("# MVIDIA Export Handbook"), recognised });
      const result = await ocrDocument(run.input);
      expect(result.pages[0]).toMatchObject({ text: "# MVIDIA Export Handbook", reader: "page-reader:scan-reader" });
      expect(run.passes()).toEqual(["render", "recognise"]);
      expect(run.charges()).toHaveLength(1);
    });

    it("keeps the reader's text when the check cannot run", async () => {
      const run = setup({ read: reads("# MVIDIA Export Handbook"), fail: (job) => (job.renderOnly ? null : new Error("VM gone")) });
      const result = await ocrDocument(run.input);
      expect(result.pages[0]!.text).toBe("# MVIDIA Export Handbook");
      expect(run.charges()).toHaveLength(1);
      expect(await run.leftovers()).toEqual([]);
    });

    it("never hides a teardown failure or a cancellation in the check", async () => {
      const stuck = new CommandTeardownError("stuck", {} as never);
      const torn = setup({ read: reads(EMPTY), fail: (job) => (job.renderOnly ? null : stuck) });
      await expect(ocrDocument(torn.input)).rejects.toBe(stuck);
      resetExtractorPluginsForTest();
      const controller = new AbortController();
      const cancelled = setup({ read: reads(EMPTY), input: { signal: controller.signal }, fail: (job) => {
        if (job.renderOnly) return null;
        controller.abort(new Error("cancelled"));
        return new Error("killed");
      } });
      await expect(ocrDocument(cancelled.input)).rejects.toThrow();
      expect(await cancelled.leftovers()).toEqual([]);
    });

    it("keeps the recogniser's words when the smaller render's read dropped them", async () => {
      const run = setup({ pngBytes: (edge) => (edge === 2000 ? 2 << 20 : 0), provider: { isReady: () => false },
        read: reads(EMPTY), recognised: { text: PAGE, meanConfidence: 0.97 } });
      const result = await ocrDocument(run.input);
      expect(run.passes()).toEqual(["recognise", "render"]);
      expect(run.read).toHaveBeenCalledOnce();
      expect(result.pages[0]!.text).toBe(PAGE);
      expect(result.pageReader).toMatchObject({ replaced: 0, empty: 1 });
      // A stage retry replays the recognition with the smaller PNG and asks the reader again: the same text stands.
      expect((await ocrDocument(run.input)).pages[0]!.text).toBe(PAGE);
      expect(run.charges()).toHaveLength(1);
    });

    it("keeps the recogniser's page on the recogniser-first path too, with no extra pass", async () => {
      const run = setup({ env: { DOCSLURP_AUTO_IMAGE_RENDER_FIRST: undefined }, read: reads(EMPTY), recognised: { text: PAGE, meanConfidence: 0.97 } });
      expect((await ocrDocument(run.input)).pages[0]).toMatchObject({ text: PAGE, reader: "multi", confidence: 0.97 });
      expect(run.passes()).toEqual(["recognise"]);
      expect(run.charges()).toHaveLength(1);
    });

    it.each([[2 << 20, ["recognise", "render"]], [0, ["recognise"]]])("keeps complete equations whose words differ from flat OCR (%s bytes over)", async (bytes, passes) => {
      const equations = Array.from({ length: 20 }, (_, i) => `$$x_{${i}} = \\frac{a_{${i}}}{b_{${i}}}$$`).join("\n");
      const flat = Array.from({ length: 20 }, (_, i) => `x${i} = a${i} / b${i}`).join("\n");
      const run = setup({ pngBytes: (edge) => (edge === 2000 ? bytes as number : 0), provider: { isReady: () => false },
        ...(bytes ? {} : { env: { DOCSLURP_AUTO_IMAGE_RENDER_FIRST: undefined }, provider: {} }), read: reads(equations), recognised: { text: flat, meanConfidence: 0.95 } });
      expect((await ocrDocument(run.input)).pages[0]).toMatchObject({ text: equations, reader: "page-reader:scan-reader" });
      expect(run.passes()).toEqual(passes);
    });
  });
});
