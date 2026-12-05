/**
 * Facts-routed table regions: a table on a page the page's route would drop (a table printed as an image inside a text
 * page, a table whose glyphs are drawn as vector outlines, a scanned page OCR flattens into lines), found from evidence
 * the run already has, and read on its own with a vision model.
 *
 * Detection is pure: it reads Doppler's page facts (lib/doppler-page-facts.ts validated them; they came from the parser
 * VM) and, for scanned pages, the OCR text the VM returned. Nothing here decodes a file or an image. The read itself is
 * vision-extract's region read: the page is rendered in the parser VM and cropped through the isolated image codec.
 *
 * Routing evidence only: a region never bills, limits or authorizes anything beyond its own read, which the run's vision
 * guard, budget and margin check admit like every other region read.
 */
import { effectiveLadder, ladderSkipsOcr, type AdaptivePageRoutingEntry } from "@docslurp/shared";

type LadderPipeline = Parameters<typeof effectiveLadder>[0];

import type { Box, DopplerPageFacts } from "./doppler-page-facts.js";

export type TableRegion = NonNullable<AdaptivePageRoutingEntry["mixedRasterRegion"]>;
export type TableRegionSource = NonNullable<TableRegion["source"]>;

/** Signal on a page that carries a table region. */
export const TABLE_REGION_SIGNAL = "table-region";

/** Margin around a detected box, in points: rules and the outer cell padding sit on or just outside it. */
export const TABLE_REGION_MARGIN_PT = 6;
/** Default most table regions read per document (DOCSLURP_TABLE_REGION_MAX_PAGES). */
export const DEFAULT_MAX_TABLE_REGIONS = 25;
/** Hard ceiling on the per-document setting. */
const MAX_TABLE_REGIONS_CEILING = 200;
/** An image covering this much of the page or more is the page, not an inset (a scan); scans are routed by their text. */
const MAX_INSET_COVERAGE = 0.85;
/** Smaller images are icons, bullets or rules, never a table worth a read. */
const MIN_INSET_COVERAGE = 0.01;

/**
 * DOCSLURP_TABLE_REGION_READS: which runs read facts-routed table regions.
 * - `off`: none.
 * - `smartest` (the default): Smartest (auto quality, highest rung intelligent) only.
 * - `on`: Smartest and Fastest (auto quality, highest rung ocr). A Fastest page whose read keeps a table bills as a model
 *   read (Rich), so turning this on for Fastest is a pricing decision. Fast (text only) never reads a page.
 * Unknown values read as the default, logged once.
 */
export type TableRegionReadsSetting = "off" | "smartest" | "on";
export const TABLE_REGION_READS_ENV = "DOCSLURP_TABLE_REGION_READS";
export const DEFAULT_TABLE_REGION_READS: TableRegionReadsSetting = "smartest";

const warned = new Set<string>();

export function readTableRegionReads(env: NodeJS.ProcessEnv = process.env): TableRegionReadsSetting {
  const value = env[TABLE_REGION_READS_ENV]?.trim().toLowerCase();
  if (!value) return DEFAULT_TABLE_REGION_READS;
  if (value === "off" || value === "0" || value === "false") return "off";
  if (value === "smartest") return "smartest";
  if (value === "on" || value === "1" || value === "true") return "on";
  if (!warned.has(value)) {
    warned.add(value);
    console.warn(`[table-region] unknown ${TABLE_REGION_READS_ENV}=${value.slice(0, 32)}; using ${DEFAULT_TABLE_REGION_READS}`);
  }
  return DEFAULT_TABLE_REGION_READS;
}

/** DOCSLURP_TABLE_REGION_MAX_PAGES: the most table regions read per document (default 25, 0 reads none). */
export function maxTableRegions(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DOCSLURP_TABLE_REGION_MAX_PAGES?.trim();
  if (!raw) return DEFAULT_MAX_TABLE_REGIONS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_TABLE_REGIONS_CEILING) : DEFAULT_MAX_TABLE_REGIONS;
}

/**
 * Whether this run reads table regions: the setting allows its quality, and the run is `auto` with a highest rung of at
 * least `ocr`. Fast, and Auto capped at `fast` ("Read scans" off), read no page and so read no region.
 */
