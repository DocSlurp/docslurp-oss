import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { visionConfigSchema } from "@docslurp/shared";

import type { Config } from "../config.js";
import { registerExtractorPlugin, resetExtractorPluginsForTest, type ImageDownscaleResult } from "../extractors/plugins.js";
import { guardedVisionCall } from "./guarded-vision-call.js";
import { MemoryVisionAttemptBackend } from "./vision-attempt-guard.js";
import {
  isImageSizeRejection,
  modelImageBounds,
  resetSharedVisionImageFitsForTest,
  sharedVisionImageFitsForTest,
  smallerImageBounds,
  UnsupportedModelImageLimitsError,
  VisionImageFits,
  VisionImageTooLargeError,
} from "./vision-image-guard.js";
import { runWithPerfContext } from "./perf-context.js";
import { jpegWithSize } from "../test/jpeg-header.js";
import { CommandRunner } from "../tools/runner.js";
import { executeVisionRuntime, isVisionModelRefusal } from "../tools/vision-runtime.js";
import { attachVisionBilledUsage, findVisionBilledUsage, isImageSizeRefusalBody, readBoundedBody, resetStreamingSupportForTest, VisionRequestStatusError } from "../tools/vision-stream.js";
import { VisionGuardStopError, type VisionGuardStop, type VisionRequestGate } from "./vision-attempt-guard.js";

const MiB = 1024 * 1024;
const bounds = { maxLongEdgePx: 3072, maxBytes: 3 * MiB };

function png(width: number, height: number, bytes = 4096): Buffer {
  const out = Buffer.alloc(Math.max(bytes, 33));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out);
  out.writeUInt32BE(13, 8);
  out.write("IHDR", 12);
  out.writeUInt32BE(width, 16);
  out.writeUInt32BE(height, 20);
  return out;
}

const downscale = vi.fn(async (_input: string, output: string, options: { maxLongEdgePx: number; maxBytes: number }) => {
  const fittedJpeg = jpegWithSize(options.maxLongEdgePx, options.maxLongEdgePx, 4096);
  await writeFile(output, fittedJpeg);
  const result: ImageDownscaleResult = { mimeType: "image/jpeg", width: options.maxLongEdgePx, height: options.maxLongEdgePx,
    sourceWidth: 4000, sourceHeight: 4000, bytes: fittedJpeg.length };
  return { result };
});
const registerProvider = () => registerExtractorPlugin({ apiVersion: 1, name: "fit",
  imageDownscale: { id: "fit", maxCostCents: 1, maxSourceBytes: 100 * MiB, downscale } } as never);

let dir: string;
beforeEach(async () => {
  resetExtractorPluginsForTest();
  await resetSharedVisionImageFitsForTest();
  dir = await mkdtemp(path.join(tmpdir(), "vision-image-guard-"));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  resetExtractorPluginsForTest();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  downscale.mockClear();
  await rm(dir, { recursive: true, force: true });
});

async function image(name: string, bytes: Buffer): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, bytes);
  return file;
}

