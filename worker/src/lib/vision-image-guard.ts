/**
 * The last line before an image leaves for a hosted model (tools/vision-runtime.ts): no image over the byte budget or the long
 * edge, or one whose header cannot be sized, is ever sent as it is. It is fitted in the image downscale provider's VM
 * (lib/raster-fit.ts; the worker never decodes it), or, when that is impossible (no provider where only VMs parse, or the VM
 * refuses the input), refused with `VisionImageTooLargeError`, a model refusal (isVisionModelRefusal) that degrades the page:
 * it keeps its own text instead of a provider's 413 or 400. Images the pipeline already bounded (renderSelectedPages) pass
 * with a stat and the bounded header read the runtime already runs on every image it sends.
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  fitRasterUpload,
  isRasterFitRefusal,
  rasterFitReason,
  RasterFitUnavailableError,
  readImageHeaderSize,
  VISION_IMAGE_MIN_BYTES,
} from "./raster-fit.js";
import { VisionRequestStatusError } from "../tools/vision-stream.js";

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
    try {
      const fitted = await fitRasterUpload({
        input: image.imagePath, output, sourceBytes: info.size, maxLongEdgePx: edge, maxBytes: bounds.maxBytes,
        ...(signal ? { signal } : {}),
      });
      // Local development with no provider: sent as it is (fitRasterUpload logged it).
      if (!fitted) return image;
      console.warn(`[vision-image-guard] fitted reason=${reason} source_bytes=${info.size} ` +
        `source=${size?.widthPx ?? "?"}x${size?.heightPx ?? "?"} output=${fitted.result.width}x${fitted.result.height} ` +
        `output_bytes=${fitted.result.bytes} edge=${edge} max_bytes=${bounds.maxBytes} elapsed_ms=${fitted.elapsedMs}`);
      return { imagePath: output, mimeType: "image/jpeg" };
    } catch (error) {
      if (error instanceof RasterFitUnavailableError || isRasterFitRefusal(error)) {
        console.error(`[vision-image-guard] refused reason=${reason} source_bytes=${info.size}: ${error instanceof Error ? error.name : "error"}; nothing sent`);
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

/**
 * One model's image bounds: the global bounds (`DOCSLURP_VISION_IMAGE_MAX_BYTES`, the hard long edge), lowered by the model's
 * own limits (VisionModelProfile.imageLimits), never raised; fitted to the smaller of the model's recommended edge and its
 * request profile's edge, when either is set.
 */
export function modelImageBounds(
  global: { maxBytes: number; maxLongEdgePx: number },
  limits: { maxBytes?: number; maxLongEdgePx?: number; recommendedLongEdgePx?: number } | undefined,
  requestProfileEdgePx?: number,
): VisionImageBounds {
  const bounded = (value: number | undefined, min: number, max: number) =>
    value !== undefined && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : max;
  const maxLongEdgePx = bounded(limits?.maxLongEdgePx, 256, global.maxLongEdgePx);
  const targets = [limits?.recommendedLongEdgePx, requestProfileEdgePx].filter((edge): edge is number => edge !== undefined && Number.isFinite(edge));
  return {
    maxLongEdgePx,
    maxBytes: bounded(limits?.maxBytes, VISION_IMAGE_MIN_BYTES, global.maxBytes),
    ...(targets.length > 0 ? { targetLongEdgePx: bounded(Math.min(...targets), 256, maxLongEdgePx) } : {}),
  };
}

/** A provider refused the request for the image's size: a 413, a 400 (retried only when a smaller image differs), or the text. */
export function isImageSizeRejection(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
    if (current instanceof VisionRequestStatusError && (current.status === 413 || current.status === 400)) return true;
    const message = (current as { message?: unknown }).message;
    if (typeof message === "string" && /(image|payload|request entity|file)[^.]{0,40}too large|image[^.]{0,60}exceeds/i.test(message)) return true;
  }
  return false;
}

/** The bounds of the one retry after a size refusal: two thirds of the edge (at most 2048) and half the budget (at least 1 MiB). */
export function smallerImageBounds(bounds: VisionImageBounds): VisionImageBounds {
  const edge = Math.min(bounds.maxLongEdgePx, bounds.targetLongEdgePx ?? bounds.maxLongEdgePx);
  return {
    maxLongEdgePx: Math.max(256, Math.min(VISION_IMAGE_RETRY_MAX_EDGE_PX, Math.floor((edge * 2) / 3))),
    maxBytes: Math.max(VISION_IMAGE_MIN_BYTES, Math.floor(bounds.maxBytes / 2)),
  };
}
