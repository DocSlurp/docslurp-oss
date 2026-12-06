/**
 * The raster ruling probe (raster-ruling-guest.ts) for a page image the worker already holds: run in the parser VM.
 *
 * The page image is customer pixels, so it is decoded only by the VM guest (`scripts/raster-ruling.mjs`, sharp, in the
 * service profile). The host passes the image file as a read-only input and gets back a small JSON result: line counts, a
 * score and a few normalized boxes. It never decodes the image and validates every field it keeps (bounded integers only).
 * Outside the service profile (development) the same guest code runs in-process.
 *
 * Fail closed: an unavailable VM, a failed decode or an invalid result throws, and the caller treats the page as having no
 * ruling evidence (lib/table-escalation.ts: such a page never escalates on the probe's word).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { readGuestResultText } from "../lib/guest-result.js";
import { vmOnlyParsing } from "../lib/vm-only-parsing.js";
import { GUEST_NODE_FLAGS } from "../sandbox/guest-node-flags.js";
import type { CommandRunner } from "../tools/runner.js";
import { resolveScriptsDir } from "../tools/scripts-dir.js";
import {
  rasterRuling,
  rasterRulingSize,
  RASTER_RULING_MAX_BOXES,
  RASTER_RULING_MAX_LINES,
  RASTER_RULING_MAX_PIXELS,
  RASTER_RULING_MAX_RESULT_BYTES,
  type RasterRulingBox,
  type RasterRulingResult,
} from "./raster-ruling-guest.js";

export type { RasterRulingBox, RasterRulingResult } from "./raster-ruling-guest.js";

class InvalidResult extends Error {}
const isInt = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

function intField(value: Record<string, unknown>, key: string, min: number, max: number): number {
  const n = value[key];
  if (!isInt(n, min, max)) throw new InvalidResult(`raster ruling ${key}`);
  return n;
}

/** A guest result checked field by field; only the known integer fields are kept. */
export function validRasterRuling(value: unknown): RasterRulingResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidResult("raster ruling");
  const v = value as Record<string, unknown>;
  const boxesIn = v.boxes;
  if (!Array.isArray(boxesIn) || boxesIn.length > RASTER_RULING_MAX_BOXES) throw new InvalidResult("raster ruling boxes");
  const boxes: RasterRulingBox[] = boxesIn.map((box) => {
    if (!box || typeof box !== "object" || Array.isArray(box)) throw new InvalidResult("raster ruling box");
    const b = box as Record<string, unknown>;
    const out = {
      x0: intField(b, "x0", 0, 1000), y0: intField(b, "y0", 0, 1000), x1: intField(b, "x1", 0, 1000), y1: intField(b, "y1", 0, 1000),
      horizontal: intField(b, "horizontal", 0, RASTER_RULING_MAX_LINES), vertical: intField(b, "vertical", 0, RASTER_RULING_MAX_LINES),
      crossings: intField(b, "crossings", 0, RASTER_RULING_MAX_LINES * RASTER_RULING_MAX_LINES),
    };
    if (out.x1 < out.x0 || out.y1 < out.y0) throw new InvalidResult("raster ruling box order");
    return out;
  });
  const width = intField(v, "width", 1, RASTER_RULING_MAX_PIXELS);
  const height = intField(v, "height", 1, RASTER_RULING_MAX_PIXELS);
  if (width * height > RASTER_RULING_MAX_PIXELS) throw new InvalidResult("raster ruling size");
  const grids = intField(v, "grids", 0, RASTER_RULING_MAX_LINES);
  if (grids < boxes.length) throw new InvalidResult("raster ruling grids");
  return {
    width, height,
    horizontal: intField(v, "horizontal", 0, RASTER_RULING_MAX_LINES),
    vertical: intField(v, "vertical", 0, RASTER_RULING_MAX_LINES),
    grids,
    score: intField(v, "score", 0, 1000),
    boxes,
  };
}

/**
 * The ruling probe of one page image (PNG, JPEG or WebP on disk). Throws when the probe is unavailable or its result is
 * invalid. `cpuMs` is the guest's own probe CPU time (0 in development); `vmMs` the host's wall time for the call.
 */
export async function readRasterRuling(
  imagePath: string,
  runner: Pick<CommandRunner, "run"> | null | undefined,
  options: { signal?: AbortSignal; vmOnly?: boolean } = {},
): Promise<{ ruling: RasterRulingResult; vmMs: number }> {
  options.signal?.throwIfAborted();
  const started = Date.now();
  const vmOnly = options.vmOnly ?? vmOnlyParsing();
  if (!vmOnly) {
    // Development only: the same decode and probe in-process.
    const { default: sharp } = await import("sharp");
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(imagePath);
    const meta = await sharp(bytes, { limitInputPixels: 40_000_000 }).metadata();
    if (!meta.width || !meta.height) throw new Error("unsized image");
    const size = rasterRulingSize(meta.width, meta.height);
    const { data, info } = await sharp(bytes, { limitInputPixels: 40_000_000 }).greyscale().resize(size.width, size.height, { fit: "fill" }).raw()
      .toBuffer({ resolveWithObject: true });
    const ruling = rasterRuling(new Uint8Array(data.buffer, data.byteOffset, info.width * info.height), info.width, info.height);
    return { ruling: validRasterRuling(ruling), vmMs: Date.now() - started };
  }
  if (!runner) throw new Error("parser VM unavailable");
  const dir = await mkdtemp(path.join(tmpdir(), "docslurp-raster-ruling-"));
  try {
    const output = path.join(dir, "ruling.json");
    await runner.run({
      binary: "node",
      args: [...GUEST_NODE_FLAGS, path.join(resolveScriptsDir(), "raster-ruling.mjs"), output, imagePath],
      available: true,
      readOnlyInputs: true,
      timeoutMs: 30_000,
      maxOutputBytes: RASTER_RULING_MAX_RESULT_BYTES,
    }, options.signal);
    options.signal?.throwIfAborted();
    const parsed = JSON.parse(await readGuestResultText(output, RASTER_RULING_MAX_RESULT_BYTES, () => new Error("raster ruling result exceeds limit"))) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 1) throw new InvalidResult("raster ruling result");
    if (parsed[0] === null) throw new Error("raster ruling unreadable");
    return { ruling: validRasterRuling(parsed[0]), vmMs: Date.now() - started };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