describe("VisionImageFits", () => {
  it("passes an in-bounds image as it is, with no VM job", async () => {
    registerProvider();
    const imagePath = await image("page.png", png(1700, 2200, 900_000));
    const fits = new VisionImageFits();
    await expect(fits.bound({ imagePath, mimeType: "image/png" }, bounds)).resolves.toEqual({ imagePath, mimeType: "image/png" });
    expect(downscale).not.toHaveBeenCalled();
  });

  it.each([
    ["over the byte budget", png(1700, 2200, 30 * MiB)],
    ["over the long edge", png(4284, 5712, 1_200_000)],
    ["with a header it cannot size", Buffer.alloc(4096, 1)],
  ])("never returns an image %s raw: it is fitted, once per call", async (_label, bytes) => {
    registerProvider();
    const imagePath = await image("big.png", bytes);
    const fits = new VisionImageFits();
    const fitted = await fits.bound({ imagePath, mimeType: "image/png" }, bounds);
    expect(fitted.imagePath).not.toBe(imagePath);
    expect(fitted.mimeType).toBe("image/jpeg");
    // The ladder's next route reuses the fit.
    await expect(fits.bound({ imagePath, mimeType: "image/png" }, bounds)).resolves.toEqual(fitted);
    expect(downscale).toHaveBeenCalledOnce();
    await fits.dispose();
  });

  it("fits to a model profile's smaller edge, triggered only by the hard cap", async () => {
    registerProvider();
    const fits = new VisionImageFits();
    // Over the profile's 1540 but within the hard 3072: sent as it is (the model downscales it; no VM job per page).
    const page = await image("page.png", png(2550, 3000, 900_000));
    await expect(fits.bound({ imagePath: page }, { ...bounds, targetLongEdgePx: 1540 })).resolves.toEqual({ imagePath: page });
    const big = await image("big.png", png(4000, 4000, 900_000));
    await fits.bound({ imagePath: big }, { ...bounds, targetLongEdgePx: 1540 });
    expect(downscale.mock.calls.map((call) => call[2])).toEqual([{ maxLongEdgePx: 1540, maxBytes: 3 * MiB }]);
  });

  it("refuses an oversize image without a provider where only VMs parse (fail closed): a model refusal, nothing sent", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DOCSLURP_PROFILE", "service");
    const imagePath = await image("big.png", png(4284, 5712, 30 * MiB));
    const error = await new VisionImageFits().bound({ imagePath }, bounds).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VisionImageTooLargeError);
    expect(isVisionModelRefusal(error)).toBe(true);
  });

  it("reuses a fit across calls for the same organization and content, and shares one VM job between concurrent calls", async () => {
    registerProvider();
    const bytes = png(4284, 5712, 1_200_000);
    const inOrg = (orgId: string, fn: () => Promise<unknown>) =>
      runWithPerfContext({ runId: "run-1", orgId, scope: "document", stageName: "vision-extract", pushPerformance: () => {}, pushUsage: () => {} }, fn as never);
    const first = new VisionImageFits();
    const second = new VisionImageFits();
    // The same content under two paths (two calls each download the page to their own temp file).
    await image("a.png", bytes);
    await image("b.png", bytes);
    const fitted = await inOrg("org-1", () => Promise.all([
      first.bound({ imagePath: path.join(dir, "a.png") }, bounds),
      second.bound({ imagePath: path.join(dir, "b.png") }, bounds),
    ])) as Array<{ imagePath: string }>;
    expect(downscale).toHaveBeenCalledOnce();
    expect(fitted[0]!.imagePath).not.toBe(fitted[1]!.imagePath);
    // A later call in the same organization reuses it; another organization never does.
    await inOrg("org-1", () => new VisionImageFits().bound({ imagePath: path.join(dir, "a.png") }, bounds));
    expect(downscale).toHaveBeenCalledOnce();
    await inOrg("org-2", () => new VisionImageFits().bound({ imagePath: path.join(dir, "a.png") }, bounds));
    expect(downscale).toHaveBeenCalledTimes(2);
    await Promise.all([first.dispose(), second.dispose()]);
  });

  it("keeps a VM infrastructure failure as itself (retried), never a refusal", async () => {
    registerProvider();
    downscale.mockRejectedValueOnce(new Error("VM capacity"));
    const imagePath = await image("big.png", png(4284, 5712, 30 * MiB));
    const error = await new VisionImageFits().bound({ imagePath }, bounds).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(VisionImageTooLargeError);
    expect(isVisionModelRefusal(error)).toBe(false);
  });
});

describe("per-model image bounds", () => {
  const global = { maxBytes: 3 * MiB, maxLongEdgePx: 3072 };
  it("uses the global bounds for a model without limits", () => {
    expect(modelImageBounds(global, undefined)).toEqual(global);
    expect(modelImageBounds(global, undefined, 1540)).toEqual({ ...global, targetLongEdgePx: 1540 });
  });

  it("lets a model lower its byte budget and edges, never raise them", () => {
    expect(modelImageBounds(global, { maxBytes: 2 * MiB, maxLongEdgePx: 2000, recommendedLongEdgePx: 1568 }))
      .toEqual({ maxBytes: 2 * MiB, maxLongEdgePx: 2000, targetLongEdgePx: 1568 });
    expect(modelImageBounds(global, { maxBytes: 20 * MiB, maxLongEdgePx: 8000, recommendedLongEdgePx: 6000 }))
      .toEqual({ maxBytes: 3 * MiB, maxLongEdgePx: 3072, targetLongEdgePx: 3072 });
    // A request profile's smaller training edge wins as the fit target.
    expect(modelImageBounds(global, { recommendedLongEdgePx: 2048 }, 1540)).toMatchObject({ targetLongEdgePx: 1540 });
    // A limit below 1 MiB is honored down to what a fit can produce, never raised.
    expect(modelImageBounds(global, { maxBytes: 512 * 1024 })).toEqual({ ...global, maxBytes: 512 * 1024 });
  });

  it("refuses limits below what a fit can produce, instead of raising them", () => {
    expect(() => modelImageBounds(global, { maxBytes: 10 })).toThrow(UnsupportedModelImageLimitsError);
    expect(() => modelImageBounds(global, { maxLongEdgePx: 10 })).toThrow(UnsupportedModelImageLimitsError);
  });
});

