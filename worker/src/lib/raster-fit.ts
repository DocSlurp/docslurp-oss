/**
 * Fitting an image for a model read (an uploaded raster such as a phone photo or a scan saved as PNG or JPEG, or any image the
 * vision runtime is about to send over its bounds): a VM downscales and re-encodes it to a JPEG no larger than the long edge
 * and byte budget (modelImageTarget), so no image a vision model receives can be refused for its size. The worker never
 * decodes the pixels: it sends the file to the image downscale provider (extractors/plugins.ts ImageDownscaleProvider), then
 * checks only the output's JPEG magic bytes, its exact size, its bounded frame header and the provider's bounded result
 * record. Whether an image needs fitting is decided from its byte size and the bounded header read (`readImageHeaderSize`,
 * a complete PNG IHDR or JPEG SOF) the vision runtime already runs on every image it sends; an image whose header that reader
 * cannot size is fitted. Without a provider a deployment that parses only in VMs refuses the read (fail closed); local
 * development sends the image as it is, as before.
 */
import { randomUUID } from "node:crypto";
import { lstat, open, rm } from "node:fs/promises";

import { recordUnrecordedUsageTelemetry } from "@docslurp/shared/observability";

import { imageDownscaleProvider, type ImageDownscaleProvider, type ImageDownscaleResult } from "../extractors/plugins.js";
import type { UsageEvent } from "../models.js";
import { currentPerfContext } from "./perf-context.js";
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
/** Smallest byte budget a fit may be asked for (a model's own lower limit included). */
export const RASTER_FIT_MIN_BYTES = 64 * 1024;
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
let warnedRetiredFitMinBytes = false;
export function visionImageMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  if (env.DOCSLURP_VISION_RASTER_FIT_MIN_BYTES?.trim() && !warnedRetiredFitMinBytes) {
    warnedRetiredFitMinBytes = true;
    console.warn("[raster-fit] DOCSLURP_VISION_RASTER_FIT_MIN_BYTES is retired and ignored: set DOCSLURP_VISION_IMAGE_MAX_BYTES instead");
  }
  return readIntEnv(env, "DOCSLURP_VISION_IMAGE_MAX_BYTES", DEFAULT_VISION_IMAGE_MAX_BYTES, VISION_IMAGE_MIN_BYTES, RASTER_FIT_MAX_BYTES);
}

const HEADER_READ_BYTES = 65_536;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_HEADER_DIMENSION = 0x7fff_ffff;

/**
 * Pixel size from a complete, format-consistent header in `bytes` (a bounded prefix): a PNG's full signature and a first
 * chunk that is a 13-byte IHDR, or a JPEG whose marker segments are walked with their own lengths up to the first SOF before
 * any scan data. Anything truncated, malformed, ambiguous or of another format is unsized (null sides): never assumed small.
 */
export function strictImageHeaderSize(bytes: Buffer): { widthPx: number | null; heightPx: number | null } {
  const unsized = { widthPx: null, heightPx: null };
  const sized = (width: number, height: number) =>
    width >= 1 && height >= 1 && width <= MAX_HEADER_DIMENSION && height <= MAX_HEADER_DIMENSION ? { widthPx: width, heightPx: height } : unsized;
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return unsized;
    return sized(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) return unsized;
      const marker = bytes[offset + 1]!;
      // Fill bytes before a marker.
      if (marker === 0xff) { offset += 1; continue; }
      // Scan data, end of image, or a standalone marker (TEM, RSTn) before any frame header: no size.
      if (marker === 0xda || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x00) return unsized;
      const length = bytes.readUInt16BE(offset + 2);
      if (length < 2 || offset + 2 + length > bytes.length) return unsized;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (length < 8) return unsized;
        return sized(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
      }
      offset += 2 + length;
    }
  }
  return unsized;
}

/** Pixel size from an image's first 64 KiB (strictImageHeaderSize); null when the file cannot be opened. */
export async function readImageHeaderSize(imagePath: string): Promise<{ widthPx: number | null; heightPx: number | null } | null> {
  const file = await open(imagePath, "r").catch(() => null);
  if (!file) return null;
  try {
    const header = Buffer.alloc(HEADER_READ_BYTES);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return strictImageHeaderSize(header.subarray(0, bytesRead));
  } finally {
    await file.close().catch(() => undefined);
  }
}

