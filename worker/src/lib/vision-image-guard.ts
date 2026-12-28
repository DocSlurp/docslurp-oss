/**
 * The last line before an image leaves for a hosted model (tools/vision-runtime.ts): no image over the byte budget or the long
 * edge, or one whose header cannot be sized, is ever sent as it is. It is fitted in the image downscale provider's VM
 * (lib/raster-fit.ts; the worker never decodes it), or, when that is impossible (no provider where only VMs parse, or the VM
 * refuses the input), refused with `VisionImageTooLargeError`, a model refusal (isVisionModelRefusal) that degrades the page:
 * it keeps its own text instead of a provider's 413 or 400. Images the pipeline already bounded (renderSelectedPages) pass
 * with a stat and the bounded header read the runtime already runs on every image it sends. A fit is reused by later calls in
 * this process for the same organization, content and bounds (a page's read, region and table calls, a task retry), and
 * concurrent calls share one VM job.
 */
import { formatLogError } from "@docslurp/shared/error-details";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  fitRasterUpload,
  isRasterFitRefusal,
  rasterFitPreflight,
  rasterFitReason,
  RASTER_FIT_MIN_BYTES,
  RasterFitUnavailableError,
  readImageHeaderSize,
} from "./raster-fit.js";
import { currentPerfContext } from "./perf-context.js";
import { findVisionBilledUsage, isImageSizeRefusalBody, VisionRequestStatusError } from "../tools/vision-stream.js";

/** Long edge of the one smaller retry after a provider refuses an image for its size. */
export const VISION_IMAGE_RETRY_MAX_EDGE_PX = 2_048;

/** An image the guard could not bound: nothing was sent, and the page degrades (a model refusal, isVisionModelRefusal). */
export class VisionImageTooLargeError extends Error {
  constructor(readonly reason: string, options?: { cause?: unknown }) {
    super(`image is over the model image limits (${reason}) and could not be fitted; refusing to send`, options);
    this.name = "VisionImageTooLargeError";
  }
}

/**
 * `maxLongEdgePx` and `maxBytes` decide whether an image is fitted; a fitted image is fitted to `targetLongEdgePx` (a model
 * profile's smaller edge) when set, else to `maxLongEdgePx`.
 */
export interface VisionImageBounds {
  maxLongEdgePx: number;
  maxBytes: number;
  targetLongEdgePx?: number;
}

export interface VisionImage {
  imagePath: string;
  mimeType?: string;
}

/** Fitted images kept in this process for reuse across vision calls (each up to the byte budget, so at most ~200 MB). */
const SHARED_FITS_MAX = 64;
let sharedFitDir: Promise<string> | null = null;
let sharedFitGeneration = 0;

/** A settled fit: removed only once it is evicted and no borrower still holds it. */
interface SettledFit { file: string; pins: number; evicted: boolean }
/** A borrower of an in-flight fit; pinned (holding `entry`) from the moment the fit settles. */
interface FitBorrower { entry?: SettledFit }
/**
 * One VM job shared by every borrower waiting for it. It runs under its own signal: one borrower's cancellation detaches
 * only that borrower, and the job is cancelled when the last one leaves.
 */
interface InflightFit { promise: Promise<SettledFit | null>; borrowers: Set<FitBorrower>; controller: AbortController }

const settledFits = new Map<string, SettledFit>();
const inflightFits = new Map<string, InflightFit>();

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function unpin(entry: SettledFit): void {
  entry.pins -= 1;
  if (entry.evicted && entry.pins <= 0) void rm(entry.file, { force: true }).catch(() => undefined);
}

function settle(key: string, file: string, borrowers: Set<FitBorrower>): SettledFit {
  // Pinned for every borrower still waiting, before any of them resumes: an eviction in between cannot remove it.
  const entry: SettledFit = { file, pins: borrowers.size, evicted: false };
  for (const borrower of borrowers) borrower.entry = entry;
  const previous = settledFits.get(key);
  if (previous) evict(key, previous);
  settledFits.set(key, entry);
  while (settledFits.size > SHARED_FITS_MAX) {
    const [oldestKey, oldest] = settledFits.entries().next().value!;
    evict(oldestKey, oldest);
  }
  return entry;
}