describe("size refusals", () => {
  it("recognizes a 413, a 400 whose body names the image's size, and an image-too-large message", () => {
    expect(isImageSizeRejection(new VisionRequestStatusError(413))).toBe(true);
    expect(isImageSizeRejection(new Error("wrapped", { cause: new VisionRequestStatusError(400, { imageSizeRefusal: true }) }))).toBe(true);
    expect(isImageSizeRejection(new Error("image exceeds 5 MB maximum"))).toBe(true);
    expect(isImageSizeRejection(new VisionRequestStatusError(500))).toBe(false);
  });

  it("does not treat a generic 400, or a billed size refusal, as one", () => {
    expect(isImageSizeRejection(new VisionRequestStatusError(400))).toBe(false);
    const billed = new VisionRequestStatusError(413);
    attachVisionBilledUsage(billed, { inputTokens: 10, outputTokens: 0 });
    expect(isImageSizeRejection(billed)).toBe(false);
  });

  it("retries at two thirds of the edge (at most 2048) and half the budget (at least 64 KiB)", () => {
    expect(smallerImageBounds(bounds)).toEqual({ maxLongEdgePx: 2048, maxBytes: 1.5 * MiB });
    expect(smallerImageBounds({ maxLongEdgePx: 3072, maxBytes: 3 * MiB, targetLongEdgePx: 1540 })).toEqual({ maxLongEdgePx: 1026, maxBytes: 1.5 * MiB });
    expect(smallerImageBounds({ maxLongEdgePx: 300, maxBytes: 100 * 1024 })).toEqual({ maxLongEdgePx: 256, maxBytes: 64 * 1024 });
  });
});

