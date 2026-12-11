import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DEFAULT_RASTER_LONG_EDGE_PX,
  DEFAULT_VISION_IMAGE_MAX_BYTES,
  RASTER_FIT_MAX_BYTES,
  RasterFitRefusedError,
  RasterFitUnavailableError,
  acquireRasterFitSlotForTest,
  fitRasterUpload,
  rasterFitGateForTest,
  isRasterFitRefusal,
  modelImageTarget,
  rasterFitReason,
  rasterUploadLongEdge,
  strictImageHeaderSize,
  validateRasterFitResult,
  visionImageMaxBytes,
} from "./raster-fit.js";
import { jpegWithSize } from "../test/jpeg-header.js";
import { runWithPerfContext } from "./perf-context.js";
import { registerExtractorPlugin, resetExtractorPluginsForTest, type ImageDownscaleResult } from "../extractors/plugins.js";
import { SandboxRunError } from "../sandbox/types.js";

const JPEG = jpegWithSize(2304, 3072, 1024);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(1016).fill(0)]);
const usage = { provider: "modal", model: "vm", metric: "sandbox_compute", amount: 1, unit: "cent", costCents: 1 };
const downscale = vi.fn<(input: string, output: string, options: { maxLongEdgePx: number; maxBytes: number }, signal?: AbortSignal) =>
  Promise<{ result: ImageDownscaleResult; usage?: never }>>();
const result = (over: Partial<ImageDownscaleResult> = {}): ImageDownscaleResult =>
  ({ mimeType: "image/jpeg", width: 2304, height: 3072, sourceWidth: 6000, sourceHeight: 8000, bytes: JPEG.length, ...over });
const register = (maxSourceBytes = 100 * 1024 * 1024) =>
  registerExtractorPlugin({ apiVersion: 1, name: "test-downscale", imageDownscale: { id: "test-downscale", maxCostCents: 1, maxSourceBytes, downscale } } as never);

