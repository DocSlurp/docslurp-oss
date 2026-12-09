import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DEFAULT_RASTER_FIT_MIN_BYTES,
  DEFAULT_RASTER_LONG_EDGE_PX,
  RASTER_FIT_MAX_BYTES,
  RasterFitRefusedError,
  RasterFitUnavailableError,
  fitRasterUpload,
  isRasterFitRefusal,
  rasterFitMinBytes,
  rasterUploadLongEdge,
  validateRasterFitResult,
} from "./raster-fit.js";
import { registerExtractorPlugin, resetExtractorPluginsForTest, type ImageDownscaleResult } from "../extractors/plugins.js";
import { SandboxRunError } from "../sandbox/types.js";

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 7)]);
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

  it("fits uploads above 4 MiB by default, with a bounded override", () => {
    expect(rasterFitMinBytes({})).toBe(DEFAULT_RASTER_FIT_MIN_BYTES);
    expect(rasterFitMinBytes({ DOCSLURP_VISION_RASTER_FIT_MIN_BYTES: String(1024 * 1024) })).toBe(1024 * 1024);
    expect(() => rasterFitMinBytes({ DOCSLURP_VISION_RASTER_FIT_MIN_BYTES: "10" })).toThrow();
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
      expect(options).toEqual({ maxLongEdgePx: 3072, maxBytes: RASTER_FIT_MAX_BYTES });
      await writeFile(out, JPEG);
      return { result: result(), usage: usage as never };
    });
    const recordUsage = vi.fn();
    const fitted = await run({ recordUsage });
    expect(fitted?.result).toEqual(result());
    expect(recordUsage).toHaveBeenCalledExactlyOnceWith(usage);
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
    const big = Buffer.concat([JPEG, Buffer.alloc(RASTER_FIT_MAX_BYTES + 128 * 1024)]);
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
});