describe("executeVisionRuntime", () => {
  const COMPLETION = { id: "gen-1", model: "m", choices: [{ message: { content: "Page text" }, finish_reason: "stop" }], usage: { prompt_tokens: 1_000, completion_tokens: 100 } };
  const cfg = { openAiBaseUrl: "https://api.openai.com/v1", costPer1kInputTokens: 0.01, costPer1kOutputTokens: 0.03, visionStreaming: false } as Config;
  let server: Server;
  let port: number;
  let replies: Array<number | { status: number; body: unknown }>;
  let sentImages: string[];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        sentImages.push(/data:([^;]+);base64/.exec(body)?.[1] ?? "none");
        const reply = replies.shift() ?? 200;
        const status = typeof reply === "number" ? reply : reply.status;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(typeof reply !== "number" ? reply.body : status === 200 ? COMPLETION : { error: { message: "Request Entity Too Large" } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    replies = [];
    sentImages = [];
    resetStreamingSupportForTest();
    vi.stubEnv("AI_PROVIDER_MAX_RETRIES", "0");
    vi.stubEnv("DOCSLURP_TENANT_LOCAL_MODEL_PORTS", String(port));
    vi.stubEnv("DOCSLURP_ALLOW_TENANT_LOCAL_MODEL_ENDPOINTS", "true");
  });

  async function read(imagePath: string, options: { singleAttempt?: boolean } = {}) {
    const vision = visionConfigSchema.parse({ modelUri: `llm://vllm/acme/plain-vl?baseUrl=${encodeURIComponent(`http://127.0.0.1:${port}/v1`)}` });
    const host = { run: { id: "run-1", orgId: "org-1" }, visionAttempts: new MemoryVisionAttemptBackend() };
    return guardedVisionCall({
      host, vision, cfg, target: { documentId: "doc", pageNumber: 1, purpose: "region" }, record: () => null,
      call: (gate) => executeVisionRuntime({ imagePath, mimeType: "image/png", outputPath: `${imagePath}.json`, vision, cfg, runner: new CommandRunner(), privacyMode: "standard", gate, ...options }),
    });
  }

  it("sends an oversize image fitted, and after a 413 fits it smaller and retries once", async () => {
    registerProvider();
    replies = [413, 200];
    const result = await read(await image("page.png", png(4284, 5712, 2 * MiB)));
    expect(result).toMatchObject({ admitted: true, result: { text: "Page text" } });
    expect(downscale.mock.calls.map((call) => call[2])).toEqual([
      { maxLongEdgePx: 3072, maxBytes: 3 * MiB },
      { maxLongEdgePx: 2048, maxBytes: 1.5 * MiB },
    ]);
    expect(sentImages).toEqual(["image/jpeg", "image/jpeg"]);
  });

  it("retries a 413 only once", async () => {
    registerProvider();
    replies = [413, 413, 200];
    await expect(read(await image("page.png", png(4284, 5712, 2 * MiB)))).rejects.toThrow(/413/);
    expect(sentImages).toHaveLength(2);
  });

  it("sends an in-bounds image as it is, and does not resend it after a 413 it cannot shrink", async () => {
    registerProvider();
    replies = [413];
    await expect(read(await image("page.png", png(1200, 1600, 500_000)))).rejects.toThrow(/413/);
    expect(downscale).not.toHaveBeenCalled();
    expect(sentImages).toEqual(["image/png"]);
  });

  it("refuses an image the VM refuses: a model refusal (the page degrades), and nothing is sent", async () => {
    registerProvider();
    downscale.mockRejectedValueOnce(Object.assign(new Error("too-many-pixels"), { rasterFitRefused: true }));
    const error = await read(await image("page.png", png(40_000, 40_000, 30 * MiB))).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VisionImageTooLargeError);
    expect(isVisionModelRefusal(error)).toBe(true);
    expect(downscale).toHaveBeenCalledOnce();
    expect(sentImages).toEqual([]);
  });

  it("retries a 400 whose body says the image is too large", async () => {
    registerProvider();
    replies = [{ status: 400, body: { error: { message: "Image exceeds the maximum allowed size of 5 MB" } } }, 200];
    await expect(read(await image("page.png", png(4284, 5712, 2 * MiB)))).resolves.toMatchObject({ result: { text: "Page text" } });
    expect(sentImages).toHaveLength(2);
  });

  it("does not retry a generic 400 (the refusal was not about the image)", async () => {
    registerProvider();
    replies = [{ status: 400, body: { error: { message: "Unsupported parameter: temperature" } } }, 200];
    await expect(read(await image("page.png", png(4284, 5712, 2 * MiB)))).rejects.toThrow(/400/);
    expect(sentImages).toHaveLength(1);
    expect(downscale).toHaveBeenCalledOnce();
  });

  it("does not retry a single-attempt call", async () => {
    registerProvider();
    replies = [413, 200];
    await expect(read(await image("page.png", png(4284, 5712, 2 * MiB)), { singleAttempt: true })).rejects.toThrow(/413/);
    expect(sentImages).toHaveLength(1);
  });

  it("keeps a billed size refusal's own error, with its billed usage, instead of retrying", async () => {
    registerProvider();
    replies = [{ status: 413, body: { id: "gen-413", error: { message: "Request Entity Too Large" }, usage: { prompt_tokens: 900, completion_tokens: 0 } } }, 200];
    const error = await read(await image("page.png", png(4284, 5712, 2 * MiB))).catch((caught: unknown) => caught);
    expect(sentImages).toHaveLength(1);
    expect(findVisionBilledUsage(error)).toMatchObject({ inputTokens: 900 });
  });

  it("keeps the provider's refusal when the smaller fit fails", async () => {
    registerProvider();
    replies = [413, 200];
    downscale.mockImplementationOnce(async (_input, output, options) => {
      const jpeg = jpegWithSize(options.maxLongEdgePx, options.maxLongEdgePx, 4096);
      await writeFile(output, jpeg);
      return { result: { mimeType: "image/jpeg", width: options.maxLongEdgePx, height: options.maxLongEdgePx, sourceWidth: 4000, sourceHeight: 4000, bytes: jpeg.length } };
    }).mockRejectedValueOnce(Object.assign(new Error("too-many-pixels"), { rasterFitRefused: true }));
    const error = await read(await image("page.png", png(4284, 5712, 2 * MiB))).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VisionRequestStatusError);
    expect(sentImages).toHaveLength(1);
  });
});