let dir: string;
beforeEach(async () => {
  resetExtractorPluginsForTest();
  dir = await mkdtemp(path.join(tmpdir(), "raster-fit-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  resetExtractorPluginsForTest();
  await rm(dir, { recursive: true, force: true });
});

describe("target sizing", () => {
  it("fits to the model profile's edge, else the default raster edge, else the operator's", () => {
    expect(rasterUploadLongEdge(1_540, {})).toBe(1_540);
    // A profile outside the provider contract's bounds is clamped, never passed through.
    expect(rasterUploadLongEdge(8_192, {})).toBe(4_000);
    expect(rasterUploadLongEdge(100, {})).toBe(256);
    expect(rasterUploadLongEdge(1_540.7, {})).toBe(1_540);
    expect(rasterUploadLongEdge(undefined, {})).toBe(DEFAULT_RASTER_LONG_EDGE_PX);
    expect(rasterUploadLongEdge(undefined, { DOCSLURP_VISION_RASTER_MAX_LONG_EDGE: "2048" })).toBe(2_048);
    for (const bad of ["100", "5000", "2.5", "big"]) {
      expect(() => rasterUploadLongEdge(undefined, { DOCSLURP_VISION_RASTER_MAX_LONG_EDGE: bad })).toThrow(/256 to 4000/);
    }
  });

  it("budgets images at 3 MiB by default, settable from 1 to 4 MiB", () => {
    expect(visionImageMaxBytes({})).toBe(DEFAULT_VISION_IMAGE_MAX_BYTES);
    expect(DEFAULT_VISION_IMAGE_MAX_BYTES).toBe(3 * 1024 * 1024);
    expect(visionImageMaxBytes({ DOCSLURP_VISION_IMAGE_MAX_BYTES: String(2 * 1024 * 1024) })).toBe(2 * 1024 * 1024);
    for (const bad of [String(512 * 1024), String(5 * 1024 * 1024), "2.5", "big"]) {
      expect(() => visionImageMaxBytes({ DOCSLURP_VISION_IMAGE_MAX_BYTES: bad })).toThrow(/DOCSLURP_VISION_IMAGE_MAX_BYTES/);
    }
  });
});

describe("fit trigger", () => {
  const bounds = { maxBytes: 3 * 1024 * 1024, maxLongEdgePx: 3072 };
  it("fits over the byte budget, over the long edge, or with a header it cannot size", () => {
    expect(rasterFitReason({ ...bounds, bytes: 30 * 1024 * 1024, size: { widthPx: 1000, heightPx: 1000 } })).toBe("bytes");
    // A small file with huge dimensions (a long receipt or a tall scan) is fitted too.
    expect(rasterFitReason({ ...bounds, bytes: 1_200_000, size: { widthPx: 2481, heightPx: 8053 } })).toBe("edge");
    expect(rasterFitReason({ ...bounds, bytes: 200_000, size: { widthPx: null, heightPx: null } })).toBe("unknown-size");
    expect(rasterFitReason({ ...bounds, bytes: 200_000, size: null })).toBe("unknown-size");
    // An unmeasured byte count is never read as small.
    expect(rasterFitReason({ ...bounds, bytes: 0, size: { widthPx: 100, heightPx: 100 } })).toBe("bytes");
  });

  it("leaves a small, in-bounds image as it is", () => {
    expect(rasterFitReason({ ...bounds, bytes: 800_000, size: { widthPx: 2550, heightPx: 3072 } })).toBeNull();
  });
});

describe("result validation", () => {
  it("accepts a bounded record within the requested edge whose bytes match the file", () => {
    expect(validateRasterFitResult(result(), 3072, JPEG.length)).toEqual(result());
  });

  it.each([
    ["an edge above the request", result({ height: 3073 })],
    ["a byte count other than the file's", result({ bytes: JPEG.length + 1 })],
    ["another MIME type", { ...result(), mimeType: "image/png" }],
    ["an extra field", { ...result(), path: "/etc/passwd" }],
    ["a missing field", { mimeType: "image/jpeg", width: 1, height: 1, sourceWidth: 1, sourceHeight: 1 }],
    ["a fractional size", result({ width: 10.5 })],
    ["a zero size", result({ width: 0 })],
    ["not an object", "ok"],
  ])("refuses %s", (_label, value) => {
    expect(() => validateRasterFitResult(value, 3072, JPEG.length)).toThrow(RasterFitRefusedError);
  });
});

describe("fitRasterUpload", () => {
  const input = () => path.join(dir, "upload.png");
  const output = () => path.join(dir, "fit.jpg");
  const run = (over: Partial<Parameters<typeof fitRasterUpload>[0]> = {}) => fitRasterUpload({
    input: input(), output: output(), sourceBytes: 60 * 1024 * 1024, maxLongEdgePx: 3072, recordUsage: vi.fn(), ...over,
  });

  it("refuses loudly without a provider where only VMs parse, and never reads the upload", async () => {
    await expect(run({ env: { NODE_ENV: "production", DOCSLURP_PROFILE: "service" } })).rejects.toBeInstanceOf(RasterFitUnavailableError);
    await expect(access(output())).rejects.toThrow();
  });

  it("sends the upload as it is in local development without a provider", async () => {
    await expect(run({ env: { NODE_ENV: "development" } })).resolves.toBeNull();
  });

  it("returns the provider's validated JPEG and records its spend once", async () => {
    register();
    downscale.mockImplementation(async (_input, out, options) => {
      expect(options).toEqual({ maxLongEdgePx: 3072, maxBytes: DEFAULT_VISION_IMAGE_MAX_BYTES });
      await writeFile(out, JPEG);
      return { result: result(), usage: usage as never };
    });
    const recordUsage = vi.fn();
    const fitted = await run({ recordUsage });
    expect(fitted?.result).toEqual(result());
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(usage);
  });

  it("records spend in the enclosing stage's usage ledger when the caller passes no recorder", async () => {
    register();
    downscale.mockImplementation(async (_input, out) => {
      await writeFile(out, JPEG);
      return { result: result(), usage: usage as never };
    });
    const pushUsage = vi.fn();
    await runWithPerfContext({ runId: "run-1", scope: "document", stageName: "render-images", pushPerformance: () => {}, pushUsage },
      () => run({ recordUsage: undefined, documentId: "doc-1" }));
    expect(pushUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ...usage, metadata: expect.objectContaining({ documentId: "doc-1", operation: "image-downscale", stage: "render-images" }),
    }));
  });

  it("refuses an output over a smaller configured budget", async () => {
    register();
    const over = jpegWithSize(2304, 3072, 1024 * 1024 + 1);
    downscale.mockImplementation(async (_input, out) => {
      await writeFile(out, over);
      return { result: result({ bytes: over.length }) };
    });
    await expect(run({ maxBytes: 1024 * 1024 })).rejects.toBeInstanceOf(RasterFitRefusedError);
  });

  it("refuses an output that is not a JPEG, whatever the provider claims", async () => {
    register();
    downscale.mockImplementation(async (_input, out) => {
      await writeFile(out, PNG);
      return { result: result({ bytes: PNG.length }) };
    });
    const error = await run().catch((caught: unknown) => caught);
    expect(isRasterFitRefusal(error)).toBe(true);
    await expect(access(output())).rejects.toThrow();
  });

  it("refuses an output over the byte budget", async () => {
    register();
    const big = jpegWithSize(2304, 3072, RASTER_FIT_MAX_BYTES + 1);
    downscale.mockImplementation(async (_input, out) => {
      await writeFile(out, big);
      return { result: result({ bytes: big.length }) };
    });
    await expect(run()).rejects.toBeInstanceOf(RasterFitRefusedError);
  });

  it("refuses an upload over the provider's limit before starting a VM", async () => {
    register(50 * 1024 * 1024);
    await expect(run({ sourceBytes: 60 * 1024 * 1024 })).rejects.toBeInstanceOf(RasterFitRefusedError);
    expect(downscale).not.toHaveBeenCalled();
  });

  it("keeps an input refusal (a decompression bomb) as a refusal and records the VM's spend", async () => {
    register();
    const refusal = Object.assign(new Error("too-many-pixels"), { rasterFitRefused: true, usage });
    downscale.mockRejectedValue(refusal);
    const recordUsage = vi.fn();
    const error = await run({ recordUsage }).catch((caught: unknown) => caught);
    expect(isRasterFitRefusal(error)).toBe(true);
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(usage);
  });

  it("keeps a VM failure as infrastructure (not a refusal) and records its spend", async () => {
    register();
    downscale.mockRejectedValue(new SandboxRunError("VM capacity", usage as never));
    const recordUsage = vi.fn();
    const error = await run({ recordUsage }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SandboxRunError);
    expect(isRasterFitRefusal(error)).toBe(false);
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(usage);
  });

  it("accepts a genuine JPEG exactly at the byte budget and refuses one byte over it", async () => {
    register();
    const budget = 1024 * 1024;
    let body = jpegWithSize(2304, 3072, budget);
    downscale.mockImplementation(async (_input, out) => {
      await writeFile(out, body);
      return { result: result({ bytes: body.length }), usage: usage as never };
    });
    await expect(run({ maxBytes: budget })).resolves.toMatchObject({ result: { bytes: budget } });
    body = jpegWithSize(2304, 3072, budget + 1);
    await expect(run({ maxBytes: budget })).rejects.toBeInstanceOf(RasterFitRefusedError);
  });

  it("refuses an output whose frame header disagrees with the provider's record", async () => {
    register();
    const wider = jpegWithSize(4000, 3072, 1024);
    downscale.mockImplementation(async (_input, out) => {
      await writeFile(out, wider);
      return { result: result({ bytes: wider.length }), usage: usage as never };
    });
    const error = await run().catch((caught: unknown) => caught);
    expect(isRasterFitRefusal(error)).toBe(true);
    await expect(access(output())).rejects.toThrow();
  });

  it("refuses a JPEG-magic output with no readable frame header", async () => {
    register();
    const magicOnly = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 7)]);
    downscale.mockImplementation(async (_input, out) => {
      await writeFile(out, magicOnly);
      return { result: result({ bytes: magicOnly.length }) };
    });
    expect(isRasterFitRefusal(await run().catch((caught: unknown) => caught))).toBe(true);
  });

  it("records a receipt wrapped as an error's cause, once", async () => {
    register();
    downscale.mockRejectedValue(new Error("provider failed", { cause: new SandboxRunError("VM capacity", usage as never) }));
    const recordUsage = vi.fn();
    await expect(run({ recordUsage })).rejects.toThrow("provider failed");
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(usage);
  });

  it("logs unknown spend loudly when a run returns or throws no receipt (a success, or a cancellation after dispatch)", async () => {
    register();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    downscale.mockImplementation(async (_input, out) => {
      await writeFile(out, JPEG);
      return { result: result() };
    });
    await run();
    const controller = new AbortController();
    downscale.mockImplementation(async () => {
      controller.abort(new Error("cancelled"));
      throw new Error("aborted");
    });
    await expect(run({ signal: controller.signal })).rejects.toThrow("aborted");
    const lines = errors.mock.calls.map((call) => String(call[0]));
    expect(lines.filter((line) => line.startsWith("[usage-unrecorded]"))).toEqual([
      expect.stringContaining("reason=missing-receipt"), expect.stringContaining("reason=cancelled"),
    ]);
  });

  it("runs at most DOCSLURP_IMAGE_FIT_CONCURRENCY fits at once in this process", async () => {
    register();
    let running = 0;
    let peak = 0;
    downscale.mockImplementation(async (_input, out) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await writeFile(out, JPEG);
      running -= 1;
      return { result: result(), usage: usage as never };
    });
    const env = { DOCSLURP_IMAGE_FIT_CONCURRENCY: "1" };
    await Promise.all([1, 2, 3].map((n) => run({ output: path.join(dir, `fit-${n}.jpg`), env })));
    expect(downscale).toHaveBeenCalledTimes(3);
    expect(peak).toBe(1);
  });
});

