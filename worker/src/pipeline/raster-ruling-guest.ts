/**
 * VM guest: find drawn ruling lines in a page raster and say whether they form a ruled grid.
 *
 * A scanned page has no vector layer, so page facts cannot say whether its table is ruled. This probe measures it from the
 * pixels. It runs only inside the credential-free parser VM in the service profile (`scripts/raster-ruling.mjs` decodes the
 * image there); the host receives counts, a score and a few normalized boxes, never pixels (`raster-ruling-vm.ts`).
 *
 * Method (greyscale, long side scaled to RASTER_RULING_TARGET_LONG_SIDE by the caller):
 * 1. Otsu threshold: ink is darker than the threshold.
 * 2. Line masks: horizontal runs of ink at least `minRun` long (a gap of up to `bridge` pixels is bridged), and the same for
 *    vertical runs. Text strokes are short, so few survive.
 * 3. Line segments: connected runs (adjacent rows or columns that overlap), so a slightly skewed line stays one segment.
 *    A segment is kept when it is long (a share of the page side) and thin for its length.
 * 4. Grids: horizontal and vertical segments that cross or touch are joined; each connected group with at least
 *    `minLines` lines in both directions and `minCrossings` crossings is a ruled grid. Its box is reported.
 * All work is linear in the pixel count; memory is two masks of the page size.
 */

export const RASTER_RULING_TARGET_LONG_SIDE = 1600;
/** Grids reported per page (largest first). */
export const RASTER_RULING_MAX_BOXES = 8;
/** Bounds the guest's own work and the host's validation. */
export const RASTER_RULING_MAX_PIXELS = 4_000_000;
export const RASTER_RULING_MAX_LINES = 4096;
export const RASTER_RULING_MAX_PAGES = 64;
export const RASTER_RULING_MAX_RESULT_BYTES = 256 * 1024;

export interface RasterRulingOptions {
  /** Shortest ink run (pixels at the normalized size) a line mask keeps. */
  minRun: number;
  /** Gap (pixels) bridged inside a run, for broken or dotted scan lines. */
  bridge: number;
  /** Shortest horizontal segment, as a share of the page width. */
  minHorizontal: number;
  /** Shortest vertical segment, as a share of the page height. */
  minVertical: number;
  /** Thickest segment, as a share of its length plus `thickSlack` pixels (skew and blur). */
  maxThickness: number;
  thickSlack: number;
  /** Distance (pixels) at which two perpendicular segments count as touching. */
  touch: number;
  /** Lines needed in each direction for a ruled grid. */
  minLines: number;
  /** Crossings needed for a ruled grid. */
  minCrossings: number;
}

export const DEFAULT_RASTER_RULING_OPTIONS: Readonly<RasterRulingOptions> = Object.freeze({
  minRun: 32,
  bridge: 2,
  minHorizontal: 0.08,
  minVertical: 0.025,
  maxThickness: 0.03,
  thickSlack: 8,
  touch: 6,
  minLines: 3,
  minCrossings: 6,
});

export interface RasterRulingBox {
  /** Normalized 0..1000 page coordinates. */
  x0: number; y0: number; x1: number; y1: number;
  horizontal: number; vertical: number; crossings: number;
}

export interface RasterRulingResult {
  width: number;
  height: number;
  /** Long thin segments found, in each direction, anywhere on the page. */
  horizontal: number;
  vertical: number;
  /** Ruled grids found (groups that pass the grid rule). */
  grids: number;
  /**
   * 0..1000: the strongest group's evidence of a ruled grid, min(lines per direction / (minLines + 2), crossings /
   * (minCrossings * 2)) capped at 1. A page with no line group scores 0.
   */
  score: number;
  boxes: RasterRulingBox[];
}

export interface RulingSegment { x0: number; y0: number; x1: number; y1: number; length: number; thickness: number }

/** Otsu threshold of an 8-bit greyscale image. */
export function otsuThreshold(gray: Uint8Array): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i += 1) hist[gray[i]!] += 1;
  const total = gray.length;
  let sum = 0;
  for (let t = 0; t < 256; t += 1) sum += t * hist[t]!;
  let sumB = 0, wB = 0, best = 0, threshold = 127;
  for (let t = 0; t < 256; t += 1) {
    wB += hist[t]!;
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t]!;
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; threshold = t; }
  }
  return threshold;
}

