import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

const decoder = vi.hoisted(() => ({ hostDecodes: 0 }));
// The host must never decode a page image in the service profile: any sharp use there fails the test.
vi.mock("sharp", () => ({ default: vi.fn(() => { decoder.hostDecodes += 1; throw new Error("host image decoder invoked"); }) }));

import { rasterRuling, rasterRulingSize, RASTER_RULING_MAX_PIXELS } from "./raster-ruling-guest.js";
import { readRasterRuling, validRasterRuling } from "./raster-ruling-vm.js";
import { GUEST_NODE_FLAGS } from "../sandbox/guest-node-flags.js";

const W = 1200, H = 1600;
const blank = () => new Uint8Array(W * H).fill(250);

function hline(img: Uint8Array, y: number, x0: number, x1: number, thick = 2, slope = 0) {
  for (let x = x0; x <= x1; x += 1) for (let t = 0; t < thick; t += 1) {
    const yy = Math.round(y + (x - x0) * slope) + t;
    if (yy >= 0 && yy < H) img[yy * W + x] = 20;
  }
}
function vline(img: Uint8Array, x: number, y0: number, y1: number, thick = 2, slope = 0) {
  for (let y = y0; y <= y1; y += 1) for (let t = 0; t < thick; t += 1) {
    const xx = Math.round(x - (y - y0) * slope) + t;
    if (xx >= 0 && xx < W) img[y * W + xx] = 20;
  }
}
/** Glyph-sized dark blocks in rows, like a page of text. */
function text(img: Uint8Array, y0: number, y1: number) {
  for (let y = y0; y < y1; y += 28) for (let x = 100; x < 1100; x += 14) {
    if ((x * 7 + y * 13) % 5 === 0) continue;
    for (let dy = 0; dy < 16; dy += 1) for (let dx = 0; dx < 9; dx += 1) if ((dx + dy) % 3 !== 0) img[(y + dy) * W + x + dx] = 30;
  }
}
function grid(img: Uint8Array, slope = 0) {
  const top = 400, bottom = 900, left = 150, right = 1050;
  for (let r = 0; r <= 6; r += 1) hline(img, top + r * ((bottom - top) / 6), left, right, 2, slope);
  for (let c = 0; c <= 5; c += 1) vline(img, left + c * ((right - left) / 5), top, bottom + 6, 2, slope);
}

describe("raster ruling probe (guest)", () => {
  it("finds a ruled grid and boxes it", () => {
    const img = blank();
    text(img, 100, 360);
    grid(img);
    const result = rasterRuling(img, W, H);
    expect(result.grids).toBe(1);
    expect(result.score).toBe(1000);
    expect(result.boxes[0]).toMatchObject({ horizontal: 7, vertical: 6, crossings: 42 });
    const box = result.boxes[0]!;
    expect(box.x0).toBeLessThanOrEqual(130);
    expect(box.x1).toBeGreaterThanOrEqual(870);
    expect(box.y0).toBeLessThanOrEqual(255);
    expect(box.y1).toBeGreaterThanOrEqual(560);
  });

  it("keeps a slightly skewed scan's grid", () => {
    const img = blank();
    grid(img, Math.tan((0.85 * Math.PI) / 180));
    expect(rasterRuling(img, W, H).grids).toBe(1);
  });

  it("finds no grid in horizontal rules only, or in text", () => {
    const rules = blank();
    for (let r = 0; r < 8; r += 1) hline(rules, 300 + r * 60, 150, 1050);
    text(rules, 320, 760);
    const ruled = rasterRuling(rules, W, H);
    expect(ruled.horizontal).toBeGreaterThanOrEqual(8);
    expect(ruled.grids).toBe(0);
    expect(ruled.score).toBe(0);

    const prose = blank();
    text(prose, 100, 1500);
    expect(rasterRuling(prose, W, H)).toMatchObject({ grids: 0, vertical: 0, score: 0 });
  });

  it("finds no grid in a single framed box", () => {
    const img = blank();
    hline(img, 300, 150, 1050); hline(img, 900, 150, 1050);
    vline(img, 150, 300, 902); vline(img, 1050, 300, 902);
    expect(rasterRuling(img, W, H).grids).toBe(0);
  });

  it("refuses rasters it cannot bound", () => {
    expect(() => rasterRuling(new Uint8Array(10), 4, 4)).toThrow("invalid raster");
    expect(() => rasterRuling(new Uint8Array(1), RASTER_RULING_MAX_PIXELS + 1, 1)).toThrow("invalid raster");
  });

  it("normalizes the long side up or down", () => {
    expect(rasterRulingSize(1020, 1320)).toEqual({ width: 1236, height: 1600 });
    expect(rasterRulingSize(3300, 2550)).toEqual({ width: 1600, height: 1236 });
  });
});