describe("fit gate handoff", () => {
  const env = { DOCSLURP_IMAGE_FIT_CONCURRENCY: "1" };

  it("hands a released permit to the oldest waiter: a new arrival during the handoff waits (never two at a limit of one)", async () => {
    const releaseA = await acquireRasterFitSlotForTest(env);
    const waitingB = acquireRasterFitSlotForTest(env);
    expect(rasterFitGateForTest()).toEqual({ running: 1, waiting: 1 });
    releaseA();
    // B holds the permit before its continuation runs; C, arriving now, must queue.
    const waitingC = acquireRasterFitSlotForTest(env);
    expect(rasterFitGateForTest()).toEqual({ running: 1, waiting: 1 });
    const releaseB = await waitingB;
    expect(rasterFitGateForTest()).toEqual({ running: 1, waiting: 1 });
    releaseB();
    const releaseC = await waitingC;
    expect(rasterFitGateForTest()).toEqual({ running: 1, waiting: 0 });
    releaseC();
    expect(rasterFitGateForTest()).toEqual({ running: 0, waiting: 0 });
  });

  it("a waiter cancelled after the handoff passes its permit on and never dispatches", async () => {
    register();
    const releaseA = await acquireRasterFitSlotForTest(env);
    const controller = new AbortController();
    const cancelled = fitRasterUpload({ input: path.join(dir, "u.png"), output: path.join(dir, "b.jpg"), sourceBytes: 1024, maxLongEdgePx: 3072,
      recordUsage: vi.fn(), signal: controller.signal, env });
    const queued = acquireRasterFitSlotForTest(env);
    await Promise.resolve();
    expect(rasterFitGateForTest().waiting).toBe(2);
    // Granted and cancelled in the same tick, before its continuation runs.
    releaseA();
    controller.abort(new Error("caller cancelled"));
    await expect(cancelled).rejects.toThrow("caller cancelled");
    expect(downscale).not.toHaveBeenCalled();
    const releaseNext = await queued;
    expect(rasterFitGateForTest()).toEqual({ running: 1, waiting: 0 });
    releaseNext();
    expect(rasterFitGateForTest()).toEqual({ running: 0, waiting: 0 });
  });
});