describe("shared fit cache (round two)", () => {
  const inOrg = <T>(orgId: string, fn: () => Promise<T>) =>
    runWithPerfContext({ runId: "run-1", orgId, scope: "document", stageName: "vision-extract", pushPerformance: () => {}, pushUsage: () => {} }, fn as never) as Promise<T>;
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  };
  const fitWritten = async (output: string, options: { maxLongEdgePx: number }) => {
    const jpeg = jpegWithSize(options.maxLongEdgePx, options.maxLongEdgePx, 4096);
    await writeFile(output, jpeg);
    return { result: { mimeType: "image/jpeg" as const, width: options.maxLongEdgePx, height: options.maxLongEdgePx, sourceWidth: 4000, sourceHeight: 4000, bytes: jpeg.length } };
  };

  it("never evicts an in-flight fit: its borrowers still copy it after 64 other fits settle", async () => {
    registerProvider();
    const gate = deferred();
    const slow = await image("slow.png", png(4284, 5712, 1_200_000));
    downscale.mockImplementation(async (input, output, options) => {
      if (input === slow) await gate.promise;
      return fitWritten(output, options);
    });
    const leader = inOrg("org-1", () => new VisionImageFits().bound({ imagePath: slow }, bounds));
    const follower = inOrg("org-1", () => new VisionImageFits().bound({ imagePath: slow }, bounds));
    for (let n = 0; n < 64; n += 1) {
      const other = await image(`other-${n}.png`, png(4284, 5712 + n, 8192));
      await inOrg("org-1", () => new VisionImageFits().bound({ imagePath: other }, bounds));
    }
    gate.resolve();
    const [a, b] = await Promise.all([leader, follower]);
    expect(a.mimeType).toBe("image/jpeg");
    expect(b.mimeType).toBe("image/jpeg");
    expect(downscale.mock.calls.filter((call) => call[0] === slow)).toHaveLength(1);
    // Settled entries are capped and nothing is left pinned.
    expect(sharedVisionImageFitsForTest().settled.length).toBeLessThanOrEqual(64);
    expect(sharedVisionImageFitsForTest().settled.every((entry) => entry.pins === 0)).toBe(true);
  });

  it("a leader's cancellation never fails a live follower; the VM job runs on its own signal", async () => {
    registerProvider();
    const gate = deferred();
    let jobSignal: AbortSignal | undefined;
    downscale.mockImplementation(async (_input, output, options, signal?: AbortSignal) => {
      jobSignal = signal;
      await gate.promise;
      return fitWritten(output, options);
    });
    const imagePath = await image("page.png", png(4284, 5712, 1_200_000));
    const controller = new AbortController();
    const leader = inOrg("org-1", () => new VisionImageFits().bound({ imagePath }, bounds, controller.signal));
    const follower = inOrg("org-1", () => new VisionImageFits().bound({ imagePath }, bounds));
    await vi.waitFor(() => expect(downscale).toHaveBeenCalledOnce());
    controller.abort(new Error("leader cancelled"));
    await expect(leader).rejects.toThrow("leader cancelled");
    expect(jobSignal?.aborted).toBe(false);
    gate.resolve();
    await expect(follower).resolves.toMatchObject({ mimeType: "image/jpeg" });
    expect(downscale).toHaveBeenCalledOnce();
  });

  it("cancels the shared VM job when its last borrower leaves, and a newcomer starts its own", async () => {
    registerProvider();
    let jobSignal: AbortSignal | undefined;
    downscale.mockImplementationOnce(async (_input, _output, _options, signal?: AbortSignal) => {
      jobSignal = signal;
      await new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
      throw new Error("unreachable");
    }).mockImplementation(async (_input, output, options) => fitWritten(output, options));
    const imagePath = await image("page.png", png(4284, 5712, 1_200_000));
    const controller = new AbortController();
    const only = inOrg("org-1", () => new VisionImageFits().bound({ imagePath }, bounds, controller.signal));
    await vi.waitFor(() => expect(downscale).toHaveBeenCalledOnce());
    controller.abort(new Error("cancelled"));
    await expect(only).rejects.toThrow("cancelled");
    expect(jobSignal?.aborted).toBe(true);
    await expect(inOrg("org-1", () => new VisionImageFits().bound({ imagePath }, bounds))).resolves.toMatchObject({ mimeType: "image/jpeg" });
    expect(downscale).toHaveBeenCalledTimes(2);
  });

  it("keeps a call with no organization or document context out of the shared cache (its own fit, per call)", async () => {
    registerProvider();
    const imagePath = await image("page.png", png(4284, 5712, 1_200_000));
    await new VisionImageFits().bound({ imagePath }, bounds);
    await new VisionImageFits().bound({ imagePath }, bounds);
    expect(downscale).toHaveBeenCalledTimes(2);
    expect(sharedVisionImageFitsForTest()).toEqual({ settled: [], inflight: 0 });
  });

  it("refuses a source over the provider's byte limit before any VM job", async () => {
    registerExtractorPlugin({ apiVersion: 1, name: "fit", imageDownscale: { id: "fit", maxCostCents: 1, maxSourceBytes: 1 * MiB, downscale } } as never);
    const imagePath = await image("big.png", png(4284, 5712, 2 * MiB));
    await expect(inOrg("org-1", () => new VisionImageFits().bound({ imagePath }, bounds))).rejects.toBeInstanceOf(VisionImageTooLargeError);
    expect(downscale).not.toHaveBeenCalled();
    expect(sharedVisionImageFitsForTest()).toEqual({ settled: [], inflight: 0 });
  });
});