/**
 * Long ink runs along one axis, joined into segments. `major` is the run axis length (width for horizontal lines),
 * `minor` the other; `at(minorIndex, majorIndex)` says whether that pixel is ink.
 */
function segmentsAlong(major: number, minor: number, ink: (m: number, j: number) => boolean, options: RasterRulingOptions, minLength: number): RulingSegment[] {
  // Run-based connected components: each run is [start, end] on one minor line; runs on adjacent minor lines that overlap
  // (with one pixel of slack, for skew) join.
  const parent: number[] = [];
  const box: Array<[number, number, number, number, number]> = []; // majorStart, majorEnd, minorStart, minorEnd, inkPixels
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; }
    return i;
  };
  let previous: Array<[number, number, number]> = [];
  for (let m = 0; m < minor; m += 1) {
    const current: Array<[number, number, number]> = [];
    let j = 0;
    while (j < major) {
      if (!ink(m, j)) { j += 1; continue; }
      const start = j;
      let end = j, gap = 0, count = 0;
      while (j < major) {
        if (ink(m, j)) { end = j; gap = 0; count += 1; } else if (++gap > options.bridge) break;
        j += 1;
      }
      if (end - start + 1 >= options.minRun) {
        const id = parent.length;
        parent.push(id);
        box.push([start, end, m, m, count]);
        current.push([start, end, id]);
      }
    }
    if (previous.length && current.length) {
      let p = 0;
      for (const [s, e, id] of current) {
        while (p < previous.length && previous[p]![1] < s - 1) p += 1;
        for (let q = p; q < previous.length && previous[q]![0] <= e + 1; q += 1) {
          const a = find(id), b = find(previous[q]![2]);
          if (a !== b) parent[b] = a;
        }
      }
    }
    previous = current;
    if (parent.length > RASTER_RULING_MAX_LINES * 64) break;
  }
  const merged = new Map<number, [number, number, number, number, number]>();
  for (let i = 0; i < parent.length; i += 1) {
    const root = find(i), b = box[i]!;
    const into = merged.get(root);
    if (!into) merged.set(root, [b[0], b[1], b[2], b[3], b[4]]);
    else { into[0] = Math.min(into[0], b[0]); into[1] = Math.max(into[1], b[1]); into[2] = Math.min(into[2], b[2]); into[3] = Math.max(into[3], b[3]); into[4] += b[4]; }
  }
  const out: RulingSegment[] = [];
  for (const [j0, j1, m0, m1, inkPixels] of merged.values()) {
    const length = j1 - j0 + 1, span = m1 - m0 + 1;
    if (length < minLength) continue;
    if (span > options.maxThickness * length + options.thickSlack) continue;
    // A line is mostly ink along its length: average ink per major position stays near the stroke width.
    const thickness = inkPixels / length;
    if (thickness > options.thickSlack) continue;
    out.push({ x0: j0, x1: j1, y0: m0, y1: m1, length, thickness });
    if (out.length >= RASTER_RULING_MAX_LINES) break;
  }
  return out;
}

/** Long thin ink segments in each direction (steps 1-3), in page pixels. */
export function rulingSegments(gray: Uint8Array, width: number, height: number, overrides: Partial<RasterRulingOptions> = {}): { horizontal: RulingSegment[]; vertical: RulingSegment[] } {
  const options = { ...DEFAULT_RASTER_RULING_OPTIONS, ...overrides };
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > RASTER_RULING_MAX_PIXELS || gray.length < width * height) {
    throw new Error("invalid raster");
  }
  const threshold = otsuThreshold(gray.subarray(0, width * height));
  const ink = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i += 1) ink[i] = gray[i]! <= threshold ? 1 : 0;
  // Horizontal lines: major axis x, minor y. Vertical lines: major axis y, minor x (segment coordinates swapped back).
  const horizontal = segmentsAlong(width, height, (y, x) => ink[y * width + x] === 1, options, Math.max(options.minRun, options.minHorizontal * width));
  const verticalRaw = segmentsAlong(height, width, (x, y) => ink[y * width + x] === 1, options, Math.max(options.minRun, options.minVertical * height));
  const vertical = verticalRaw.map((s) => ({ ...s, x0: s.y0, x1: s.y1, y0: s.x0, y1: s.x1 }));
  return { horizontal, vertical };
}