describe("unreceipted fits", () => {
  const run = (over: Partial<Parameters<typeof fitRasterUpload>[0]> = {}) => fitRasterUpload({
    input: path.join(dir, "upload.png"), output: path.join(dir, "fit.jpg"), sourceBytes: 60 * 1024 * 1024, maxLongEdgePx: 3072, recordUsage: vi.fn(), ...over,
  });
  beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); });

  it("writes one conservative, estimated ledger event for a dispatch without a receipt", async () => {
    register();
    downscale.mockImplementation(async (_input, out) => { await writeFile(out, JPEG); return { result: result() }; });
    const recordUsage = vi.fn();
    await run({ recordUsage });
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      provider: "test-downscale", metric: "image-downscale", costCents: 1,
      metadata: expect.objectContaining({ estimated: true, unreceipted: true, reason: "missing-receipt", attemptId: expect.any(String) }),
    }));
  });

  it("records a receipt-less success that then fails output validation once, not twice", async () => {
    register();
    downscale.mockImplementation(async (_input, out) => { await writeFile(out, PNG); return { result: result() }; });
    const recordUsage = vi.fn();
    await expect(run({ recordUsage })).rejects.toBeInstanceOf(RasterFitRefusedError);
    expect(recordUsage).toHaveBeenCalledOnce();
    expect(recordUsage.mock.calls[0]![0].metadata).toMatchObject({ unreceipted: true, reason: "missing-receipt" });
  });

  it("ledgers a cancellation after dispatch without a receipt as estimated spend, in the stage's scoped ledger", async () => {
    register();
    const controller = new AbortController();
    downscale.mockImplementation(async () => { controller.abort(new Error("cancelled")); throw new Error("aborted"); });
    const pushUsage = vi.fn();
    await expect(runWithPerfContext({ runId: "run-1", orgId: "org-1", documentId: "doc-1", scope: "document", stageName: "vision-extract", pushPerformance: () => {}, pushUsage },
      () => fitRasterUpload({ input: path.join(dir, "upload.png"), output: path.join(dir, "fit.jpg"), sourceBytes: 1024, maxLongEdgePx: 3072, signal: controller.signal }))).rejects.toThrow("aborted");
    expect(pushUsage).toHaveBeenCalledOnce();
    expect(pushUsage.mock.calls[0]![0]).toMatchObject({ metric: "image-downscale", costCents: 1,
      metadata: expect.objectContaining({ unreceipted: true, estimated: true, reason: "cancelled", documentId: "doc-1" }) });
  });

  it("records nothing for a fit cancelled before dispatch", async () => {
    register();
    const controller = new AbortController();
    controller.abort(new Error("cancelled early"));
    const recordUsage = vi.fn();
    await expect(run({ recordUsage, signal: controller.signal })).rejects.toThrow("cancelled early");
    expect(downscale).not.toHaveBeenCalled();
    expect(recordUsage).not.toHaveBeenCalled();
  });
});