describe("size refusal classification (round two)", () => {
  it("matches image-size phrases and codes only", () => {
    for (const body of ["image_too_large", "Image size exceeds the limit of 5 MB", "The image is too large", "image dimensions exceed the maximum",
      "Request exceeds the maximum image size", "Image exceeds the maximum allowed size of 5 MB"]) expect(isImageSizeRefusalBody(body), body).toBe(true);
    for (const body of ["image URL exceeds the maximum redirect count", "Request payload too large", "file too large", "Request Entity Too Large",
      "image format not supported", "prompt exceeds the context window", "Unsupported parameter: temperature"]) expect(isImageSizeRefusalBody(body), body).toBe(false);
    expect(isImageSizeRejection(new Error("image URL exceeds the maximum redirect count"))).toBe(false);
  });

  it("reads at most its bound of a body, even from one large chunk", async () => {
    const big = new Uint8Array(1024 * 1024).fill(0x61);
    const read = await readBoundedBody(new Response(new ReadableStream({ start(c) { c.enqueue(big); c.close(); } })), 4096);
    expect(read).toEqual({ text: "a".repeat(4096), truncated: true });
    await expect(readBoundedBody(new Response("small"), 4096)).resolves.toEqual({ text: "small", truncated: false });
  });
});

describe("executeVisionRuntime (round two)", () => {
  const COMPLETION = { id: "gen-1", model: "m", choices: [{ message: { content: "Page text" }, finish_reason: "stop" }], usage: { prompt_tokens: 1_000, completion_tokens: 100 } };
  let server: Server;
  let port: number;
  let replies: Array<number | { status: number; body: unknown }>;
  let sentImages: string[];
  let streamed: boolean[];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        sentImages.push(/data:([^;]+);base64/.exec(body)?.[1] ?? "none");
        streamed.push(/"stream":true/.test(body));
        const reply = replies.shift() ?? 200;
        const status = typeof reply === "number" ? reply : reply.status;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(typeof reply !== "number" ? reply.body : status === 200 ? COMPLETION : { error: { message: "Request Entity Too Large" } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    replies = [];
    sentImages = [];
    streamed = [];
    resetStreamingSupportForTest();
    vi.stubEnv("AI_PROVIDER_MAX_RETRIES", "0");
    vi.stubEnv("DOCSLURP_TENANT_LOCAL_MODEL_PORTS", String(port));
    vi.stubEnv("DOCSLURP_ALLOW_TENANT_LOCAL_MODEL_ENDPOINTS", "true");
  });

  const vision = () => visionConfigSchema.parse({ modelUri: `llm://vllm/acme/plain-vl?baseUrl=${encodeURIComponent(`http://127.0.0.1:${port}/v1`)}` });
  const cfgFor = (visionStreaming: boolean) => ({ openAiBaseUrl: "https://api.openai.com/v1", costPer1kInputTokens: 0.01, costPer1kOutputTokens: 0.03, visionStreaming } as Config);

  async function read(imagePath: string, visionStreaming = false) {
    const v = vision();
    const cfg = cfgFor(visionStreaming);
    const host = { run: { id: "run-1", orgId: "org-1" }, visionAttempts: new MemoryVisionAttemptBackend() };
    return guardedVisionCall({
      host, vision: v, cfg, target: { documentId: "doc", pageNumber: 1, purpose: "region" }, record: () => null,
      call: (gate) => executeVisionRuntime({ imagePath, mimeType: "image/png", outputPath: `${imagePath}.json`, vision: v, cfg, runner: new CommandRunner(), privacyMode: "standard", gate }),
    });
  }

  const STOP: VisionGuardStop = { reason: "rejection-breaker", sticky: true, pageAttempts: 0, pageLimit: 1, runAttempts: 0, runFailures: 9, orgCents: 0,
    orgSettledCents: 0, orgLimitCents: 1, requestCents: 0, routeOverruns: 0, routeCorrection: 1 };
  const fakeGate = (denial: () => VisionGuardStop | null): VisionRequestGate => ({
    admit: async () => { if (denial()) throw new VisionGuardStopError(denial()!); }, failed: () => undefined, unbilled: async () => true, knownDenial: denial,
  });

  it("buys no fit for a request the gate already refuses from cached state", async () => {
    registerProvider();
    const imagePath = await image("page.png", png(4284, 5712, 2 * MiB));
    const v = vision();
    const error = await executeVisionRuntime({ imagePath, mimeType: "image/png", outputPath: `${imagePath}.json`, vision: v, cfg: cfgFor(false),
      runner: new CommandRunner(), privacyMode: "standard", gate: fakeGate(() => STOP) }).catch((caught: unknown) => caught);
    expect(error).toBeDefined();
    expect(downscale).not.toHaveBeenCalled();
    expect(sentImages).toEqual([]);
  });

  it("buys no smaller fit once a size refusal left the gate refusing", async () => {
    registerProvider();
    replies = [413, 200];
    let denied: VisionGuardStop | null = null;
    const imagePath = await image("page.png", png(4284, 5712, 2 * MiB));
    const v = vision();
    const gate = fakeGate(() => denied);
    gate.failed = () => { denied = STOP; };
    await expect(executeVisionRuntime({ imagePath, mimeType: "image/png", outputPath: `${imagePath}.json`, vision: v, cfg: cfgFor(false),
      runner: new CommandRunner(), privacyMode: "standard", gate })).rejects.toBeDefined();
    expect(downscale).toHaveBeenCalledOnce();
    expect(sentImages).toHaveLength(1);
  });

  it("on a streaming request, a 400 size refusal goes to the smaller fit, never resending the same image", async () => {
    registerProvider();
    replies = [{ status: 400, body: { error: { message: "Image exceeds the maximum allowed size of 5 MB" } } }, 200];
    await expect(read(await image("page.png", png(4284, 5712, 2 * MiB)), true)).resolves.toMatchObject({ result: { text: "Page text" } });
    expect(downscale.mock.calls.map((call) => call[2])).toEqual([
      { maxLongEdgePx: 3072, maxBytes: 3 * MiB },
      { maxLongEdgePx: 2048, maxBytes: 1.5 * MiB },
    ]);
    expect(sentImages).toHaveLength(2);
  });

  it("does not retry a 400 about something else that mentions the image", async () => {
    registerProvider();
    replies = [{ status: 400, body: { error: { message: "image URL exceeds the maximum redirect count" } } }, 200];
    await expect(read(await image("page.png", png(4284, 5712, 2 * MiB)))).rejects.toThrow(/400/);
    expect(sentImages).toHaveLength(1);
    expect(downscale).toHaveBeenCalledOnce();
  });

  it("treats an error body too long to read as uncertain: not a size refusal, not resent", async () => {
    registerProvider();
    replies = [{ status: 400, body: { error: { message: "Image exceeds the maximum allowed size of 5 MB" }, pad: "x".repeat(100_000) } }, 200];
    await expect(read(await image("page.png", png(4284, 5712, 2 * MiB)))).rejects.toThrow(/400/);
    expect(sentImages).toHaveLength(1);
    expect(downscale).toHaveBeenCalledOnce();
  });
});