/** Why an image is fitted; `cached` is a fitted copy found in storage before its reason was known again. */
export type RasterFitReason = "bytes" | "edge" | "unknown-size" | "cached";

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
 * The one place that decides a model-bound image's target (callers: the PDF cache's raster-upload fit, the vision runtime's
 * send guard, and any renderer that emits the target directly). `triggerLongEdgePx` and `maxBytes` decide whether an image
 * must be fitted (the hard cap, `DOCSLURP_VISION_RASTER_MAX_LONG_EDGE` and `DOCSLURP_VISION_IMAGE_MAX_BYTES`); a fitted image
 * is a `jpeg` at `targetLongEdgePx`, the caller's (a model profile's) smaller edge when set. A caller's smaller edge never
 * triggers a fit on its own: the model downscales an image within the hard cap itself, so no VM job is added for it.
 */
export interface ModelImageTarget {
  triggerLongEdgePx: number;
  targetLongEdgePx: number;
  maxBytes: number;
  encoding: "jpeg";
  /**
   * The smallest long edge a model-bound page render is lowered to when it comes out over `maxBytes` (renderSelectedPages
   * `byteBudget`): below it the page is refused rather than read at a size too small for its text.
   */
  minLongEdgePx: number;
}

/** The floor a model-bound render over the byte budget is re-rendered down to (ModelImageTarget.minLongEdgePx). */
export const MODEL_IMAGE_MIN_LONG_EDGE_PX = 1024;

/**
 * The long edge to re-render a page at after a render at `edge` came out at `bytes`, over `maxBytes`: the edge scaled by
 * sqrt(maxBytes / bytes) (bytes grow with the pixel area) with a 10% margin, so one more render usually fits. Null when that
 * edge would fall below `minLongEdgePx`: the page cannot fit at a size worth reading.
 */
export function budgetedLongEdge(edge: number, bytes: number, maxBytes: number, minLongEdgePx: number = MODEL_IMAGE_MIN_LONG_EDGE_PX): number | null {
  if (!(Number.isInteger(edge) && edge >= 1 && bytes > maxBytes && maxBytes > 0)) return null;
  const next = Math.min(edge - 1, Math.floor(edge * Math.sqrt(maxBytes / bytes) * 0.9));
  return next >= minLongEdgePx ? next : edge > minLongEdgePx ? minLongEdgePx : null;
}

export function modelImageTarget(callerLongEdgePx?: number, env: NodeJS.ProcessEnv = process.env): ModelImageTarget {
  const triggerLongEdgePx = rasterUploadLongEdge(undefined, env);
  const targetLongEdgePx = callerLongEdgePx === undefined ? triggerLongEdgePx : Math.min(triggerLongEdgePx, rasterUploadLongEdge(callerLongEdgePx, env));
  return { triggerLongEdgePx, targetLongEdgePx, maxBytes: visionImageMaxBytes(env), encoding: "jpeg", minLongEdgePx: Math.min(MODEL_IMAGE_MIN_LONG_EDGE_PX, targetLongEdgePx) };
}

/**
 * A fit's VM spend when the caller has no ledger of its own: the enclosing stage's usage ledger (tools/runner.ts
 * recordRemoteUsage), which logs and counts any event outside a stage context instead of dropping it silently.
 */
export function recordRasterFitUsage(documentId: string | undefined, event: UsageEvent): void {
  const document = documentId ?? currentPerfContext()?.documentId;
  recordRemoteUsage({ ...event, metadata: { ...event.metadata, ...(document ? { documentId: document } : {}), operation: "image-downscale" } });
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
    intIn(record.sourceWidth, 1, 65_535) && intIn(record.sourceHeight, 1, 65_535) && intIn(record.bytes, 1, Math.min(maxBytes, RASTER_FIT_MAX_BYTES));
  if (!valid) throw new RasterFitRefusedError("Image downscale provider returned an invalid result", "invalid-result");
  const value = record as unknown as ImageDownscaleResult;
  if (Math.max(value.width, value.height) > maxLongEdgePx) throw new RasterFitRefusedError("Image downscale output exceeds the requested edge", "invalid-result");
  if (value.bytes !== fileBytes) throw new RasterFitRefusedError("Image downscale result does not match its output", "invalid-result");
  return { mimeType: "image/jpeg", width: value.width, height: value.height, sourceWidth: value.sourceWidth, sourceHeight: value.sourceHeight, bytes: value.bytes };
}