describe("model image target", () => {
  it("triggers on the hard cap only; a caller's smaller edge is the fit target", () => {
    expect(modelImageTarget(undefined, {})).toEqual({ triggerLongEdgePx: 3072, targetLongEdgePx: 3072, maxBytes: DEFAULT_VISION_IMAGE_MAX_BYTES, encoding: "jpeg", minLongEdgePx: 1024 });
    expect(modelImageTarget(1400, {})).toMatchObject({ triggerLongEdgePx: 3072, targetLongEdgePx: 1400 });
    expect(modelImageTarget(3800, {})).toMatchObject({ triggerLongEdgePx: 3072, targetLongEdgePx: 3072 });
  });
});

describe("strict header sizing", () => {
  const png = (width: number, height: number, chunk = "IHDR", length = 13) => {
    const out = Buffer.alloc(64);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out);
    out.writeUInt32BE(length, 8);
    out.write(chunk, 12, "latin1");
    out.writeUInt32BE(width, 16);
    out.writeUInt32BE(height, 20);
    return out;
  };
  const unsized = { widthPx: null, heightPx: null };

  it("sizes a complete PNG IHDR and a JPEG SOF", () => {
    expect(strictImageHeaderSize(png(1700, 2200))).toEqual({ widthPx: 1700, heightPx: 2200 });
    expect(strictImageHeaderSize(jpegWithSize(2304, 3072))).toEqual({ widthPx: 2304, heightPx: 3072 });
    // Huge but well-formed dimensions are sized (and then fitted for their edge, never assumed small).
    expect(strictImageHeaderSize(png(60_000, 60_000))).toEqual({ widthPx: 60_000, heightPx: 60_000 });
  });

  it.each([
    ["a PNG with only 'PNG' at bytes 1-3", (() => { const b = png(10, 10); b[0] = 0x00; return b; })()],
    ["a PNG whose first chunk is not IHDR", png(10, 10, "IDAT")],
    ["a PNG IHDR with the wrong length", png(10, 10, "IHDR", 12)],
    ["a PNG with a zero dimension", png(0, 10)],
    ["a truncated PNG", png(10, 10).subarray(0, 20)],
    ["a JPEG with a zero dimension", jpegWithSize(0, 10)],
    ["a JPEG whose segment length runs past the read bound", Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff, 0x00])],
    ["a JPEG whose SOF lies beyond the read bound", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10]), Buffer.alloc(14)])],
    ["a JPEG with scan data before any frame header", Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 0, 0, 0, 0, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 10, 0, 10])],
    ["a JPEG with junk between segments", Buffer.from([0xff, 0xd8, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 10, 0, 10, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
    ["a WebP", Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1")],
  ])("leaves %s unsized", (_label, bytes) => {
    expect(strictImageHeaderSize(bytes)).toEqual(unsized);
  });
});