/** Ruled grids from segments (step 4). Segments shorter than the options' minimum lengths are ignored. */
export function rulingGrids(
  segments: { horizontal: readonly RulingSegment[]; vertical: readonly RulingSegment[] }, width: number, height: number,
  overrides: Partial<RasterRulingOptions> = {},
): RasterRulingResult {
  const options = { ...DEFAULT_RASTER_RULING_OPTIONS, ...overrides };
  const horizontal = segments.horizontal.filter((s) => s.length >= options.minHorizontal * width);
  const vertical = segments.vertical.filter((s) => s.length >= options.minVertical * height);
  // Join crossing or touching perpendicular segments (union-find over all segments).
  const all = [...horizontal, ...vertical];
  const parent = all.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; } return i; };
  const crossingsOf = new Map<number, number>();
  const t = options.touch;
  const pairs: Array<[number, number]> = [];
  outer: for (let h = 0; h < horizontal.length; h += 1) {
    const a = horizontal[h]!;
    for (let v = 0; v < vertical.length; v += 1) {
      const b = vertical[v]!;
      if (b.x1 < a.x0 - t || b.x0 > a.x1 + t || a.y1 < b.y0 - t || a.y0 > b.y1 + t) continue;
      pairs.push([h, horizontal.length + v]);
      if (pairs.length >= RASTER_RULING_MAX_LINES * 16) break outer;
    }
  }
  for (const [a, b] of pairs) { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; }
  for (const [a] of pairs) { const r = find(a); crossingsOf.set(r, (crossingsOf.get(r) ?? 0) + 1); }
  const groups = new Map<number, { h: number; v: number; x0: number; y0: number; x1: number; y1: number }>();
  for (let i = 0; i < all.length; i += 1) {
    const root = find(i), s = all[i]!;
    const g = groups.get(root) ?? { h: 0, v: 0, x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 };
    if (i < horizontal.length) g.h += 1; else g.v += 1;
    g.x0 = Math.min(g.x0, s.x0); g.y0 = Math.min(g.y0, s.y0); g.x1 = Math.max(g.x1, s.x1); g.y1 = Math.max(g.y1, s.y1);
    groups.set(root, g);
  }
  let score = 0;
  const boxes: RasterRulingBox[] = [];
  for (const [root, g] of groups) {
    const crossings = crossingsOf.get(root) ?? 0;
    if (g.h === 0 || g.v === 0) continue;
    const evidence = Math.min(1, Math.min(g.h, g.v) / (options.minLines + 2), crossings / (options.minCrossings * 2));
    score = Math.max(score, evidence);
    if (g.h >= options.minLines && g.v >= options.minLines && crossings >= options.minCrossings) {
      boxes.push({
        x0: Math.round((g.x0 / width) * 1000), y0: Math.round((g.y0 / height) * 1000),
        x1: Math.min(1000, Math.round(((g.x1 + 1) / width) * 1000)), y1: Math.min(1000, Math.round(((g.y1 + 1) / height) * 1000)),
        horizontal: g.h, vertical: g.v, crossings,
      });
    }
  }
  const grids = boxes.length;
  boxes.sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
  return {
    width, height,
    horizontal: Math.min(horizontal.length, RASTER_RULING_MAX_LINES),
    vertical: Math.min(vertical.length, RASTER_RULING_MAX_LINES),
    grids: Math.min(grids, RASTER_RULING_MAX_LINES),
    score: Math.round(score * 1000),
    boxes: boxes.slice(0, RASTER_RULING_MAX_BOXES),
  };
}

/** The ruling probe over one greyscale page (row-major, one byte per pixel). */
export function rasterRuling(gray: Uint8Array, width: number, height: number, overrides: Partial<RasterRulingOptions> = {}): RasterRulingResult {
  return rulingGrids(rulingSegments(gray, width, height, overrides), width, height, overrides);
}

/** Scale (width, height) so the long side is `target` (up or down), so pixel thresholds mean the same at any dpi. */
export function rasterRulingSize(width: number, height: number, target = RASTER_RULING_TARGET_LONG_SIDE): { width: number; height: number } {
  const scale = target / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