const good = { width: 1200, height: 1600, horizontal: 7, vertical: 6, grids: 1, score: 1000,
  boxes: [{ x0: 100, y0: 200, x1: 900, y1: 600, horizontal: 7, vertical: 6, crossings: 42 }] };

function vmRunner(result: unknown) {
  return {
    run: vi.fn(async (plan: { binary: string; args: string[]; readOnlyInputs?: boolean; maxOutputBytes?: number }) => {
      expect(plan.binary).toBe("node");
      expect(plan.args[GUEST_NODE_FLAGS.length]).toMatch(/raster-ruling\.mjs$/);
      expect(plan.args.at(-1)).toBe("/staged/page-3.png");
      expect(plan.readOnlyInputs).toBe(true);
      expect(plan.maxOutputBytes).toBe(256 * 1024);
      await writeFile(plan.args[GUEST_NODE_FLAGS.length + 1]!, JSON.stringify(result));
      return { stdout: "", stderr: "" };
    }),
  };
}

describe("raster ruling probe (host)", () => {
  afterEach(() => { decoder.hostDecodes = 0; });

  it("runs the probe in the parser VM and keeps only validated integers", async () => {
    const runner = vmRunner([{ ...good, probeCpuMs: 12, note: "ignored" }]);
    const { ruling } = await readRasterRuling("/staged/page-3.png", runner, { vmOnly: true });
    expect(ruling).toEqual(good);
    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(decoder.hostDecodes).toBe(0);
  });

  it("fails closed without a VM, on an unreadable image and on an invalid result", async () => {
    await expect(readRasterRuling("/staged/page-3.png", null, { vmOnly: true })).rejects.toThrow("parser VM unavailable");
    await expect(readRasterRuling("/staged/page-3.png", vmRunner([null]), { vmOnly: true })).rejects.toThrow("unreadable");
    await expect(readRasterRuling("/staged/page-3.png", vmRunner([good, good]), { vmOnly: true })).rejects.toThrow();
    await expect(readRasterRuling("/staged/page-3.png", vmRunner({ 0: good }), { vmOnly: true })).rejects.toThrow();
    expect(decoder.hostDecodes).toBe(0);
  });

  it.each([
    ["score above range", { ...good, score: 1001 }],
    ["fractional count", { ...good, horizontal: 1.5 }],
    ["string count", { ...good, grids: "1" }],
    ["fewer grids than boxes", { ...good, grids: 0 }],
    ["box out of range", { ...good, boxes: [{ ...good.boxes[0], x1: 1200 }] }],
    ["box reversed", { ...good, boxes: [{ ...good.boxes[0], x0: 950 }] }],
    ["too many boxes", { ...good, grids: 9, boxes: Array(9).fill(good.boxes[0]) }],
    ["oversized raster", { ...good, width: 4000, height: 4000 }],
    ["array", [good]],
  ])("refuses a result with %s", (_, value) => {
    expect(() => validRasterRuling(value)).toThrow();
  });
});