export function tableRegionReadsAllowed(pipeline: LadderPipeline, env: NodeJS.ProcessEnv = process.env): boolean {
  const setting = readTableRegionReads(env);
  if (setting === "off" || maxTableRegions(env) === 0) return false;
  if ((pipeline?.quality ?? "auto") !== "auto") return false;
  // A project's share caps limit which pages a model may read; region reads have no place in that plan, so none run.
  const ladder = effectiveLadder(pipeline);
  if (ladder.aboveFast !== undefined || ladder.aboveOcr !== undefined) return false;
  if (ladderSkipsOcr(pipeline)) return true;
  return setting === "on" && ladder.maxRung === "ocr";
}

// ── Detection from Doppler page facts ──

const overlaps = (a: Box, b: Box) => !(a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1]);
const area = (box: Box) => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);

/**
 * The page's displayed frame when its placements and its raster share it (unrotated, unit scale, no separate crop or
 * media box, as pageLayoutFactsFromDopplerPage requires for a crop); otherwise null and no region is cropped.
 */
function croppableFrame(page: DopplerPageFacts): { widthPt: number; heightPt: number } | null {
  const geometry = page.geometry;
  if (!geometry || geometry.rotation !== 0 || geometry.userUnit !== 1 || geometry.rasterCropFrameUnknown ||
      geometry.cropBox || geometry.mediaBox) return null;
  const { widthPt, heightPt } = geometry;
  return Number.isFinite(widthPt) && Number.isFinite(heightPt) && widthPt > 0 && heightPt > 0 ? { widthPt, heightPt } : null;
}

/** A box grown by the margin and clipped to the page, as a region; null when nothing is left. */
function regionFromBox(box: Box, frame: { widthPt: number; heightPt: number }, source: TableRegionSource): TableRegion | null {
  if (!box.every(Number.isFinite)) return null;
  const x0 = Math.max(0, box[0] - TABLE_REGION_MARGIN_PT);
  const y0 = Math.max(0, box[1] - TABLE_REGION_MARGIN_PT);
  const x1 = Math.min(frame.widthPt, box[2] + TABLE_REGION_MARGIN_PT);
  const y1 = Math.min(frame.heightPt, box[3] + TABLE_REGION_MARGIN_PT);
  if (!(x1 - x0 > 1 && y1 - y0 > 1)) return null;
  return { bbox: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, widthPt: frame.widthPt, heightPt: frame.heightPt, kind: "table", source };
}

/** A grid with rules both ways: a table's frame, not a horizontal rule pair or a box. Counts absent: rows and columns. */
function twoWayGrid(grid: NonNullable<NonNullable<DopplerPageFacts["vectors"]>["grids"]>[number]): boolean {
  if (grid.hRules !== undefined && grid.vRules !== undefined) return grid.hRules >= 3 && grid.vRules >= 2;
  return grid.rows >= 2 && grid.columns >= 2;
}

/**
 * The page's table region from its facts, or null. In order:
 * 1. `raster`: Doppler flags a lossless line-art image shaped like a table (`raster-table-like`): the largest inset image
 *    (not the whole page, no text-layer word inside it). The shape is a heuristic, so charts and diagrams match too; the
 *    read's prompt returns nothing for them.
 * 2. `outlined`: Doppler flags a table drawn as glyph outlines (`outlined-text-grid`): the largest two-way grid.
 * 3. `grid`: a two-way ruled grid that holds drawing clusters, on a page whose text layer holds no ruled table
 *    (`tableLayout.ruledGrids` 0) and no shaded or whitespace table: glyph outlines in a ruled frame, where Doppler's own
 *    outline flag stayed off.
 * Scanned pages (`images.scan` set) are never routed here: their table evidence is their OCR text (scanTableRegion).
 */
export function discoverTableRegion(page: DopplerPageFacts): TableRegion | null {
  if (page.failed || page.images?.scan === undefined || page.images.scan !== "none") return null;
  const frame = croppableFrame(page);
  if (!frame) return null;
  const flags = page.tableFlags ?? [];
  if (flags.includes("raster-table-like")) {
    let best: Box | null = null;
    for (const image of page.images.items ?? []) {
      if (image.coverage < MIN_INSET_COVERAGE || image.coverage >= MAX_INSET_COVERAGE) continue;
      // A word of the text layer inside the image means the layer already holds (some of) what it shows.
      if ((image.visibleWordsCentredInside ?? image.visibleWordsInside ?? 0) > 0) continue;
      if (!best || area(image.bbox) > area(best)) best = image.bbox;
    }
    if (best) return regionFromBox(best, frame, "raster");
  }
  const grids = (page.vectors?.grids ?? []).filter(twoWayGrid);
  if (flags.includes("outlined-text-grid") && grids.length) {
    const best = grids.reduce((a, b) => area(b.bbox) > area(a.bbox) ? b : a);
    return regionFromBox(best.bbox, frame, "outlined");
  }
  const layout = page.tableLayout;
  const clusters = page.vectors?.clusters ?? [];
  if (grids.length && clusters.length && layout && (layout.ruledGrids ?? 1) === 0 && (layout.shadedRowTables ?? 1) === 0 &&
      (layout.whitespaceTables ?? 1) === 0 && !flags.some((flag) => flag === "rule-grid" || flag === "tagged-table")) {
    let best: Box | null = null;
    for (const grid of grids) {
      if (!clusters.some((cluster) => overlaps(cluster.bbox, grid.bbox))) continue;
      if (!best || area(grid.bbox) > area(best)) best = grid.bbox;
    }
    if (best) return regionFromBox(best, frame, "grid");
  }
  return null;
}

