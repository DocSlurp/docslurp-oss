/**
 * Fitting an image (an uploaded raster such as a phone photo or a scan saved as PNG or JPEG, or a page render over the byte
 * budget) for a model read: a VM downscales and re-encodes it to a JPEG no larger than the vision long edge and byte budget,
 * so no image a vision, OCR or embedding model receives can be refused for its size. The worker never decodes the pixels: it
 * sends the file to the image downscale provider (extractors/plugins.ts ImageDownscaleProvider), then checks only the
 * output's JPEG magic bytes, its size and the provider's bounded result record. Whether an image needs fitting is decided
 * from its byte size and the bounded header read (`readImageHeaderSize`, PNG IHDR or JPEG SOF) the vision runtime already
 * runs on every image it sends; an image whose header that reader cannot size is fitted. Without a provider a deployment
 * that parses only in VMs refuses the read (fail closed); local development sends the image as it is, as before.
 */
import { lstat, open, rm } from "node:fs/promises";

import { imageDownscaleProvider, type ImageDownscaleResult } from "../extractors/plugins.js";
import { imageDimensions } from "../native-pdf/render.js";
import { SandboxRunError } from "../sandbox/types.js";
import type { UsageEvent } from "../models.js";
import { recordRemoteUsage } from "../tools/runner.js";
import { vmOnlyParsing } from "./vm-only-parsing.js";

/**
 * Default byte budget for any image sent to a model (`DOCSLURP_VISION_IMAGE_MAX_BYTES`): under every hosted model's
 * per-image limit (the tightest seen is about 3.75 MB), with room for base64 and request overhead.
 */
export const DEFAULT_VISION_IMAGE_MAX_BYTES = 3 * 1024 * 1024;
/** Smallest and largest byte budget an operator may set. */
export const VISION_IMAGE_MIN_BYTES = 1024 * 1024;
/** The largest byte budget a fitted JPEG may have (and the host's output check's ceiling). */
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

/**
 * The byte budget for an image sent to a model (`DOCSLURP_VISION_IMAGE_MAX_BYTES`, 1 to 4 MiB, default 3 MiB): an image above
 * it is fitted, and a fitted JPEG comes in under it.
 */
export function visionImageMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  return readIntEnv(env, "DOCSLURP_VISION_IMAGE_MAX_BYTES", DEFAULT_VISION_IMAGE_MAX_BYTES, VISION_IMAGE_MIN_BYTES, RASTER_FIT_MAX_BYTES);
}

/** Pixel size from an image's first 64 KiB (PNG IHDR, JPEG SOF); null sides when the header is anything else. */
export async function readImageHeaderSize(imagePath: string): Promise<{ widthPx: number | null; heightPx: number | null } | null> {
  const file = await open(imagePath, "r").catch(() => null);
  if (!file) return null;
  try {
    const header = Buffer.alloc(65_536);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return imageDimensions(header.subarray(0, bytesRead));
  } finally {
    await file.close().catch(() => undefined);
  }
}

export type RasterFitReason = "bytes" | "edge" | "unknown-size";

/**
 * Why an image must be fitted before a model reads it, or null when it is within bounds: its bytes are over `maxBytes`, its
 * header's long edge is over `maxLongEdgePx`, or its header cannot be sized (an unknown size is never assumed small).
 */
export function rasterFitReason(args: {
  bytes: number;
  size: { widthPx: number | null; heightPx: number | null } | null;
  maxBytes: number;
  maxLongEdgePx: number;
}): RasterFitReason | null {
  if (!(Number.isSafeInteger(args.bytes) && args.bytes > 0) || args.bytes > args.maxBytes) return "bytes";
  const width = args.size?.widthPx, height = args.size?.heightPx;
  if (!width || !height || width < 1 || height < 1) return "unknown-size";
  return Math.max(width, height) > args.maxLongEdgePx ? "edge" : null;
}

/**
 * A fit's VM spend when the caller has no ledger of its own: the enclosing stage's usage ledger (tools/runner.ts
 * recordRemoteUsage), which logs and counts any event outside a stage context instead of dropping it silently.
 */
export function recordRasterFitUsage(documentId: string | undefined, event: UsageEvent): void {
  recordRemoteUsage({ ...event, metadata: { ...event.metadata, ...(documentId ? { documentId } : {}), operation: "image-downscale" } });
}

/**
 * The long edge an upload is fitted to: the model profile's, else `DOCSLURP_VISION_RASTER_MAX_LONG_EDGE`, always within 256 to
 * 4000 (the provider contract's bounds), so a profile outside them can never make every fit a refused request.
 */
export function rasterUploadLongEdge(profileLongEdge: number | undefined, env: NodeJS.ProcessEnv = process.env): number {
  if (profileLongEdge !== undefined && Number.isFinite(profileLongEdge)) return Math.min(4_000, Math.max(256, Math.floor(profileLongEdge)));
  return readIntEnv(env, "DOCSLURP_VISION_RASTER_MAX_LONG_EDGE", DEFAULT_RASTER_LONG_EDGE_PX, 256, 4_000);
}

/** How a PDF page is rendered for a vision or OCR model: its long edge in pixels and the file format the renderer writes. */
export interface PageRenderTarget {
  longEdgePx: number;
  format: "png" | "jpeg";
  /** libjpeg quality for `format: "jpeg"` (Poppler writes 4:2:0 chroma). */
  jpegQuality: number;
}

const DEFAULT_PAGE_LONG_EDGE_PX = 2048;
const DEFAULT_PAGE_FORMAT: PageRenderTarget["format"] = "jpeg";
const DEFAULT_PAGE_JPEG_QUALITY = 85;

