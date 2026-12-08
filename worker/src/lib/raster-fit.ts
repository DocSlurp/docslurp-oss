/**
 * Fitting an uploaded raster (a phone photo, a scan saved as PNG or JPEG) for a vision read: a VM downscales and re-encodes it
 * to a JPEG no larger than the vision long edge and byte budget. The worker never decodes the upload's pixels: it sends the
 * stored file to the image downscale provider (extractors/plugins.ts ImageDownscaleProvider), then checks only the output's
 * JPEG magic bytes, its size and the provider's bounded result record. Without a provider a deployment that parses only in
 * VMs refuses the read (fail closed); local development sends the upload as it is, as before.
 */
import { lstat, open, rm } from "node:fs/promises";

import { imageDownscaleProvider, type ImageDownscaleResult } from "../extractors/plugins.js";
import { SandboxRunError } from "../sandbox/types.js";
import type { UsageEvent } from "../models.js";
import { vmOnlyParsing } from "./vm-only-parsing.js";

/** Uploads larger than this are fitted before a vision read; smaller ones are sent as uploaded. */
export const DEFAULT_RASTER_FIT_MIN_BYTES = 4 * 1024 * 1024;
/** The fitted JPEG's byte budget (the provider lowers quality, then the edge, to meet it). */
export const RASTER_FIT_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Long edge for a fitted upload when the vision model's request profile sets none: enough for small print on a phone photo
 * of a page, while hosted models downscale anything larger themselves.
 */
export const DEFAULT_RASTER_LONG_EDGE_PX = 3_072;
/** The output may exceed the requested byte budget by this much before the host refuses it (JPEG trailer slack). */
const OUTPUT_SLACK_BYTES = 64 * 1024;
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/** The provider's input refusal (malformed, too many pixels, a decompression bomb): the page degrades, it is not retried. */
export class RasterFitRefusedError extends Error {
  readonly rasterFitRefused = true;
  constructor(message: string, readonly reason: string, readonly usage?: UsageEvent) {
    super(message);
    this.name = "RasterFitRefusedError";
  }
}

/** No downscale provider in a deployment that parses only in VMs: a loud refusal, never a host decode. */
export class RasterFitUnavailableError extends Error {
  constructor() {
    super("Large image uploads need an image downscale provider plugin (DOCSLURP_EXTRACTOR_PLUGINS); refusing to decode on the worker host");
    this.name = "RasterFitUnavailableError";
  }
}

/** True for a refusal of the input (by the provider or by the host's output checks): degrade the page, do not retry. */
export function isRasterFitRefusal(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
    if ((current as { rasterFitRefused?: unknown }).rasterFitRefused === true) return true;
  }
  return false;
}

function readIntEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

/** Bytes above which an upload is fitted (`DOCSLURP_VISION_RASTER_FIT_MIN_BYTES`, 256 KiB to 64 MiB). */
export function rasterFitMinBytes(env: NodeJS.ProcessEnv = process.env): number {
  return readIntEnv(env, "DOCSLURP_VISION_RASTER_FIT_MIN_BYTES", DEFAULT_RASTER_FIT_MIN_BYTES, 256 * 1024, 64 * 1024 * 1024);
}

/**
 * The long edge an upload is fitted to: the model profile's, else `DOCSLURP_VISION_RASTER_MAX_LONG_EDGE`, always within 256 to
 * 4000 (the provider contract's bounds), so a profile outside them can never make every fit a refused request.
 */
export function rasterUploadLongEdge(profileLongEdge: number | undefined, env: NodeJS.ProcessEnv = process.env): number {
  if (profileLongEdge !== undefined && Number.isFinite(profileLongEdge)) return Math.min(4_000, Math.max(256, Math.floor(profileLongEdge)));
  return readIntEnv(env, "DOCSLURP_VISION_RASTER_MAX_LONG_EDGE", DEFAULT_RASTER_LONG_EDGE_PX, 256, 4_000);
}

const RESULT_KEYS = ["mimeType", "width", "height", "sourceWidth", "sourceHeight", "bytes"] as const;
const intIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

/**
 * The provider's result is untrusted: a strict, bounded record whose edge is within the request and whose byte count is the
 * output file's own. Anything else refuses the image.
 */
