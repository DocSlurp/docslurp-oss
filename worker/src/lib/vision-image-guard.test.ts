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
import { isImageSizeRejection, modelImageBounds, smallerImageBounds, VisionImageFits, VisionImageTooLargeError } from "./vision-image-guard.js";
import { CommandRunner } from "../tools/runner.js";
import { executeVisionRuntime, isVisionModelRefusal } from "../tools/vision-runtime.js";
import { resetStreamingSupportForTest, VisionRequestStatusError } from "../tools/vision-stream.js";

const MiB = 1024 * 1024;
const bounds = { maxLongEdgePx: 3072, maxBytes: 3 * MiB };
const fittedJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4092, 3)]);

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
    // Out-of-range values are clamped to what the provider contract accepts.
    expect(modelImageBounds(global, { maxBytes: 10, maxLongEdgePx: 10 })).toEqual({ maxBytes: MiB, maxLongEdgePx: 256 });
  });
});

describe("size refusals", () => {
  it("recognizes a 413, a 400 and an image-too-large message", () => {
    expect(isImageSizeRejection(new VisionRequestStatusError(413))).toBe(true);
    expect(isImageSizeRejection(new Error("wrapped", { cause: new VisionRequestStatusError(400) }))).toBe(true);
    expect(isImageSizeRejection(new Error("image exceeds 5 MB maximum"))).toBe(true);
    expect(isImageSizeRejection(new VisionRequestStatusError(500))).toBe(false);
  });

  it("retries at two thirds of the edge (at most 2048) and half the budget (at least 1 MiB)", () => {
    expect(smallerImageBounds(bounds)).toEqual({ maxLongEdgePx: 2048, maxBytes: 1.5 * MiB });
    expect(smallerImageBounds({ maxLongEdgePx: 3072, maxBytes: 3 * MiB, targetLongEdgePx: 1540 })).toEqual({ maxLongEdgePx: 1026, maxBytes: 1.5 * MiB });
    expect(smallerImageBounds({ maxLongEdgePx: 300, maxBytes: MiB })).toEqual({ maxLongEdgePx: 256, maxBytes: MiB });
  });
});

describe("executeVisionRuntime", () => {
  const COMPLETION = { id: "gen-1", model: "m", choices: [{ message: { content: "Page text" }, finish_reason: "stop" }], usage: { prompt_tokens: 1_000, completion_tokens: 100 } };
  const cfg = { openAiBaseUrl: "https://api.openai.com/v1", costPer1kInputTokens: 0.01, costPer1kOutputTokens: 0.03, visionStreaming: false } as Config;
  let server: Server;
  let port: number;
  let replies: number[];
  let sentImages: string[];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        sentImages.push(/data:([^;]+);base64/.exec(body)?.[1] ?? "none");
        const status = replies.shift() ?? 200;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(status === 200 ? COMPLETION : { error: { message: "Request Entity Too Large" } }));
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

  async function read(imagePath: string) {
    const vision = visionConfigSchema.parse({ modelUri: `llm://vllm/acme/plain-vl?baseUrl=${encodeURIComponent(`http://127.0.0.1:${port}/v1`)}` });
    const host = { run: { id: "run-1", orgId: "org-1" }, visionAttempts: new MemoryVisionAttemptBackend() };
    return guardedVisionCall({
      host, vision, cfg, target: { documentId: "doc", pageNumber: 1, purpose: "region" }, record: () => null,
      call: (gate) => executeVisionRuntime({ imagePath, mimeType: "image/png", outputPath: `${imagePath}.json`, vision, cfg, runner: new CommandRunner(), privacyMode: "standard", gate }),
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
});