/**
 * The output file: a regular file within the exact byte budget whose first bytes are the JPEG SOI marker and whose bounded
 * header (strictImageHeaderSize, never a decode) gives the pixel size the provider's record claims.
 */
async function checkOutputFile(output: string, maxBytes: number): Promise<{ bytes: number; widthPx: number; heightPx: number }> {
  const info = await lstat(output).catch(() => null);
  if (!info?.isFile() || info.size < JPEG_MAGIC.length || info.size > maxBytes) {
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
  const size = await readImageHeaderSize(output);
  if (!size?.widthPx || !size.heightPx) throw new RasterFitRefusedError("Image downscale output has no readable JPEG frame header", "invalid-output");
  return { bytes: info.size, widthPx: size.widthPx, heightPx: size.heightPx };
}

/** A usage receipt anywhere on an error or its causes (a provider may wrap the VM's error). */
function usageOnError(error: unknown): UsageEvent | undefined {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
    const usage = (current as { usage?: UsageEvent }).usage;
    if (usage && typeof usage === "object" && typeof usage.metric === "string") return usage;
  }
  return undefined;
}

/**
 * Fits in flight in this process, at most `DOCSLURP_IMAGE_FIT_CONCURRENCY` (1 to 64, default 4); the rest wait in order. A
 * released permit is handed straight to the oldest waiter (the count never drops in between, so a new arrival cannot take it),
 * and a waiter cancelled after the handoff passes the permit on before it can dispatch.
 */