export function validateRasterFitResult(result: unknown, maxLongEdgePx: number, fileBytes: number): ImageDownscaleResult {
  const record = result as Record<string, unknown> | null;
  const valid = !!record && typeof record === "object" && !Array.isArray(record) &&
    Object.keys(record).length === RESULT_KEYS.length && RESULT_KEYS.every((key) => Object.hasOwn(record, key)) &&
    record.mimeType === "image/jpeg" && intIn(record.width, 1, 4_000) && intIn(record.height, 1, 4_000) &&
    intIn(record.sourceWidth, 1, 65_535) && intIn(record.sourceHeight, 1, 65_535) && intIn(record.bytes, 1, RASTER_FIT_MAX_BYTES + OUTPUT_SLACK_BYTES);
  if (!valid) throw new RasterFitRefusedError("Image downscale provider returned an invalid result", "invalid-result");
  const value = record as unknown as ImageDownscaleResult;
  if (Math.max(value.width, value.height) > maxLongEdgePx) throw new RasterFitRefusedError("Image downscale output exceeds the requested edge", "invalid-result");
  if (value.bytes !== fileBytes) throw new RasterFitRefusedError("Image downscale result does not match its output", "invalid-result");
  return { mimeType: "image/jpeg", width: value.width, height: value.height, sourceWidth: value.sourceWidth, sourceHeight: value.sourceHeight, bytes: value.bytes };
}

/** The output file: a regular file within the byte budget whose first bytes are the JPEG SOI marker. Nothing else is parsed. */
async function checkOutputFile(output: string, maxBytes: number): Promise<number> {
  const info = await lstat(output).catch(() => null);
  if (!info?.isFile() || info.size < JPEG_MAGIC.length || info.size > maxBytes + OUTPUT_SLACK_BYTES) {
    throw new RasterFitRefusedError("Image downscale output is missing or outside its byte budget", "invalid-output");
  }
  const handle = await open(output, "r");
  try {
    const head = Buffer.alloc(JPEG_MAGIC.length);
    await handle.read(head, 0, head.length, 0);
    if (!head.equals(JPEG_MAGIC)) throw new RasterFitRefusedError("Image downscale output is not a JPEG", "invalid-output");
  } finally {
    await handle.close();
  }
  return info.size;
}

export interface RasterFit {
  result: ImageDownscaleResult;
  elapsedMs: number;
}

/**
 * Fit `input` (the stored upload) into `output` in the provider's VM. Returns null only in local development with no provider
 * (the caller sends the upload as it is). Throws RasterFitUnavailableError without a provider elsewhere, a RasterFitRefusedError
 * for a refused input or output, and anything else (VM capacity, a deadline) as infrastructure. Spend is recorded either way.
 */
export async function fitRasterUpload(args: {
  input: string;
  output: string;
  sourceBytes: number;
  maxLongEdgePx: number;
  recordUsage: (event: UsageEvent) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<RasterFit | null> {
  const provider = imageDownscaleProvider();
  if (!provider) {
    if (vmOnlyParsing(args.env ?? process.env)) {
      console.error("[raster-fit] ALERT no image downscale provider: refusing the large upload instead of decoding it on the host");
      throw new RasterFitUnavailableError();
    }
    console.warn(`[raster-fit] no image downscale provider (development): sending the ${args.sourceBytes}-byte upload as it is`);
    return null;
  }
  if (!(Number.isInteger(args.maxLongEdgePx) && args.maxLongEdgePx >= 256 && args.maxLongEdgePx <= 4_000)) {
    throw new Error("maxLongEdgePx must be an integer from 256 to 4000");
  }
  if (args.sourceBytes > provider.maxSourceBytes) {
    throw new RasterFitRefusedError(`Image upload of ${args.sourceBytes} bytes exceeds the downscale limit of ${provider.maxSourceBytes}`, "too-large");
  }
  const started = performance.now();
  let recorded = false;
  try {
    const { result, usage } = await provider.downscale(args.input, args.output, { maxLongEdgePx: args.maxLongEdgePx, maxBytes: RASTER_FIT_MAX_BYTES }, args.signal);
    if (usage) {
      recorded = true;
      args.recordUsage(usage);
    }
    const fileBytes = await checkOutputFile(args.output, RASTER_FIT_MAX_BYTES);
    return { result: validateRasterFitResult(result, args.maxLongEdgePx, fileBytes), elapsedMs: Math.round(performance.now() - started) };
  } catch (error) {
    // A failed or refused VM run still spent compute: recorded once, from the error the provider threw.
    const usage = error instanceof SandboxRunError || isRasterFitRefusal(error) ? (error as { usage?: UsageEvent }).usage : undefined;
    if (!recorded && usage && typeof usage.metric === "string") args.recordUsage(usage);
    await rm(args.output, { force: true });
    throw error;
  }
}