// ── Scanned pages: table evidence from the OCR text ──

const NUMERIC_TOKEN = /^[(\-+−$€£¥]?\d[\d.,:/%]*[)%]?$/u;

/**
 * Whether OCR text reads like a table flattened into lines: within any six consecutive non-empty lines, at least three
 * that each hold three or more tokens, two or more of them numbers (a row of figures; label-only rows such as a section
 * heading inside the table may sit between them). Prose rarely packs rows of figures that densely; a table of figures does.
 */
export function ocrTextHasTableRun(text: string, minRows = 3, window = 6): boolean {
  const rows: boolean[] = [];
  for (const line of text.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const numbers = tokens.filter((token) => NUMERIC_TOKEN.test(token)).length;
    rows.push(tokens.length >= 3 && numbers >= 2);
    if (rows.length > window) rows.shift();
    if (rows.filter(Boolean).length >= minRows) return true;
  }
  return false;
}

/** The whole displayed page as a table region of a scanned page whose OCR text reads like a table, or null. */
export function scanTableRegion(page: DopplerPageFacts | undefined, ocrText: string): TableRegion | null {
  if (!page || page.failed || !page.images || page.images.scan === "none") return null;
  const frame = croppableFrame(page);
  if (!frame || !ocrTextHasTableRun(ocrText)) return null;
  return { bbox: { x: 0, y: 0, width: frame.widthPt, height: frame.heightPt }, widthPt: frame.widthPt, heightPt: frame.heightPt, kind: "table", source: "scan" };
}

// ── Placing a read table in the page ──

const TOKEN = /[\p{L}\p{N}][\p{L}\p{N}.,%+\-]*/gu;
/** Placement compares at most this much text: a page or read beyond it is compared by its head. */
const MAX_COMPARED_CHARS = 200_000;

function tokens(text: string): string[] {
  // `[^<>]` keeps the tag scan linear on text full of unclosed `<`.
  return (text.slice(0, MAX_COMPARED_CHARS).replace(/<[^<>]*>/g, " ").toLowerCase().match(TOKEN) ?? []);
}

/** Token F1 between two texts (bag of words). */
export function tokenF1(left: string, right: string): number {
  const a = tokens(left);
  const b = tokens(right);
  if (!a.length || !b.length) return 0;
  const counts = new Map<string, number>();
  for (const token of a) counts.set(token, (counts.get(token) ?? 0) + 1);
  let shared = 0;
  for (const token of b) {
    const left = counts.get(token) ?? 0;
    if (left > 0) { shared += 1; counts.set(token, left - 1); }
  }
  return (2 * shared) / (a.length + b.length);
}

/** The page already holds this table: one of its tables shares at least this token F1 with the read. */
export const EXISTING_TABLE_MIN_F1 = 0.6;

const PIPE_TABLE = /(?:^[ \t]*\|.*\|[ \t]*$\n?){2,}/gm;

/** Each `<table …>…</table>` span of the text, found by index scans (no backtracking on hostile text). */
export function htmlTables(text: string): string[] {
  const lower = text.slice(0, MAX_COMPARED_CHARS).toLowerCase();
  const tables: string[] = [];
  let from = 0;
  for (;;) {
    const start = openingTableTag(lower, from);
    if (start < 0) break;
    const end = lower.indexOf("</table>", start);
    if (end < 0) break;
    tables.push(text.slice(start, end + "</table>".length));
    from = end + "</table>".length;
  }
  return tables;
}