function evict(key: string, entry: SettledFit): void {
  if (settledFits.get(key) === entry) settledFits.delete(key);
  entry.evicted = true;
  if (entry.pins <= 0) void rm(entry.file, { force: true }).catch(() => undefined);
}

/** A file borrowed from the shared fits: copy it, then `release` it (once). */
interface BorrowedFit { file: string; release: () => void }

/**
 * One fit per organization, content and bounds in this process: concurrent and later calls share its output, each copying
 * it into its own directory while it is pinned (an eviction never removes a file a borrower still holds). Every fit writes
 * its own file (a generation number in the name), so an old entry's removal never touches a newer one. The organization
 * (else the document) is part of the key, so one organization's fit is never served to another.
 */
async function borrowSharedFit(
  key: string,
  run: (output: string, signal: AbortSignal) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<BorrowedFit | null> {
  signal?.throwIfAborted();
  const hit = settledFits.get(key);
  if (hit) {
    // Most recently used last.
    settledFits.delete(key);
    settledFits.set(key, hit);
    hit.pins += 1;
    return { file: hit.file, release: once(() => unpin(hit)) };
  }
  let job = inflightFits.get(key);
  if (!job) {
    const controller = new AbortController();
    const borrowers = new Set<FitBorrower>();
    const created: InflightFit = {
      borrowers,
      controller,
      promise: (async () => {
        sharedFitDir ??= mkdtemp(path.join(tmpdir(), "docslurp-vision-fits-"));
        const output = path.join(await sharedFitDir, `${key}-${++sharedFitGeneration}.jpg`);
        if (!(await run(output, controller.signal))) return null;
        // Every borrower left while the VM ran: nothing to keep it for.
        if (controller.signal.aborted) {
          await rm(output, { force: true }).catch(() => undefined);
          throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error("aborted");
        }
        return settle(key, output, borrowers);
      })(),
    };
    created.promise.then(() => undefined, () => undefined).finally(() => { if (inflightFits.get(key) === created) inflightFits.delete(key); });
    inflightFits.set(key, created);
    job = created;
  }
  const borrower: FitBorrower = {};
  const current = job;
  current.borrowers.add(borrower);
  const leave = () => {
    current.borrowers.delete(borrower);
    if (current.borrowers.size === 0 && !borrower.entry) {
      // The last borrower left before the fit settled: a newcomer starts its own job, and this one is cancelled.
      if (inflightFits.get(key) === current) inflightFits.delete(key);
      current.controller.abort(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    }
  };
  let entry: SettledFit | null;
  try {
    entry = await raceAbort(current.promise, signal);
  } catch (error) {
    leave();
    if (borrower.entry) unpin(borrower.entry);
    throw error;
  }
  if (!entry) return null;
  return { file: entry.file, release: once(() => unpin(entry)) };
}

function once(fn: () => void): () => void {
  let done = false;
  return () => { if (!done) { done = true; fn(); } };
}

/** `promise`, or the signal's abort reason as soon as it aborts (the promise itself runs on). */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/** Test hook: forget this process's shared fits. */
export async function resetSharedVisionImageFitsForTest(): Promise<void> {
  settledFits.clear();
  inflightFits.clear();
  const dir = sharedFitDir;
  sharedFitDir = null;
  if (dir) await rm(await dir.catch(() => ""), { recursive: true, force: true }).catch(() => undefined);
}

/** Test hook: the shared fit cache's settled files and in-flight jobs. */
export function sharedVisionImageFitsForTest(): { settled: Array<{ file: string; pins: number }>; inflight: number } {
  return { settled: [...settledFits.values()].map(({ file, pins }) => ({ file, pins })), inflight: inflightFits.size };
}

/**
 * The fitted copies of one vision call's image, by source, edge and budget, so the ladder's routes reuse one VM fit; removed
 * when the call ends (`dispose`).
 */
export class VisionImageFits {
  private dir: Promise<string> | null = null;
  private readonly fits = new Map<string, Promise<VisionImage>>();
  private count = 0;

  /** `image` bounded to `maxLongEdgePx` and `maxBytes`: itself when within them, else its fitted JPEG (see the module doc). */
  bound(image: VisionImage, bounds: VisionImageBounds, signal?: AbortSignal): Promise<VisionImage> {
    const key = `${image.imagePath}\u0000${bounds.maxLongEdgePx}\u0000${bounds.maxBytes}\u0000${bounds.targetLongEdgePx ?? ""}`;
    let fit = this.fits.get(key);
    if (!fit) {
      fit = this.fit(image, bounds, signal);
      this.fits.set(key, fit);
      // A failed fit is not memoized: an infrastructure error may succeed on the page task's retry.
      fit.catch(() => this.fits.delete(key));
    }
    return fit;
  }

  private async fit(image: VisionImage, bounds: VisionImageBounds, signal?: AbortSignal): Promise<VisionImage> {
    const info = await stat(image.imagePath).catch(() => null);
    // A missing file fails at the send with its own error, as before.
    if (!info?.isFile()) return image;
    const size = info.size > bounds.maxBytes ? null : await readImageHeaderSize(image.imagePath);
    const reason = rasterFitReason({ bytes: info.size, size, maxBytes: bounds.maxBytes, maxLongEdgePx: bounds.maxLongEdgePx });
    if (!reason) return image;
    this.dir ??= mkdtemp(path.join(tmpdir(), "docslurp-vision-fit-"));
    const output = path.join(await this.dir, `fit-${++this.count}.jpg`);
    const edge = Math.min(bounds.maxLongEdgePx, bounds.targetLongEdgePx ?? bounds.maxLongEdgePx);
    let elapsedMs = 0;
    let fittedSize = "";
    try {
      // Provider and source size first: no hashing, cache entry or VM job for an image no fit can take.
      if (!rasterFitPreflight(info.size)) return image;
      const runFit = async (target: string, fitSignal?: AbortSignal) => {
        const fitted = await fitRasterUpload({
          input: image.imagePath, output: target, sourceBytes: info.size, maxLongEdgePx: edge, maxBytes: bounds.maxBytes,
          ...(fitSignal ? { signal: fitSignal } : {}),
        });
        if (!fitted) return false;
        elapsedMs = fitted.elapsedMs;
        fittedSize = `${fitted.result.width}x${fitted.result.height} output_bytes=${fitted.result.bytes}`;
        return true;
      };
      const context = currentPerfContext();
      const scope = context?.orgId ?? context?.documentId;
      if (!scope) {
        // No organization or document to scope a shared entry by: this call's own fit, never a content-keyed shared one.
        if (!(await runFit(output, signal))) return image;
      } else {
        const key = createHash("sha256").update(`${scope}\u0000${await sha256File(image.imagePath)}\u0000${edge}\u0000${bounds.maxBytes}`).digest("hex");
        const shared = await borrowSharedFit(key, runFit, signal);
        // Local development with no provider: sent as it is (fitRasterUpload logged it).
        if (!shared) return image;
        try {
          await copyFile(shared.file, output);
        } finally {
          shared.release();
        }
      }
      // Re-checked as sent: within the exact byte budget and the edge, by its own bounded header.
      const sent = await stat(output);
      const header = await readImageHeaderSize(output);
      if (rasterFitReason({ bytes: sent.size, size: header, maxBytes: bounds.maxBytes, maxLongEdgePx: edge }) !== null) {
        throw new VisionImageTooLargeError("fitted output outside its bounds");
      }
      console.warn(`[vision-image-guard] fitted reason=${reason} source_bytes=${info.size} ` +
        `source=${size?.widthPx ?? "?"}x${size?.heightPx ?? "?"} output=${fittedSize || "reused"} ` +
        `edge=${edge} max_bytes=${bounds.maxBytes} elapsed_ms=${elapsedMs}`);
      return { imagePath: output, mimeType: "image/jpeg" };
    } catch (error) {
      if (error instanceof VisionImageTooLargeError) throw error;
      if (error instanceof RasterFitUnavailableError || isRasterFitRefusal(error)) {
        console.error(`[vision-image-guard] refused reason=${reason} source_bytes=${info.size}: ${formatLogError(error)}; nothing sent`);
        throw new VisionImageTooLargeError(reason, { cause: error });
      }
      throw error;
    }
  }

  async dispose(): Promise<void> {
    const dir = this.dir;
    this.dir = null;
    this.fits.clear();
    if (dir) await rm(await dir.catch(() => ""), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A model's image limit below what a fit can produce (lib/raster-fit.ts): refused loudly, never sent over it. */
export class UnsupportedModelImageLimitsError extends Error {
  constructor(detail: string) {
    super(`model image limits are below what a fit can produce (${detail})`);
    this.name = "UnsupportedModelImageLimitsError";
  }
}

/**
 * One model's image bounds: the global bounds (`DOCSLURP_VISION_IMAGE_MAX_BYTES`, the hard long edge), lowered by the model's
 * own limits (VisionModelProfile.imageLimits), never raised; fitted to the smaller of the model's recommended edge and its
 * request profile's edge, when either is set. A model limit below what a fit can meet (64 KiB, a 256 px edge) throws
 * UnsupportedModelImageLimitsError rather than being raised to it.
 */
export function modelImageBounds(
  global: { maxBytes: number; maxLongEdgePx: number },
  limits: { maxBytes?: number; maxLongEdgePx?: number; recommendedLongEdgePx?: number } | undefined,
  requestProfileEdgePx?: number,
): VisionImageBounds {
  const hard = (value: number | undefined, min: number, max: number, name: string) => {
    if (value === undefined || !Number.isFinite(value)) return max;
    const floored = Math.floor(value);
    if (floored < min) throw new UnsupportedModelImageLimitsError(`${name}=${value}, at least ${min}`);
    return Math.min(max, floored);
  };
  const maxLongEdgePx = hard(limits?.maxLongEdgePx, 256, global.maxLongEdgePx, "maxLongEdgePx");
  const targets = [limits?.recommendedLongEdgePx, requestProfileEdgePx].filter((edge): edge is number => edge !== undefined && Number.isFinite(edge));
  return {
    maxLongEdgePx,
    maxBytes: hard(limits?.maxBytes, RASTER_FIT_MIN_BYTES, global.maxBytes, "maxBytes"),
    ...(targets.length > 0 ? { targetLongEdgePx: Math.min(maxLongEdgePx, Math.max(256, Math.floor(Math.min(...targets)))) } : {}),
  };
}

/**
 * A provider refused the request for the image's size, and was not billed for it: a 413, a 400 whose body names the image's
 * size (VisionRequestStatusError.imageSizeRefusal), or an error whose message names the image's size (isImageSizeRefusalBody). A generic 400, or any refusal that
 * carries billed usage, is not one: retrying it would resend for nothing or lose the billed error.
 */
export function isImageSizeRejection(error: unknown): boolean {
  if (findVisionBilledUsage(error)) return false;
  for (let current = error, depth = 0; current && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
    if (current instanceof VisionRequestStatusError) return current.imageSizeRefusal;
    const message = (current as { message?: unknown }).message;
    // The same narrow image-size phrases as an error body: generic "too large" or other image errors are not size refusals.
    if (typeof message === "string" && isImageSizeRefusalBody(message)) return true;
  }
  return false;
}

/** The bounds of the one retry after a size refusal: two thirds of the edge (at most 2048) and half the budget (at least 64 KiB). */
export function smallerImageBounds(bounds: VisionImageBounds): VisionImageBounds {
  const edge = Math.min(bounds.maxLongEdgePx, bounds.targetLongEdgePx ?? bounds.maxLongEdgePx);
  return {
    maxLongEdgePx: Math.max(256, Math.min(VISION_IMAGE_RETRY_MAX_EDGE_PX, Math.floor((edge * 2) / 3))),
    maxBytes: Math.max(RASTER_FIT_MIN_BYTES, Math.floor(bounds.maxBytes / 2)),
  };
}