/**
 * The image a vision or OCR model reads for a PDF page, rendered directly in the parser VM at this size and format, so no
 * render is re-encoded or refitted afterwards. `DOCSLURP_VISION_PAGE_LONG_EDGE` (default 2048, 256 to 4000) is lowered to the
 * model profile's edge and to `DOCSLURP_VISION_RASTER_MAX_LONG_EDGE`; `DOCSLURP_VISION_PAGE_FORMAT` is `jpeg` (default) or
 * `png`; `DOCSLURP_VISION_PAGE_JPEG_QUALITY` defaults to 85 (50 to 95). `DOCSLURP_VISION_PAGE_RENDER=legacy` returns
 * undefined: pages render as before (150 dpi PNG, capped by the profile edge). An invalid value throws instead of rendering
 * something else.
 */
export function visionPageRenderTarget(profileLongEdge: number | undefined, env: NodeJS.ProcessEnv = process.env): PageRenderTarget | undefined {
  const mode = env.DOCSLURP_VISION_PAGE_RENDER?.trim() || "target";
  if (mode !== "target" && mode !== "legacy") throw new Error("DOCSLURP_VISION_PAGE_RENDER must be target or legacy");
  if (mode === "legacy") return undefined;
  const format = env.DOCSLURP_VISION_PAGE_FORMAT?.trim() || DEFAULT_PAGE_FORMAT;
  if (format !== "jpeg" && format !== "png") throw new Error("DOCSLURP_VISION_PAGE_FORMAT must be jpeg or png");
  const edge = Math.min(
    readIntEnv(env, "DOCSLURP_VISION_PAGE_LONG_EDGE", DEFAULT_PAGE_LONG_EDGE_PX, 256, 4_000),
    rasterUploadLongEdge(undefined, env),
    profileLongEdge !== undefined && Number.isFinite(profileLongEdge) ? Math.max(256, Math.floor(profileLongEdge)) : 4_000,
  );
  return { longEdgePx: edge, format, jpegQuality: readIntEnv(env, "DOCSLURP_VISION_PAGE_JPEG_QUALITY", DEFAULT_PAGE_JPEG_QUALITY, 50, 95) };
}

const RESULT_KEYS = ["mimeType", "width", "height", "sourceWidth", "sourceHeight", "bytes"] as const;
const intIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

/**
 * The provider's result is untrusted: a strict, bounded record whose edge is within the request and whose byte count is the
 * output file's own. Anything else refuses the image.
 */
export function validateRasterFitResult(result: unknown, maxLongEdgePx: number, fileBytes: number, maxBytes: number = RASTER_FIT_MAX_BYTES): ImageDownscaleResult {
  const record = result as Record<string, unknown> | null;
  const valid = !!record && typeof record === "object" && !Array.isArray(record) &&
    Object.keys(record).length === RESULT_KEYS.length && RESULT_KEYS.every((key) => Object.hasOwn(record, key)) &&
    record.mimeType === "image/jpeg" && intIn(record.width, 1, 4_000) && intIn(record.height, 1, 4_000) &&
    intIn(record.sourceWidth, 1, 65_535) && intIn(record.sourceHeight, 1, 65_535) && intIn(record.bytes, 1, Math.min(maxBytes, RASTER_FIT_MAX_BYTES) + OUTPUT_SLACK_BYTES);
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
 * Fit `input` (the stored upload, or a render) into `output` in the provider's VM, under `maxBytes` (default
 * `visionImageMaxBytes()`). Returns null only in local development with no provider (the caller sends the image as it is).
 * Throws RasterFitUnavailableError without a provider elsewhere, a RasterFitRefusedError for a refused input or output, and
 * anything else (VM capacity, a deadline) as infrastructure. Spend is recorded either way: through `recordUsage`, else the
 * enclosing stage's usage ledger (recordRasterFitUsage).
 */
export async function fitRasterUpload(args: {
  input: string;
  output: string;
  sourceBytes: number;
  maxLongEdgePx: number;
  maxBytes?: number;
  recordUsage?: (event: UsageEvent) => void;
  documentId?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<RasterFit | null> {
  const recordUsage = args.recordUsage ?? ((event: UsageEvent) => recordRasterFitUsage(args.documentId, event));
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
  const maxBytes = args.maxBytes ?? visionImageMaxBytes(args.env ?? process.env);
  if (!(Number.isInteger(maxBytes) && maxBytes >= 64 * 1024 && maxBytes <= RASTER_FIT_MAX_BYTES)) {
    throw new Error(`maxBytes must be an integer from 65536 to ${RASTER_FIT_MAX_BYTES}`);
  }
  if (args.sourceBytes > provider.maxSourceBytes) {
    throw new RasterFitRefusedError(`Image upload of ${args.sourceBytes} bytes exceeds the downscale limit of ${provider.maxSourceBytes}`, "too-large");
  }
  const started = performance.now();
  let recorded = false;
  try {
    const { result, usage } = await provider.downscale(args.input, args.output, { maxLongEdgePx: args.maxLongEdgePx, maxBytes }, args.signal);
    if (usage) {
      recorded = true;
      recordUsage(usage);
    }
    const fileBytes = await checkOutputFile(args.output, maxBytes);
    return { result: validateRasterFitResult(result, args.maxLongEdgePx, fileBytes, maxBytes), elapsedMs: Math.round(performance.now() - started) };
  } catch (error) {
    // A failed or refused VM run still spent compute: recorded once, from the error the provider threw.
    const usage = error instanceof SandboxRunError || isRasterFitRefusal(error) ? (error as { usage?: UsageEvent }).usage : undefined;
    if (!recorded && usage && typeof usage.metric === "string") recordUsage(usage);
    await rm(args.output, { force: true });
    throw error;
  }
}