let fitsRunning = 0;
const fitQueue: Array<{ grant: () => void }> = [];
function imageFitConcurrency(env: NodeJS.ProcessEnv): number {
  return readIntEnv(env, "DOCSLURP_IMAGE_FIT_CONCURRENCY", 4, 1, 64);
}
const abortReason = (signal: AbortSignal) => signal.reason instanceof Error ? signal.reason : new Error("aborted");
async function acquireFitSlot(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<() => void> {
  signal?.throwIfAborted();
  if (fitQueue.length === 0 && fitsRunning < imageFitConcurrency(env)) {
    fitsRunning += 1;
  } else {
    // Resolves holding a permit the releaser handed over (fitsRunning already counts it).
    await new Promise<void>((resolve, reject) => {
      const waiter = { grant: () => { signal?.removeEventListener("abort", onAbort); resolve(); } };
      const onAbort = () => {
        const index = fitQueue.indexOf(waiter);
        if (index < 0) return;
        fitQueue.splice(index, 1);
        reject(abortReason(signal!));
      };
      fitQueue.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = fitQueue.shift();
    if (next) next.grant();
    else fitsRunning -= 1;
  };
  // Cancelled between the handoff and this continuation: the permit moves on, and nothing is dispatched.
  if (signal?.aborted) {
    release();
    throw abortReason(signal);
  }
  return release;
}

/** Test hook: take a permit from the fit gate directly. */
export const acquireRasterFitSlotForTest = acquireFitSlot;

/** Test hook: the fit gate's permits in use and waiters. */
export function rasterFitGateForTest(): { running: number; waiting: number } {
  return { running: fitsRunning, waiting: fitQueue.length };
}

/**
 * The downscale provider a fit would use, checked before any work on the source (hashing, a cache, a VM): null in local
 * development with no provider (the caller sends the image as it is); RasterFitUnavailableError without one where only VMs
 * parse; a RasterFitRefusedError for a source over the provider's byte limit.
 */
export function rasterFitPreflight(sourceBytes: number, env: NodeJS.ProcessEnv = process.env): ImageDownscaleProvider | null {
  const provider = imageDownscaleProvider();
  if (!provider) {
    if (vmOnlyParsing(env)) {
      console.error("[raster-fit] ALERT no image downscale provider: refusing the large upload instead of decoding it on the host");
      throw new RasterFitUnavailableError();
    }
    console.warn(`[raster-fit] no image downscale provider (development): sending the ${sourceBytes}-byte upload as it is`);
    return null;
  }
  if (sourceBytes > provider.maxSourceBytes) {
    throw new RasterFitRefusedError(`Image upload of ${sourceBytes} bytes exceeds the downscale limit of ${provider.maxSourceBytes}`, "too-large");
  }
  return provider;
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
  if (!(Number.isInteger(args.maxLongEdgePx) && args.maxLongEdgePx >= 256 && args.maxLongEdgePx <= 4_000)) {
    throw new Error("maxLongEdgePx must be an integer from 256 to 4000");
  }
  const maxBytes = args.maxBytes ?? visionImageMaxBytes(args.env ?? process.env);
  if (!(Number.isInteger(maxBytes) && maxBytes >= RASTER_FIT_MIN_BYTES && maxBytes <= RASTER_FIT_MAX_BYTES)) {
    throw new Error(`maxBytes must be an integer from ${RASTER_FIT_MIN_BYTES} to ${RASTER_FIT_MAX_BYTES}`);
  }
  const provider = rasterFitPreflight(args.sourceBytes, args.env ?? process.env);
  if (!provider) return null;
  const release = await acquireFitSlot(args.env ?? process.env, args.signal);
  const started = performance.now();
  // Exactly one ledger event per dispatch: the provider's receipt, else a conservative estimate (unreceiptedFitUsage).
  let recorded = false;
  const attemptId = randomUUID();
  try {
    const { result, usage } = await provider.downscale(args.input, args.output, { maxLongEdgePx: args.maxLongEdgePx, maxBytes }, args.signal);
    recorded = true;
    if (usage) recordUsage(usage);
    else recordUsage(unreceiptedFitUsage(provider, "missing-receipt", attemptId));
    const output = await checkOutputFile(args.output, maxBytes);
    const fitted = validateRasterFitResult(result, args.maxLongEdgePx, output.bytes, maxBytes);
    if (fitted.width !== output.widthPx || fitted.height !== output.heightPx) {
      throw new RasterFitRefusedError("Image downscale output's frame header does not match its result record", "invalid-output");
    }
    return { result: fitted, elapsedMs: Math.round(performance.now() - started) };
  } catch (error) {
    // A failed, refused or cancelled VM run may still have spent compute: recorded once, from the receipt on the error (or
    // its causes); without one, the unknown spend is logged and counted at the provider's conservative cost.
    if (!recorded) {
      const usage = usageOnError(error);
      recordUsage(usage ?? unreceiptedFitUsage(provider, args.signal?.aborted ? "cancelled" : "error-without-receipt", attemptId));
    }
    await rm(args.output, { force: true });
    throw error;
  } finally {
    release();
  }
}

/**
 * A dispatch whose provider sent no receipt: its spend is unknown, so it is logged loudly, counted in telemetry, and written to
 * the caller's scoped usage ledger as one conservative event at the provider's cost bound, marked estimated and unreceipted
 * (with the attempt's id, so a late receipt can be reconciled to it instead of charged again).
 */
function unreceiptedFitUsage(provider: Pick<ImageDownscaleProvider, "id" | "maxCostCents">, reason: string, attemptId: string): UsageEvent {
  const costCents = Number(provider.maxCostCents) || 0;
  console.error(`[usage-unrecorded] provider=${provider.id} metric=image-downscale reason=${reason} bound_cents=${costCents} attempt=${attemptId}: ` +
    "the downscale VM's spend has no receipt; ledgered as an estimate");
  recordUnrecordedUsageTelemetry({ provider: provider.id, model: "image-downscale", metric: "image-downscale", costCents, reason });
  return {
    provider: provider.id, model: "image-downscale", metric: "image-downscale", amount: 1, unit: "job", costCents,
    metadata: { estimated: true, unreceipted: true, reason, attemptId },
  };
}