/** The index of the next `<table` opening tag (not `<tables` or `<tablex`) at or after `from`, or -1. */
function openingTableTag(lower: string, from: number): number {
  for (let at = lower.indexOf("<table", from); at >= 0; at = lower.indexOf("<table", at + 1)) {
    const next = lower.charAt(at + "<table".length);
    if (next === ">" || next === "/" || /\s/.test(next)) return at;
  }
  return -1;
}

export function pageHoldsTable(pageMarkdown: string, table: string): boolean {
  const existing = [...htmlTables(pageMarkdown), ...[...pageMarkdown.slice(0, MAX_COMPARED_CHARS).matchAll(PIPE_TABLE)].map((match) => match[0])];
  return existing.some((candidate) => tokenF1(candidate, table) >= EXISTING_TABLE_MIN_F1);
}

/** A region read keeps at most this many tables (a page of small tables); later ones are dropped. */
export const MAX_REGION_READ_TABLES = 8;

/**
 * The HTML tables a region read returned, in order (at most MAX_REGION_READ_TABLES): none for an empty response (the figure
 * guard), prose or a pipe table. Text around and between the tables (a code fence, a note) is dropped; the page keeps its own.
 */
export function regionReadTables(text: string): string[] {
  return htmlTables(text).slice(0, MAX_REGION_READ_TABLES);
}

/** A line is a flattened row of the table when it holds at least this many tokens and this share of them is in the table. */
const FLATTENED_ROW_MIN_TOKENS = 2;
const FLATTENED_ROW_MIN_SHARE = 0.6;
/** Outside the table's rows, a line is removed only when the table holds it nearly word for word (the read took it in). */
const HELD_LINE_MIN_TOKENS = 4;
const HELD_LINE_MIN_SHARE = 0.9;

/**
 * A scanned page's OCR text with the table's flattened rows replaced by the table. A row is a line whose tokens are mostly
 * (60%) in the table. Rows separated only by blank lines form a block; the largest block is the table, and a neighbouring
 * block of two or more rows joins it across one other line (a section label, a wrapped cell). Only rows of those blocks are
 * removed as rows; elsewhere only a line of four or more tokens the table holds nearly word for word (90%) goes, so a short
 * matching line (a page footer, a heading naming a column) stays. The table takes the place of the block's first row; with
 * no row, it follows the text.
 */
export function replaceFlattenedRows(pageText: string, table: string): string {
  const tableTokens = new Set(tokens(table));
  const lines = pageText.split("\n");
  const isRow: boolean[] = [];
  const isHeld: boolean[] = [];
  for (const line of lines) {
    const lineTokens = tokens(line);
    const share = lineTokens.length ? lineTokens.filter((token) => tableTokens.has(token)).length / lineTokens.length : 0;
    isRow.push(lineTokens.length >= FLATTENED_ROW_MIN_TOKENS && share >= FLATTENED_ROW_MIN_SHARE);
    isHeld.push(lineTokens.length >= HELD_LINE_MIN_TOKENS && share >= HELD_LINE_MIN_SHARE);
  }
  type Block = { start: number; end: number; rows: number; gapBefore: number };
  const blocks: Block[] = [];
  let textSince = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const last = blocks.at(-1);
    if (isRow[index]) {
      if (last && textSince === 0) { last.end = index; last.rows += 1; } else blocks.push({ start: index, end: index, rows: 1, gapBefore: last ? textSince : Infinity });
      textSince = 0;
    } else if (lines[index]!.trim()) textSince += 1;
  }
  if (!blocks.length) return `${pageText.trimEnd()}\n\n${table}\n`;
  let first = 0;
  for (let index = 1; index < blocks.length; index += 1) if (blocks[index]!.rows > blocks[first]!.rows) first = index;
  let last = first;
  while (first > 0 && blocks[first]!.gapBefore <= 1 && blocks[first - 1]!.rows >= 2) first -= 1;
  while (last + 1 < blocks.length && blocks[last + 1]!.gapBefore <= 1 && blocks[last + 1]!.rows >= 2) last += 1;
  const start = blocks[first]!.start;
  const end = blocks[last]!.end;
  const out: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (index === start) out.push("", table, "");
    if (index >= start && index <= end ? isRow[index] : isHeld[index]) continue;
    out.push(lines[index]!);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** The page text already holds a table (HTML or a pipe table). */
export function pageHoldsAnyTable(pageMarkdown: string): boolean {
  return /<table\b/i.test(pageMarkdown) || new RegExp(PIPE_TABLE.source, "m").test(pageMarkdown);
}
